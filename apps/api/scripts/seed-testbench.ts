// D38 seed (apps/docs/src/content/docs/engineering/decisions.md): the Engine test bench app for the demo org's DMV and Racing Team
// teams. Idempotent.
//
// --demo (local development only, never production) builds a working example in DMV without the
// real bench PC:
//   - bench "Bancada 01" with a bench-PC device (catalog model beckhoff_twincat) and its channels
//   - an engine "Demo Motores D4-2.0"
//   - an output.influxdb3 service "Bancadas (demo local)" routed to that device, pointing at the
//     local InfluxDB (database testbench_demo) with a read token -- so the app reads the bench
//     through read routing, exactly as the real benches' own InfluxDB will be read
//   - 8 h of simulated 1 Hz data written there: a completed run (2 h) and a running one (1 h)
// The local InfluxDB token is taken from the local "input.influxdb3" service row (copied encrypted;
// decrypted only in this process to write).
//
//   bun scripts/seed-testbench.ts [--org demo] [--demo]
import { and, eq } from "drizzle-orm";
import { ownerDb as db } from "../src/db/client";
import { organization } from "../src/db/auth/schema";
import { orgApps, projects, teamApps } from "../src/db/projects/schema";
import { assets, deviceModelSensors, deviceModels, deviceVendors, devices, sensorTypes, sensors } from "../src/db/schema";
import { benchDevices, benches, engines, runs } from "../src/db/testbench/schema";
import { inputInfluxdb3Config, integrationProfileServices, integrationProfileSources, integrationProfiles, outputInfluxdb3Config, services } from "../src/db/transport/schema";
import { decryptSecret } from "../src/lib/secrets";
import { SEED_ORG } from "./seed-identity";

const arg = (k: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const orgSlug = arg("org") ?? SEED_ORG;
const demo = process.argv.includes("--demo");
const [org] = await db.select().from(organization).where(eq(organization.slug, orgSlug));
if (!org) throw new Error(`no org ${orgSlug}`);

await db.insert(orgApps).values({ organizationId: org.id, appSlug: "testbench" }).onConflictDoNothing();
const teamIds: Record<string, string> = {};
for (const [slug, label] of [
  ["dmv", "Bancada de motores"],
  ["racing", "Bancada de motores"],
] as const) {
  const [p] = await db.select().from(projects).where(and(eq(projects.organizationId, org.id), eq(projects.slug, slug)));
  if (!p) {
    console.warn(`no team ${slug} -- skipped`);
    continue;
  }
  teamIds[slug] = p.id;
  // D43: the team operates the benches it owns in the org's one Test benches app.
  await db.insert(teamApps).values({ teamId: p.id, appSlug: "testbench", label, role: "operator", scope: { kind: "owned" } }).onConflictDoNothing();
  console.log(`testbench on ${slug}`);
}

if (demo && teamIds.dmv) {
  const teamId = teamIds.dmv;
  const CH: [string, string, number][] = [
    ["engine_speed", "rpm", 0],
    ["torque", "N·m", 0],
    ["brake_power", "kW", 0],
    ["oil_temperature", "°C", 0],
    ["coolant_temperature", "°C", 0],
    ["exhaust_temperature", "°C", 0],
    ["fuel_flow", "kg/h", 0],
    ["intake_pressure", "kPa", 0],
  ];
  for (const [code, unit] of CH) await db.insert(sensorTypes).values({ code, unit, value_type: "float", in_decoders: false }).onConflictDoNothing();

  let [vendor] = await db.select().from(deviceVendors).where(eq(deviceVendors.code, "beckhoff"));
  if (!vendor) [vendor] = await db.insert(deviceVendors).values({ code: "beckhoff", name: "Beckhoff" }).returning();
  let [model] = await db.select().from(deviceModels).where(eq(deviceModels.code, "beckhoff_twincat"));
  if (!model) [model] = await db.insert(deviceModels).values({ vendor_id: vendor!.id, code: "beckhoff_twincat", name: "TwinCAT bench PC", device_type: "ip", description: "Test bench PC (TwinCAT) streaming through tools/bench-agent" }).returning();
  for (const [code] of CH) await db.insert(deviceModelSensors).values({ device_model_id: model!.id, sensor_type: code }).onConflictDoNothing();

  let [bench] = await db.select().from(benches).where(and(eq(benches.teamId, teamId), eq(benches.code, "B01")));
  if (!bench) {
    const [a] = await db.insert(assets).values({ organization_id: org.id, team_id: teamId, asset_name: "Bancada 01", asset_slug: `bancada-01-${Date.now().toString(36)}`, asset_type: "test_bench" }).returning();
    [bench] = await db.insert(benches).values({ organizationId: org.id, teamId, assetId: a!.id, name: "Bancada 01", code: "B01", description: "Dinamômetro de correntes parasitas (exemplo)" }).returning();
  }
  let [link] = await db.select().from(benchDevices).where(and(eq(benchDevices.benchId, bench!.id), eq(benchDevices.role, "bench")));
  let deviceId = link?.deviceId;
  if (!deviceId) {
    const [d] = await db.insert(devices).values({ organization_id: org.id, team_id: teamId, device_model: "beckhoff_twincat", device_type: "ip", serial_number: "B01-PC", asset_id: bench!.assetId }).returning();
    deviceId = d!.id;
    await db.insert(sensors).values(CH.map(([code]) => ({ organization_id: org.id, device_id: deviceId!, sensor_type: code })));
    [link] = await db.insert(benchDevices).values({ organizationId: org.id, benchId: bench!.id, deviceId, role: "bench", label: "PC da bancada" }).returning();
  }
  let [engine] = await db.select().from(engines).where(and(eq(engines.teamId, teamId), eq(engines.manufacturer, "Demo Motores")));
  if (!engine) {
    const [a] = await db.insert(assets).values({ organization_id: org.id, team_id: teamId, asset_name: "Demo Motores D4-2.0 #E-0001", asset_slug: `demo-motores-d4-${Date.now().toString(36)}`, asset_type: "engine" }).returning();
    [engine] = await db.insert(engines).values({ organizationId: org.id, teamId, assetId: a!.id, manufacturer: "Demo Motores", model: "D4-2.0", serial: "E-0001", description: "Motor de exemplo" }).returning();
  }

  // The benches' own (here: local) InfluxDB, routed to the bench PC by an integration profile.
  const [local] = await db.select({ token: inputInfluxdb3Config.token, host: inputInfluxdb3Config.host, port: inputInfluxdb3Config.port }).from(inputInfluxdb3Config).where(eq(inputInfluxdb3Config.host, "localhost"));
  if (!local?.token) throw new Error("no local input.influxdb3 service with a token to borrow (needed for --demo)");
  let [svc] = await db.select().from(services).where(and(eq(services.organization_id, org.id), eq(services.name, "Bancadas (demo local)")));
  if (!svc) {
    [svc] = await db.insert(services).values({ organization_id: org.id, team_id: teamId, name: "Bancadas (demo local)", description: "Exemplo: InfluxDB local das bancadas (seed-testbench --demo)", service_type: "output.influxdb3", is_active: true }).returning();
    await db.insert(outputInfluxdb3Config).values({ service_id: svc!.id, host: local.host, port: local.port, database: "testbench_demo", token: local.token, read_token: local.token });
    const [p] = await db.insert(integrationProfiles).values({ organization_id: org.id, name: "Bancadas (demo local)" }).returning();
    await db.insert(integrationProfileServices).values({ organization_id: org.id, profile_id: p!.id, service_id: svc!.id, role: "output" });
    await db.insert(integrationProfileSources).values({ organization_id: org.id, profile_id: p!.id, kind: "device", source_organization_id: org.id, device_id: deviceId });
  }

  // Runs: a finished 2 h full-load test, and an endurance test running for the last hour.
  const now = Date.now();
  const H = 3_600_000;
  const done = { start: now - 7 * H, end: now - 5 * H };
  const live = { start: now - 1 * H };
  if (!(await db.select().from(runs).where(eq(runs.benchId, bench!.id))).length) {
    await db.insert(runs).values({ organizationId: org.id, teamId, benchId: bench!.id, engineId: engine!.id, name: "Curva de plena carga", procedure: "full-load curve", status: "completed", startedAt: new Date(done.start), endedAt: new Date(done.end), source: "pc", benchParams: { correction: "SAE J1349", dynoInertia: 0.42, throttle: 100 }, ambient: { temperatureC: 24.1, pressureKpa: 92.4, humidityPct: 61 } });
    await db.insert(runs).values({ organizationId: org.id, teamId, benchId: bench!.id, engineId: engine!.id, name: "Durabilidade 600 h — etapa 1", procedure: "endurance", status: "running", startedAt: new Date(live.start), source: "pc", benchParams: { correction: "SAE J1349", cycle: "ciclo A (3000/4500 rpm)", targetHours: 600 }, ambient: { temperatureC: 25.3, pressureKpa: 92.2, humidityPct: 58 } });
  }

  // 8 h of 1 Hz demo data (idle between runs).
  const token = decryptSecret(local.token);
  const tok = deviceId.replaceAll("-", "");
  const orgTok = org.id.replaceAll("-", "");
  const lines: string[] = [];
  let oil = 30, cool = 30, exh = 60;
  for (let ts = now - 8 * H; ts <= now; ts += 1000) {
    const inDone = ts >= done.start && ts <= done.end;
    const inLive = ts >= live.start;
    let rpm = 850;
    if (inDone) rpm = 1000 + ((ts - done.start) / (done.end - done.start)) * 4500; // sweep 1000 -> 5500
    if (inLive) rpm = Math.floor((ts - live.start) / 600_000) % 2 ? 4500 : 3000; // 10-min cycle
    const load = inDone ? 1 : inLive ? 0.75 : 0.05;
    const torque = load * (180 * Math.exp(-(((rpm - 3200) / 2600) ** 2)) + 20) + (Math.random() - 0.5) * 3;
    const power = (torque * rpm * 2 * Math.PI) / 60 / 1000;
    oil += ((inDone || inLive ? 105 : 45) - oil) / 900;
    cool += ((inDone || inLive ? 88 : 40) - cool) / 600;
    exh += (200 + rpm * 0.12 * load + (inDone || inLive ? 300 : 0) - exh) / 60;
    const fuel = (power * 0.24 + 0.6) * (1 + (Math.random() - 0.5) * 0.02);
    const map = 30 + 70 * load + (Math.random() - 0.5);
    const vals: Record<string, number> = {
      engine_speed: rpm + (Math.random() - 0.5) * 8,
      torque,
      brake_power: power,
      oil_temperature: oil + (Math.random() - 0.5) * 0.2,
      coolant_temperature: cool + (Math.random() - 0.5) * 0.2,
      exhaust_temperature: exh + (Math.random() - 0.5) * 3,
      fuel_flow: fuel,
      intake_pressure: map,
    };
    const s = Math.floor(ts / 1000);
    for (const [k, v] of Object.entries(vals)) lines.push(`sensor_data,device_id=${tok},sensor_type=${k},device_model=beckhoff_twincat,org=${orgTok} value_float=${v.toFixed(3)} ${s}`);
  }
  for (let i = 0; i < lines.length; i += 50_000) {
    const res = await fetch(`http://${local.host}:${local.port}/api/v3/write_lp?db=testbench_demo&precision=second`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" }, body: lines.slice(i, i + 50_000).join("\n") });
    if (!res.ok) throw new Error(`write failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  }
  console.log(`demo: bench B01 (${bench!.id}), engine, 2 runs, ${lines.length} points in local testbench_demo`);
}
process.exit(0);
