// D86: public.sensor_types follows the decoders' vocabulary (packages/go-parse record.ST + record.Units),
// generated into sensor-vocabulary.json (`go run ./packages/go-parse/cmd/vocabulary`, kept current by that
// package's TestAPIVocabularyIsCurrent). Run on every migrate (scripts/migrate.ts): new codes are added, each
// code's unit / kind / value type / personal (D89) set from the vocabulary (it is the definition, not an admin setting), codes
// no decoder emits anymore marked in_decoders=false -- never deleted (history keeps referencing them).
import { notInArray, sql } from "drizzle-orm";
import { sensorTypes } from "../db/schema";
import vocabulary from "./sensor-vocabulary.json";

export type UnitInfo = { unit?: string; kind: string; value_type?: string; verified: boolean; note?: string; personal?: boolean };
export const VOCABULARY = vocabulary as Record<string, UnitInfo>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function syncVocabulary(db: any) {
  const codes = Object.keys(VOCABULARY);
  let changed = 0;
  for (const code of codes) {
    const v = VOCABULARY[code]!;
    const row = { unit: v.unit ?? null, kind: v.kind, value_type: v.value_type ?? null, unit_verified: v.verified, unit_note: v.note ?? null, personal: v.personal ?? false, in_decoders: true };
    const r = await db
      .insert(sensorTypes)
      .values({ code, ...row })
      .onConflictDoUpdate({
        target: sensorTypes.code,
        set: { ...row, updated_at: sql`now()` },
        // only touch rows that differ (keeps updated_at meaningful)
        setWhere: sql`(${sensorTypes.unit}, ${sensorTypes.kind}, ${sensorTypes.value_type}, ${sensorTypes.unit_verified}, ${sensorTypes.unit_note}, ${sensorTypes.personal}, ${sensorTypes.in_decoders})
          IS DISTINCT FROM (${row.unit}, ${row.kind}, ${row.value_type}, ${row.unit_verified}, ${row.unit_note}, ${row.personal}, true)`,
      })
      .returning({ code: sensorTypes.code });
    changed += r.length;
  }
  const retired = await db
    .update(sensorTypes)
    .set({ in_decoders: false, updated_at: sql`now()` })
    .where(sql`${notInArray(sensorTypes.code, codes)} and ${sensorTypes.in_decoders} = true`)
    .returning({ code: sensorTypes.code });
  return { codes: codes.length, changed, retired: retired.map((r: { code: string }) => r.code) };
}
