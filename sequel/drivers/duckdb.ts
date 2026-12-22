import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { computeTableRowDiffs } from "../diff-engine.ts";
import { parseTextExplain } from "../explain-parser.ts";
import {
  DIALECT_META,
  normalizeCellValue,
  type ColumnInfo,
  type ConnectionSecret,
  type ExplainPlan,
  type QueryColumn,
  type QueryResult,
  type RowDiffEntry,
  type SchemaInfo,
  type TableInfo,
} from "../model.ts";
import { analyzeSql, parseMutationTarget, splitStatements, SQL_LEXING, whyNotDryRun } from "../sql-guard.ts";
import { previewOnly, type ApplyResult, type DbAdapter, type DryRunResult, type QueryOptions } from "./types.ts";

const DEFAULT_MAX_ROWS = 200;
const SNAPSHOT_CAP = 5000;

function resolveDuckDbPath(conn: ConnectionSecret): string {
  if (conn.filePath) return conn.filePath;
  if (conn.url) return conn.url.replace(/^duckdb:\/\//i, "").replace(/^file:\/\//i, "");
  throw new Error("DuckDB connection requires a local file path.");
}

function duckdbBin(): string {
  const bin = Bun.which("duckdb");
  if (!bin) throw new Error('DuckDB CLI ("duckdb") was not found in PATH. Install it (e.g. `brew install duckdb`) to query .duckdb files.');
  return bin;
}

/** Without it, even a SELECT can turn on a log or a profile that DuckDB writes to a file of the query's choice. */
const LOCKED_SETTINGS = ["-cmd", "SET lock_configuration = true"];

type DuckDbAccess = "read" | "try" | "write";

async function runDuckDbJson(filePath: string, sql: string, access: DuckDbAccess): Promise<Record<string, unknown>[]> {
  const args = ["-json", ...(access === "read" ? ["-readonly"] : []), ...(access === "write" ? [] : LOCKED_SETTINGS), filePath, "-c", sql];
  const proc = Bun.spawn([duckdbBin(), ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`DuckDB error: ${stderr.trim() || `exit code ${code}`}`);
  }
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed);
  return Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : [];
}

/** Local DuckDB adapter backed by the local `duckdb` CLI with `-readonly` reads and temp-copy dry-run diffs. */
export class DuckDbAdapter implements DbAdapter {
  readonly dialect = "duckdb" as const;

  async testConnection(conn: ConnectionSecret): Promise<{ ok: boolean; version?: string; latencyMs: number }> {
    const start = performance.now();
    const filePath = resolveDuckDbPath(conn);
    const rows = await runDuckDbJson(filePath, "SELECT version() AS v", "read");
    const v = rows[0]?.v;
    return { ok: true, version: v ? `DuckDB ${String(v)}` : "DuckDB", latencyMs: Math.round(performance.now() - start) };
  }

  async introspectSchema(conn: ConnectionSecret): Promise<SchemaInfo> {
    const filePath = resolveDuckDbPath(conn);
    const [tableRows, colRows] = await Promise.all([
      runDuckDbJson(
        filePath,
        `SELECT table_schema, table_name, table_type FROM information_schema.tables WHERE table_schema NOT IN ('information_schema', 'pg_catalog') ORDER BY table_schema, table_name`,
        "read",
      ),
      runDuckDbJson(
        filePath,
        `SELECT table_schema, table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema NOT IN ('information_schema', 'pg_catalog') ORDER BY table_schema, table_name, ordinal_position`,
        "read",
      ),
    ]);

    const colsByTable = new Map<string, ColumnInfo[]>();
    for (const c of colRows) {
      const key = `${c.table_schema}.${c.table_name}`;
      const list = colsByTable.get(key) ?? [];
      list.push({
        name: String(c.column_name),
        type: String(c.data_type ?? "VARCHAR"),
        nullable: String(c.is_nullable).toUpperCase() === "YES",
        primaryKey: false,
        defaultValue: c.column_default !== null && c.column_default !== undefined ? String(c.column_default) : null,
      });
      colsByTable.set(key, list);
    }

    const tables: TableInfo[] = tableRows.map((t) => {
      const schema = String(t.table_schema ?? "main");
      const name = String(t.table_name);
      return {
        schema,
        name,
        kind: String(t.table_type ?? "").toUpperCase().includes("VIEW") ? "view" : "table",
        columns: colsByTable.get(`${schema}.${name}`) ?? [],
        foreignKeys: [],
        indexes: [],
      };
    });

    return { dialect: "duckdb", database: basename(filePath), tables, fetchedAt: Date.now() };
  }

  async runReadOnlyQuery(conn: ConnectionSecret, sql: string, options: QueryOptions = {}): Promise<QueryResult> {
    const analysis = analyzeSql(sql, SQL_LEXING[this.dialect]);
    if (!analysis.isReadOnly) throw new Error(analysis.reason ?? "Only read-only queries are allowed in db_query.");
    if (analysis.statements.length !== 1) throw new Error("db_query runs one read-only statement at a time.");

    const maxRows = Math.min(1000, Math.max(1, options.maxRows ?? DEFAULT_MAX_ROWS));
    const filePath = resolveDuckDbPath(conn);
    const start = performance.now();
    const rawRows = await runDuckDbJson(filePath, analysis.statements[0]!, "read");
    const truncated = rawRows.length > maxRows;
    const sliced = truncated ? rawRows.slice(0, maxRows) : rawRows;
    const colNames = sliced[0] ? Object.keys(sliced[0]) : [];
    const columns: QueryColumn[] = colNames.map((name) => ({ name }));
    const rows = sliced.map((r) => {
      const out: Record<string, unknown> = {};
      for (const k of colNames) out[k] = normalizeCellValue(r[k]);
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

  async explainQuery(conn: ConnectionSecret, sql: string): Promise<ExplainPlan> {
    const analysis = analyzeSql(sql, SQL_LEXING[this.dialect]);
    if (!analysis.isReadOnly || analysis.statements.length !== 1) throw new Error("EXPLAIN requires a single read-only query.");
    const targetSql = analysis.statements[0]!.replace(/^EXPLAIN\s+/i, "");
    const filePath = resolveDuckDbPath(conn);
    const rows = await runDuckDbJson(filePath, `EXPLAIN ${targetSql}`, "read");
    const lines = rows.flatMap((r) => String(r.explain_value ?? Object.values(r).join(" ")).split("\n"));
    return parseTextExplain("duckdb", lines);
  }

  async dryRunMutation(conn: ConnectionSecret, sql: string, options: { maxDiffRows?: number } = {}): Promise<DryRunResult> {
    const filePath = resolveDuckDbPath(conn);
    if (!existsSync(filePath)) throw new Error(`DuckDB file not found: ${filePath}`);
    const statements = splitStatements(sql, SQL_LEXING[this.dialect]);
    const targetNames = Array.from(new Set(statements.map((stmt) => parseMutationTarget(stmt, SQL_LEXING[this.dialect])).map((t) => t.table).filter((n): n is string => Boolean(n))));
    const whyNot = whyNotDryRun(sql, this.dialect);
    if (whyNot) return previewOnly(targetNames, whyNot);
    const maxDiffRows = options.maxDiffRows ?? 100;
    const tempDir = mkdtempSync(join(tmpdir(), "sequel-duckdb-dryrun-"));
    const tempPath = join(tempDir, basename(filePath));
    const q = DIALECT_META.duckdb.quoteId;

    try {
      copyFileSync(filePath, tempPath);
      const beforeMap = new Map<string, Record<string, unknown>[]>();
      for (const tbl of targetNames) {
        const rows = await runDuckDbJson(tempPath, `SELECT * FROM ${q(tbl)} LIMIT ${SNAPSHOT_CAP}`, "read").catch(() => []);
        beforeMap.set(tbl, rows);
      }

      await runDuckDbJson(tempPath, `BEGIN TRANSACTION; ${statements.join("; ")}; COMMIT;`, "try");

      let insertedCount = 0;
      let updatedCount = 0;
      let deletedCount = 0;
      let truncated = false;
      const rowDiffs: RowDiffEntry[] = [];
      for (const tbl of targetNames) {
        const afterRows = await runDuckDbJson(tempPath, `SELECT * FROM ${q(tbl)} LIMIT ${SNAPSHOT_CAP}`, "read").catch(() => []);
        const diff = computeTableRowDiffs(tbl, beforeMap.get(tbl) ?? [], afterRows, [], Math.max(1, maxDiffRows - rowDiffs.length));
        insertedCount += diff.insertedCount;
        updatedCount += diff.updatedCount;
        deletedCount += diff.deletedCount;
        rowDiffs.push(...diff.diffs);
        if (diff.truncated || rowDiffs.length >= maxDiffRows) truncated = true;
      }

      return {
        dryRunMode: "temp-copy",
        caveats: ["Dry-run executed on an isolated temporary copy of the DuckDB file; the live file was untouched."],
        affectedTables: targetNames,
        insertedCount,
        updatedCount,
        deletedCount,
        affectedRows: insertedCount + updatedCount + deletedCount,
        rowDiffs,
        truncated,
      };
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  async applyMutation(conn: ConnectionSecret, sql: string): Promise<ApplyResult> {
    if (conn.readOnly) throw new Error(`Connection "${conn.name}" is locked as read-only.`);
    const filePath = resolveDuckDbPath(conn);
    const statements = splitStatements(sql, SQL_LEXING[this.dialect]);
    await runDuckDbJson(filePath, `BEGIN TRANSACTION; ${statements.join("; ")}; COMMIT;`, "write");
    return { affectedRows: 0, message: `Applied ${statements.length} statement(s) to ${conn.name}.` };
  }
}
