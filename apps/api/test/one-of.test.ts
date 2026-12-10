// oneOf (src/lib/one-of.ts): an absent optional enum stays absent (Elysia's t.UnionEnum injected
// its first value -- a PATCH without `status` confirmed a booking), and a missing required one is a
// 422, not a silent default. Also: nobody uses t.UnionEnum directly.
import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { Elysia, t } from "elysia";
import { oneOf } from "../src/lib/one-of";

const app = new Elysia()
  .post("/opt", ({ body }) => body, { body: t.Object({ name: t.Optional(t.String()), status: t.Optional(oneOf(["confirmed", "rejected"])) }) })
  .post("/req", ({ body }) => body, { body: t.Object({ kind: oneOf(["a", "b"]) }) });
const post = (path: string, body: unknown) => app.handle(new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

describe("oneOf", () => {
  test("an absent optional enum stays absent; a present one is validated", async () => {
    expect(await (await post("/opt", { name: "x" })).json()).toEqual({ name: "x" });
    expect(await (await post("/opt", { status: "rejected" })).json()).toEqual({ status: "rejected" });
    expect((await post("/opt", { status: "maybe" })).status).toBe(422);
  });
  test("a missing required enum is rejected, not defaulted", async () => {
    expect((await post("/req", {})).status).toBe(422);
    expect(await (await post("/req", { kind: "b" })).json()).toEqual({ kind: "b" });
  });
  test("no route uses t.UnionEnum directly", async () => {
    const offenders: string[] = [];
    for await (const f of new Glob("src/**/*.ts").scan(".")) {
      if (f.endsWith("lib/one-of.ts")) continue;
      if ((await Bun.file(f).text()).includes("t.UnionEnum(")) offenders.push(f);
    }
    expect(offenders).toEqual([]);
  });
});
