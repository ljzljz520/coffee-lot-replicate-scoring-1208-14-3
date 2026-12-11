import { parentPort, workerData } from "node:worker_threads";
import { createIngest } from "../src/lib/ingest.js";

// Worker half of the multi-core ingest benchmark: reads one shard of an NDJSON
// file and reports record counts.
const { path, start, end } = workerData;
const { createReadStream } = await import("node:fs");
const pipeline = createIngest({ batchSize: 8192 });
const stream = createReadStream(path, { start, end: end - 1 });

let sample = null;
for await (const chunk of stream) {
  pipeline.push(chunk);
  if (!sample) {
    const s = pipeline.stats();
    if (s.cups > 0) sample = s;
  }
}
const stats = pipeline.end();
parentPort.postMessage({ wedge: workerData.wedge, stats });
