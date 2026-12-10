#!/usr/bin/env node
// pnpm create zc8-app [dir] [--url https://zc8.example.com] [--key zpk1_...]
// Copies the template (Vite + React + the zc8 SDK) into dir and writes its .env. Apache-2.0.
import { cpSync, existsSync, readdirSync, renameSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const url = flag("url");
const key = flag("key");
if (args.includes("-h") || args.includes("--help")) {
  console.log("Usage: pnpm create zc8-app [dir] [--url https://zc8.example.com] [--key zpk1_...]");
  process.exit(0);
}
if (key && !/^zpk1_[0-9a-f]{32}$/.test(key)) {
  console.error("--key must be a publishable key (zpk1_...). Never put a secret key (zk1_...) in a web app.");
  process.exit(1);
}
const dir = resolve(args[0] ?? "my-zc8-app");
if (existsSync(dir) && readdirSync(dir).length) {
  console.error(`${dir} exists and isn't empty`);
  process.exit(1);
}
const template = join(dirname(fileURLToPath(import.meta.url)), "..", "template");
cpSync(template, dir, { recursive: true });
renameSync(join(dir, "_gitignore"), join(dir, ".gitignore"));
renameSync(join(dir, "_env.example"), join(dir, ".env.example"));
const pkgPath = join(dir, "package.json");
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
pkg.name = basename(dir).toLowerCase().replace(/[^a-z0-9-]/g, "-");
writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
if (url || key) writeFileSync(join(dir, ".env"), `VITE_ZC8_URL=${url ?? "https://zc8.example.com"}\nVITE_ZC8_KEY=${key ?? "zpk1_"}\n`);
console.log(`\nCreated ${dir}\n\n  cd ${args[0] ?? "my-zc8-app"}\n${url && key ? "" : "  cp .env.example .env   # your zc8 address + a publishable key\n"}  pnpm install\n  pnpm dev\n\nAdd http://localhost:5173 to the key's origins (zc8 › Administration › Developers).\n`);
