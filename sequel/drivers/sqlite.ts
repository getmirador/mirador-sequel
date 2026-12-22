import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { computeTableRowDiffs } from "../diff-engine.ts";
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
  type RowDiffEntry,
  type SchemaInfo,
  type TableInfo,
} from "../model.ts";
import { analyzeSql, parseMutationTarget, splitStatements, SQL_LEXING, whyNotDryRun } from "../sql-guard.ts";
import { previewOnly, type ApplyResult, type DbAdapter, type DryRunResult, type QueryOptions } from "./types.ts";

const DEFAULT_MAX_ROWS = 200;
const SNAPSHOT_CAP = 5000;

function resolveSqlitePath(conn: ConnectionSecret): string {
  if (conn.filePath) return conn.filePath;
  if (conn.url) {
    if (conn.url === ":memory:") return ":memory:";
    return conn.url.replace(/^sqlite3?:\/\//i, "").replace(/^file:\/\//i, "");
  }
  throw new Error("SQLite connection requires a file path.");
}

function openSqlite(filePath: string, readOnly: boolean): Database {
  if (filePath !== ":memory:" && !existsSync(filePath)) {
    throw new Error(`SQLite file not found: ${filePath}`);
  }
  return new Database(filePath, readOnly ? { readonly: true } : { create: false });
}

function readTableInfo(db: Database): TableInfo[] {
  const objects = db
    .query<{ name: string; type: string }, []>(
      `SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name`,
    )
    .all();

  const tables: TableInfo[] = [];
  const q = DIALECT_META.sqlite.quoteId;

  for (const obj of objects) {
    const colRows = db
      .query<{ name: string; type: string; notnull: number; dflt_value: string | null; pk: number }, []>(`PRAGMA table_info(${q(obj.name)})`)
      .all();
    const columns: ColumnInfo[] = colRows.map((c) => ({
      name: c.name,
      type: c.type || "ANY",
      nullable: c.notnull === 0 && c.pk === 0,
      primaryKey: c.pk > 0,
      defaultValue: c.dflt_value,
    }));

    const fkRows = db
      .query<{ id: number; table: string; from: string; to: string }, []>(`PRAGMA foreign_key_list(${q(obj.name)})`)
      .all();
    const foreignKeys: ForeignKeyInfo[] = fkRows.map((fk) => ({
      column: fk.from,
      refTable: fk.table,
      refColumn: fk.to || "id",
    }));

    const idxRows = db
      .query<{ name: string; unique: number }, []>(`PRAGMA index_list(${q(obj.name)})`)
      .all();
    const indexes: IndexInfo[] = idxRows.map((idx) => {
      const idxCols = db
        .query<{ name: string | null }, []>(`PRAGMA index_info(${q(idx.name)})`)
        .all()
        .map((c) => c.name)
        .filter((n): n is string => Boolean(n));
      return { name: idx.name, columns: idxCols, unique: idx.unique === 1 };
    });

    let rowEstimate: number | null = null;
    if (obj.type === "table") {
      try {
        const cnt = db.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM ${q(obj.name)}`).get();
        rowEstimate = typeof cnt?.c === "number" ? cnt.c : null;
      } catch {
        rowEstimate = null;
      }
    }

    tables.push({
      schema: "main",
      name: obj.name,
      kind: obj.type === "view" ? "view" : "table",
      rowEstimate,
      columns,
      foreignKeys,
      indexes,
    });
  }

  return tables;
}

function snapshotTableRows(db: Database, table: string, cap = SNAPSHOT_CAP): Record<string, unknown>[] {
  const q = DIALECT_META.sqlite.quoteId;
  try {
    const rows = db.query<Record<string, unknown>, []>(`SELECT * FROM ${q(table)} LIMIT ${cap}`).all();
    return rows;
  } catch {
    return [];
  }
}

function primaryKeyColumnsOf(db: Database, table: string): string[] {
  const q = DIALECT_META.sqlite.quoteId;
  try {
    return db
      .query<{ name: string; pk: number }, []>(`PRAGMA table_info(${q(table)})`)
      .all()
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name);
  } catch {
    return [];
  }
}

export class SqliteAdapter implements DbAdapter {
  readonly dialect = "sqlite" as const;

  async testConnection(conn: ConnectionSecret): Promise<{ ok: boolean; version?: string; latencyMs: number }> {
    const start = performance.now();
    const filePath = resolveSqlitePath(conn);
    const db = openSqlite(filePath, true);
    try {
      const row = db.query<{ v: string }, []>("SELECT sqlite_version() AS v").get();
      return { ok: true, version: row?.v ? `SQLite ${row.v}` : "SQLite", latencyMs: Math.round(performance.now() - start) };
    } finally {
      db.close();
    }
  }

  async introspectSchema(conn: ConnectionSecret): Promise<SchemaInfo> {
    const filePath = resolveSqlitePath(conn);
    const db = openSqlite(filePath, true);
    try {
      const tables = readTableInfo(db);
      return {
        dialect: "sqlite",
        database: filePath === ":memory:" ? ":memory:" : basename(filePath),
        tables,
        fetchedAt: Date.now(),
      };
    } finally {
      db.close();
    }
  }

  async runReadOnlyQuery(conn: ConnectionSecret, sql: string, options: QueryOptions = {}): Promise<QueryResult> {
    const analysis = analyzeSql(sql, SQL_LEXING[this.dialect]);
    if (!analysis.isReadOnly) {
      throw new Error(analysis.reason ?? "Only read-only queries are allowed in db_query. Use db_propose for mutations.");
    }
    if (analysis.statements.length !== 1) {
      throw new Error("db_query runs one read-only statement at a time.");
    }

    const maxRows = Math.min(1000, Math.max(1, options.maxRows ?? DEFAULT_MAX_ROWS));
    const filePath = resolveSqlitePath(conn);
    const start = performance.now();
    const db = openSqlite(filePath, true);
    try {
      const stmt = db.query<Record<string, unknown>, []>(analysis.statements[0]!);
      const rawRows = stmt.all();
      const truncated = rawRows.length > maxRows;
      const sliced = truncated ? rawRows.slice(0, maxRows) : rawRows;
      const colNames = stmt.columnNames.length > 0 ? stmt.columnNames : sliced[0] ? Object.keys(sliced[0]) : [];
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
    } finally {
      db.close();
    }
  }

  async explainQuery(conn: ConnectionSecret, sql: string): Promise<ExplainPlan> {
    const analysis = analyzeSql(sql, SQL_LEXING[this.dialect]);
    if (!analysis.isReadOnly || analysis.statements.length !== 1) {
      throw new Error("EXPLAIN requires a single read-only query.");
    }
    const targetSql = analysis.statements[0]!.replace(/^EXPLAIN(?:\s+QUERY\s+PLAN)?\s+/i, "");
    const filePath = resolveSqlitePath(conn);
    const db = openSqlite(filePath, true);
    try {
      const rows = db.query<Record<string, unknown>, []>(`EXPLAIN QUERY PLAN ${targetSql}`).all();
      return parseSqliteExplain(rows, targetSql);
    } finally {
      db.close();
    }
  }

  async dryRunMutation(conn: ConnectionSecret, sql: string, options: { maxDiffRows?: number } = {}): Promise<DryRunResult> {
    const filePath = resolveSqlitePath(conn);
    const statements = splitStatements(sql, SQL_LEXING[this.dialect]);
    if (statements.length === 0) throw new Error("Proposal SQL is empty.");
    if (filePath === ":memory:") throw new Error("Cannot dry-run mutations on an in-memory SQLite database.");
    const parsedTargets = statements.map((stmt) => parseMutationTarget(stmt, SQL_LEXING[this.dialect]));
    const whyNot = whyNotDryRun(sql, this.dialect);
    if (whyNot) return previewOnly([...new Set(parsedTargets.flatMap(({ table }) => table ?? []))], whyNot);

    const maxDiffRows = options.maxDiffRows ?? 100;
    const tempDir = mkdtempSync(join(tmpdir(), "sequel-sqlite-dryrun-"));
    const tempDbPath = join(tempDir, basename(filePath));

    try {
      copyFileSync(filePath, tempDbPath);
      if (existsSync(`${filePath}-wal`)) copyFileSync(`${filePath}-wal`, `${tempDbPath}-wal`);
      if (existsSync(`${filePath}-shm`)) copyFileSync(`${filePath}-shm`, `${tempDbPath}-shm`);

      const db = new Database(tempDbPath);
      try {
        const targetNames = new Set<string>();
        const existingTables = new Set(
          db
            .query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`)
            .all()
            .map((r) => r.name),
        );

        for (const t of parsedTargets) {
          if (t.table) {
            const match = [...existingTables].find((e) => e.toLowerCase() === t.table!.toLowerCase());
            targetNames.add(match ?? t.table);
          }
        }

        const beforeSnapshots = new Map<string, { rows: Record<string, unknown>[]; pk: string[] }>();
        for (const tbl of targetNames) {
          if (existingTables.has(tbl)) {
            beforeSnapshots.set(tbl, { rows: snapshotTableRows(db, tbl), pk: primaryKeyColumnsOf(db, tbl) });
          }
        }

        let totalChanges = 0;
        db.exec("BEGIN IMMEDIATE");
        try {
          for (const stmt of statements) {
            const res = db.run(stmt);
            totalChanges += res.changes;
          }
          db.exec("COMMIT");
        } catch (err) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // Ignore rollback error.
          }
          throw err;
        }

        // Check for newly created tables or modified tables after execution
        const afterTables = new Set(
          db
            .query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`)
            .all()
            .map((r) => r.name),
        );
        for (const tbl of afterTables) {
          if (!existingTables.has(tbl)) targetNames.add(tbl);
        }

        let insertedCount = 0;
        let updatedCount = 0;
        let deletedCount = 0;
        let truncated = false;
        const rowDiffs: RowDiffEntry[] = [];
        const caveats: string[] = ["Dry-run executed on an isolated temporary copy of the SQLite file; the live file was untouched."];

        for (const tbl of targetNames) {
          const before = beforeSnapshots.get(tbl);
          const beforeRows = before?.rows ?? [];
          const afterRows = afterTables.has(tbl) ? snapshotTableRows(db, tbl) : [];
          if (beforeRows.length >= SNAPSHOT_CAP || afterRows.length >= SNAPSHOT_CAP) {
            caveats.push(`Table "${tbl}" exceeds ${SNAPSHOT_CAP} rows; diff preview is capped at the first ${SNAPSHOT_CAP} rows.`);
          }
          const pk = afterTables.has(tbl) ? primaryKeyColumnsOf(db, tbl) : (before?.pk ?? []);
          const diff = computeTableRowDiffs(tbl, beforeRows, afterRows, pk, Math.max(1, maxDiffRows - rowDiffs.length));
          insertedCount += diff.insertedCount;
          updatedCount += diff.updatedCount;
          deletedCount += diff.deletedCount;
          rowDiffs.push(...diff.diffs);
          if (diff.truncated || rowDiffs.length >= maxDiffRows) truncated = true;
        }

        const affectedRows = Math.max(totalChanges, insertedCount + updatedCount + deletedCount);
        return {
          dryRunMode: "temp-copy",
          caveats,
          affectedTables: Array.from(targetNames),
          insertedCount,
          updatedCount,
          deletedCount,
          affectedRows,
          rowDiffs,
          truncated,
        };
      } finally {
        db.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  async applyMutation(conn: ConnectionSecret, sql: string): Promise<ApplyResult> {
    if (conn.readOnly) throw new Error(`Connection "${conn.name}" is locked as read-only.`);
    const filePath = resolveSqlitePath(conn);
    const statements = splitStatements(sql, SQL_LEXING[this.dialect]);
    if (statements.length === 0) throw new Error("Mutation SQL is empty.");

    const db = openSqlite(filePath, false);
    try {
      let totalChanges = 0;
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const stmt of statements) {
          const res = db.run(stmt);
          totalChanges += res.changes;
        }
        db.exec("COMMIT");
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Ignore rollback failure.
        }
        throw err;
      }
      return {
        affectedRows: totalChanges,
        message: `Applied ${statements.length} statement(s) to ${conn.name} (${totalChanges} row changes).`,
      };
    } finally {
      db.close();
    }
  }
}
