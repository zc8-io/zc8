// D97: native agents find their newest signed release, download it through the API (checked against the release's
// SHA-256) and are first installed by a script. The agent verifies the signature itself (packages/go-agent).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

const bin = new TextEncoder().encode("#!fake kiozc-agent 99.0.0");
const sha = createHash("sha256").update(bin).digest("hex");
let host: ReturnType<typeof Bun.serve>;
let ids: string[] = [];

beforeAll(async () => {
  host = Bun.serve({ port: 0, fetch: (r) => (new URL(r.url).pathname === "/rel/kiozc-agent/kiozc-agent-99.0.0-linux-arm64" ? new Response(bin) : new Response("no", { status: 404 })) });
  process.env.AGENTS_RELEASE_BASE_URL = `http://localhost:${host.port}/rel/`;
  const { reloadSettings } = await import("../src/settings/store");
  await reloadSettings();
  const { ownerDb } = await import("../src/db/client");
  const { releases } = await import("../src/db/sites/schema");
  const body = (version: string, sum: string) => ({
    version,
    channel: "beta" as const,
    protocol: { min: 1, max: 1 },
    migrations: false,
    images: { api: `x@sha256:${"a".repeat(64)}` },
    binaries: { "kiozc-agent": { "linux/arm64": { url: `kiozc-agent/kiozc-agent-${version}-linux-arm64`, sha256: sum } } },
  });
  const rows = await ownerDb
    .insert(releases)
    .values([
      { version: "99.0.0", channel: "beta", manifest: "m", sig: "s", keyId: "k", body: body("99.0.0", sha) as never },
      { version: "98.0.0", channel: "beta", manifest: "m", sig: "s", keyId: "k", body: body("99.0.0", "0".repeat(64)) as never }, // host file won't match
    ])
    .returning({ id: releases.id });
  ids = rows.map((r) => r.id);
});

afterAll(async () => {
  const { ownerDb } = await import("../src/db/client");
  const { releases } = await import("../src/db/sites/schema");
  const { inArray } = await import("drizzle-orm");
  if (ids.length) await ownerDb.delete(releases).where(inArray(releases.id, ids));
  host?.stop(true);
});

describe("native agent releases (D97)", () => {
  const get = async (path: string) => {
    const { agentReleaseRoutes } = await import("../src/routes/agent-releases");
    return agentReleaseRoutes.handle(new Request(`http://localhost${path}`));
  };
  test("the newest release with the agent for the platform; none for another platform", async () => {
    const r = await get("/api/agents/release?agent=kiozc-agent&platform=linux/arm64&channel=beta");
    expect(r.status).toBe(200);
    const j = (await r.json()) as { version: string; sha256: string; path: string; envelope: { manifest: string } };
    expect(j.version).toBe("99.0.0");
    expect(j.sha256).toBe(sha);
    expect(j.path).toBe("/api/agents/download/99.0.0/kiozc-agent/linux-arm64");
    expect(j.envelope.manifest).toBe("m");
    expect((await get("/api/agents/release?agent=kiozc-agent&platform=linux/riscv64&channel=beta")).status).toBe(404);
    expect((await get("/api/agents/release?agent=kiozc-agent&platform=linux/arm64")).status).not.toBe(200); // a beta release isn't stable
  });
  test("the download is the hosted file, only when it matches the release's SHA-256", async () => {
    const ok = await get("/api/agents/download/99.0.0/kiozc-agent/linux-arm64");
    expect(ok.status).toBe(200);
    expect(new Uint8Array(await ok.arrayBuffer())).toEqual(bin);
    expect((await get("/api/agents/download/98.0.0/kiozc-agent/linux-arm64")).status).toBe(502);
    expect((await get("/api/agents/download/99.0.0/kiozc-agent/windows-amd64")).status).toBe(404);
  });
  test("install scripts for native agents only", async () => {
    const sh = await (await get("/api/install/kiozc-agent.sh")).text();
    expect(sh).toContain("install --api");
    expect(sh).toContain("checksum mismatch");
    const ps = await (await get("/api/install/kiozc-agent.ps1")).text();
    expect(ps).toContain("Get-FileHash");
    expect((await get("/api/install/zc-agent.sh")).status).toBe(404);
    expect((await get("/api/install/..%2Fetc.sh")).status).toBe(404);
  });
});
