import { StringDecoder } from "node:string_decoder";

// Incremental NDJSON ingest. Chunks arrive as Buffers; lines are split on \n
// without re-encoding the whole chunk, and parsed records are handed to a sink
// in batches. `stats()` exposes a live cups/second figure.
export function createIngest({ sink = () => {}, batchSize = 4096 } = {}) {
  const decoder = new StringDecoder("utf8");
  let carry = "";
  let startedAt = null;
  let endedAt = null;
  const stats = { bytes: 0, lines: 0, records: 0, cups: 0, invalid: 0, byKind: Object.create(null) };
  let pending = [];

  const flush = () => {
    if (pending.length) {
      sink(pending);
      pending = [];
    }
  };

  const handleLine = (line) => {
    if (!line) return;
    stats.lines++;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      stats.invalid++;
      return;
    }
    if (!rec || typeof rec !== "object") {
      stats.invalid++;
      return;
    }
    if (rec.kind === "cup") {
      if (typeof rec.score !== "number" || !Number.isFinite(rec.score) || !rec.batchId) {
        stats.invalid++;
        return;
      }
      stats.cups++;
    }
    const k = rec.kind ?? "unknown";
    stats.byKind[k] = (stats.byKind[k] ?? 0) + 1;
    stats.records++;
    pending.push(rec);
    if (pending.length >= batchSize) flush();
  };

  return {
    push(chunk) {
      if (startedAt == null) startedAt = performance.now();
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stats.bytes += buf.length;
      const text = carry + decoder.write(buf);
      let start = 0;
      for (;;) {
        const nl = text.indexOf("\n", start);
        if (nl === -1) break;
        handleLine(text.slice(start, nl));
        start = nl + 1;
      }
      carry = text.slice(start);
      return this;
    },
    end() {
      const tail = carry + decoder.end();
      if (tail.trim()) handleLine(tail.trim());
      carry = "";
      flush();
      endedAt = performance.now();
      return stats;
    },
    stats() {
      const elapsedMs = (endedAt ?? performance.now()) - (startedAt ?? performance.now());
      return {
        ...stats,
        elapsedMs: Math.round(elapsedMs),
        cupsPerSec: elapsedMs > 0 ? Math.round((stats.cups / elapsedMs) * 1000) : 0,
        bytesPerSec: elapsedMs > 0 ? Math.round((stats.bytes / elapsedMs) * 1000) : 0,
      };
    },
  };
}

// Serialize a record back to a single NDJSON line.
export function encodeRecord(rec) {
  return JSON.stringify(rec) + "\n";
}
