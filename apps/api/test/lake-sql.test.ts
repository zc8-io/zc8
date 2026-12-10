// D90: the lake SQL endpoint's isolation rules, against DuckDB's own parser (src/lake/sql.ts checkTree).
import { describe, expect, test } from "bun:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { checkTree } from "../src/lake/sql";

const con = await (await DuckDBInstance.create(":memory:")).connect();
async function check(q: string) {
  const wrapped = `SELECT * FROM (${q}) AS q LIMIT 10001`;
  const r = await con.runAndReadAll("SELECT json_serialize_sql($q::VARCHAR) AS t", { q: wrapped });
  return checkTree(JSON.parse(String(r.getRows()[0]![0])));
}

describe("lake SQL isolation", () => {
  test("queries over the views pass", async () => {
    expect(await check("select sensor_type, avg(value_float) from readings where time > now() - interval 7 day group by 1")).toBeNull();
    expect(await check("select r.time, d.kind, st.unit from readings r join devices d on d.id = r.device_id join sensor_types st on st.code = r.sensor_type")).toBeNull();
    expect(await check("with daily as (select date_trunc('day', time) d, count(*) n from readings group by 1) select * from daily order by d")).toBeNull();
    expect(await check("select * from (select device_id from installations) x where device_id in (select id from devices)")).toBeNull();
  });
  test("other catalogs, schemas and tables are refused", async () => {
    expect(await check("select * from lake.zc8.readings")).toMatch(/without a catalog or schema/);
    expect(await check("select * from zc8.readings")).toMatch(/without a catalog or schema/);
    expect(await check("select * from main.readings")).toMatch(/without a catalog or schema/);
    expect(await check("select * from secrets")).toMatch(/unknown table/);
    expect(await check("select * from readings where device_id in (select device_id from lake.zc8.readings)")).toMatch(/catalog or schema/);
  });
  test("table functions and system functions are refused", async () => {
    expect(await check("select * from read_parquet('s3://lake/x.parquet')")).toMatch(/table functions/);
    expect(await check("select * from duckdb_secrets()")).toMatch(/table functions/);
    expect(await check("select * from glob('/etc/*')")).toMatch(/table functions/);
    expect(await check("select current_setting('s3_secret_access_key')")).toMatch(/isn't available/);
    expect(await check("select * from query('select 1')")).toMatch(/table functions/);
  });
  test("only one SELECT; tricks that break out of the wrapper don't parse", async () => {
    expect(await check("select 1; select 2")).not.toBeNull();
    expect(await check("drop table readings")).not.toBeNull();
    expect(await check("select 1) as q, lake.zc8.readings --")).not.toBeNull();
    expect(await check("select * from readings /*")).not.toBeNull();
  });
});
