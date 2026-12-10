// The demo org and users every seed script (and the seeded-database tests) use. Defaults are a neutral demo;
// an existing local database seeded under other names sets SEED_ORG / SEED_ADMIN_EMAIL / SEED_TECH_EMAIL in .env.
export const SEED_ORG = process.env.SEED_ORG || "demo";
export const SEED_ORG_NAME = process.env.SEED_ORG_NAME || "Demo University";
export const SEED_ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL || "admin@example.com";
export const SEED_TECH_EMAIL = process.env.SEED_TECH_EMAIL || "manutencao@example.com";
