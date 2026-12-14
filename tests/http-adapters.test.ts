import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ClickHouseAdapter } from "../sequel/drivers/clickhouse.ts";
import { LibSqlAdapter } from "../sequel/drivers/libsql.ts";
import type { ConnectionSecret } from "../sequel/model.ts";

describe("Sequel HTTP database adapters (ClickHouse & LibSQL/Turso)", () => {
  let chServer: ReturnType<typeof Bun.serve>;
  let libsqlServer: ReturnType<typeof Bun.serve>;
  let seenChReadonly = "";
  let seenLibsqlAuth = "";
  const libsqlApplied: string[] = [];

  beforeAll(() => {
    chServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        seenChReadonly = u.searchParams.get("readonly") ?? "";
        const sql = (await req.text()).trim();
        if (sql.startsWith("EXPLAIN PLAN")) {
          return new Response("Expression (Projection)\n  ReadFromMergeTree (analytics.events)\n");
        }
        if (sql.includes("version()")) {
          return Response.json({ meta: [{ name: "v", type: "String" }], data: [{ v: "24.8.1" }] });
        }
        if (sql.includes("system.tables")) {
          return Response.json({
            meta: [
              { name: "database", type: "String" },
              { name: "name", type: "String" },
              { name: "engine", type: "String" },
              { name: "total_rows", type: "UInt64" },
            ],
            data: [{ database: "analytics", name: "events", engine: "MergeTree", total_rows: 120000 }],
          });
        }
        if (sql.includes("system.columns")) {
          return Response.json({
            meta: [
              { name: "table", type: "String" },
              { name: "name", type: "String" },
              { name: "type", type: "String" },
              { name: "is_in_primary_key", type: "UInt8" },
              { name: "default_expression", type: "String" },
            ],
            data: [
              { table: "events", name: "event_id", type: "UUID", is_in_primary_key: 1, default_expression: "" },
              { table: "events", name: "kind", type: "String", is_in_primary_key: 0, default_expression: "" },
            ],
          });
        }
        return Response.json({
          meta: [{ name: "kind", type: "String" }, { name: "cnt", type: "UInt64" }],
          data: [{ kind: "click", cnt: 42 }],
        });
      },
    });

    libsqlServer = Bun.serve({
      port: 0,
      async fetch(req) {
        seenLibsqlAuth = req.headers.get("authorization") ?? "";
        const body = (await req.json()) as { requests: { type: string; stmt?: { sql: string } }[] };
        const results = body.requests.map((r) => {
          if (r.type !== "execute") return { type: "ok", response: { type: "close" } };
          const sql = r.stmt?.sql ?? "";
          if (/^INSERT|^UPDATE|^DELETE/i.test(sql)) libsqlApplied.push(sql);
          if (sql.includes("sqlite_version()")) {
            return {
              type: "ok",
              response: { type: "execute", result: { cols: [{ name: "v" }], rows: [[{ type: "text", value: "3.45.1" }]] } },
            };
          }
          if (sql.includes("sqlite_master")) {
            return {
              type: "ok",
              response: {
                type: "execute",
                result: { cols: [{ name: "name" }, { name: "type" }], rows: [[{ type: "text", value: "tasks" }, { type: "text", value: "table" }]] },
              },
            };
          }
          if (sql.includes("PRAGMA table_info")) {
            return {
              type: "ok",
              response: {
                type: "execute",
                result: {
                  cols: [{ name: "name" }, { name: "type" }, { name: "notnull" }, { name: "pk" }, { name: "dflt_value" }],
                  rows: [[{ type: "text", value: "id" }, { type: "text", value: "INTEGER" }, { type: "integer", value: "1" }, { type: "integer", value: "1" }, { type: "null" }]],
                },
              },
            };
          }
          if (sql.includes("PRAGMA")) {
            return { type: "ok", response: { type: "execute", result: { cols: [], rows: [] } } };
          }
          if (sql.startsWith("EXPLAIN QUERY PLAN")) {
            return {
              type: "ok",
              response: {
                type: "execute",
                result: {
                  cols: [{ name: "id" }, { name: "parent" }, { name: "detail" }],
                  rows: [[{ type: "integer", value: "2" }, { type: "integer", value: "0" }, { type: "text", value: "SCAN tasks" }]],
                },
              },
            };
          }
          return {
            type: "ok",
            response: {
              type: "execute",
              result: {
                cols: [{ name: "id" }, { name: "title" }],
                rows: [[{ type: "integer", value: "1" }, { type: "text", value: "Ship Sequel" }]],
                affected_row_count: 1,
              },
            },
          };
        });
        return Response.json({ results });
      },
    });
  });

  afterAll(() => {
    chServer.stop(true);
    libsqlServer.stop(true);
  });

  test("ClickHouse adapter introspects system.tables, enforces readonly=1, explains, and previews mutations safely", async () => {
    const adapter = new ClickHouseAdapter();
    const conn: ConnectionSecret = {
      id: "ch-1",
      name: "Local CH",
      dialect: "clickhouse",
      source: "manual",
      url: `clickhouse://default@127.0.0.1:${chServer.port}/analytics`,
    };

    const ping = await adapter.testConnection(conn);
    expect(ping.ok).toBe(true);
    expect(ping.version).toContain("24.8.1");
    expect(seenChReadonly).toBe("1");

    const schema = await adapter.introspectSchema(conn);
    expect(schema.tables[0]?.name).toBe("events");
    expect(schema.tables[0]?.columns[0]?.primaryKey).toBe(true);

    const qr = await adapter.runReadOnlyQuery(conn, "SELECT kind, count() AS cnt FROM events GROUP BY kind");
    expect(qr.rows[0]?.kind).toBe("click");

    const plan = await adapter.explainQuery(conn, "SELECT * FROM events");
    expect(plan.root.length).toBeGreaterThan(0);

    const dry = await adapter.dryRunMutation(conn, "ALTER TABLE events ADD COLUMN host String");
    expect(dry.dryRunMode).toBe("preview-only");
    expect(dry.affectedTables).toContain("events");
  });

  test("LibSQL / Turso adapter speaks Hrana v2 with Bearer token, introspects schema, queries, explains, and applies", async () => {
    const adapter = new LibSqlAdapter();
    const conn: ConnectionSecret = {
      id: "turso-1",
      name: "Turso Mock",
      dialect: "libsql",
      source: "manual",
      url: `http://127.0.0.1:${libsqlServer.port}`,
      authToken: "secret-turso-jwt",
    };

    const ping = await adapter.testConnection(conn);
    expect(ping.version).toContain("3.45.1");
    expect(seenLibsqlAuth).toBe("Bearer secret-turso-jwt");

    const schema = await adapter.introspectSchema(conn);
    expect(schema.tables[0]?.name).toBe("tasks");
    expect(schema.tables[0]?.columns[0]?.primaryKey).toBe(true);

    const qr = await adapter.runReadOnlyQuery(conn, "SELECT id, title FROM tasks");
    expect(qr.rows[0]?.title).toBe("Ship Sequel");

    const plan = await adapter.explainQuery(conn, "SELECT * FROM tasks");
    expect(plan.warnings.length).toBe(1);

    const applied = await adapter.applyMutation(conn, "INSERT INTO tasks (id, title) VALUES (2, 'Done')");
    expect(applied.affectedRows).toBe(1);
    expect(libsqlApplied[0]).toContain("INSERT INTO tasks");
  });
});
