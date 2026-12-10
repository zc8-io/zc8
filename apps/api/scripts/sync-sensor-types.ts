// Syncs public.sensor_types with the decoders' vocabulary (src/registry/vocabulary.ts). scripts/migrate.ts
// already does this on every run; this is the same step on its own.
//   bun run scripts/sync-sensor-types.ts
import { ownerDb } from "../src/db/client";
import { syncVocabulary } from "../src/registry/vocabulary";

const r = await syncVocabulary(ownerDb);
console.log(`sensor types: ${r.codes} in the vocabulary, ${r.changed} added/updated, ${r.retired.length} no longer emitted${r.retired.length ? `: ${r.retired.join(", ")}` : ""}`);
process.exit(0);
