import { type ReservedSQL, SQL, type TransactionSQL } from "bun";
import { computeTableRowDiffs } from "../diff-engine.ts";
import { parseMySqlExplain, parsePostgresExplain } from "../explain-parser.ts";
import {
  DIALECT_META,
  normalizeCellValue,
  type ColumnInfo,
  type ConnectionSecret,
  type ExplainPlan,
  type ForeignKeyInfo,
  type IndexInfo,
  type QueryColumn,
  type QueryResult,
  type RowDiffEntry,
  type SchemaInfo,
  type TableInfo,
} from "../model.ts";
import { analyzeSql, parseMutationTarget, splitStatements, SQL_LEXING, whyNotDryRun, type SqlAnalysis, type SqlGuardOptions } from "../sql-guard.ts";
import { previewOnly, type ApplyResult, type DbAdapter, type DryRunResult, type QueryOptions } from "./types.ts";

const DEFAULT_MAX_ROWS = 200;
const DEFAULT_TIMEOUT_MS = 15_000;
const SNAPSHOT_CAP = 5000;

class RollbackSentinel extends Error {
  constructor() {
    super("__SEQUEL_DRY_RUN_ROLLBACK__");
  }
}

type BunSqlDialect = "postgres" | "mysql" | "mariadb";

function normalizeBunSqlUrl(dialect: BunSqlDialect, rawUrl: string): string {
  if (dialect === "postgres") {
    return rawUrl.replace(/^cockroachdb:\/\//i, "postgres://");
  }
  if (dialect === "mysql") {
    return rawUrl.replace(/^mysql2:\/\//i, "mysql://");
  }
  return rawUrl;
}

const URL_TLS_MODE_KEYS = new Set(["sslmode", "ssl-mode", "ssl_mode", "ssl", "tls"]);

function namesTlsMode(url: URL): boolean {
  return [...url.searchParams.keys()].some((key) => URL_TLS_MODE_KEYS.has(key.toLowerCase()));
}

/**
 * A MySQL 8 server signs a user in for the first time since it started only over TLS, or by sending
 * its RSA key over plain TCP, which Bun refuses. So MySQL and MariaDB prefer TLS unless the
 * connection or its URL names a mode, since Bun's `tls` option overrides the URL's.
 */
export function tlsModeFor(dialect: BunSqlDialect, conn: ConnectionSecret): ConnectionSecret["tls"] {
  if (conn.tls || dialect === "postgres") return conn.tls;
  if (!conn.url) return "prefer";
  const url = URL.parse(conn.url);
  return url && !namesTlsMode(url) ? "prefer" : undefined;
}

function failedTlsHandshake(err: unknown): boolean {
  const { code, message } = (err ?? {}) as { code?: unknown; message?: unknown };
  return code === "EPROTO" || String(message).includes("SSL routines");
}

function createSqlClient(dialect: BunSqlDialect, conn: ConnectionSecret, tls: ConnectionSecret["tls"]): SQL {
  const common = {
    max: 4,
    idleTimeout: 30,
    connectionTimeout: 10,
    // A pooler such as PgBouncer can hand each transaction another server connection, which wouldn't know a named one.
    ...(dialect === "postgres" && { prepare: false }),
    ...(tls ? { tls } : {}),
  };

  if (conn.url) {
    const normalized = normalizeBunSqlUrl(dialect, conn.url);
    return new SQL({
      url: normalized,
      ...common,
    });
  }

  return new SQL({
    adapter: dialect === "postgres" ? "postgres" : dialect === "mariadb" ? "mariadb" : "mysql",
    hostname: conn.host || "127.0.0.1",
    port: conn.port ?? DIALECT_META[dialect].defaultPort,
    database: conn.database,
    username: conn.username,
    password: conn.password,
    ...common,
  });
}

function toRowArray(result: unknown): Record<string, unknown>[] {
  if (!Array.isArray(result)) return [];
  return result.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object" && !Array.isArray(r)));
}

function affectedCountOf(result: unknown): number {
  if (result && typeof result === "object") {
    const r = result as { count?: number; affectedRows?: number };
    if (typeof r.affectedRows === "number") return r.affectedRows;
    if (typeof r.count === "number") return r.count;
  }
  return Array.isArray(result) ? result.length : 0;
}

const NOT_FOR_PREPARED_STATEMENTS = 1295;
const NOT_SUPPORTED = 1235;

const errnoOf = (error: unknown) => (error as { errno?: unknown } | null)?.errno;

/** The server takes one statement in a prepared query, where unsafe() would run any after it, outside the read-only transaction too. */
async function runOneStatement(connection: ReservedSQL | TransactionSQL, text: string): Promise<unknown> {
  const asTemplate = Object.defineProperty([text], "raw", { value: [text] }) as unknown as TemplateStringsArray;
  try {
    return await connection(asTemplate);
  } catch (error) {
    // The server says so, as for SHOW WARNINGS, once it has read the whole text as one statement.
    if (errnoOf(error) === NOT_FOR_PREPARED_STATEMENTS) return connection.unsafe(text);
    throw error;
  }
}

/** Whether the name stands on its own somewhere in the SQL, whether quoted or not; a quote inside a name is written twice. */
function namesTable(sqlText: string, name: string): boolean {
  const text = sqlText.replace(/([`"])\1/g, "$1");
  const literalName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w$\u0080-\uFFFF])${literalName}(?![\\w$\u0080-\uFFFF])`, "i").test(text);
}

function assertOneRead(analysis: SqlAnalysis) {
  if (!analysis.isReadOnly) throw new Error(analysis.reason ?? "Only read-only queries are allowed in db_query. Use db_propose for mutations.");
  if (analysis.statements.length !== 1) throw new Error("db_query runs one read-only statement at a time.");
}

/** How a MySQL session ends its strings, which its sql_mode can change. */
function mysqlLexingFor(sqlMode: string): SqlGuardOptions {
  const modes = new Set(sqlMode.toUpperCase().split(","));
  const escapes = !modes.has("NO_BACKSLASH_ESCAPES");
  return { ...SQL_LEXING.mysql, backslashEscapes: escapes, doubleQuoteBackslashEscape: escapes && !modes.has("ANSI_QUOTES") };
}

/** Native Bun.SQL adapter supporting PostgreSQL (+ CockroachDB/Supabase/Neon), MySQL (+ TiDB/PlanetScale), and MariaDB. */
export class BunSqlAdapter implements DbAdapter {
  private readonly pools = new Map<string, Promise<SQL>>();

  constructor(readonly dialect: BunSqlDialect) {}

  private poolKey(conn: ConnectionSecret): string {
    return `${conn.id}:${conn.url ?? ""}:${conn.host ?? ""}:${conn.port ?? ""}:${conn.database ?? ""}:${conn.username ?? ""}`;
  }

  private clientFor(conn: ConnectionSecret): Promise<SQL> {
    const key = this.poolKey(conn);
    const open = this.pools.get(key);
    if (open) return open;
    const opening = this.openPool(conn);
    this.pools.set(key, opening);
    opening.catch(() => {
      if (this.pools.get(key) === opening) this.pools.delete(key);
    });
    return opening;
  }

  /**
   * Bun's "prefer" goes on over plain TCP when the server offers no TLS, but not when the TLS handshake
   * fails, say on a server whose TLS versions or ciphers Bun doesn't speak; Sequel reached those over
   * plain TCP before it preferred TLS.
   */
  private async openPool(conn: ConnectionSecret): Promise<SQL> {
    const tls = tlsModeFor(this.dialect, conn);
    const pool = createSqlClient(this.dialect, conn, tls);
    if (tls !== "prefer") return pool;
    try {
      await pool.unsafe("SELECT 1");
      return pool;
    } catch (err) {
      await pool.close().catch(() => {});
      if (!failedTlsHandshake(err)) throw err;
      return createSqlClient(this.dialect, conn, "disable");
    }
  }

  async release(conn: ConnectionSecret): Promise<void> {
    const key = this.poolKey(conn);
    const client = this.pools.get(key);
    this.pools.delete(key);
    await client?.then((sql) => sql.close()).catch(() => {});
  }

  async close(): Promise<void> {
    for (const client of this.pools.values()) {
      await client.then((sql) => sql.close()).catch(() => {});
    }
    this.pools.clear();
  }

  async testConnection(conn: ConnectionSecret): Promise<{ ok: boolean; version?: string; latencyMs: number }> {
    const start = performance.now();
    const sql = await this.clientFor(conn);
    const query = this.dialect === "postgres" ? "SELECT version() AS v" : "SELECT VERSION() AS v";
    const rows = toRowArray(await sql.unsafe(query));
    const version = rows[0]?.v ? String(rows[0].v).split("\n")[0]?.slice(0, 90) : DIALECT_META[this.dialect].label;
    return { ok: true, version, latencyMs: Math.round(performance.now() - start) };
  }

  async introspectSchema(conn: ConnectionSecret): Promise<SchemaInfo> {
    const sql = await this.clientFor(conn);
    if (this.dialect === "postgres") {
      return this.introspectPostgres(sql, conn.database);
    }
    return this.introspectMySql(sql, conn.database);
  }

  private async introspectPostgres(sql: SQL, fallbackDb?: string): Promise<SchemaInfo> {
    const [dbRows, tableRows, colRows, pkRows, fkRows, idxRows] = await Promise.all([
      sql.unsafe("SELECT current_database() AS db").then(toRowArray),
      sql
        .unsafe(
          `SELECT
             n.nspname AS schema_name,
             c.relname AS table_name,
             CASE WHEN c.relkind IN ('v', 'm') THEN 'view' ELSE 'table' END AS kind,
             CASE WHEN c.reltuples >= 0 THEN c.reltuples::bigint ELSE NULL END AS row_estimate
           FROM pg_catalog.pg_class c
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind IN ('r', 'p', 'v', 'm')
             AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
             AND n.nspname NOT LIKE 'pg_temp_%'
           ORDER BY n.nspname, c.relname`,
        )
        .then(toRowArray),
      sql
        .unsafe(
          `SELECT table_schema, table_name, column_name, data_type, udt_name, is_nullable, column_default
           FROM information_schema.columns
           WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
           ORDER BY table_schema, table_name, ordinal_position`,
        )
        .then(toRowArray),
      sql
        .unsafe(
          `SELECT tc.table_schema, tc.table_name, kcu.column_name
           FROM information_schema.table_constraints tc
           JOIN information_schema.key_column_usage kcu
             ON tc.constraint_name = kcu.constraint_name
            AND tc.table_schema = kcu.table_schema
           WHERE tc.constraint_type = 'PRIMARY KEY'
             AND tc.table_schema NOT IN ('pg_catalog', 'information_schema')`,
        )
        .then(toRowArray),
      sql
        .unsafe(
          `SELECT
             n.nspname AS table_schema,
             cl.relname AS table_name,
             a.attname AS column_name,
             fn.nspname AS ref_schema,
             fcl.relname AS ref_table,
             fa.attname AS ref_column,
             con.conname AS constraint_name
           FROM pg_catalog.pg_constraint con
           JOIN pg_catalog.pg_class cl ON cl.oid = con.conrelid
           JOIN pg_catalog.pg_namespace n ON n.oid = cl.relnamespace
           JOIN pg_catalog.pg_class fcl ON fcl.oid = con.confrelid
           JOIN pg_catalog.pg_namespace fn ON fn.oid = fcl.relnamespace
           JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS u(col_att, ref_att, ord) ON true
           JOIN pg_catalog.pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = u.col_att
           JOIN pg_catalog.pg_attribute fa ON fa.attrelid = con.confrelid AND fa.attnum = u.ref_att
           WHERE con.contype = 'f'
             AND n.nspname NOT IN ('pg_catalog', 'information_schema')`,
        )
        .then(toRowArray),
      sql
        .unsafe(
          `SELECT
             n.nspname AS table_schema,
             t.relname AS table_name,
             i.relname AS index_name,
             ix.indisunique AS is_unique,
             array_to_string(array_agg(a.attname ORDER BY u.ord), ',') AS cols
           FROM pg_catalog.pg_index ix
           JOIN pg_catalog.pg_class t ON t.oid = ix.indrelid
           JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid
           JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
           JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS u(attnum, ord) ON true
           JOIN pg_catalog.pg_attribute a ON a.attrelid = t.oid AND a.attnum = u.attnum
           WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
           GROUP BY n.nspname, t.relname, i.relname, ix.indisunique`,
        )
        .then(toRowArray)
        .catch(() => []),
    ]);

    const pkSet = new Set(pkRows.map((r) => `${r.table_schema}.${r.table_name}.${r.column_name}`));
    const colsByTable = new Map<string, ColumnInfo[]>();
    for (const c of colRows) {
      const key = `${c.table_schema}.${c.table_name}`;
      const list = colsByTable.get(key) ?? [];
      const colName = String(c.column_name);
      const typeLabel = c.data_type === "USER-DEFINED" ? String(c.udt_name ?? "custom") : String(c.data_type ?? "text");
      list.push({
        name: colName,
        type: typeLabel,
        nullable: String(c.is_nullable).toUpperCase() === "YES",
        primaryKey: pkSet.has(`${key}.${colName}`),
        defaultValue: c.column_default !== null && c.column_default !== undefined ? String(c.column_default) : null,
      });
      colsByTable.set(key, list);
    }

    const fksByTable = new Map<string, ForeignKeyInfo[]>();
    for (const fk of fkRows) {
      const key = `${fk.table_schema}.${fk.table_name}`;
      const list = fksByTable.get(key) ?? [];
      list.push({
        column: String(fk.column_name),
        refSchema: String(fk.ref_schema),
        refTable: String(fk.ref_table),
        refColumn: String(fk.ref_column),
        name: fk.constraint_name ? String(fk.constraint_name) : undefined,
      });
      fksByTable.set(key, list);
    }

    const idxByTable = new Map<string, IndexInfo[]>();
    for (const idx of idxRows) {
      const key = `${idx.table_schema}.${idx.table_name}`;
      const list = idxByTable.get(key) ?? [];
      list.push({
        name: String(idx.index_name),
        columns: String(idx.cols ?? "")
          .split(",")
          .filter(Boolean),
        unique: Boolean(idx.is_unique),
      });
      idxByTable.set(key, list);
    }

    const tables: TableInfo[] = tableRows.map((t) => {
      const schema = String(t.schema_name);
      const name = String(t.table_name);
      const key = `${schema}.${name}`;
      const est = t.row_estimate !== null && t.row_estimate !== undefined ? Number(t.row_estimate) : null;
      return {
        schema,
        name,
        kind: t.kind === "view" ? "view" : "table",
        rowEstimate: Number.isFinite(est) ? est : null,
        columns: colsByTable.get(key) ?? [],
        foreignKeys: fksByTable.get(key) ?? [],
        indexes: idxByTable.get(key) ?? [],
      };
    });

    return {
      dialect: "postgres",
      database: dbRows[0]?.db ? String(dbRows[0].db) : fallbackDb,
      tables,
      fetchedAt: Date.now(),
    };
  }

  private async introspectMySql(sql: SQL, fallbackDb?: string): Promise<SchemaInfo> {
    const dbRows = toRowArray(await sql.unsafe("SELECT DATABASE() AS db"));
    const dbName = dbRows[0]?.db ? String(dbRows[0].db) : fallbackDb;
    const schemaFilter = dbName ? `table_schema = '${dbName.replace(/'/g, "''")}'` : `table_schema NOT IN ('information_schema','mysql','performance_schema','sys')`;

    const [tableRows, colRows, fkRows, idxRows] = await Promise.all([
      sql
        .unsafe(
          `SELECT table_schema, table_name, table_type, table_rows
           FROM information_schema.tables
           WHERE ${schemaFilter}
           ORDER BY table_schema, table_name`,
        )
        .then(toRowArray),
      sql
        .unsafe(
          `SELECT table_schema, table_name, column_name, column_type, is_nullable, column_key, column_default
           FROM information_schema.columns
           WHERE ${schemaFilter}
           ORDER BY table_schema, table_name, ordinal_position`,
        )
        .then(toRowArray),
      sql
        .unsafe(
          `SELECT table_schema, table_name, column_name, referenced_table_schema, referenced_table_name, referenced_column_name, constraint_name
           FROM information_schema.key_column_usage
           WHERE ${schemaFilter} AND referenced_table_name IS NOT NULL`,
        )
        .then(toRowArray),
      sql
        .unsafe(
          `SELECT table_schema, table_name, index_name, non_unique, column_name, seq_in_index
           FROM information_schema.statistics
           WHERE ${schemaFilter}
           ORDER BY table_schema, table_name, index_name, seq_in_index`,
        )
        .then(toRowArray)
        .catch(() => []),
    ]);

    const getField = (row: Record<string, unknown>, lower: string) => row[lower] ?? row[lower.toUpperCase()];

    const colsByTable = new Map<string, ColumnInfo[]>();
    for (const c of colRows) {
      const key = `${getField(c, "table_schema")}.${getField(c, "table_name")}`;
      const list = colsByTable.get(key) ?? [];
      list.push({
        name: String(getField(c, "column_name")),
        type: String(getField(c, "column_type") ?? "varchar"),
        nullable: String(getField(c, "is_nullable")).toUpperCase() === "YES",
        primaryKey: String(getField(c, "column_key") ?? "").toUpperCase() === "PRI",
        defaultValue: getField(c, "column_default") !== null && getField(c, "column_default") !== undefined ? String(getField(c, "column_default")) : null,
      });
      colsByTable.set(key, list);
    }

    const fksByTable = new Map<string, ForeignKeyInfo[]>();
    for (const fk of fkRows) {
      const key = `${getField(fk, "table_schema")}.${getField(fk, "table_name")}`;
      const list = fksByTable.get(key) ?? [];
      list.push({
        column: String(getField(fk, "column_name")),
        refSchema: getField(fk, "referenced_table_schema") ? String(getField(fk, "referenced_table_schema")) : undefined,
        refTable: String(getField(fk, "referenced_table_name")),
        refColumn: String(getField(fk, "referenced_column_name")),
        name: getField(fk, "constraint_name") ? String(getField(fk, "constraint_name")) : undefined,
      });
      fksByTable.set(key, list);
    }

    const idxMap = new Map<string, Map<string, { unique: boolean; cols: string[] }>>();
    for (const row of idxRows) {
      const key = `${getField(row, "table_schema")}.${getField(row, "table_name")}`;
      const idxName = String(getField(row, "index_name"));
      const tblIdx = idxMap.get(key) ?? new Map<string, { unique: boolean; cols: string[] }>();
      const cur = tblIdx.get(idxName) ?? { unique: Number(getField(row, "non_unique")) === 0, cols: [] };
      cur.cols.push(String(getField(row, "column_name")));
      tblIdx.set(idxName, cur);
      idxMap.set(key, tblIdx);
    }

    const tables: TableInfo[] = tableRows.map((t) => {
      const schema = String(getField(t, "table_schema"));
      const name = String(getField(t, "table_name"));
      const key = `${schema}.${name}`;
      const rawEst = getField(t, "table_rows");
      const est = rawEst !== null && rawEst !== undefined ? Number(rawEst) : null;
      const idxEntries = idxMap.get(key);
      const indexes: IndexInfo[] = idxEntries
        ? Array.from(idxEntries.entries()).map(([iname, info]) => ({ name: iname, columns: info.cols, unique: info.unique }))
        : [];
      return {
        schema,
        name,
        kind: String(getField(t, "table_type") ?? "").toUpperCase().includes("VIEW") ? "view" : "table",
        rowEstimate: Number.isFinite(est) ? est : null,
        columns: colsByTable.get(key) ?? [],
        foreignKeys: fksByTable.get(key) ?? [],
        indexes,
      };
    });

    return {
      dialect: this.dialect,
      database: dbName,
      tables,
      fetchedAt: Date.now(),
    };
  }

  async runReadOnlyQuery(conn: ConnectionSecret, sqlText: string, options: QueryOptions = {}): Promise<QueryResult> {
    const analysis = analyzeSql(sqlText, SQL_LEXING[this.dialect]);
    assertOneRead(analysis);

    const maxRows = Math.min(1000, Math.max(1, options.maxRows ?? DEFAULT_MAX_ROWS));
    const timeoutMs = Math.min(60_000, Math.max(1000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    const sql = await this.clientFor(conn);
    const start = performance.now();

    let rawRows: Record<string, unknown>[];
    if (this.dialect === "postgres") {
      rawRows = await this.readOnPostgres(sql, analysis.statements[0]!, timeoutMs);
    } else {
      rawRows = await this.readOnMySql(sql, analysis.statements[0]!, (run) => run(analysis.statements[0]!));
    }

    const truncated = rawRows.length > maxRows;
    const sliced = truncated ? rawRows.slice(0, maxRows) : rawRows;
    const colNames = sliced[0] ? Object.keys(sliced[0]) : [];
    const columns: QueryColumn[] = colNames.map((name) => ({ name }));
    const rows = sliced.map((r) => {
      const out: Record<string, unknown> = {};
      for (const key of colNames) out[key] = normalizeCellValue(r[key]);
      return out;
    });

    return {
      columns,
      rows,
      rowCount: rows.length,
      truncated,
      durationMs: Math.round(performance.now() - start),
      ...(truncated ? { notice: `Showing first ${maxRows} of ${rawRows.length} rows.` } : {}),
    };
  }

  private readOnPostgres(sql: SQL, statement: string, timeoutMs: number): Promise<Record<string, unknown>[]> {
    return sql.begin(async (tx) => {
      await tx.unsafe(`SET TRANSACTION READ ONLY`);
      // The guard reads strings by this rule, which a server can have turned off.
      await tx.unsafe(`SET LOCAL standard_conforming_strings = on`);
      await tx.unsafe(`SET LOCAL statement_timeout = '${timeoutMs}ms'`);
      return toRowArray(await runOneStatement(tx, statement));
    });
  }

  /** Where this session of the server ends its strings, which on MySQL its sql_mode decides. */
  private async lexingOf(session: SQL | TransactionSQL): Promise<SqlGuardOptions> {
    if (this.dialect === "postgres") return SQL_LEXING.postgres;
    const [mode] = toRowArray(await session.unsafe("SELECT @@SESSION.sql_mode AS sql_mode"));
    return mysqlLexingFor(String(mode?.sql_mode ?? ""));
  }

  /** Runs what `read` asks for in a transaction that is rolled back, once `statement` is also a read by the session's own sql_mode. */
  private async readOnMySql(sql: SQL, statement: string, read: (run: (text: string) => Promise<unknown>) => Promise<unknown>): Promise<Record<string, unknown>[]> {
    const reserved = await sql.reserve();
    try {
      await this.beginReadOnMySql(reserved);
      assertOneRead(analyzeSql(statement, await this.lexingOf(reserved)));
      return toRowArray(await read((text) => runOneStatement(reserved, text)));
    } finally {
      await reserved.unsafe("ROLLBACK").catch(() => {});
      await reserved.release();
    }
  }

  /** TiDB has no read-only transaction and says it isn't supported; there the guard and the rollback have to do. */
  private async beginReadOnMySql(connection: ReservedSQL) {
    try {
      await connection.unsafe("START TRANSACTION READ ONLY");
    } catch (error) {
      if (errnoOf(error) !== NOT_SUPPORTED) {
        throw new Error(`The query didn't run: ${DIALECT_META[this.dialect].label} refused a read-only transaction.`, { cause: error });
      }
      await connection.unsafe("START TRANSACTION");
    }
  }

  async explainQuery(conn: ConnectionSecret, sqlText: string, options: { analyze?: boolean } = {}): Promise<ExplainPlan> {
    const analysis = analyzeSql(sqlText, SQL_LEXING[this.dialect]);
    if (!analysis.isReadOnly || analysis.statements.length !== 1) {
      throw new Error("EXPLAIN requires a single read-only query.");
    }
    const targetSql = analysis.statements[0]!.replace(/^EXPLAIN(?:\s*\([^)]*\))?\s+/i, "");
    const analyze = options.analyze === true;
    if (analyze) assertOneRead(analyzeSql(targetSql, SQL_LEXING[this.dialect]));
    const sql = await this.clientFor(conn);

    if (this.dialect === "postgres") {
      const rows = await this.readOnPostgres(sql, `EXPLAIN (${analyze ? "ANALYZE, " : ""}FORMAT JSON) ${targetSql}`, 15_000);
      const planJson = rows[0]?.["QUERY PLAN"] ?? rows[0]?.["query plan"] ?? rows;
      return parsePostgresExplain(planJson, analyze);
    }

    // MySQL / MariaDB
    const rows = await this.readOnMySql(sql, analysis.statements[0]!, (run) => run(`EXPLAIN FORMAT=JSON ${targetSql}`).catch(() => run(`EXPLAIN ${targetSql}`)));
    return parseMySqlExplain(this.dialect, rows, false);
  }

  async dryRunMutation(conn: ConnectionSecret, sqlText: string, options: { maxDiffRows?: number } = {}): Promise<DryRunResult> {
    const sql = await this.clientFor(conn);
    const schema = await this.introspectSchema(conn).catch(() => null);
    let result: DryRunResult | null = null;
    try {
      await sql.begin(async (tx) => {
        result = await this.tryInTransaction(tx, sqlText, schema, options.maxDiffRows ?? 100);
        // Always abort transaction so Bun issues ROLLBACK and leaves the live DB untouched!
        throw new RollbackSentinel();
      });
    } catch (err) {
      if (!(err instanceof RollbackSentinel)) throw err;
    }
    if (!result) throw new Error("Dry-run transaction completed without capturing diff.");
    return result;
  }

  private async tryInTransaction(tx: TransactionSQL, sqlText: string, schema: SchemaInfo | null, maxDiffRows: number): Promise<DryRunResult> {
    const lexing = await this.lexingOf(tx);
    const analysis = analyzeSql(sqlText, lexing);
    if (analysis.statements.length === 0) throw new Error("Proposal SQL is empty.");

    const parsedTargets = analysis.statements.map((stmt) => parseMutationTarget(stmt, lexing));
    const tableRefs = new Map<string, { schema?: string; table: string }>();
    for (const t of parsedTargets) {
      if (t.table) {
        const key = t.schema ? `${t.schema}.${t.table}` : t.table;
        tableRefs.set(key.toLowerCase(), { schema: t.schema, table: t.table });
      }
    }
    const affectedTables = Array.from(tableRefs.values()).map((r) => (r.schema ? `${r.schema}.${r.table}` : r.table));

    const whyNot = whyNotDryRun(sqlText, this.dialect, lexing);
    if (whyNot) return previewOnly(affectedTables, whyNot);

    const keptTable = this.dialect === "postgres" ? undefined : await this.namedTableWithoutRollback(tx, sqlText);
    if (keptTable) return previewOnly(affectedTables, `The storage engine of "${keptTable}" has no transactions, so a write there can't be rolled back.`);
    const q = DIALECT_META[this.dialect].quoteId;

    const findPkCols = (ref: { schema?: string; table: string }): string[] => {
      if (!schema) return [];
      const tbl = schema.tables.find(
        (t) =>
          t.name.toLowerCase() === ref.table.toLowerCase() &&
          (!ref.schema || !t.schema || t.schema.toLowerCase() === ref.schema.toLowerCase()),
      );
      return tbl ? tbl.columns.filter((c) => c.primaryKey).map((c) => c.name) : [];
    };

    const quoteRef = (ref: { schema?: string; table: string }) =>
      ref.schema ? `${q(ref.schema)}.${q(ref.table)}` : q(ref.table);

    if (this.dialect === "postgres") {
      await tx.unsafe(`SET LOCAL standard_conforming_strings = on`);
      await tx.unsafe(`SET LOCAL statement_timeout = '15000ms'`);
    }

    // A table may not exist yet, or no more; in a savepoint, asking for it doesn't end the PostgreSQL transaction.
    const rowsNowIn = (ref: { schema?: string; table: string }) =>
      tx
        .savepoint((savepoint) => savepoint.unsafe(`SELECT * FROM ${quoteRef(ref)} LIMIT ${SNAPSHOT_CAP}`))
        .then(toRowArray)
        .catch((): Record<string, unknown>[] => []);

    const beforeSnapshots = new Map<string, Record<string, unknown>[]>();
    for (const [key, ref] of tableRefs) beforeSnapshots.set(key, await rowsNowIn(ref));

    let totalAffected = 0;
    for (const stmt of analysis.statements) {
      totalAffected += affectedCountOf(await runOneStatement(tx, stmt));
    }

    let insertedCount = 0;
    let updatedCount = 0;
    let deletedCount = 0;
    let truncated = false;
    const rowDiffs: RowDiffEntry[] = [];
    const caveats: string[] = [
      `Dry-run executed inside a ${DIALECT_META[this.dialect].label} transaction and rolled back cleanly — no changes were committed.`,
    ];
    if (this.dialect === "postgres" && analysis.isDdl) {
      caveats.push("DDL executed inside a PostgreSQL transaction and was rolled back; sequences/locks still apply on real execution.");
    }

    for (const [key, ref] of tableRefs) {
      const display = ref.schema ? `${ref.schema}.${ref.table}` : ref.table;
      const beforeRows = beforeSnapshots.get(key) ?? [];
      const afterRows = await rowsNowIn(ref);
      if (beforeRows.length >= SNAPSHOT_CAP || afterRows.length >= SNAPSHOT_CAP) {
        caveats.push(`Table "${display}" exceeds ${SNAPSHOT_CAP} rows; diff preview is capped at the first ${SNAPSHOT_CAP} rows.`);
      }
      const pkCols = findPkCols(ref);
      const diff = computeTableRowDiffs(display, beforeRows, afterRows, pkCols, Math.max(1, maxDiffRows - rowDiffs.length));
      insertedCount += diff.insertedCount;
      updatedCount += diff.updatedCount;
      deletedCount += diff.deletedCount;
      rowDiffs.push(...diff.diffs);
      if (diff.truncated || rowDiffs.length >= maxDiffRows) truncated = true;
    }

    return {
      dryRunMode: "transaction-rollback",
      caveats,
      affectedTables,
      insertedCount,
      updatedCount,
      deletedCount,
      affectedRows: Math.max(totalAffected, insertedCount + updatedCount + deletedCount),
      rowDiffs,
      truncated,
    };
  }

  /** A table on MySQL that keeps what is written in spite of a rollback, as MyISAM does, and that the SQL names. */
  private async namedTableWithoutRollback(sql: TransactionSQL, sqlText: string): Promise<string | undefined> {
    const rows = toRowArray(
      await sql.unsafe(
        `SELECT TABLE_NAME AS name, TABLE_SCHEMA AS db, TABLE_SCHEMA = DATABASE() AS is_current FROM information_schema.TABLES
         WHERE TABLE_TYPE = 'BASE TABLE' AND ENGINE NOT IN (SELECT ENGINE FROM information_schema.ENGINES WHERE TRANSACTIONS = 'YES')`,
      ),
    );
    const isNamed = (name: unknown) => namesTable(sqlText, String(name));
    const kept = rows.find(({ name, db, is_current }) => isNamed(name) && (Number(is_current) === 1 || isNamed(db)));
    return kept && String(kept.name);
  }

  async applyMutation(conn: ConnectionSecret, sqlText: string): Promise<ApplyResult> {
    if (conn.readOnly) throw new Error(`Connection "${conn.name}" is locked as read-only.`);
    const sql = await this.clientFor(conn);
    const analysis = analyzeSql(sqlText, await this.lexingOf(sql));
    if (analysis.statements.length === 0) throw new Error("Mutation SQL is empty.");

    // For MySQL/MariaDB DDL, execute directly because DDL auto-commits; otherwise wrap atomically in a transaction.
    if (this.dialect !== "postgres" && analysis.isDdl) {
      let total = 0;
      for (const stmt of analysis.statements) {
        total += affectedCountOf(await sql.unsafe(stmt));
      }
      return {
        affectedRows: total,
        message: `Applied ${analysis.statements.length} DDL statement(s) to ${conn.name}.`,
      };
    }

    const isPostgres = this.dialect === "postgres";
    const total = await sql.begin(async (tx) => {
      // As in the dry run, so what is applied is what was shown.
      if (isPostgres) await tx.unsafe(`SET LOCAL standard_conforming_strings = on`);
      let sum = 0;
      for (const stmt of analysis.statements) {
        sum += affectedCountOf(await (isPostgres ? runOneStatement(tx, stmt) : tx.unsafe(stmt)));
      }
      return sum;
    });

    return {
      affectedRows: total,
      message: `Applied ${analysis.statements.length} statement(s) to ${conn.name} (${total} row changes).`,
    };
  }
}
