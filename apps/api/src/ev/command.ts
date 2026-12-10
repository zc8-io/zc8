// One request to a charger through the CSMS (services/input/ocpp, D60): NATS request on
// ocpp.cmd.{device}, answered by the replica holding the charger's socket with the charger's reply.
import { natsAvailable, natsConnection } from "../lib/nats";

export type CommandAnswer = { ok: boolean; payload?: Record<string, unknown>; error?: string };

export async function chargerCommand(registryDeviceId: string, action: string, payload: Record<string, unknown>): Promise<CommandAnswer> {
  if (!natsAvailable()) return { ok: false, error: "NATS isn't configured on this server" };
  const nc = await natsConnection();
  try {
    const msg = await nc.request(`ocpp.cmd.${registryDeviceId.replaceAll("-", "").toLowerCase()}`, JSON.stringify({ action, payload }), { timeout: 35_000 });
    return JSON.parse(new TextDecoder().decode(msg.data)) as CommandAnswer;
  } catch (err) {
    const m = (err as Error).message;
    return { ok: false, error: /no responders|503/i.test(m) ? "the charger isn't connected" : m };
  }
}
