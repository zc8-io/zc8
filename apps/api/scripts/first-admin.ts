// First run of a fresh install (DECISIONS.md D48): the operator's platform admin, from
// ZC8_ADMIN_EMAIL / ZC8_ADMIN_PASSWORD, only while the install has NO platform admin yet -- after
// that it does nothing (change the password in the app; remove the variables). Run by
// scripts/migrate.ts; safe to run again.
import { eq } from "drizzle-orm";
import { ownerDb as db } from "../src/db/client";
import { user as userTable } from "../src/db/auth/schema";
import { auth } from "../src/lib/auth";

const email = process.env.ZC8_ADMIN_EMAIL?.trim().toLowerCase();
const password = process.env.ZC8_ADMIN_PASSWORD;
if (!email || !password) process.exit(0);
const [admin] = await db.select({ id: userTable.id }).from(userTable).where(eq(userTable.role, "admin")).limit(1);
if (admin) {
  console.log("[first-admin] a platform admin exists already: nothing to do");
  process.exit(0);
}
if (password.length < 12) throw new Error("ZC8_ADMIN_PASSWORD: at least 12 characters");
const [existing] = await db.select({ id: userTable.id }).from(userTable).where(eq(userTable.email, email)).limit(1);
const id = existing?.id ?? (await auth.api.signUpEmail({ body: { email, password, name: email.split("@")[0]! } })).user.id;
await db.update(userTable).set({ role: "admin", emailVerified: true }).where(eq(userTable.id, id));
console.log(`[first-admin] ${email} is the platform admin -- sign in and create the first organization in /admin`);
process.exit(0);
