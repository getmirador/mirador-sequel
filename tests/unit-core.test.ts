import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import host from "../host.ts";
import { computeTableRowDiffs } from "../sequel/diff-engine.ts";
import { discoverWorkspaceConnections } from "../sequel/discovery.ts";
import { parseMssqlExplain, parseMySqlExplain, parsePostgresExplain, parseSqliteExplain, parseTextExplain } from "../sequel/explain-parser.ts";
import { inferDialectFromTarget, redactUrl, scrubSecrets, toPublicConnection } from "../sequel/model.ts";
import { analyzeSql, parseMutationTarget, splitStatements } from "../sequel/sql-guard.ts";

describe("Sequel core helpers, SQL guard, and discovery", () => {
  test("infers dialects across all 8 supported DB engines", () => {
    expect(inferDialectFromTarget("postgres://u:p@localhost:5432/app")).toBe("postgres");
    expect(inferDialectFromTarget("postgresql://u:p@host/db")).toBe("postgres");
    expect(inferDialectFromTarget("cockroachdb://u:p@host:26257/db")).toBe("postgres");
    expect(inferDialectFromTarget("mysql://u:p@localhost:3306/app")).toBe("mysql");
    expect(inferDialectFromTarget("mysql2://u:p@localhost/app")).toBe("mysql");
    expect(inferDialectFromTarget("mariadb://u:p@localhost:3306/app")).toBe("mariadb");
    expect(inferDialectFromTarget("sqlite:///tmp/test.sqlite")).toBe("sqlite");
    expect(inferDialectFromTarget("/tmp/app.db")).toBe("sqlite");
    expect(inferDialectFromTarget("clickhouse://default:pw@localhost:8123/analytics")).toBe("clickhouse");
    expect(inferDialectFromTarget("duckdb:///tmp/metrics.duckdb")).toBe("duckdb");
    expect(inferDialectFromTarget("/tmp/warehouse.ddb")).toBe("duckdb");
    expect(inferDialectFromTarget("libsql://my-db-org.turso.io")).toBe("libsql");
    expect(inferDialectFromTarget("mssql://sa:Pass123!@localhost:1433/master")).toBe("mssql");
    expect(inferDialectFromTarget("sqlserver://sa:Pass123!@localhost:1433/master")).toBe("mssql");
  });

  test("redacts passwords and auth tokens from URLs, public connections, and errors", () => {
    expect(redactUrl("postgres://alice:superSecret99@db.local:5432/prod?token=tok123")).not.toContain("superSecret99");
    expect(redactUrl("postgres://alice:superSecret99@db.local:5432/prod?token=tok123")).not.toContain("tok123");

    const pub = toPublicConnection({
      id: "c1",
      name: "Prod PG",
      dialect: "postgres",
      source: "manual",
      url: "postgres://alice:myTopSecret@db.internal:5432/app",
      password: "myTopSecret",
    });
    expect(JSON.stringify(pub)).not.toContain("myTopSecret");
    expect(pub.redactedTarget).toContain("••••");

    const scrubbed = scrubSecrets("Auth failed for postgres://alice:myTopSecret@db.internal:5432/app (myTopSecret)", {
      id: "c1",
      name: "Prod PG",
      dialect: "postgres",
      source: "manual",
      password: "myTopSecret",
    });
    expect(scrubbed).not.toContain("myTopSecret");
  });

  test("enforces read-only SQL classification and handles comments, quotes, CTEs, and multi-statement smuggling", () => {
    expect(analyzeSql("SELECT * FROM users WHERE note = 'DELETE FROM users';").isReadOnly).toBe(true);
    expect(analyzeSql("/* drop table x */ -- update y\nWITH active AS (SELECT id FROM users) SELECT * FROM active").isReadOnly).toBe(true);
    expect(analyzeSql("SELECT $$UPDATE users SET role='admin'$$ AS literal").isReadOnly).toBe(true);
    expect(analyzeSql("PRAGMA table_info('users')").isReadOnly).toBe(true);

    expect(analyzeSql("PRAGMA foreign_keys = OFF").isReadOnly).toBe(false);
    expect(analyzeSql("WITH gone AS (DELETE FROM sessions RETURNING *) SELECT * FROM gone").isReadOnly).toBe(false);
    expect(analyzeSql("SELECT * INTO backup_users FROM users").isReadOnly).toBe(false);
    expect(analyzeSql("SELECT 1; DROP TABLE users").isReadOnly).toBe(false);
    expect(analyzeSql("EXPLAIN ANALYZE DELETE FROM logs").isReadOnly).toBe(false);
    expect(analyzeSql("ALTER TABLE users ADD COLUMN bio TEXT").isDdl).toBe(true);

    expect(splitStatements("SELECT 'a;b'; SELECT $$c;d$$; -- e;f\nSELECT 3")).toHaveLength(3);
    expect(parseMutationTarget('UPDATE "public"."orders" SET status = \'paid\' WHERE id = 5')).toEqual({
      kind: "UPDATE",
      schema: "public",
      table: "orders",
      whereClause: "id = 5",
    });
    expect(parseMutationTarget("DELETE FROM `items` WHERE sku = 'X'")).toEqual({
      kind: "DELETE",
      table: "items",
      whereClause: "sku = 'X'",
    });
  });

  test("auto-discovers SQLite (magic-verified), DuckDB, .env, and docker-compose databases", () => {
    const dir = mkdtempSync(join(tmpdir(), "sequel-discover-"));
    try {
      // Real SQLite file
      const realDb = new Database(join(dir, "app.sqlite"));
      realDb.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
      realDb.close();
      // Fake .db file (must be ignored by magic check!)
      writeFileSync(join(dir, "not-a-db.db"), "plain text file");
      // Local .duckdb file
      writeFileSync(join(dir, "analytics.duckdb"), "DUCK");
      // .env with Postgres + Turso + discrete MySQL
      writeFileSync(
        join(dir, ".env"),
        [
          'DATABASE_URL="postgres://dev:secretpw@localhost:5432/shop"',
          'TURSO_DATABASE_URL="libsql://shop-dev.turso.io"',
          'TURSO_AUTH_TOKEN="turso-secret-token"',
          "MYSQL_HOST=127.0.0.1",
          "MYSQL_PORT=3307",
          "MYSQL_DATABASE=legacy",
          "MYSQL_USER=root",
          "MYSQL_PASSWORD=mysqlpw",
        ].join("\n"),
      );
      // docker-compose.yml with MariaDB + ClickHouse + MSSQL
      writeFileSync(
        join(dir, "docker-compose.yml"),
        `services:
  db_maria:
    image: mariadb:11
    ports:
      - "3309:3306"
    environment:
      MARIADB_DATABASE: billing
      MARIADB_USER: app
      MARIADB_PASSWORD: mariapw
  ch:
    image: clickhouse/clickhouse-server:24
    ports:
      - "8124:8123"
    environment:
      CLICKHOUSE_DB: events
  sqlsrv:
    image: mcr.microsoft.com/mssql/server:2022-latest
    ports:
      - "1434:1433"
    environment:
      MSSQL_SA_PASSWORD: StrongPassword!1
`,
      );

      const discovered = discoverWorkspaceConnections(dir);
      const dialects = new Set(discovered.map((c) => c.dialect));
      expect(dialects.has("sqlite")).toBe(true);
      expect(dialects.has("duckdb")).toBe(true);
      expect(dialects.has("postgres")).toBe(true);
      expect(dialects.has("libsql")).toBe(true);
      expect(dialects.has("mysql")).toBe(true);
      expect(dialects.has("mariadb")).toBe(true);
      expect(dialects.has("clickhouse")).toBe(true);
      expect(dialects.has("mssql")).toBe(true);

      // Fake .db must NOT be discovered
      expect(discovered.some((c) => c.name === "not-a-db.db")).toBe(false);

      // LibSQL automatically picks up TURSO_AUTH_TOKEN
      const turso = discovered.find((c) => c.dialect === "libsql")!;
      expect(turso.authToken).toBe("turso-secret-token");

      // Compose port overrides parsed accurately
      expect(discovered.find((c) => c.dialect === "mariadb")?.port).toBe(3309);
      expect(discovered.find((c) => c.dialect === "clickhouse")?.port).toBe(8124);
      expect(discovered.find((c) => c.dialect === "mssql")?.port).toBe(1434);
      expect(discovered.find((c) => c.dialect === "mariadb")?.composeService).toBe("db_maria");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("computes PK-aware and PK-less before/after row diffs accurately", () => {
    const before = [
      { id: 1, name: "Alice", role: "user" },
      { id: 2, name: "Bob", role: "user" },
    ];
    const after = [
      { id: 1, name: "Alice", role: "admin" },
      { id: 3, name: "Cara", role: "editor" },
    ];
    const diff = computeTableRowDiffs("users", before, after, ["id"]);
    expect(diff.insertedCount).toBe(1);
    expect(diff.updatedCount).toBe(1);
    expect(diff.deletedCount).toBe(1);
    const upd = diff.diffs.find((d) => d.kind === "update")!;
    expect(upd.changedColumns).toEqual(["role"]);
    expect(upd.before?.role).toBe("user");
    expect(upd.after?.role).toBe("admin");
  });

  test("parses PostgreSQL, MySQL, SQLite, and text EXPLAIN plans with scan warnings", () => {
    const pg = parsePostgresExplain(
      [{ Plan: { "Node Type": "Seq Scan", "Relation Name": "orders", "Total Cost": 120.5, "Plan Rows": 1500 }, "Execution Time": 4.2 }],
      true,
    );
    expect(pg.totalCost).toBe(120.5);
    expect(pg.executionTimeMs).toBe(4.2);
    expect(pg.warnings.length).toBeGreaterThan(0);

    const my = parseMySqlExplain("mysql", [{ select_type: "SIMPLE", table: "orders", type: "ALL", rows: 900, Extra: "Using filesort" }], false);
    expect(my.warnings.length).toBeGreaterThan(0);

    const sq = parseSqliteExplain([{ id: 2, parent: 0, detail: "SCAN orders" }, { id: 3, parent: 0, detail: "USE TEMP B-TREE FOR ORDER BY" }]);
    expect(sq.warnings).toEqual(["Full table scan on orders"]);

    const ch = parseTextExplain("clickhouse", ["Expression (Projection)", "  ReadFromMergeTree (default.events)"]);
    expect(ch.root.length).toBe(1);
    expect(ch.root[0]!.children.length).toBe(1);
  });

  test("SQLite plans name each table once, by its real name, and keep temp B-trees as notes", () => {
    const plan = parseSqliteExplain(
      [
        { id: 4, parent: 0, detail: "SCAN o" },
        { id: 6, parent: 0, detail: "SEARCH c USING INTEGER PRIMARY KEY (rowid=?)" },
        { id: 27, parent: 0, detail: "USE TEMP B-TREE FOR ORDER BY" },
      ],
      `SELECT * FROM customers c JOIN orders AS "o" ON o.customer_id = c.id WHERE c.country = 'HU' ORDER BY c.full_name`,
    );
    const [scan, search, sort] = plan.root;
    expect(scan).toMatchObject({ operation: "SCAN", relation: "orders", alias: "o", warning: "Full table scan on orders" });
    expect(scan?.detail).toBeUndefined();
    expect(search).toMatchObject({ operation: "SEARCH", relation: "customers", alias: "c", detail: "USING INTEGER PRIMARY KEY (rowid=?)" });
    expect(search?.warning).toBeUndefined();
    expect(sort?.operation).toBe("USE TEMP B-TREE FOR ORDER BY");
    expect(sort?.warning).toBeUndefined();
    expect(sort?.note).toContain("index on the ORDER BY columns");
    expect(plan.warnings).toEqual(["Full table scan on orders"]);

    const joinedToUnaliased = parseSqliteExplain(
      [{ id: 3, parent: 0, detail: "SCAN o" }],
      "SELECT * FROM customers JOIN orders o ON o.customer_id = customers.id",
    );
    expect(joinedToUnaliased.root[0]).toMatchObject({ relation: "orders", alias: "o" });
  });

  test("SQLite covering indexes, legacy plan rows and constant rows aren't flagged as table scans", () => {
    const plan = parseSqliteExplain([
      { id: 1, parent: 0, detail: "SCAN customers USING COVERING INDEX sqlite_autoindex_customers_1" },
      { id: 2, parent: 0, detail: "SEARCH TABLE orders AS o USING INDEX idx_orders_customer (customer_id=?)" },
      { id: 3, parent: 0, detail: "SCAN CONSTANT ROW" },
      { id: 4, parent: 0, detail: "SCAN 3-ROW VALUES CLAUSE" },
      { id: 5, parent: 0, detail: "SEARCH orders USING AUTOMATIC COVERING INDEX (customer_id=?) LEFT-JOIN" },
    ]);
    const [covering, legacy, constant, values, automatic] = plan.root;
    expect(covering).toMatchObject({ relation: "customers", index: "sqlite_autoindex_customers_1", detail: "covering index" });
    expect(legacy).toMatchObject({ operation: "SEARCH", relation: "orders", alias: "o", index: "idx_orders_customer", detail: "(customer_id=?)" });
    expect(constant?.operation).toBe("SCAN CONSTANT ROW");
    expect(values?.operation).toBe("SCAN 3-ROW VALUES CLAUSE");
    expect(automatic?.note).toContain("temporary index");
    expect(plan.warnings).toEqual([]);
  });

  test("SQL Server SHOWPLAN_TEXT strips tree markers, nests under '|' branches, extracts OBJECT table/index/alias, and flags full scans", () => {
    const plan = parseMssqlExplain([
      "SELECT t.name, m.handle FROM teams t JOIN sales.members m ON m.team_id = t.id WHERE m.handle = 'alice'",
      "  |--Hash Match(Inner Join, HASH:([t].[id])=([m].[team_id]))",
      "       |--Clustered Index Scan(OBJECT:([master].[dbo].[teams].[PK__teams__3213E83F] AS [t]))",
      "       |--Filter(WHERE:([m].[handle]='alice'))",
      "       |    |--Clustered Index Scan(OBJECT:([master].[sales].[members].[PK__members__3213E83F] AS [m]), WHERE:([m].[team_id]=(1)))",
      "       |--Table Scan(OBJECT:([master].[dbo].[audit_logs]))",
    ]);

    expect(plan.dialect).toBe("mssql");
    expect(plan.rawText).toContain("SELECT t.name, m.handle");
    expect(plan.root).toHaveLength(1);

    const hashJoin = plan.root[0]!;
    expect(hashJoin.operation).toBe("Hash Match");
    expect(hashJoin.detail).toBe("Inner Join, HASH:([t].[id])=([m].[team_id])");
    expect(hashJoin.warning).toBeUndefined();
    expect(hashJoin.children).toHaveLength(3);

    const [teamsScan, filter, logsScan] = hashJoin.children;
    expect(teamsScan).toMatchObject({
      operation: "Clustered Index Scan",
      relation: "teams",
      alias: "t",
      index: "PK__teams__3213E83F",
      warning: "Full table scan on teams",
    });
    expect(teamsScan?.detail).toBeUndefined();

    expect(filter?.operation).toBe("Filter");
    expect(filter?.detail).toBe("WHERE:([m].[handle]='alice')");
    expect(filter?.children).toHaveLength(1);
    expect(filter?.children[0]).toMatchObject({
      operation: "Clustered Index Scan",
      relation: "sales.members",
      alias: "m",
      index: "PK__members__3213E83F",
      detail: "WHERE:([m].[team_id]=(1))",
      warning: "Full table scan on sales.members",
    });

    expect(logsScan).toMatchObject({
      operation: "Table Scan",
      relation: "audit_logs",
      warning: "Full table scan on audit_logs",
    });
    expect(logsScan?.index).toBeUndefined();
    expect(logsScan?.detail).toBeUndefined();
    expect(plan.warnings).toEqual([
      "Full table scan on teams",
      "Full table scan on sales.members",
      "Full table scan on audit_logs",
    ]);
  });

  test("SQL Server SHOWPLAN_TEXT does not flag seeks, non-clustered index scans, lookups, or constant scans, and handles escaped brackets", () => {
    const plan = parseMssqlExplain([
      "  |--Nested Loops(Inner Join, OUTER REFERENCES:([orders].[id]))",
      "       |--Clustered Index Seek(OBJECT:([shop].[dbo].[my.orders].[PK]]1] AS [my.orders]), SEEK:([shop].[dbo].[my.orders].[id]=(42)) ORDERED FORWARD)",
      "       |--Index Scan(OBJECT:([shop].[dbo].[items].[ix_items_order]), ORDERED FORWARD)",
      "       |--Key Lookup(OBJECT:([shop].[dbo].[items].[PK_items]), SEEK:([shop].[dbo].[items].[id]=[Expr1002]) LOOKUP ORDERED FORWARD)",
      "       |--Constant Scan",
    ]);

    const [seek, idxScan, lookup, constant] = plan.root[0]!.children;
    expect(seek).toMatchObject({
      operation: "Clustered Index Seek",
      relation: "my.orders",
      index: "PK]1",
      detail: "SEEK:([shop].[dbo].[my.orders].[id]=(42)) ORDERED FORWARD",
    });
    expect(seek?.alias).toBeUndefined();
    expect(idxScan).toMatchObject({ operation: "Index Scan", relation: "items", index: "ix_items_order", detail: "ORDERED FORWARD" });
    expect(lookup).toMatchObject({ operation: "Key Lookup", relation: "items", index: "PK_items" });
    expect(constant).toMatchObject({ operation: "Constant Scan" });
    expect(constant?.detail).toBeUndefined();
    expect(plan.warnings).toEqual([]);
  });

  test("exports valid Mirador CanvasHost shape with all 5 tools and 4 canvas items", () => {
    expect(host.items.query?.placement).toBe("page");
    expect(host.items.schema?.placement).toBe("page");
    expect(host.items.explain?.placement).toBe("page");
    expect(host.items.proposal?.placement).toBe("page");
    expect(typeof host.tools.db_connections?.run).toBe("function");
    expect(typeof host.tools.db_schema?.run).toBe("function");
    expect(typeof host.tools.db_query?.run).toBe("function");
    expect(typeof host.tools.db_explain?.run).toBe("function");
    expect(typeof host.tools.db_propose?.run).toBe("function");
    expect(typeof host.workspaceTab?.state).toBe("function");
    expect(typeof host.workspaceTab?.action).toBe("function");
  });
});
