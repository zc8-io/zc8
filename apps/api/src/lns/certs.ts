// Per-application MQTT client certificates for ChirpStack (DECISIONS.md D53, mqtt_auth =
// "certificates"). ChirpStack issues a certificate per application (its CA, CN = the application id)
// and its broker lets that certificate read only application/{id}/#. zc8 asks for one per mirrored
// application through the API key it already holds, keeps the key encrypted (SECRETS_KEY), renews it
// RENEW_BEFORE its expiry, and services/input/lns opens one TLS connection per application with it.
// Nothing to create by hand; a leaked certificate opens one application, and only until it expires.
import { and, eq } from "drizzle-orm";
import { bindTenant, db, ownerDb, requestScope } from "../db/client";
import { lnsApplications, lnsServers } from "../db/lns/schema";
import { encryptSecret } from "../lib/secrets";
import { registerJob } from "../jobs/leader";
import { clientFor, type Server } from "./sync";

export const RENEW_BEFORE_MS = 30 * 86_400_000;

export async function ensureCertificates(s: Server, opts: { force?: boolean } = {}) {
  if (s.provider !== "chirpstackv4" || s.mqttAuth !== "certificates") return { issued: 0, failed: 0, errors: [] as string[] };
  const cs = clientFor(s);
  const apps = await db.select().from(lnsApplications).where(eq(lnsApplications.serverId, s.id));
  const now = Date.now();
  let issued = 0;
  const errors: string[] = [];
  for (const a of apps) {
    const due = opts.force || !a.mqttCert || !a.mqttKeyEnc || !a.mqttCertExpiresAt || a.mqttCertExpiresAt.getTime() - now < RENEW_BEFORE_MS;
    if (!due) continue;
    try {
      const c = await cs.generateMqttCertificate(a.externalId);
      if (!c.tlsCert || !c.tlsKey) throw new Error("ChirpStack returned no certificate");
      await db
        .update(lnsApplications)
        .set({ mqttCert: c.tlsCert, mqttKeyEnc: encryptSecret(c.tlsKey), mqttCa: c.caCert || null, mqttCertExpiresAt: c.expiresAt, mqttCertError: null })
        .where(eq(lnsApplications.id, a.id));
      issued++;
    } catch (err) {
      const msg = (err as Error).message;
      errors.push(`${a.name}: ${msg}`);
      await db.update(lnsApplications).set({ mqttCertError: msg }).where(eq(lnsApplications.id, a.id));
    }
  }
  if (errors.length) await db.update(lnsServers).set({ lastError: `certificates: ${errors[0]}${errors.length > 1 ? ` (+${errors.length - 1})` : ""}` }).where(eq(lnsServers.id, s.id));
  return { issued, failed: errors.length, errors };
}

// Status per application (never the key or the certificate itself).
export async function certificateStatus(serverId: string) {
  const rows = await db
    .select({
      id: lnsApplications.id,
      name: lnsApplications.name,
      externalId: lnsApplications.externalId,
      hasCert: lnsApplications.mqttCert,
      expiresAt: lnsApplications.mqttCertExpiresAt,
      certError: lnsApplications.mqttCertError,
      seenAt: lnsApplications.mqttSeenAt,
      connError: lnsApplications.mqttConnError,
    })
    .from(lnsApplications)
    .where(eq(lnsApplications.serverId, serverId));
  return rows.map(({ hasCert, ...r }) => ({ ...r, hasCert: !!hasCert })).sort((a, b) => a.name.localeCompare(b.name));
}

// Every 6 h on the job leader: issue missing certificates, renew the ones expiring within 30 days.
registerJob({
  name: "lns-certs",
  everyMs: 6 * 3600_000,
  run: async () => {
    // Every org's certificate-mode servers (job leader, no request): owner pool, then RLS-bound.
    const servers = await ownerDb.select().from(lnsServers).where(and(eq(lnsServers.provider, "chirpstackv4"), eq(lnsServers.mqttAuth, "certificates")));
    for (const s of servers) {
      await requestScope(async () => {
        await bindTenant(s.organizationId);
        const r = await ensureCertificates(s).catch((e: Error) => ({ issued: 0, failed: 1, errors: [e.message] }));
        if (r.issued || r.failed) console.log(`[lns] certificates ${s.name}: ${r.issued} issued, ${r.failed} failed`);
      });
    }
  },
});
