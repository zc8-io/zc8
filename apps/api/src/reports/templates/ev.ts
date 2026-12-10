// xEV Charging statement (DECISIONS.md D60): the period's charging sessions -- totals, energy per day,
// per member and per charger, then every session. Selection: devices / groups narrow it to those
// chargers (their registry devices); nothing selected = every charger of the org.
import { and, asc, eq, gte, inArray, lt } from "drizzle-orm";
import { db, ownerDb } from "../../db/client";
import { user } from "../../db/auth/schema";
import { chargers, sessions } from "../../db/ev/schema";
import { daysBetween, localDayKey, offsetLabel } from "../period";
import { fmtDateTime, fmtMoney, fmtNum, fmtPeriod, strings } from "../i18n";
import { ReportDoc } from "../pdf-doc";
import { dayBarTicks } from "../axis";
import type { Sheet } from "../tabular";
import type { RenderInput } from "./types";

type Row = { id: string; charger: string; connectorId: number; who: string; startedAt: Date; stoppedAt: Date | null; kwh: number; price: number | null; cost: number | null; currency: string };

async function load(input: RenderInput): Promise<Row[]> {
  const devices = input.selection.devices ?? [];
  const rows = await db
    .select({ s: sessions, charger: chargers.name })
    .from(sessions)
    .innerJoin(chargers, eq(chargers.id, sessions.chargerId))
    .where(
      and(
        eq(sessions.organizationId, input.orgId),
        gte(sessions.startedAt, input.period.start),
        lt(sessions.startedAt, input.period.end),
        devices.length ? inArray(chargers.registryDeviceId, devices) : undefined,
      ),
    )
    .orderBy(asc(sessions.startedAt));
  const ids = [...new Set(rows.map((r) => r.s.userId).filter((x): x is string => !!x))];
  // Member names: Better Auth data, owner pool, only these ids.
  const names = new Map(ids.length ? (await ownerDb.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, ids))).map((u) => [u.id, u.name]) : []);
  const t = strings(input.locale);
  return rows.map(({ s, charger }) => {
    const price = s.pricePerKwh === null ? null : Number(s.pricePerKwh);
    const kwh = s.energyWh / 1000;
    return {
      id: s.id,
      charger,
      connectorId: s.connectorId,
      who: s.userId ? (names.get(s.userId) ?? "?") : t("evUnknownCard", { tag: s.idTag }),
      startedAt: s.startedAt,
      stoppedAt: s.stoppedAt,
      kwh,
      price,
      cost: s.cost !== null ? Number(s.cost) : price !== null ? kwh * price : null,
      currency: s.currency,
    };
  });
}

function totals(rows: Row[], key: (r: Row) => string) {
  const m = new Map<string, { n: number; kwh: number; cost: number }>();
  for (const r of rows) {
    const k = key(r);
    const cur = m.get(k) ?? { n: 0, kwh: 0, cost: 0 };
    m.set(k, { n: cur.n + 1, kwh: cur.kwh + r.kwh, cost: cur.cost + (r.cost ?? 0) });
  }
  return [...m.entries()].sort((a, b) => b[1].kwh - a[1].kwh);
}

export async function renderEv(input: RenderInput): Promise<Uint8Array> {
  const t = strings(input.locale);
  const L = input.locale;
  const doc = await ReportDoc.create(
    { org: input.orgName, title: input.params.title || t("evTitle"), subtitle: `${t("period")}: ${fmtPeriod(L, input.period.start, input.period.end)} · ${t("generated")}: ${fmtDateTime(L, Date.now())}` },
    { left: t("footer"), page: (n, total) => t("page", { n, total }) },
  );
  const rows = await load(input);
  const currency = rows.find((r) => r.currency)?.currency ?? input.params.currency ?? "BRL";
  const kwh = rows.reduce((a, r) => a + r.kwh, 0);
  const cost = rows.reduce((a, r) => a + (r.cost ?? 0), 0);
  doc.boxes([
    { label: t("evSessions"), value: String(rows.length) },
    { label: t("evEnergy"), value: `${fmtNum(L, kwh, 1)} kWh` },
    { label: t("evCost"), value: fmtMoney(L, cost, currency) },
    { label: t("evMembers"), value: String(new Set(rows.map((r) => r.who)).size) },
  ]);
  if (!rows.length) {
    doc.paragraph(t("evNone"), { size: 11 });
    return doc.finish();
  }
  const days = daysBetween(input.period.start, input.period.end);
  const perDay = new Map(days.map((d) => [d, 0]));
  for (const r of rows) {
    const k = localDayKey(r.startedAt.getTime());
    perDay.set(k, (perDay.get(k) ?? 0) + r.kwh);
  }
  doc.barChart({ title: t("evPerDay"), xTicks: dayBarTicks(days, L), values: days.map((d) => perDay.get(d) ?? 0), unit: "kWh", fmt: (n) => fmtNum(L, n, 1) });
  const summary = (title: string, list: [string, { n: number; kwh: number; cost: number }][]) => {
    doc.heading(title);
    doc.table(
      [{ title: title === t("evPerMember") ? t("evMember") : t("evCharger"), width: 3 }, { title: t("evSessions"), width: 1 }, { title: "kWh", width: 1.2 }, { title: t("evCost"), width: 1.4 }],
      list.map(([k, v]) => [k, String(v.n), fmtNum(L, v.kwh, 2), fmtMoney(L, v.cost, currency)]),
      { size: 8.5 },
    );
  };
  summary(t("evPerMember"), totals(rows, (r) => r.who));
  summary(t("evPerCharger"), totals(rows, (r) => r.charger));
  doc.heading(t("evAll"));
  doc.table(
    [
      { title: t("started"), width: 1.4 },
      { title: t("evStopped"), width: 1.4 },
      { title: t("evCharger"), width: 1.8 },
      { title: t("evMember"), width: 1.8 },
      { title: "kWh", width: 0.8 },
      { title: t("evPrice"), width: 0.9 },
      { title: t("evCost"), width: 0.9 },
    ],
    rows.map((r) => [fmtDateTime(L, r.startedAt), r.stoppedAt ? fmtDateTime(L, r.stoppedAt) : t("evCharging"), `${r.charger} · ${r.connectorId}`, r.who, fmtNum(L, r.kwh, 2), r.price === null ? "—" : fmtMoney(L, r.price, r.currency), r.cost === null ? "—" : fmtMoney(L, r.cost, r.currency)]),
    { size: 7.5 },
  );
  return doc.finish();
}

export async function evSheets(input: RenderInput): Promise<Sheet[]> {
  const t = strings(input.locale);
  const at = offsetLabel();
  const rows = await load(input);
  const sum = (key: (r: Row) => string, name: string, col: string): Sheet => ({
    name,
    columns: [{ title: col, width: 32 }, { title: t("evSessions"), kind: "number" }, { title: "kWh", kind: "number" }, { title: t("evCost"), kind: "number" }],
    rows: totals(rows, key).map(([k, v]) => [k, v.n, Math.round(v.kwh * 1000) / 1000, Math.round(v.cost * 100) / 100]),
  });
  return [
    {
      name: t("evAll"),
      columns: [
        { title: `${t("started")} (${at})`, kind: "datetime" },
        { title: `${t("evStopped")} (${at})`, kind: "datetime" },
        { title: t("evCharger"), width: 24 },
        { title: t("evConnector"), kind: "number" },
        { title: t("evMember"), width: 28 },
        { title: "kWh", kind: "number" },
        { title: t("evPrice"), kind: "number" },
        { title: t("evCost"), kind: "number" },
        { title: t("evCurrency"), width: 8 },
      ],
      rows: rows.map((r) => [r.startedAt.getTime(), r.stoppedAt?.getTime(), r.charger, r.connectorId, r.who, Math.round(r.kwh * 1000) / 1000, r.price, r.cost === null ? null : Math.round(r.cost * 100) / 100, r.currency]),
    },
    sum((r) => r.who, t("evPerMember"), t("evMember")),
    sum((r) => r.charger, t("evPerCharger"), t("evCharger")),
  ];
}
