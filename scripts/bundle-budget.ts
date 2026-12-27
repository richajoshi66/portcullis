/**
 * Fails when the Worker bundle, gzipped, exceeds its budget. The Workers free plan refuses
 * scripts over 3 MB compressed; the budget keeps well clear of that.
 *
 *   node scripts/bundle-budget.ts packages/gateway/dist/index.js
 */
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const BUDGET_BYTES = 1024 * 1024;

const file = process.argv[2];
if (file === undefined) {
  console.error("usage: node scripts/bundle-budget.ts <bundle.js>");
  process.exit(2);
}
const raw = readFileSync(file);
const gzipped = gzipSync(raw).byteLength;
const kib = (bytes: number) => `${(bytes / 1024).toFixed(1)} KiB`;
console.log(`bundle ${kib(raw.byteLength)}, gzipped ${kib(gzipped)}, budget ${kib(BUDGET_BYTES)}`);
if (gzipped > BUDGET_BYTES) {
  console.error("over budget");
  process.exit(1);
}
