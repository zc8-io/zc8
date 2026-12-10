-- Hand-written (not drizzle-kit generated): renaming a table AND moving it to a new schema AND
-- renaming its columns all at once is exactly the kind of change drizzle-kit's interactive
-- rename-vs-drop/create resolver can't disambiguate non-interactively, so this migration (and
-- its accompanying meta/0001_snapshot.json) is authored directly. Verified afterward with
-- `drizzle-kit generate` reporting no further changes against the English src/db/cipa/schema.ts.
--
-- Safe to run against the live database: every statement below is a RENAME/SET SCHEMA (no data
-- loss), and the UPDATEs only touch the two enum-like text columns' stored values.
CREATE SCHEMA IF NOT EXISTS "safety";
--> statement-breakpoint

ALTER TABLE "ocorrencias" SET SCHEMA "safety";
--> statement-breakpoint
ALTER TABLE "safety"."ocorrencias" RENAME TO "incidents";
--> statement-breakpoint
ALTER TABLE "safety"."incidents" RENAME COLUMN "sistema" TO "system";
--> statement-breakpoint
ALTER TABLE "safety"."incidents" RENAME COLUMN "ano" TO "year";
--> statement-breakpoint
ALTER TABLE "safety"."incidents" RENAME COLUMN "mes" TO "month";
--> statement-breakpoint
ALTER TABLE "safety"."incidents" RENAME COLUMN "dia" TO "day";
--> statement-breakpoint
ALTER TABLE "safety"."incidents" RENAME COLUMN "gravidade" TO "severity";
--> statement-breakpoint
ALTER TABLE "safety"."incidents" RENAME COLUMN "tipo" TO "type";
--> statement-breakpoint
ALTER TABLE "safety"."incidents" RENAME COLUMN "categoria" TO "category";
--> statement-breakpoint
ALTER TABLE "safety"."incidents" RENAME COLUMN "descricao" TO "description";
--> statement-breakpoint
ALTER TABLE "safety"."incidents" RENAME COLUMN "observacoes" TO "notes";
--> statement-breakpoint
ALTER TABLE "safety"."incidents" RENAME COLUMN "criado_em" TO "created_at";
--> statement-breakpoint
ALTER SEQUENCE IF EXISTS "safety"."ocorrencias_id_seq" RENAME TO "incidents_id_seq";
--> statement-breakpoint

ALTER TABLE "categorias_publico" SET SCHEMA "safety";
--> statement-breakpoint
ALTER TABLE "safety"."categorias_publico" RENAME TO "public_categories";
--> statement-breakpoint
ALTER TABLE "safety"."public_categories" RENAME COLUMN "chave" TO "key";
--> statement-breakpoint
ALTER TABLE "safety"."public_categories" RENAME COLUMN "nome" TO "name";
--> statement-breakpoint
ALTER TABLE "safety"."public_categories" RENAME COLUMN "cor" TO "color";
--> statement-breakpoint
ALTER TABLE "safety"."public_categories" RENAME COLUMN "ordem" TO "sort_order";
--> statement-breakpoint
ALTER SEQUENCE IF EXISTS "safety"."categorias_publico_ordem_seq" RENAME TO "public_categories_sort_order_seq";
--> statement-breakpoint

ALTER TABLE "kpi_trabalho" SET SCHEMA "safety";
--> statement-breakpoint
ALTER TABLE "safety"."kpi_trabalho" RENAME TO "work_kpis";
--> statement-breakpoint
ALTER TABLE "safety"."work_kpis" RENAME COLUMN "ano" TO "year";
--> statement-breakpoint
ALTER TABLE "safety"."work_kpis" RENAME COLUMN "mes" TO "month";
--> statement-breakpoint
ALTER TABLE "safety"."work_kpis" RENAME COLUMN "horas_homem" TO "man_hours";
--> statement-breakpoint
ALTER TABLE "safety"."work_kpis" RENAME COLUMN "dias_perdidos" TO "lost_days";
--> statement-breakpoint
ALTER TABLE "safety"."work_kpis" RENAME CONSTRAINT "kpi_trabalho_pkey" TO "work_kpis_pkey";
--> statement-breakpoint

-- Enum-like stored values, Portuguese -> English (run after the column renames above).
UPDATE "safety"."incidents" SET "system" = 'work' WHERE "system" = 'trabalho';
--> statement-breakpoint
UPDATE "safety"."incidents" SET "system" = 'public' WHERE "system" = 'publico';
--> statement-breakpoint
UPDATE "safety"."incidents" SET "type" = 'accident' WHERE "type" = 'acidente';
--> statement-breakpoint
UPDATE "safety"."incidents" SET "type" = 'incident' WHERE "type" = 'incidente';
