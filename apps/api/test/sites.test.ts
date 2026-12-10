// Sites (D84): the NKey a zc-agent enrolls with, release-manifest signatures, the maintenance window,
// and version ordering.
import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { userNkeyRaw, verifyNkeySignature } from "../src/sites/crypto";
import { compareVersions, openEnvelope } from "../src/sites/releases";
import { inWindow } from "../src/sites/window";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32(bytes: Uint8Array) {
  let bits = 0, value = 0, out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function crc16(data: Uint8Array) {
  let crc = 0;
  for (const b of data) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}
function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = new Uint8Array(publicKey.export({ format: "der", type: "spki" }).subarray(12));
  return { raw, privateKey };
}
function userNkey(raw: Uint8Array) {
  const body = new Uint8Array([20 << 3, ...raw]);
  const c = crc16(body);
  return base32(new Uint8Array([...body, c & 0xff, c >> 8]));
}

describe("site NKeys", () => {
  test("a user public key decodes; its signature of the code checks; anything else doesn't", () => {
    const k = keypair();
    const nkey = userNkey(k.raw);
    expect(nkey).toMatch(/^U[A-Z2-7]{55}$/);
    expect(Buffer.from(userNkeyRaw(nkey)!).equals(Buffer.from(k.raw))).toBe(true);
    const sig = sign(null, Buffer.from("ZSEABCDEFGHJKLMNPQR"), k.privateKey).toString("base64url");
    expect(verifyNkeySignature(nkey, "ZSEABCDEFGHJKLMNPQR", sig)).toBe(true);
    expect(verifyNkeySignature(nkey, "ZSEOTHERCODE0000000", sig)).toBe(false);
    expect(verifyNkeySignature(userNkey(keypair().raw), "ZSEABCDEFGHJKLMNPQR", sig)).toBe(false);
    // a broken checksum, or another key type (account "A...")
    expect(userNkeyRaw(nkey.slice(0, -1) + (nkey.endsWith("A") ? "B" : "A"))).toBeNull();
    expect(userNkeyRaw("A" + nkey.slice(1))).toBeNull();
  });
});

describe("release manifests", () => {
  const k = keypair();
  const key = Buffer.from(k.raw).toString("base64");
  const manifest = {
    schema: 1,
    version: "1.2.0",
    channel: "stable",
    protocol: { min: 1, max: 1 },
    migrations: true,
    images: { api: "zc8/api@sha256:" + "a".repeat(64), pipeline: "zc8/edge@sha256:" + "b".repeat(64) },
    binaries: { "zc-agent": { "linux/amd64": { url: "zc-agent-linux-amd64", sha256: "c".repeat(64) } } },
    publishedAt: "2026-12-07T00:00:00Z",
  };
  const envelope = (m: unknown, priv = k.privateKey) => {
    const bytes = Buffer.from(JSON.stringify(m));
    return { manifest: bytes.toString("base64"), sig: sign(null, bytes, priv).toString("base64"), key };
  };
  test("signed by a release key: accepted", () => {
    const r = openEnvelope(envelope(manifest), [key]);
    expect("body" in r && r.body.version).toBe("1.2.0");
  });
  test("refused: no keys set, another key, a tampered manifest, unpinned images", () => {
    expect(openEnvelope(envelope(manifest), [])).toHaveProperty("error");
    expect(openEnvelope(envelope(manifest), [Buffer.from(keypair().raw).toString("base64")])).toEqual({ error: "signed with a key that isn't a release key" });
    const e = envelope(manifest);
    const tampered = { ...e, manifest: Buffer.from(JSON.stringify({ ...manifest, version: "9.9.9" })).toString("base64") };
    expect(openEnvelope(tampered, [key])).toEqual({ error: "bad signature" });
    const other = keypair();
    expect(openEnvelope({ ...envelope(manifest, other.privateKey) }, [key])).toEqual({ error: "bad signature" });
    expect(openEnvelope(envelope({ ...manifest, images: { api: "zc8/api:latest" } }), [key])).toHaveProperty("error");
  });
});

describe("versions and windows", () => {
  test("semver order, pre-releases first", () => {
    expect(compareVersions("1.10.0", "1.9.3")).toBeGreaterThan(0);
    expect(compareVersions("1.2.0-rc.1", "1.2.0")).toBeLessThan(0);
    expect(compareVersions("2.0.0", "2.0.0")).toBe(0);
  });
  test("the window is in the site's time zone and may cross midnight", () => {
    const w = { days: [1], start: "23:00", hours: 3, tz: "America/Sao_Paulo" }; // Monday 23:00 -> Tuesday 02:00 (UTC-3)
    expect(inWindow(w, new Date("2026-12-08T02:30:00Z"))).toBe(true); // Mon 23:30 local
    expect(inWindow(w, new Date("2026-12-08T04:30:00Z"))).toBe(true); // Tue 01:30 local
    expect(inWindow(w, new Date("2026-12-08T05:30:00Z"))).toBe(false); // Tue 02:30 local
    expect(inWindow(w, new Date("2026-12-07T02:30:00Z"))).toBe(false); // Sun 23:30 local
    expect(inWindow({ ...w, tz: "Not/AZone" }, new Date())).toBe(false);
  });
});

describe("peer links (step 6)", () => {
  test("a site relays everything; a peer only what it shares", async () => {
    const { relayFilters } = await import("../src/sites/agent");
    const dev = "a".repeat(32);
    expect(relayFilters({ kind: "site", share: { scope: "public" } })).toEqual(["data.>"]);
    expect(relayFilters({ kind: "peer", share: { scope: "all" } })).toEqual(["data.>"]);
    expect(relayFilters({ kind: "peer", share: { scope: "public" } })).toEqual(["data.*.*.p.>"]);
    expect(relayFilters({ kind: "peer", share: { scope: "devices", devices: [dev, "not-a-device"] } })).toEqual([`data.*.*.*.${dev}`]);
    // a peer sharing named devices but none listed relays nothing
    expect(relayFilters({ kind: "peer", share: { scope: "devices", devices: [] } })).toEqual([]);
  });
});

describe("catch-up files (D96)", () => {
  test("a signed Parquet upload is stored once; a bad signature, a non-Parquet body or an unknown site are refused", async () => {
    const { ownerDb } = await import("../src/db/client");
    const { organization } = await import("../src/db/auth/schema");
    const { backfillFiles, sites } = await import("../src/db/sites/schema");
    const { sitesRoutes } = await import("../src/routes/sites");
    const { eq } = await import("drizzle-orm");
    const { createHash } = await import("node:crypto");
    const [org] = await ownerDb.select({ id: organization.id }).from(organization).limit(1);
    if (!org) return; // no seeded org: nothing to attach a site to
    const k = keypair();
    const nkey = userNkey(k.raw);
    const [site] = await ownerDb.insert(sites).values({ organizationId: org.id, name: "zz catch-up test", publicKey: nkey }).returning({ id: sites.id });
    try {
      const file = Buffer.from("PAR1 not really parquet past the magic, the lake checks the rest PAR1");
      const from = "2026-12-01T10:00:00Z", to = "2026-12-01T11:00:00Z";
      const put = (body: Buffer, opts: { key?: string; sigOf?: string; ts?: number } = {}) => {
        const ts = opts.ts ?? Math.floor(Date.now() / 1000);
        const sha = createHash("sha256").update(body).digest("hex");
        const sig = sign(null, Buffer.from(opts.sigOf ?? `backfill:${ts}:${from}:${to}:${sha}`), k.privateKey).toString("base64url");
        return sitesRoutes.handle(
          new Request(`http://localhost/api/sites/backfill?from=${from}&to=${to}`, { method: "PUT", body: new Uint8Array(body), headers: { "x-zc8-site-key": opts.key ?? nkey, "x-zc8-ts": String(ts), "x-zc8-sig": sig } }),
        );
      };
      const ok = await put(file);
      expect(ok.status).toBe(200);
      const first = (await ok.json()) as { id: string | null; duplicate: boolean };
      expect(first.duplicate).toBe(false);
      const again = (await (await put(file)).json()) as { duplicate: boolean };
      expect(again.duplicate).toBe(true);
      const rows = await ownerDb.select().from(backfillFiles).where(eq(backfillFiles.siteId, site!.id));
      expect(rows.length).toBe(1);
      expect(rows[0]!.status).toBe("pending");
      expect(rows[0]!.organizationId).toBe(org.id);
      expect(rows[0]!.data?.length).toBe(file.length);
      expect((await put(file, { sigOf: "backfill:something else" })).status).toBe(403);
      expect((await put(Buffer.from("not parquet"))).status).toBe(400);
      expect((await put(file, { ts: Math.floor(Date.now() / 1000) - 3600 })).status).toBe(400);
      expect((await put(file, { key: userNkey(keypair().raw) })).status).toBe(403); // signature by another key
    } finally {
      await ownerDb.delete(sites).where(eq(sites.id, site!.id)); // its files go with it
    }
  });
});
