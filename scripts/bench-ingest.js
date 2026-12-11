import { createWriteStream } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { createIngest } from "../src/lib/ingest.js";
import { createReadStream } from "node:fs";

const CUPS = Number(process.env.CUPS ?? 1_000_000);
const WORKERS = Number(process.env.WORKERS ?? 4);
const TARGET = Number(process.env.TARGET ?? 60_000);

function makeRecord(i) {
  const batch = `LOT-${i % 24}`;
  return JSON.stringify({
    kind: "cup",
    cupId: `c${i}`,
    bagId: `b${i % 50000}`,
    batchId: batch,
    score: 78 + ((i * 37) % 150) / 10,
    drawWeightG: 12,
    flavor: ["cocoa", "citrus", "floral", "nutty"][i % 4],
  }) + "\n";
}

async function writeCorpus(path) {
  const ws = createWriteStream(path, { highWaterMark: 1 << 20 });
  let buf = "";
  for (let i = 0; i < CUPS; i++) {
    buf += makeRecord(i);
    if (buf.length >= (1 << 20)) {
      if (!ws.write(buf)) await new Promise((r) => ws.once("drain", r));
      buf = "";
    }
  }
  if (buf) ws.write(buf);
  await new Promise((res, rej) => { ws.end(res); ws.on("error", rej); });
}

async function singleThread(path) {
  const pipeline = createIngest({ batchSize: 8192 });
  const t0 = performance.now();
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) {
    pipeline.push(chunk);
  }
  pipeline.end();
  const ms = performance.now() - t0;
  return { secs: ms / 1000, stats: pipeline.stats() };
}

async function shardBounds(path, n) {
  const fh = await open(path, "r");
  const { size } = await fh.stat();
  const bounds = [];
  let prev = 0;
  for (let i = 1; i <= n; i++) {
    let end = i === n ? size : Math.floor((size * i) / n);
    if (end < size) {
      const buf = Buffer.alloc(64);
      let pos = end;
      let found = -1;
      while (pos < size && found === -1) {
        const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
        if (!bytesRead) break;
        const nl = buf.subarray(0, bytesRead).indexOf(0x0a);
        if (nl !== -1) found = pos + nl + 1;
        pos += bytesRead;
      }
      end = found === -1 ? size : found;
    }
    bounds.push({ start: prev, end });
    prev = end;
  }
  await fh.close();
  return bounds;
}

async function multiCore(path, n) {
  const bounds = await shardBounds(path, n);
  const t0 = performance.now();
  const results = await Promise.all(
    bounds.map(
      (b, i) =>
        new Promise((res, rej) => {
          const w = new Worker(new URL("./ingest-worker.js", import.meta.url), {
            workerData: { path, start: b.start, end: b.end, wedge: i },
          });
          w.once("message", res);
          w.once("error", rej);
        }),
    ),
  );
  const ms = performance.now() - t0;
  const cups = results.reduce((s, r) => s + r.stats.cups, 0);
  return { secs: ms / 1000, cups, workers: n };
}

const dir = await mkdtemp(join(tmpdir(), "ingest-bench-"));
const corpus = join(dir, "cups.ndjson");
try {
  console.log(`generating ${CUPS.toLocaleString()} cup records ...`);
  await writeCorpus(corpus);
  const fh = await open(corpus, "r");
  const { size } = await fh.stat();
  await fh.close();
  console.log(`corpus: ${(size / 1e6).toFixed(1)} MB\n`);

  const st = await singleThread(corpus);
  const stRate = st.stats.cups / st.secs;
  console.log(`single core : ${st.secs.toFixed(2)}s  ${Math.round(stRate).toLocaleString()} cups/s  ${(st.stats.bytes / st.secs / 1e6).toFixed(0)} MB/s`);

  const mc = await multiCore(corpus, WORKERS);
  const mcRate = mc.cups / mc.secs;
  console.log(`${WORKERS} workers   : ${mc.secs.toFixed(2)}s  ${Math.round(mcRate).toLocaleString()} cups/s (${mc.cups.toLocaleString()} cups)`);

  const pass = mcRate >= TARGET;
  console.log(`\ntarget ${TARGET.toLocaleString()} cups/s on ${WORKERS} cores → ${pass ? "PASS" : "FAIL"} (${(mcRate / TARGET).toFixed(1)}x)`);
  process.exitCode = pass ? 0 : 1;
} finally {
  await rm(dir, { recursive: true, force: true });
}
