// zc8's version (D87): ZC8_VERSION at a release build (docker-bake VERSION), else the repo's VERSION file + "-dev".
// Resolved from the docs app folder (builds run there: pnpm, turbo, the Dockerfile), not from the bundle's location.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export function zc8Version() {
  const env = process.env.ZC8_VERSION;
  if (env && env !== "dev") return env.replace(/^v/, "");
  try {
    return `${readFileSync(resolve(process.cwd(), "../../VERSION"), "utf8").trim()}-dev`;
  } catch {
    return "dev";
  }
}
