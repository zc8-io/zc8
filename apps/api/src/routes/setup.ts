// First run without anything in the environment but the database (DECISIONS.md D61): while the
// install has no platform admin, the API prints a one-time setup code in its log; whoever can read
// the log opens {PUBLIC_URL}/setup, enters it and creates the first platform admin. The code is
// deleted as soon as that admin exists. ZC8_ADMIN_EMAIL / ZC8_ADMIN_PASSWORD (scripts/first-admin.ts)
// still work for unattended installs.
//   GET  /api/setup   { needed }
//   POST /api/setup   { code, name, email, password }
import { Elysia, t } from "elysia";
import { randomInt, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { ownerDb as db } from "../db/client";
import { user as userTable } from "../db/auth/schema";
import { auth } from "../lib/auth";
import { webUrl } from "../lib/public-url";
import { savePlatformSetting, setting } from "../settings/store";

async function needed(): Promise<boolean> {
  const [admin] = await db.select({ id: userTable.id }).from(userTable).where(eq(userTable.role, "admin")).limit(1);
  return !admin;
}

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
const newCode = () => Array.from({ length: 3 }, () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")).join("-");

export async function announceSetup() {
  try {
    if (!(await needed())) {
      if (setting("setup.code")) await savePlatformSetting("setup.code", null, null);
      return;
    }
    if (!process.env.SECRETS_KEY) {
      console.warn("[setup] no platform admin yet, and no SECRETS_KEY to keep a setup code: set ZC8_ADMIN_EMAIL / ZC8_ADMIN_PASSWORD and run scripts/migrate.ts");
      return;
    }
    let code = setting("setup.code");
    if (!code) {
      code = newCode();
      await savePlatformSetting("setup.code", code, null);
      code = setting("setup.code") ?? code; // another replica may have won the race
    }
    console.log(`[setup] no platform admin yet: open ${webUrl()}/setup and enter the setup code ${code}`);
  } catch (err) {
    console.error(`[setup] ${(err as Error).message}`);
  }
}

const same = (a: string, b: string) => {
  const x = Buffer.from(a.trim().toUpperCase());
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export const setupRoutes = new Elysia()
  .get("/api/setup", async () => ({ needed: await needed() }), { detail: { summary: "Whether the install still needs its first admin", tags: ["setup"] } })
  .post(
    "/api/setup",
    async ({ body, set }) => {
      const code = setting("setup.code");
      if (!(await needed()) || !code) {
        set.status = 409;
        return { error: "already set up" };
      }
      if (!same(body.code, code)) {
        set.status = 403;
        return { error: "wrong setup code" };
      }
      const email = body.email.trim().toLowerCase();
      const [existing] = await db.select({ id: userTable.id }).from(userTable).where(eq(userTable.email, email)).limit(1);
      const id = existing?.id ?? (await auth.api.signUpEmail({ body: { email, password: body.password, name: body.name.trim() } })).user.id;
      await db.update(userTable).set({ role: "admin", emailVerified: true }).where(eq(userTable.id, id));
      await savePlatformSetting("setup.code", null, id);
      console.log(`[setup] ${email} is the platform admin`);
      return { ok: true };
    },
    {
      body: t.Object({
        code: t.String({ minLength: 4, maxLength: 40 }),
        name: t.String({ minLength: 1, maxLength: 200 }),
        email: t.String({ format: "email", maxLength: 320 }),
        password: t.String({ minLength: 12, maxLength: 256 }),
      }),
      detail: { summary: "Create the first platform admin", tags: ["setup"] },
    },
  );
