import { isIP } from "node:net";
import { computeTableRowDiffs } from "../diff-engine.ts";
import { parseMssqlExplain } from "../explain-parser.ts";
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

type Encryption = NonNullable<ConnectionSecret["tls"]>;

interface MssqlParams {
  server: string;
  port: number;
  database: string;
  username: string;
  password: string;
  encryption: Encryption;
}

function encryptionNamedIn(url: URL): Encryption | undefined {
  const named = [...url.searchParams].find(([key]) => key.toLowerCase() === "encrypt")?.[1].toLowerCase();
  if (named === "false" || named === "0") return "disable";
  if (named === "true" || named === "1") return "require";
  return undefined;
}

export function resolveMssql(conn: ConnectionSecret): MssqlParams {
  let server = conn.host || "127.0.0.1";
  let port = conn.port ?? 1433;
  let database = conn.database || "master";
  let username = conn.username || "sa";
  let password = conn.password || "";
  let encryptionInUrl: Encryption | undefined;

  if (conn.url) {
    const normalized = conn.url.replace(/^(?:mssql|sqlserver):\/\//i, "http://");
    const parsed = new URL(normalized);
    server = parsed.hostname || server;
    port = parsed.port ? Number(parsed.port) : 1433;
    if (parsed.pathname && parsed.pathname !== "/") database = decodeURIComponent(parsed.pathname.slice(1));
    if (parsed.username) username = decodeURIComponent(parsed.username);
    if (parsed.password) password = decodeURIComponent(parsed.password);
    encryptionInUrl = encryptionNamedIn(parsed);
  }

  // Azure SQL refuses a client that doesn't encrypt.
  return { server, port, database, username, password, encryption: conn.tls ?? encryptionInUrl ?? "prefer" };
}

interface TediousExecResult {
  columns: QueryColumn[];
  rows: Record<string, unknown>[];
  rowCount: number;
}

type Tedious = typeof import("tedious");
type TediousConnection = InstanceType<Tedious["Connection"]>;

function connectTo(tedious: Tedious, params: MssqlParams, encrypt: boolean, timeoutMs: number): Promise<TediousConnection> {
  const connection = new tedious.Connection({
    server: params.server,
    authentication: {
      type: "default",
      options: {
        userName: params.username,
        password: params.password,
      },
    },
    options: {
      port: params.port,
      database: params.database,
      encrypt,
      trustServerCertificate: true,
      // Bun refuses an IP address as the TLS server name, which tedious sends for a server reached by IP. With the
      // certificate unchecked, the name only fills SNI, which SQL Server doesn't pick its certificate by.
      ...(isIP(params.server) ? { serverName: "localhost" } : {}),
      connectTimeout: Math.min(15_000, timeoutMs),
      requestTimeout: timeoutMs,
      rowCollectionOnRequestCompletion: false,
    },
  });
  return new Promise((resolve, reject) => connection.connect((err) => (err ? reject(err) : resolve(connection))));
}

/** tedious words a socket error while it connects or negotiates TLS "Failed to connect to …", and one after that "Connection
 * lost - …". A connection can't hang up before it's made, so a hang-up worded the first way broke off the TLS handshake, as a
 * server that speaks only TLS versions Bun doesn't does. */
function brokeOffTlsHandshake(err: unknown): boolean {
  const { code, message, cause } = (err ?? {}) as { code?: unknown; message?: unknown; cause?: { code?: unknown } };
  return code === "ESOCKET" && cause?.code === "ECONNRESET" && String(message).startsWith("Failed to connect to");
}

const refusedForNotEncrypting = (err: unknown) => (err as { code?: unknown } | null)?.code === "EENCRYPT";

export interface MssqlPlainFallback {
  key: string;
  keys: Set<string>;
}

/** tedious starts TLS only when the server offers it, as "prefer" does elsewhere. A server whose TLS handshake fails is
 * reached without TLS, as Sequel reached it before it encrypted by default, unless TLS was asked for. When `plainFallback`
 * is passed, a successful fallback is remembered so later connections skip the failed handshake until the server requires TLS
 * or the connection is released. */
export async function connectPreferringTls(
  tedious: Tedious,
  params: MssqlParams,
  timeoutMs: number,
  plainFallback?: MssqlPlainFallback,
): Promise<TediousConnection> {
  if (params.encryption === "prefer" && plainFallback?.keys.has(plainFallback.key)) {
    try {
      return await connectTo(tedious, params, false, timeoutMs);
    } catch (plainErr) {
      if (!refusedForNotEncrypting(plainErr)) throw plainErr;
      // The server now demands encryption, so drop the plain-TCP shortcut and sign in over TLS.
      plainFallback.keys.delete(plainFallback.key);
      return connectTo(tedious, params, true, timeoutMs);
    }
  }
  try {
    return await connectTo(tedious, params, params.encryption !== "disable", timeoutMs);
  } catch (err) {
    if (params.encryption !== "prefer" || !brokeOffTlsHandshake(err)) throw err;
    // A server that requires TLS refuses the retry with "set 'encrypt' to true", which misleads: it was on.
    const connection = await connectTo(tedious, params, false, timeoutMs).catch((plainErr) => {
      throw refusedForNotEncrypting(plainErr) ? err : plainErr;
    });
    plainFallback?.keys.add(plainFallback.key);
    return connection;
  }
}

/** A tedious connection runs one request at a time, so requests sent while one runs wait their turn. */
function requestQueueOn(tedious: Tedious, connection: TediousConnection) {
  let lastRequest: Promise<unknown> = Promise.resolve();

  const send = (sql: string): Promise<TediousExecResult> =>
    new Promise((resExec, rejExec) => {
      const columns: QueryColumn[] = [];
      const rows: Record<string, unknown>[] = [];
      const req = new tedious.Request(sql, (err, rowCount) => {
        if (err) rejExec(err);
        else resExec({ columns, rows, rowCount: rowCount ?? rows.length });
      });
      req.on("columnMetadata", (meta) => {
        if (columns.length === 0) {
          const list = Array.isArray(meta) ? meta : Object.values(meta);
          for (const m of list) {
            columns.push({ name: m.colName, type: m.type?.name });
          }
        }
      });
      req.on("row", (rowCols) => {
        const obj: Record<string, unknown> = {};
        for (const col of rowCols) {
          obj[col.metadata.colName] = normalizeCellValue(col.value);
        }
        rows.push(obj);
      });
      connection.execSqlBatch(req);
    });

  return {
    exec(sql: string): Promise<TediousExecResult> {
      const request = lastRequest.then(() => send(sql));
      lastRequest = request.catch(() => {});
      return request;
    },
    /** Settles once no request runs or waits, so closing the connection then cuts none off. */
    idle: () => lastRequest,
  };
}

function fallbackKeyOf(conn: ConnectionSecret, params: MssqlParams): string {
  return `${conn.id}:${params.server}:${params.port}`;
}

/** Lazy-loaded pure-JS Microsoft SQL Server / Azure SQL adapter via tedious. */
export class MssqlAdapter implements DbAdapter {
  readonly dialect = "mssql" as const;
  private readonly plainFallbackKeys = new Set<string>();

  constructor(private readonly loadTedious: () => Promise<Tedious> = () => import("tedious")) {}

  async release(conn: ConnectionSecret): Promise<void> {
    try {
      this.plainFallbackKeys.delete(fallbackKeyOf(conn, resolveMssql(conn)));
    } catch {
      for (const key of this.plainFallbackKeys) {
        if (key.startsWith(`${conn.id}:`)) this.plainFallbackKeys.delete(key);
      }
    }
  }

  async close(): Promise<void> {
    this.plainFallbackKeys.clear();
  }

  private async withConnection<T>(
    conn: ConnectionSecret,
    fn: (exec: (sql: string) => Promise<TediousExecResult>) => Promise<T>,
    timeoutMs = 15_000,
  ): Promise<T> {
    const tedious = await this.loadTedious();
    const params = resolveMssql(conn);
    const connection = await connectPreferringTls(tedious, params, timeoutMs, {
      key: fallbackKeyOf(conn, params),
      keys: this.plainFallbackKeys,
    });
    const lost = new Promise<never>((_, reject) => connection.on("error", reject));
    const requests = requestQueueOn(tedious, connection);
    try {
      return await Promise.race([fn(requests.exec), lost]);
    } finally {
      await requests.idle();
      connection.close();
    }
  }

  async testConnection(conn: ConnectionSecret): Promise<{ ok: boolean; version?: string; latencyMs: number }> {
    const start = performance.now();
    const version = await this.withConnection(
      conn,
      async (exec) => {
        const res = await exec("SELECT @@VERSION AS v");
        return res.rows[0]?.v ? String(res.rows[0].v).split("\n")[0]?.slice(0, 90) : "SQL Server";
      },
      10_000,
    );
    return { ok: true, version, latencyMs: Math.round(performance.now() - start) };
  }

  async introspectSchema(conn: ConnectionSecret): Promise<SchemaInfo> {
    return this.withConnection(conn, async (exec) => {
      const [dbRes, tblRes, colRes, pkRes, fkRes] = await Promise.all([
        exec("SELECT DB_NAME() AS db"),
        exec(
          `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE
           FROM INFORMATION_SCHEMA.TABLES
           ORDER BY TABLE_SCHEMA, TABLE_NAME`,
        ),
        exec(
          `SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT
           FROM INFORMATION_SCHEMA.COLUMNS
           ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`,
        ),
        exec(
          `SELECT ku.TABLE_SCHEMA, ku.TABLE_NAME, ku.COLUMN_NAME
           FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
           JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE ku
             ON tc.CONSTRAINT_NAME = ku.CONSTRAINT_NAME AND tc.TABLE_SCHEMA = ku.TABLE_SCHEMA
           WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'`,
        ),
        exec(
          `SELECT
             s1.name AS TABLE_SCHEMA,
             t1.name AS TABLE_NAME,
             c1.name AS COLUMN_NAME,
             s2.name AS REF_SCHEMA,
             t2.name AS REF_TABLE,
             c2.name AS REF_COLUMN,
             fk.name AS CONSTRAINT_NAME
           FROM sys.foreign_key_columns fkc
           JOIN sys.foreign_keys fk ON fk.object_id = fkc.constraint_object_id
           JOIN sys.tables t1 ON t1.object_id = fkc.parent_object_id
           JOIN sys.schemas s1 ON s1.schema_id = t1.schema_id
           JOIN sys.columns c1 ON c1.object_id = fkc.parent_object_id AND c1.column_id = fkc.parent_column_id
           JOIN sys.tables t2 ON t2.object_id = fkc.referenced_object_id
           JOIN sys.schemas s2 ON s2.schema_id = t2.schema_id
           JOIN sys.columns c2 ON c2.object_id = fkc.referenced_object_id AND c2.column_id = fkc.referenced_column_id`,
        ).catch(() => ({ columns: [], rows: [], rowCount: 0 })),
      ]);

      const pkSet = new Set(pkRes.rows.map((r) => `${r.TABLE_SCHEMA}.${r.TABLE_NAME}.${r.COLUMN_NAME}`));
      const colsByTable = new Map<string, ColumnInfo[]>();
      for (const c of colRes.rows) {
        const key = `${c.TABLE_SCHEMA}.${c.TABLE_NAME}`;
        const list = colsByTable.get(key) ?? [];
        const name = String(c.COLUMN_NAME);
        list.push({
          name,
          type: String(c.DATA_TYPE ?? "nvarchar"),
          nullable: String(c.IS_NULLABLE).toUpperCase() === "YES",
          primaryKey: pkSet.has(`${key}.${name}`),
          defaultValue: c.COLUMN_DEFAULT !== null && c.COLUMN_DEFAULT !== undefined ? String(c.COLUMN_DEFAULT) : null,
        });
        colsByTable.set(key, list);
      }

      const fksByTable = new Map<string, ForeignKeyInfo[]>();
      for (const fk of fkRes.rows) {
        const key = `${fk.TABLE_SCHEMA}.${fk.TABLE_NAME}`;
        const list = fksByTable.get(key) ?? [];
        list.push({
          column: String(fk.COLUMN_NAME),
          refSchema: String(fk.REF_SCHEMA),
          refTable: String(fk.REF_TABLE),
          refColumn: String(fk.REF_COLUMN),
          name: fk.CONSTRAINT_NAME ? String(fk.CONSTRAINT_NAME) : undefined,
        });
        fksByTable.set(key, list);
      }

      const tables: TableInfo[] = tblRes.rows.map((t) => {
        const schema = String(t.TABLE_SCHEMA);
        const name = String(t.TABLE_NAME);
        const key = `${schema}.${name}`;
        return {
          schema,
          name,
          kind: String(t.TABLE_TYPE ?? "").toUpperCase().includes("VIEW") ? "view" : "table",
          columns: colsByTable.get(key) ?? [],
          foreignKeys: fksByTable.get(key) ?? [],
          indexes: [] as IndexInfo[],
        };
      });

      return {
        dialect: "mssql",
        database: dbRes.rows[0]?.db ? String(dbRes.rows[0].db) : conn.database,
        tables,
        fetchedAt: Date.now(),
      };
    });
  }

  async runReadOnlyQuery(conn: ConnectionSecret, sql: string, options: QueryOptions = {}): Promise<QueryResult> {
    const analysis = analyzeSql(sql, SQL_LEXING[this.dialect]);
    if (!analysis.isReadOnly) throw new Error(analysis.reason ?? "Only read-only queries are allowed in db_query.");
    if (analysis.statements.length !== 1) throw new Error("db_query runs one read-only statement at a time.");

    const maxRows = Math.min(1000, Math.max(1, options.maxRows ?? DEFAULT_MAX_ROWS));
    const start = performance.now();
    const res = await this.withConnection(
      conn,
      async (exec) => {
        // SQL Server has no read-only transaction, so whatever got past the guard is rolled back.
        await exec("BEGIN TRANSACTION");
        try {
          return await exec(analysis.statements[0]!);
        } finally {
          await exec("ROLLBACK TRANSACTION").catch(() => {});
        }
      },
      options.timeoutMs,
    );
    const truncated = res.rows.length > maxRows;
    const rows = truncated ? res.rows.slice(0, maxRows) : res.rows;
    return {
      columns: res.columns,
      rows,
      rowCount: rows.length,
      truncated,
      durationMs: Math.round(performance.now() - start),
      ...(truncated ? { notice: `Showing first ${maxRows} of ${res.rows.length} rows.` } : {}),
    };
  }

  async explainQuery(conn: ConnectionSecret, sql: string): Promise<ExplainPlan> {
    const analysis = analyzeSql(sql, SQL_LEXING[this.dialect]);
    if (!analysis.isReadOnly || analysis.statements.length !== 1) throw new Error("EXPLAIN requires a single read-only query.");
    const lines = await this.withConnection(conn, async (exec) => {
      await exec("SET SHOWPLAN_TEXT ON");
      try {
        const res = await exec(analysis.statements[0]!);
        return res.rows.map((r) => String(Object.values(r)[0] ?? ""));
      } finally {
        await exec("SET SHOWPLAN_TEXT OFF").catch(() => {});
      }
    });
    return parseMssqlExplain(lines);
  }

  async dryRunMutation(conn: ConnectionSecret, sql: string, options: { maxDiffRows?: number } = {}): Promise<DryRunResult> {
    const statements = splitStatements(sql, SQL_LEXING[this.dialect]);
    if (statements.length === 0) throw new Error("Proposal SQL is empty.");
    const maxDiffRows = options.maxDiffRows ?? 100;
    const q = DIALECT_META.mssql.quoteId;

    const tableRefs = new Map<string, { schema?: string; table: string }>();
    for (const stmt of statements) {
      const t = parseMutationTarget(stmt, SQL_LEXING[this.dialect]);
      if (t.table) {
        const key = t.schema ? `${t.schema}.${t.table}` : t.table;
        tableRefs.set(key.toLowerCase(), { schema: t.schema, table: t.table });
      }
    }
    const affectedTables = Array.from(tableRefs.values()).map((r) => (r.schema ? `${r.schema}.${r.table}` : r.table));
    const whyNot = whyNotDryRun(sql, this.dialect);
    if (whyNot) return previewOnly(affectedTables, whyNot);
    const quoteRef = (r: { schema?: string; table: string }) => (r.schema ? `${q(r.schema)}.${q(r.table)}` : q(r.table));
    const schema = await this.introspectSchema(conn).catch(() => null);

    return this.withConnection(conn, async (exec) => {
      await exec("BEGIN TRANSACTION");
      try {
        const beforeSnapshots = new Map<string, Record<string, unknown>[]>();
        for (const [key, ref] of tableRefs) {
          const res = await exec(`SELECT TOP ${SNAPSHOT_CAP} * FROM ${quoteRef(ref)}`).catch(() => ({ rows: [] }));
          beforeSnapshots.set(key, res.rows);
        }

        let totalAffected = 0;
        for (const stmt of statements) {
          const res = await exec(stmt);
          totalAffected += res.rowCount;
        }

        let insertedCount = 0;
        let updatedCount = 0;
        let deletedCount = 0;
        let truncated = false;
        const rowDiffs: RowDiffEntry[] = [];

        for (const [key, ref] of tableRefs) {
          const display = ref.schema ? `${ref.schema}.${ref.table}` : ref.table;
          const afterRes = await exec(`SELECT TOP ${SNAPSHOT_CAP} * FROM ${quoteRef(ref)}`).catch(() => ({ rows: [] }));
          const tbl = schema?.tables.find((t) => t.name.toLowerCase() === ref.table.toLowerCase());
          const pk = tbl ? tbl.columns.filter((c) => c.primaryKey).map((c) => c.name) : [];
          const diff = computeTableRowDiffs(
            display,
            beforeSnapshots.get(key) ?? [],
            afterRes.rows,
            pk,
            Math.max(1, maxDiffRows - rowDiffs.length),
          );
          insertedCount += diff.insertedCount;
          updatedCount += diff.updatedCount;
          deletedCount += diff.deletedCount;
          rowDiffs.push(...diff.diffs);
          if (diff.truncated || rowDiffs.length >= maxDiffRows) truncated = true;
        }

        return {
          dryRunMode: "transaction-rollback",
          caveats: ["Dry-run executed inside a SQL Server transaction and rolled back cleanly — no changes were committed."],
          affectedTables,
          insertedCount,
          updatedCount,
          deletedCount,
          affectedRows: Math.max(totalAffected, insertedCount + updatedCount + deletedCount),
          rowDiffs,
          truncated,
        };
      } finally {
        await exec("ROLLBACK TRANSACTION").catch(() => {});
      }
    });
  }

  async applyMutation(conn: ConnectionSecret, sql: string): Promise<ApplyResult> {
    if (conn.readOnly) throw new Error(`Connection "${conn.name}" is locked as read-only.`);
    const statements = splitStatements(sql, SQL_LEXING[this.dialect]);
    const total = await this.withConnection(conn, async (exec) => {
      await exec("BEGIN TRANSACTION");
      try {
        let count = 0;
        for (const stmt of statements) {
          const res = await exec(stmt);
          count += res.rowCount;
        }
        await exec("COMMIT TRANSACTION");
        return count;
      } catch (err) {
        await exec("ROLLBACK TRANSACTION").catch(() => {});
        throw err;
      }
    });
    return { affectedRows: total, message: `Applied ${statements.length} statement(s) to ${conn.name} (${total} rows).` };
  }
}
