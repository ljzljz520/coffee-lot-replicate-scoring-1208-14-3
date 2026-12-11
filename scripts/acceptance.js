import { runAcceptanceChecks, writeAcceptanceArtifacts } from "./acceptance-scenario.js";
import { renderReceiptText } from "../src/lib/acceptance.js";

// 供豆验收四项口径的一键认证：
//   node scripts/acceptance.js
// 全部通过退出码 0，任一不过退出码 1；同时把验收单/入库单写到 artifacts/。

const result = runAcceptanceChecks();

console.log("供豆验收认证（实体袋口径）\n");
for (const [i, c] of result.checks.entries()) {
  console.log(`${i + 1}. ${c.title}`);
  console.log(`   ${c.detail}`);
  console.log(`   → ${c.pass ? "PASS" : "FAIL"}\n`);
}

console.log(renderReceiptText(result.order));

const dir = await writeAcceptanceArtifacts(result);
console.log(`\n单据已写出：${dir}/acceptance-order.json`);
console.log(`              ${dir}/inbound-receipt.txt`);
console.log(`\n总判定：${result.allPass ? "ALL PASS" : "HAS FAILURE"}`);

process.exitCode = result.allPass ? 0 : 1;
