// Move an existing install's environment into settings.platform (DECISIONS.md D61), so its .env
// can shrink to DATABASE_URL + SECRETS_KEY. Copies every setting the database doesn't have yet
// from its old variable (NATS_*_CREDS / NATS_BROWSER_SIGNING_KEY: the file's contents). Prints
// the keys it copied, never a value. Safe to run again; --dry-run lists without writing.
//   bun --env-file=../../.env scripts/import-env-settings.ts [--dry-run]
import { PLATFORM_SETTINGS } from "../src/settings/catalog";
import { savePlatformSetting, setting, settingSource } from "../src/settings/store";

const dry = process.argv.includes("--dry-run");
const copied: string[] = [];
for (const d of PLATFORM_SETTINGS) {
  if (d.key === "setup.code") continue;
  if (settingSource(d.key) !== "environment") continue;
  const v = setting(d.key);
  if (v === undefined) continue;
  if (!dry) await savePlatformSetting(d.key, v, null);
  copied.push(`${d.key}  <- ${(d.env ?? []).map((e) => e.replace(/^file:/, "")).join(" / ")}`);
}
console.log(copied.length ? `${dry ? "would copy" : "copied"}:\n  ${copied.join("\n  ")}` : "nothing to copy: the database already has every value the environment sets");
if (!dry && copied.length) console.log("\nThese variables can now be removed from the environment (restart the API afterwards).");
process.exit(0);
