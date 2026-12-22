import { parseSqliteExplain } from "../explain-parser.ts";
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
  type SchemaInfo,
  type TableInfo,
} from "../model.ts";
import { analyzeSql, parseMutationTarget, splitStatements, SQL_LEXING } from "../sql-guard.ts";
import type { ApplyResult, DbAdapter, DryRunResult, QueryOptions } from "./types.ts";

const DEFAULT_MAX_ROWS = 200;

interface HranaCell {
  type: "null" | "integer" | "float" | "text" | "blob";
  value?: string | number;
  base64?: string;
}

interface HranaResponse {
  results?: {
    type: "ok" | "error";
    error?: { message?: string };
    response?: {
      type: string;
      result?: {
        cols?: { name: string | null; decltype?: string | null }[];
        rows?: HranaCell[][];
        affected_row_count?: number;
      };
    };
  }[];
}

function resolveLibSqlEndpoint(conn: ConnectionSecret): { url: string; token?: string } {
  const raw = conn.url || (conn.host ? `https://${conn.host}${conn.port ? `:${conn.port}` : ""}` : "");
  if (!raw) throw new Error("LibSQL / Turso connection requires a URL (e.g. libsql://mydb-org.turso.io).");
  const httpUrl = raw.replace(/^libsql:\/\//i, "https://").replace(/^ws:\/\//i, "http://").replace(/^wss:\/\//i, "https://");
  const parsed = new URL(httpUrl);
  const queryToken = parsed.searchParams.get("authToken") ?? undefined;
  parsed.searchParams.delete("authToken");
  const base = parsed.toString().replace(/\/$/, "");
  return { url: `${base}/v2/pipeline`, token: conn.authToken || conn.password || queryToken };
}

function decodeHranaCell(cell: HranaCell | undefined): unknown {
  if (!cell || cell.type === "null") return null;
  if (cell.type === "integer") {
    const n = Number(cell.value);
    return Number.isSafeInteger(n) ? n : String(cell.value ?? "");
  }
  if (cell.type === "float") return Number(cell.value);
  if (cell.type === "blob") return cell.base64 ? `base64:${cell.base64.slice(0, 48)}` : null;
  return cell.value ?? "";
}

async function execHrana(
  conn: ConnectionSecret,
  sqlStatements: string[],
  timeoutMs = 15_000,
): Promise<{ cols: QueryColumn[]; rows: Record<string, unknown>[]; affectedRows: number }[]> {
  const { url, token } = resolveLibSqlEndpoint(conn);
  const requests = [
    ...sqlStatements.map((sql) => ({ type: "execute", stmt: { sql } })),
    { type: "close" },
  ];
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ requests }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`LibSQL HTTP error (${res.status}): ${errText.slice(0, 300)}`);
  }
  const payload = (await res.json()) as HranaResponse;
  const out: { cols: QueryColumn[]; rows: Record<string, unknown>[]; affectedRows: number }[] = [];
  for (let i = 0; i < sqlStatements.length; i++) {
    const item = payload.results?.[i];
    if (!item) throw new Error("Incomplete LibSQL pipeline response.");
    if (item.type === "error") throw new Error(item.error?.message ?? "LibSQL query failed.");
    const r = item.response?.result;
    const cols: QueryColumn[] = (r?.cols ?? []).map((c, idx) => ({
      name: c.name ?? `col_${idx}`,
      type: c.decltype ?? undefined,
    }));
    const rows: Record<string, unknown>[] = (r?.rows ?? []).map((rawRow) => {
      const obj: Record<string, unknown> = {};
      for (let c = 0; c < cols.length; c++) {
        obj[cols[c]!.name] = normalizeCellValue(decodeHranaCell(rawRow[c]));
      }
      return obj;
    });
    out.push({ cols, rows, affectedRows: r?.affected_row_count ?? 0 });
  }
  return out;
}

/** Zero-dependency Turso / LibSQL adapter speaking the Hrana v2 HTTP pipeline over fetch(). */
export class LibSqlAdapter implements DbAdapter {
  readonly dialect = "libsql" as const;

  async testConnection(conn: ConnectionSecret): Promise<{ ok: boolean; version?: string; latencyMs: number }> {
    const start = performance.now();
    const [res] = await execHrana(conn, ["SELECT sqlite_version() AS v"], 8_000);
    const v = res?.rows[0]?.v;
    return { ok: true, version: v ? `LibSQL (SQLite ${String(v)})` : "LibSQL", latencyMs: Math.round(performance.now() - start) };
  }

  async introspectSchema(conn: ConnectionSecret): Promise<SchemaInfo> {
    const [objRes] = await execHrana(conn, [
      `SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_litestream_%' ORDER BY type, name`,
    ]);
    const objects = objRes?.rows ?? [];
    const q = DIALECT_META.libsql.quoteId;
    const tables: TableInfo[] = [];

    for (const obj of objects) {
      const name = String(obj.name);
      const kind = obj.type === "view" ? "view" : "table";
      const [colRes, fkRes, idxRes] = await execHrana(conn, [
        `PRAGMA table_info(${q(name)})`,
        `PRAGMA foreign_key_list(${q(name)})`,
        `PRAGMA index_list(${q(name)})`,
      ]);
      const columns: ColumnInfo[] = (colRes?.rows ?? []).map((c) => ({
        name: String(c.name),
        type: String(c.type || "ANY"),
        nullable: Number(c.notnull ?? 0) === 0 && Number(c.pk ?? 0) === 0,
        primaryKey: Number(c.pk ?? 0) > 0,
        defaultValue: c.dflt_value !== null && c.dflt_value !== undefined ? String(c.dflt_value) : null,
      }));
      const foreignKeys: ForeignKeyInfo[] = (fkRes?.rows ?? []).map((fk) => ({
        column: String(fk.from),
        refTable: String(fk.table),
        refColumn: String(fk.to || "id"),
      }));
      const indexes: IndexInfo[] = (idxRes?.rows ?? []).map((idx) => ({
        name: String(idx.name),
        columns: [],
        unique: Number(idx.unique ?? 0) === 1,
      }));
      tables.push({ schema: "main", name, kind, columns, foreignKeys, indexes });
    }

    return { dialect: "libsql", database: conn.database ?? conn.name, tables, fetchedAt: Date.now() };
  }

  async runReadOnlyQuery(conn: ConnectionSecret, sql: string, options: QueryOptions = {}): Promise<QueryResult> {
    const analysis = analyzeSql(sql, SQL_LEXING[this.dialect]);
    if (!analysis.isReadOnly) throw new Error(analysis.reason ?? "Only read-only queries are allowed in db_query.");
    if (analysis.statements.length !== 1) throw new Error("db_query runs one read-only statement at a time.");

    const maxRows = Math.min(1000, Math.max(1, options.maxRows ?? DEFAULT_MAX_ROWS));
    const start = performance.now();
    const [res] = await execHrana(conn, [analysis.statements[0]!], options.timeoutMs);
    const rawRows = res?.rows ?? [];
    const truncated = rawRows.length > maxRows;
    const rows = truncated ? rawRows.slice(0, maxRows) : rawRows;
    return {
      columns: res?.cols ?? [],
      rows,
      rowCount: rows.length,
      truncated,
      durationMs: Math.round(performance.now() - start),
      ...(truncated ? { notice: `Showing first ${maxRows} of ${rawRows.length} rows.` } : {}),
    };
  }

  async explainQuery(conn: ConnectionSecret, sql: string): Promise<ExplainPlan> {
    const analysis = analyzeSql(sql, SQL_LEXING[this.dialect]);
    if (!analysis.isReadOnly || analysis.statements.length !== 1) throw new Error("EXPLAIN requires a single read-only query.");
    const targetSql = analysis.statements[0]!.replace(/^EXPLAIN(?:\s+QUERY\s+PLAN)?\s+/i, "");
    const [res] = await execHrana(conn, [`EXPLAIN QUERY PLAN ${targetSql}`]);
    return { ...parseSqliteExplain(res?.rows ?? [], targetSql), dialect: "libsql" };
  }

  async dryRunMutation(_conn: ConnectionSecret, sql: string): Promise<DryRunResult> {
    const statements = splitStatements(sql, SQL_LEXING[this.dialect]);
    const affectedTables = Array.from(
      new Set(statements.map((stmt) => parseMutationTarget(stmt, SQL_LEXING[this.dialect])).map((t) => t.table).filter((n): n is string => Boolean(n))),
    );
    return {
      dryRunMode: "preview-only",
      caveats: [
        "Remote LibSQL/Turso HTTP pipeline preview did not execute writes on the server.",
        "Review the SQL carefully before clicking Apply.",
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
    const results = await execHrana(conn, ["BEGIN", ...statements, "COMMIT"]);
    const affectedRows = results.slice(1, -1).reduce((sum, r) => sum + r.affectedRows, 0);
    return {
      affectedRows,
      message: `Applied ${statements.length} statement(s) to ${conn.name} (${affectedRows} row changes).`,
    };
  }
}
