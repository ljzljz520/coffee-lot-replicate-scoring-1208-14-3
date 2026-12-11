import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(root, "public/index.html"), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

test("inline page script is syntactically valid", () => {
  assert.doesNotThrow(() => new vm.Script(script));
});

test("page renders every section against live board data", async () => {
  // Minimal DOM stub: capture innerHTML/textContent writes by element id.
  const nodes = new Map();
  const el = (id) => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: "", textContent: "" });
    return nodes.get(id);
  };
  const document = { getElementById: el };
  const board = await import("../src/lib/board-data.js").then((m) => m.boardData());

  const ctx = {
    document,
    fetch: async () => ({ json: async () => board }),
    Math,
    Number,
    JSON,
    console,
  };
  vm.createContext(ctx);
  new vm.Script(script).runInContext(ctx);
  await new Promise((r) => setTimeout(r, 3300)); // let load() settle

  assert.match(el("cards").innerHTML, /修正风味分/);
  assert.match(el("batchBody").innerHTML, /LOT-00/);
  assert.match(el("attrBody").innerHTML, /<tr/);
  assert.match(el("sealedGrid").innerHTML, /封存净重/);
  assert.match(el("heldBody").innerHTML, /LOT-BLIND/);
  // The culprit batch must be tagged in the batch table.
  assert.match(el("batchBody").innerHTML, /元凶/);
  // New acceptance panel: four gates, 100 bag rows, the ten swapped bad bags
  // named in the receipt table and the inflation note.
  assert.match(el("accChecks").innerHTML, /recup-stability|同一袋额外/);
  assert.match(el("accChecks").innerHTML, /PASS/);
  assert.match(el("accBody").innerHTML, /BAG-SWAP-10/);
  assert.match(el("accBody").innerHTML, /直接隔离|隔离/);
  assert.match(el("accNote").innerHTML, /实体袋/);
  assert.match(el("recvGrid").innerHTML, /双/);
  assert.match(el("recvNote").innerHTML, /BAG-R007/);
  assert.match(el("recvNote").innerHTML, /BAG-SWAP-01/);
});

test("rendered sealed delta stays under 0.03", async () => {
  const board = await import("../src/lib/board-data.js").then((m) => m.boardData());
  assert.ok(board.sealed.delta < 0.03, `delta ${board.sealed.delta}`);
});
