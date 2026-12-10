// The template carries its own copy of the SDK (src/zc8.ts) so a downloaded app needs nothing from npm.
// node scripts/sync-sdk.mjs         copy packages/zc8-sdk/src/index.ts over it
// node scripts/sync-sdk.mjs --check fail when the copy differs (CI)
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "../../zc8-sdk/src/index.ts");
const dst = join(here, "../template/src/zc8.ts");
const a = readFileSync(src, "utf8");
if (process.argv.includes("--check")) {
  if (readFileSync(dst, "utf8") !== a) {
    console.error("template/src/zc8.ts differs from packages/zc8-sdk/src/index.ts: run node scripts/sync-sdk.mjs");
    process.exit(1);
  }
  console.log("template SDK copy is current");
} else writeFileSync(dst, a);
