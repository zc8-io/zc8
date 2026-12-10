-- Baseline snapshot of the live CIPA database (introspected via `drizzle-kit pull`),
-- Portuguese schema, before the English rename in 0001. Safe to run as-is against a brand new
-- database (creates the tables + seeds the 4 default categories, same as the old app's
-- CREATE TABLE IF NOT EXISTS startup code). Against the existing production database, this
-- migration must instead be marked as already-applied without running it — see
-- apps/api/README.md's "CIPA (Postgres)" section.
CREATE TABLE "ocorrencias" (
	"id" serial PRIMARY KEY NOT NULL,
	"sistema" text NOT NULL,
	"ano" integer NOT NULL,
	"mes" integer NOT NULL,
	"dia" integer NOT NULL,
	"gravidade" text NOT NULL,
	"tipo" text,
	"categoria" text,
	"descricao" text DEFAULT '' NOT NULL,
	"observacoes" text DEFAULT '' NOT NULL,
	"criado_em" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "categorias_publico" (
	"chave" text PRIMARY KEY NOT NULL,
	"nome" text NOT NULL,
	"cor" text NOT NULL,
	"ordem" serial NOT NULL
);
--> statement-breakpoint
CREATE TABLE "kpi_trabalho" (
	"ano" integer NOT NULL,
	"mes" integer NOT NULL,
	"horas_homem" integer DEFAULT 0 NOT NULL,
	"dias_perdidos" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "kpi_trabalho_pkey" PRIMARY KEY("mes","ano")
);
--> statement-breakpoint
INSERT INTO "categorias_publico" ("chave", "nome", "cor") VALUES
	('ceaf', 'CEAF', '#1565c0'),
	('campus', 'Campus', '#00897b'),
	('visitas', 'Visitas', '#6a1b9a'),
	('outros', 'Outros', '#546e7a')
ON CONFLICT ("chave") DO NOTHING;