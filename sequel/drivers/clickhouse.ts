import { parseTextExplain } from "../explain-parser.ts";
import {
  normalizeCellValue,
  type ColumnInfo,
  type ConnectionSecret,
  type ExplainPlan,
  type QueryColumn,
  type QueryResult,
  type SchemaInfo,
  type TableInfo,
} from "../model.ts";
import { analyzeSql, parseMutationTarget, splitStatements, SQL_LEXING } from "../sql-guard.ts";
import type { ApplyResult, DbAdapter, DryRunResult, QueryOptions } from "./types.ts";

const DEFAULT_MAX_ROWS = 200;

interface ClickHouseHttpConfig {
  endpoint: string;
  database: string;
  headers: Record<string, string>;
}

function resolveClickHouse(conn: ConnectionSecret): ClickHouseHttpConfig {
  let protocol = conn.tls === "require" ? "https:" : "http:";
  let host = conn.host || "127.0.0.1";
  let port = conn.port ?? 8123;
  let database = conn.database || "default";
  let username = conn.username || "default";
  let password = conn.password || "";

  if (conn.url) {
    const normalized = conn.url.replace(/^clickhouses:\/\//i, "https://").replace(/^clickhouse:\/\//i, "http://");
    const parsed = new URL(normalized);
    protocol = parsed.protocol;
    host = parsed.hostname || host;
    port = parsed.port ? Number(parsed.port) : protocol === "https:" ? 8443 : 8123;
    if (parsed.pathname && parsed.pathname !== "/") database = decodeURIComponent(parsed.pathname.slice(1));
    if (parsed.username) username = decodeURIComponent(parsed.username);
    if (parsed.password) password = decodeURIComponent(parsed.password);
  }

  const headers: Record<string, string> = {
    "X-ClickHouse-User": username,
    ...(password ? { "X-ClickHouse-Key": password } : {}),
    "X-ClickHouse-Database": database,
  };
  return { endpoint: `${protocol}//${host}:${port}/`, database, headers };
}

interface ClickHouseJsonResponse {
  meta?: { name: string; type: string }[];
  data?: Record<string, unknown>[];
  rows?: number;
}

async function execClickHouseJson(
  cfg: ClickHouseHttpConfig,
  query: string,
  options: { readOnly: boolean; timeoutMs?: number },
): Promise<ClickHouseJsonResponse> {
  const url = new URL(cfg.endpoint);
  url.searchParams.set("database", cfg.database);
  url.searchParams.set("default_format", "JSON");
  if (options.readOnly) url.searchParams.set("readonly", "1");

  const res = await fetch(url.toString(), {
    method: "POST",
    headers: cfg.headers,
    body: query,
    signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`ClickHouse error (${res.status}): ${text.trim().slice(0, 400)}`);
  }
  if (!text.trim()) return { meta: [], data: [], rows: 0 };
  return JSON.parse(text) as ClickHouseJsonResponse;
}

async function execClickHouseText(cfg: ClickHouseHttpConfig, query: string, readOnly: boolean): Promise<string> {
  const url = new URL(cfg.endpoint);
  url.searchParams.set("database", cfg.database);
  if (readOnly) url.searchParams.set("readonly", "1");

  const res = await fetch(url.toString(), {
    method: "POST",
    headers: cfg.headers,
    body: query,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`ClickHouse error (${res.status}): ${text.trim().slice(0, 400)}`);
  }
  return text;
}

/** Zero-dependency ClickHouse adapter communicating over ClickHouse's native HTTP JSON API. */
export class ClickHouseAdapter implements DbAdapter {
  readonly dialect = "clickhouse" as const;

  async testConnection(conn: ConnectionSecret): Promise<{ ok: boolean; version?: string; latencyMs: number }> {
    const start = performance.now();
    const cfg = resolveClickHouse(conn);
    const res = await execClickHouseJson(cfg, "SELECT version() AS v", { readOnly: true, timeoutMs: 8_000 });
    const v = res.data?.[0]?.v;
    return { ok: true, version: v ? `ClickHouse ${String(v)}` : "ClickHouse", latencyMs: Math.round(performance.now() - start) };
  }

  async introspectSchema(conn: ConnectionSecret): Promise<SchemaInfo> {
    const cfg = resolveClickHouse(conn);
    const dbLit = cfg.database.replace(/'/g, "''");
    const [tablesRes, colsRes] = await Promise.all([
      execClickHouseJson(
        cfg,
        `SELECT database, name, engine, total_rows FROM system.tables WHERE database = '${dbLit}' ORDER BY name`,
        { readOnly: true },
      ),
      execClickHouseJson(
        cfg,
        `SELECT table, name, type, is_in_primary_key, default_expression FROM system.columns WHERE database = '${dbLit}' ORDER BY table, position`,
        { readOnly: true },
      ),
    ]);

    const colsByTable = new Map<string, ColumnInfo[]>();
    for (const c of colsRes.data ?? []) {
      const tbl = String(c.table);
      const list = colsByTable.get(tbl) ?? [];
      const typeStr = String(c.type ?? "String");
      list.push({
        name: String(c.name),
        type: typeStr,
        nullable: typeStr.startsWith("Nullable("),
        primaryKey: Number(c.is_in_primary_key ?? 0) === 1,
        defaultValue: c.default_expression ? String(c.default_expression) : null,
      });
      colsByTable.set(tbl, list);
    }

    const tables: TableInfo[] = (tablesRes.data ?? []).map((t) => {
      const name = String(t.name);
      const engine = String(t.engine ?? "");
      const est = t.total_rows !== null && t.total_rows !== undefined ? Number(t.total_rows) : null;
      return {
        schema: String(t.database ?? cfg.database),
        name,
        kind: engine.toLowerCase().includes("view") ? "view" : "table",
        rowEstimate: Number.isFinite(est) ? est : null,
        columns: colsByTable.get(name) ?? [],
        foreignKeys: [],
        indexes: [],
      };
    });

    return { dialect: "clickhouse", database: cfg.database, tables, fetchedAt: Date.now() };
  }

  async runReadOnlyQuery(conn: ConnectionSecret, sql: string, options: QueryOptions = {}): Promise<QueryResult> {
    const analysis = analyzeSql(sql, SQL_LEXING[this.dialect]);
    if (!analysis.isReadOnly) {
      throw new Error(analysis.reason ?? "Only read-only queries are allowed in db_query.");
    }
    if (analysis.statements.length !== 1) throw new Error("db_query runs one read-only statement at a time.");

    const maxRows = Math.min(1000, Math.max(1, options.maxRows ?? DEFAULT_MAX_ROWS));
    const cfg = resolveClickHouse(conn);
    const start = performance.now();
    const res = await execClickHouseJson(cfg, analysis.statements[0]!, { readOnly: true, timeoutMs: options.timeoutMs });

    const rawRows = res.data ?? [];
    const truncated = rawRows.length > maxRows;
    const sliced = truncated ? rawRows.slice(0, maxRows) : rawRows;
    const columns: QueryColumn[] = (res.meta ?? []).map((m) => ({ name: m.name, type: m.type }));
    const colNames = columns.length > 0 ? columns.map((c) => c.name) : sliced[0] ? Object.keys(sliced[0]) : [];
    const rows = sliced.map((r) => {
      const out: Record<string, unknown> = {};
      for (const k of colNames) out[k] = normalizeCellValue(r[k]);
      return out;
    });

    return {
      columns: columns.length > 0 ? columns : colNames.map((name) => ({ name })),
      rows,
      rowCount: rows.length,
      truncated,
      durationMs: Math.round(performance.now() - start),
      ...(truncated ? { notice: `Showing first ${maxRows} of ${rawRows.length} rows.` } : {}),
    };
  }

  async explainQuery(conn: ConnectionSecret, sql: string): Promise<ExplainPlan> {
    const analysis = analyzeSql(sql, SQL_LEXING[this.dialect]);
    if (!analysis.isReadOnly || analysis.statements.length !== 1) {
      throw new Error("EXPLAIN requires a single read-only query.");
    }
    const targetSql = analysis.statements[0]!.replace(/^EXPLAIN(?:\s+\w+)?\s+/i, "");
    const cfg = resolveClickHouse(conn);
    const text = await execClickHouseText(cfg, `EXPLAIN PLAN ${targetSql}`, true);
    return parseTextExplain("clickhouse", text.split("\n"));
  }

  async dryRunMutation(_conn: ConnectionSecret, sql: string): Promise<DryRunResult> {
    const statements = splitStatements(sql, SQL_LEXING[this.dialect]);
    const affectedTables = Array.from(
      new Set(statements.map((stmt) => parseMutationTarget(stmt, SQL_LEXING[this.dialect])).map((t) => t.table).filter((n): n is string => Boolean(n))),
    );
    return {
      dryRunMode: "preview-only",
      caveats: [
        "ClickHouse does not support ACID transaction rollbacks for dry-run previews.",
        "Nothing has been executed yet. Review the SQL carefully before clicking Apply.",
      ],
      affectedTables,
      insertedCount: 0,
      updatedCount: 0,
      deletedCount: 0,
      affectedRows: 0,
      rowDiffs: [],
      truncated: false,
    };
  }

  async applyMutation(conn: ConnectionSecret, sql: string): Promise<ApplyResult> {
    if (conn.readOnly) throw new Error(`Connection "${conn.name}" is locked as read-only.`);
    const statements = splitStatements(sql, SQL_LEXING[this.dialect]);
    const cfg = resolveClickHouse(conn);
    for (const stmt of statements) {
      await execClickHouseText(cfg, stmt, false);
    }
    return {
      affectedRows: 0,
      message: `Executed ${statements.length} ClickHouse statement(s) on ${conn.name}.`,
    };
  }
}
