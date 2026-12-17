/**
 * Isolated Bun child process that owns one Impala HS2 session.
 * Native Kerberos libraries and KRB5_CONFIG stay inside this child process, never in Mirador's host.
 * Communicates with `sequel/drivers/impala.ts` via newline-delimited JSON on stdin/stdout.
 */

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import type { ColumnInfo, QueryResult, SchemaInfo, TableInfo } from "../model.ts";
import { analyzeSql } from "../sql-guard.ts";
import {
  createSaslChunkUnwrapper,
  decodeHiveResult,
  parseKlistPrincipal,
  wholeSaslFrames,
  type HiveRowSetLike,
  type HiveTableSchemaLike,
} from "./impala-codec.ts";
import { prepareImpalaExplainSql, type ResolvedImpalaConfig } from "./impala-config.ts";
import { ensureKerberosAddonDir, loadKerberosModule } from "./impala-krb5.ts";

// Keep stdout strictly reserved for JSON-line RPC responses.
const stderrLog = (...args: unknown[]) => {
  process.stderr.write(`${args.map((a) => (typeof a === "string" ? a : String(a))).join(" ")}\n`);
};
console.log = stderrLog;
console.info = stderrLog;
console.debug = stderrLog;

const DEFAULT_IDLE_MS = Number(process.env.SEQUEL_IMPALA_IDLE_MS || 5 * 60_000);
const POLL_INTERVAL_MS = 100;

interface WorkerRequest {
  id: number;
  op: "connect" | "test" | "schema" | "query" | "explain" | "close";
  config?: ResolvedImpalaConfig;
  kerberosAddonDir?: string;
  database?: string;
  sql?: string;
  maxRows?: number;
  timeoutMs?: number;
}

interface WorkerResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: { message: string; code?: string };
}

interface HiveOperationLike {
  hasResultSet: boolean;
  state: number;
  setMaxRows(maxRows: number): void;
  status(progress?: boolean): Promise<{ operationState?: number; errorMessage?: string; hasResultSet?: boolean }>;
  fetch(): Promise<unknown>;
  hasMoreRows(): boolean;
  getSchema(): HiveTableSchemaLike | null;
  getData(): HiveRowSetLike[];
  cancel(): Promise<unknown>;
  close(): Promise<unknown>;
}

interface HiveSessionLike {
  executeStatement(sql: string, options?: { runAsync?: boolean }): Promise<HiveOperationLike>;
  getTables(req: { schemaName?: string }): Promise<HiveOperationLike>;
  getColumns(req: { schemaName?: string }): Promise<HiveOperationLike>;
  close(): Promise<unknown>;
}

interface ThriftConnectionLike {
  connected?: boolean;
  connection?: {
    destroyed?: boolean;
    on?(event: string, listener: (...args: unknown[]) => void): void;
    destroy?(): void;
  };
  on?(event: string, listener: (...args: unknown[]) => void): void;
  end?(): void;
  destroy?(): void;
}

interface HiveClientLike {
  connection?: { getConnection?(): ThriftConnectionLike };
  openSession(req: { client_protocol: number; configuration?: Record<string, string> }): Promise<HiveSessionLike>;
  close?(): Promise<unknown> | void;
  on?(event: string, listener: (...args: unknown[]) => void): void;
}

const require = createRequire(import.meta.url);
let patchesApplied = false;

/**
 * Applies two fixes to `hive-driver@1.0.1` inside this worker process:
 * 1. Reassembles split/coalesced Thrift SASL frames on both TLS and TCP transports.
 * 2. Uses FETCH_NEXT on the initial fetch (Impala rejects FETCH_FIRST without result caching).
 */
function applyHiveDriverPatches(): void {
  if (patchesApplied) return;
  const wrapped = new WeakMap<Function, Function>();

  for (const modPath of [
    "hive-driver/dist/connection/transports/TlsTransport",
    "hive-driver/dist/connection/transports/TcpTransport",
  ]) {
    const Transport = require(modPath).default;
    const origAdd = Transport.prototype.addListener;
    const origRemove = Transport.prototype.removeListener;
    Transport.prototype.addListener = function (eventName: string, listener: Function) {
      if (eventName !== "data" || listener.name !== "onData") return origAdd.call(this, eventName, listener);
      const framed = wholeSaslFrames(listener as (frame: Buffer) => void);
      wrapped.set(listener, framed);
      return origAdd.call(this, eventName, framed);
    };
    Transport.prototype.removeListener = function (eventName: string, listener: Function) {
      return origRemove.call(this, eventName, wrapped.get(listener) ?? listener);
    };
  }

  const HiveOperation = require("hive-driver/dist/HiveOperation").default;
  HiveOperation.prototype.firstFetch = HiveOperation.prototype.nextFetch;
  patchesApplied = true;
}

/**
 * Unlike `hive-driver`'s `NoSaslAuthentication` (which resolves synchronously before the TCP/TLS socket
 * connects, hiding ECONNREFUSED and TLS handshake errors behind a hang), this waits for `connect`/`secureConnect`.
 */
function createWaitingNoSaslAuth() {
  const thrift = require("thrift");
  return {
    authenticate(transport: {
      connect(): void;
      setOptions(k: string, v: unknown): void;
      addListener(ev: string, fn: (...args: unknown[]) => void): void;
      removeListener(ev: string, fn: (...args: unknown[]) => void): void;
      end(): void;
    }) {
      return new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          transport.removeListener("connect", onConnect);
          transport.removeListener("error", onError);
          transport.removeListener("close", onClose);
        };
        const onConnect = () => {
          if (settled) return;
          settled = true;
          cleanup();
          transport.setOptions("transport", thrift.TBufferedTransport);
          resolve(transport);
        };
        const onError = (err: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          try {
            transport.end();
          } catch {
            // Ignore close errors after connect failure.
          }
          reject(err instanceof Error ? err : new Error(String(err)));
        };
        const onClose = () => {
          onError(new Error("Impala socket closed before connecting."));
        };
        transport.connect();
        transport.addListener("connect", onConnect);
        transport.addListener("error", onError);
        transport.addListener("close", onClose);
      });
    },
  };
}

async function detectActiveKerberosPrincipal(): Promise<string> {
  const klistBin = Bun.which("klist");
  if (!klistBin) {
    throw new Error("Could not find `klist` to read your Kerberos principal. Pass `?principal=user@REALM` in the Impala URL or install Kerberos tools.");
  }

  const check = Bun.spawn([klistBin, "-s"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  const checkCode = await check.exited;
  if (checkCode !== 0) {
    throw new Error("No active Kerberos ticket found. Run `kinit` in your terminal and try again.");
  }

  const list = Bun.spawn([klistBin], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, code] = await Promise.all([new Response(list.stdout).text(), list.exited]);
  if (code !== 0) {
    throw new Error("Could not read your Kerberos ticket cache via `klist`. Run `kinit` in your terminal and try again.");
  }
  const principal = parseKlistPrincipal(stdout);
  if (!principal) {
    throw new Error("Could not determine your Kerberos principal from `klist`. Pass `?principal=user@REALM` in the Impala URL.");
  }
  return principal;
}

function loadCaPem(caPath: string): Buffer {
  if (!existsSync(caPath)) {
    throw new Error(`Impala CA certificate file not found: ${caPath}`);
  }
  const pem = readFileSync(caPath);
  if (!pem.toString("utf8").includes("BEGIN CERTIFICATE")) {
    throw new Error(`Impala CA file does not look like a PEM certificate: ${caPath}`);
  }
  return pem;
}

let activeClient: HiveClientLike | null = null;
let activeSession: HiveSessionLike | null = null;
let activeThriftConn: ThriftConnectionLike | null = null;
let activeConfig: ResolvedImpalaConfig | null = null;
let transportFailure: Error | null = null;
let closingIntentionally = false;
const abortListeners = new Set<(err: Error) => void>();

let hiveModule: any = null;
let saslStreamTransport: any = null;

function notifyTransportFailure(err: Error): void {
  if (closingIntentionally) return;
  transportFailure ??= err;
  activeSession = null;
  activeClient = null;
  activeThriftConn = null;
  activeConfig = null;
  for (const listener of [...abortListeners]) {
    listener(transportFailure);
  }
  abortListeners.clear();
}

function raceWithTimeoutAndAbort<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (transportFailure) return Promise.reject(transportFailure);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: ((err: Error) => void) | undefined;

  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      onAbort = (err: Error) => reject(err);
      abortListeners.add(onAbort);
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s.`)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
    if (onAbort) abortListeners.delete(onAbort);
  });
}

function ensureHive() {
  if (!hiveModule) {
    applyHiveDriverPatches();
    hiveModule = require("hive-driver");
  }
  return hiveModule;
}

/**
 * Thrift transport for SASL-authenticated binary HS2 connections:
 * writes 4-byte length-prefixed frames like TFramedTransport, and reads unwrapped SASL chunks into a
 * continuous TBufferedTransport stream so responses > 128 KiB spanning multiple chunks decode cleanly.
 */
function ensureSaslStreamTransport() {
  if (saslStreamTransport) return saslStreamTransport;
  const thrift = require("thrift");
  const TFramedTransport = thrift.TFramedTransport;
  const TBufferedTransport = thrift.TBufferedTransport;

  function TSaslStreamTransport(this: unknown, buffer?: Buffer, callback?: unknown) {
    return TFramedTransport.call(this, buffer, callback);
  }
  Object.setPrototypeOf(TSaslStreamTransport.prototype, TFramedTransport.prototype);
  (TSaslStreamTransport as unknown as { receiver: unknown }).receiver = (callback: unknown, seqid: unknown) => {
    const feed = TBufferedTransport.receiver(callback, seqid);
    return createSaslChunkUnwrapper(feed);
  };
  saslStreamTransport = TSaslStreamTransport;
  return saslStreamTransport;
}

/**
 * Wraps a `hive-driver` SASL auth provider (`KerberosTcpAuthentication` / `PlainTcpAuthentication`)
 * so a clean TCP/TLS FIN (`"close"`) during handshake rejects immediately instead of hanging 30s.
 */
function wrapAuthWithCloseGuard(inner: { authenticate(transport: unknown): Promise<unknown> }) {
  return {
    authenticate(transport: {
      addListener(ev: string, fn: (...args: unknown[]) => void): void;
      removeListener(ev: string, fn: (...args: unknown[]) => void): void;
      end(): void;
    }) {
      let onClose: (() => void) | undefined;
      const closedPromise = new Promise<never>((_, reject) => {
        onClose = () => reject(new Error("Impala socket closed during authentication."));
      });
      // Attach after inner.authenticate() calls transport.connect() synchronously to create the underlying socket.
      const authPromise = inner.authenticate(transport);
      if (onClose) {
        try {
          transport.addListener("close", onClose);
        } catch {
          // If connect() failed synchronously, authPromise will reject on its own.
        }
      }
      return Promise.race([authPromise, closedPromise]).finally(() => {
        if (onClose) {
          try {
            transport.removeListener("close", onClose);
          } catch {
            // Ignore cleanup errors on already-closed transport.
          }
        }
      });
    },
  };
}

function isTransportWritable(): boolean {
  return !transportFailure && Boolean(activeSession) && activeThriftConn?.connected !== false && !activeThriftConn?.connection?.destroyed;
}

/** Closes an HS2 operation only if the transport is still open, bounded by a short timeout so Thrift's offline_queue can never hang `finally`. */
async function safeCloseOp(op: HiveOperationLike): Promise<void> {
  if (!isTransportWritable()) return;
  await raceWithTimeoutAndAbort(op.close(), 2_000, "Impala closeOperation").catch(() => {});
}

/** Cancels an HS2 operation only if the transport is still open, bounded by a short timeout. */
async function safeCancelOp(op: HiveOperationLike): Promise<void> {
  if (!isTransportWritable()) return;
  await raceWithTimeoutAndAbort(op.cancel(), 2_000, "Impala cancelOperation").catch(() => {});
}

async function waitForOperation(operation: HiveOperationLike, timeoutMs: number): Promise<void> {
  const { TOperationState } = ensureHive().thrift.TCLIService_types;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      await safeCancelOp(operation);
      throw new Error(`Impala query timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }

    const status = await raceWithTimeoutAndAbort(operation.status(false), Math.min(remaining, 30_000), "Impala status check");
    const state = status.operationState ?? operation.state;
    if (state === TOperationState.FINISHED_STATE) return;
    if (
      state === TOperationState.ERROR_STATE ||
      state === TOperationState.CANCELED_STATE ||
      state === TOperationState.CLOSED_STATE ||
      state === TOperationState.UKNOWN_STATE
    ) {
      const detail = status.errorMessage?.trim();
      throw new Error(detail ? `Impala error: ${detail}` : `Impala operation ended in state ${state}.`);
    }

    await Bun.sleep(Math.min(POLL_INTERVAL_MS, Math.max(10, deadline - Date.now())));
  }
}

function rowCountIn(rowSets: HiveRowSetLike[]): number {
  let count = 0;
  for (const rs of rowSets) {
    const firstCol = rs.columns?.[0];
    if (!firstCol) continue;
    const vec =
      firstCol.boolVal ??
      firstCol.byteVal ??
      firstCol.i16Val ??
      firstCol.i32Val ??
      firstCol.i64Val ??
      firstCol.doubleVal ??
      firstCol.stringVal ??
      firstCol.binaryVal;
    count += vec?.values?.length ?? 0;
  }
  return count;
}

async function fetchOperationRows(
  operation: HiveOperationLike,
  maxRows: number,
  timeoutMs: number,
): Promise<{ columns: QueryResult["columns"]; rows: Record<string, unknown>[]; truncated: boolean }> {
  const deadline = Date.now() + timeoutMs;
  if (!operation.hasResultSet) {
    return { columns: [], rows: [], truncated: false };
  }

  const targetRows = maxRows + 1;
  operation.setMaxRows(Math.min(1000, targetRows));

  while (rowCountIn(operation.getData()) < targetRows) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      await safeCancelOp(operation);
      throw new Error(`Impala fetch timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    const before = rowCountIn(operation.getData());
    await raceWithTimeoutAndAbort(operation.fetch(), remaining, "Impala fetch");
    if (!operation.hasMoreRows()) break;
    // Streaming Impala scans can occasionally return a 0-row batch with hasMoreRows=true; pause briefly before polling again.
    if (rowCountIn(operation.getData()) === before) {
      await Bun.sleep(Math.min(50, Math.max(10, deadline - Date.now())));
    }
  }

  return decodeHiveResult(operation.getSchema(), operation.getData(), maxRows);
}

async function closeActive(): Promise<void> {
  closingIntentionally = true;
  const session = activeSession;
  const client = activeClient;
  const thriftConn = activeThriftConn;
  activeSession = null;
  activeClient = null;
  activeThriftConn = null;
  activeConfig = null;
  transportFailure = null;
  abortListeners.clear();
  try {
    if (session && thriftConn?.connected !== false && !thriftConn?.connection?.destroyed) {
      await Promise.race([session.close().catch(() => {}), Bun.sleep(1_500)]);
    }
    if (client?.close) {
      await Promise.race([Promise.resolve(client.close()).catch(() => {}), Bun.sleep(500)]);
    }
    thriftConn?.destroy?.();
    thriftConn?.connection?.destroy?.();
  } finally {
    closingIntentionally = false;
  }
}

function watchTransportLifecycle(client: HiveClientLike): ThriftConnectionLike | null {
  const thriftConn = client.connection?.getConnection?.() ?? null;
  const onError = (err: unknown) => {
    const error = err instanceof Error ? err : new Error(String(err));
    stderrLog("Impala transport error:", error.message);
    notifyTransportFailure(error);
  };
  const onClose = () => {
    notifyTransportFailure(new Error("Impala socket closed."));
  };

  client.on?.("error", onError);
  thriftConn?.on?.("error", onError);
  thriftConn?.on?.("close", onClose);
  thriftConn?.connection?.on?.("error", onError);
  thriftConn?.connection?.on?.("close", onClose);
  return thriftConn;
}

async function handleConnect(config: ResolvedImpalaConfig, kerberosAddonDir?: string, timeoutMs = 30_000): Promise<{ connected: true }> {
  await closeActive();
  const hive = ensureHive();
  const { TCLIService, TCLIService_types } = hive.thrift;

  let authProvider: unknown;
  if (config.auth === "kerberos") {
    const addonDir = kerberosAddonDir || (await ensureKerberosAddonDir());
    const kerberosMod = loadKerberosModule(addonDir);
    const principal = config.principal || config.username || (await detectActiveKerberosPrincipal());
    const MongoKerberosAuthProcess = require("hive-driver/dist/connection/auth/helpers/MongoKerberosAuthProcess").default;
    authProvider = wrapAuthWithCloseGuard(
      new hive.auth.KerberosTcpAuthentication(
        { username: principal },
        new MongoKerberosAuthProcess({ fqdn: config.fqdn, service: config.service }, kerberosMod),
      ),
    );
  } else if (config.auth === "plain") {
    authProvider = wrapAuthWithCloseGuard(
      new hive.auth.PlainTcpAuthentication({
        username: config.username ?? "",
        password: config.password ?? "",
      }),
    );
  } else {
    authProvider = createWaitingNoSaslAuth();
  }

  const transportOptions: Record<string, unknown> = {};
  if (config.auth !== "none") {
    transportOptions.transport = ensureSaslStreamTransport();
  }
  if (config.tls) {
    transportOptions.ssl = true;
    transportOptions.rejectUnauthorized = !config.insecure;
    if (!isIP(config.host)) transportOptions.servername = config.host;
    if (config.caPath) transportOptions.ca = loadCaPem(config.caPath);
  }

  const client: HiveClientLike = new hive.HiveClient(TCLIService, TCLIService_types);
  client.on?.("error", (err: unknown) => {
    const error = err instanceof Error ? err : new Error(String(err));
    stderrLog("Impala transport error:", error.message);
    notifyTransportFailure(error);
  });

  const connected: HiveClientLike = await raceWithTimeoutAndAbort(
    (client as unknown as { connect: (...args: unknown[]) => Promise<HiveClientLike> }).connect(
      { host: config.host, port: config.port, options: transportOptions },
      new hive.connections.TcpConnection(),
      authProvider,
    ),
    timeoutMs,
    `Connecting to Impala ${config.host}:${config.port}`,
  );

  const thriftConn = watchTransportLifecycle(connected);

  const protocolEnum = TCLIService_types.TProtocolVersion[config.protocol];
  if (protocolEnum === undefined) {
    await Promise.resolve(connected.close?.()).catch(() => {});
    throw new Error(`Unknown HS2 protocol version: ${config.protocol}`);
  }

  let session: HiveSessionLike;
  try {
    session = await raceWithTimeoutAndAbort(
      connected.openSession({ client_protocol: protocolEnum }),
      timeoutMs,
      "Opening Impala session",
    );
  } catch (err) {
    await Promise.resolve(connected.close?.()).catch(() => {});
    thriftConn?.destroy?.();
    throw err;
  }

  activeClient = connected;
  activeSession = session;
  activeThriftConn = thriftConn;
  activeConfig = config;

  if (config.database && config.database !== "default") {
    const safeDb = `\`${config.database.replace(/`/g, "``")}\``;
    const op = await raceWithTimeoutAndAbort(
      session.executeStatement(`USE ${safeDb}`, { runAsync: true }),
      timeoutMs,
      `USE ${config.database}`,
    );
    try {
      await waitForOperation(op, timeoutMs);
    } catch (err) {
      await closeActive();
      throw err;
    } finally {
      await safeCloseOp(op);
    }
  }

  return { connected: true };
}

function requireSession(): { session: HiveSessionLike; config: ResolvedImpalaConfig } {
  if (transportFailure) {
    const err = transportFailure;
    transportFailure = null;
    throw err;
  }
  if (!activeSession || !activeConfig) {
    throw new Error("Impala worker is not connected.");
  }
  // Guard against Thrift's offline_queue blackhole if the coordinator or load balancer dropped an idle socket.
  if (activeThriftConn?.connected === false || activeThriftConn?.connection?.destroyed) {
    const err = new Error("Impala socket closed.");
    notifyTransportFailure(err);
    throw err;
  }
  return { session: activeSession, config: activeConfig };
}

async function handleTest(timeoutMs = 30_000): Promise<{ ok: true; version?: string; latencyMs: number }> {
  const { session } = requireSession();
  const start = performance.now();
  const op = await raceWithTimeoutAndAbort(session.executeStatement("SELECT version()", { runAsync: true }), timeoutMs, "SELECT version()");
  try {
    await waitForOperation(op, timeoutMs);
    const decoded = await fetchOperationRows(op, 1, timeoutMs);
    const firstRow = decoded.rows[0];
    const rawVersion = firstRow ? Object.values(firstRow)[0] : undefined;
    const firstLine = typeof rawVersion === "string" ? rawVersion.split(/\r?\n/)[0]?.trim() : undefined;
    return {
      ok: true,
      version: firstLine || "Impala",
      latencyMs: Math.round(performance.now() - start),
    };
  } catch (err) {
    if (err instanceof Error && /timed out/i.test(err.message)) {
      await closeActive();
    }
    throw err;
  } finally {
    await safeCloseOp(op);
  }
}

async function handleSchema(database?: string, timeoutMs = 60_000): Promise<SchemaInfo> {
  const { session, config } = requireSession();
  const db = database?.trim() || config.database || "default";
  const dbLower = db.toLowerCase();

  // Execute sequentially: binary Thrift over a single TCP/TLS socket cannot multiplex concurrent RPCs.
  const tablesOp = await raceWithTimeoutAndAbort(session.getTables({ schemaName: db }), timeoutMs, `GetTables ${db}`);
  let tableRows: Record<string, unknown>[];
  try {
    await waitForOperation(tablesOp, timeoutMs);
    tableRows = (await fetchOperationRows(tablesOp, 10_000, timeoutMs)).rows;
  } catch (err) {
    if (err instanceof Error && /timed out/i.test(err.message)) {
      await closeActive();
    }
    throw err;
  } finally {
    await safeCloseOp(tablesOp);
  }

  const colsOp = await raceWithTimeoutAndAbort(session.getColumns({ schemaName: db }), timeoutMs, `GetColumns ${db}`);
  let colRows: Record<string, unknown>[];
  try {
    await waitForOperation(colsOp, timeoutMs);
    colRows = (await fetchOperationRows(colsOp, 100_000, timeoutMs)).rows;
  } catch (err) {
    if (err instanceof Error && /timed out/i.test(err.message)) {
      await closeActive();
    }
    throw err;
  } finally {
    await safeCloseOp(colsOp);
  }

  const colsByTable = new Map<string, Array<{ ord: number; col: ColumnInfo }>>();
  for (const row of colRows) {
    // Impala returns TABLE_MD (rather than TABLE_SCHEM) on GetColumns; filter strictly to guard against LIKE wildcards.
    const rowSchema = String(row.TABLE_SCHEM ?? row.TABLE_MD ?? "").toLowerCase();
    if (rowSchema && rowSchema !== dbLower) continue;
    const tableName = String(row.TABLE_NAME ?? "");
    if (!tableName) continue;
    const list = colsByTable.get(tableName) ?? [];
    const isNullableStr = String(row.IS_NULLABLE ?? "").toUpperCase();
    const nullable = isNullableStr ? isNullableStr !== "NO" : Number(row.NULLABLE ?? 1) !== 0;
    list.push({
      ord: Number(row.ORDINAL_POSITION ?? list.length + 1),
      col: {
        name: String(row.COLUMN_NAME ?? ""),
        type: String(row.TYPE_NAME ?? "STRING"),
        nullable,
        primaryKey: false,
        defaultValue: row.COLUMN_DEF !== null && row.COLUMN_DEF !== undefined ? String(row.COLUMN_DEF) : null,
      },
    });
    colsByTable.set(tableName, list);
  }

  const tables: TableInfo[] = [];
  for (const row of tableRows) {
    const rowSchema = String(row.TABLE_SCHEM ?? row.TABLE_MD ?? "").toLowerCase();
    if (rowSchema && rowSchema !== dbLower) continue;
    const name = String(row.TABLE_NAME ?? "");
    if (!name) continue;
    const colEntries = colsByTable.get(name) ?? [];
    colEntries.sort((a, b) => a.ord - b.ord);
    tables.push({
      schema: String(row.TABLE_SCHEM ?? db),
      name,
      kind: String(row.TABLE_TYPE ?? "").toUpperCase().includes("VIEW") ? "view" : "table",
      columns: colEntries.map((entry) => entry.col),
      foreignKeys: [],
      indexes: [],
    });
  }
  tables.sort((a, b) => a.name.localeCompare(b.name));

  return {
    dialect: "impala",
    database: db,
    tables,
    fetchedAt: Date.now(),
  };
}

async function handleQuery(sql: string, maxRows = 200, timeoutMs = 60_000): Promise<QueryResult> {
  // Defense in depth: re-check read-only guard inside the worker process itself.
  const analysis = analyzeSql(sql, { doubleQuoteBackslashEscape: true });
  if (!analysis.isReadOnly || analysis.statements.length !== 1) {
    throw new Error(analysis.reason ?? "Only a single read-only query is allowed on Impala.");
  }
  const { session } = requireSession();
  const start = performance.now();
  const op = await raceWithTimeoutAndAbort(
    session.executeStatement(analysis.statements[0]!, { runAsync: true }),
    timeoutMs,
    "Impala query",
  );
  try {
    await waitForOperation(op, timeoutMs);
    const decoded = await fetchOperationRows(op, maxRows, timeoutMs);
    return {
      columns: decoded.columns,
      rows: decoded.rows,
      rowCount: decoded.rows.length,
      truncated: decoded.truncated,
      durationMs: Math.round(performance.now() - start),
      ...(decoded.truncated ? { notice: `Showing first ${maxRows} rows (more rows available; add LIMIT to narrow).` } : {}),
    };
  } catch (err) {
    if (err instanceof Error && /timed out/i.test(err.message)) {
      await closeActive();
    }
    throw err;
  } finally {
    await safeCloseOp(op);
  }
}

async function handleExplain(sql: string, timeoutMs = 60_000): Promise<{ lines: string[] }> {
  const explainSql = prepareImpalaExplainSql(sql, analyzeSql);
  const { session } = requireSession();
  const op = await raceWithTimeoutAndAbort(session.executeStatement(explainSql, { runAsync: true }), timeoutMs, "Impala EXPLAIN");
  try {
    await waitForOperation(op, timeoutMs);
    const decoded = await fetchOperationRows(op, 5_000, timeoutMs);
    const lines = decoded.rows.map((row) => {
      const firstVal = Object.values(row)[0];
      return firstVal === null || firstVal === undefined ? "" : String(firstVal);
    });
    return { lines };
  } catch (err) {
    if (err instanceof Error && /timed out/i.test(err.message)) {
      await closeActive();
    }
    throw err;
  } finally {
    await safeCloseOp(op);
  }
}

function sendResponse(resp: WorkerResponse): void {
  process.stdout.write(`${JSON.stringify(resp)}\n`);
}

let idleTimer: ReturnType<typeof setTimeout> | null = null;
let busy = false;

function armIdleTimer(): void {
  if (idleTimer) clearTimeout(idleTimer);
  if (busy || !Number.isFinite(DEFAULT_IDLE_MS) || DEFAULT_IDLE_MS <= 0) return;
  idleTimer = setTimeout(() => {
    void closeActive().finally(() => process.exit(0));
  }, DEFAULT_IDLE_MS);
}

async function dispatch(req: WorkerRequest): Promise<void> {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  busy = true;
  try {
    let result: unknown;
    switch (req.op) {
      case "connect":
        if (!req.config) throw new Error("Missing config for connect.");
        result = await handleConnect(req.config, req.kerberosAddonDir, req.timeoutMs);
        break;
      case "test":
        result = await handleTest(req.timeoutMs);
        break;
      case "schema":
        result = await handleSchema(req.database, req.timeoutMs);
        break;
      case "query":
        if (!req.sql) throw new Error("Missing sql for query.");
        result = await handleQuery(req.sql, req.maxRows, req.timeoutMs);
        break;
      case "explain":
        if (!req.sql) throw new Error("Missing sql for explain.");
        result = await handleExplain(req.sql, req.timeoutMs);
        break;
      case "close":
        await closeActive();
        sendResponse({ id: req.id, ok: true, result: { closed: true } });
        process.exit(0);
      default:
        throw new Error(`Unknown Impala worker op: ${String((req as { op?: unknown }).op)}`);
    }
    sendResponse({ id: req.id, ok: true, result });
  } catch (err) {
    const code = typeof (err as { code?: unknown } | null)?.code === "string" ? (err as { code: string }).code : undefined;
    const message = err instanceof Error ? err.message : String(err);
    sendResponse({ id: req.id, ok: false, error: { message, ...(code ? { code } : {}) } });
  } finally {
    busy = false;
    armIdleTimer();
  }
}

let queue: Promise<void> = Promise.resolve();
let stdinBuf = "";

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  stdinBuf += chunk;
  while (true) {
    const nl = stdinBuf.indexOf("\n");
    if (nl === -1) break;
    const line = stdinBuf.slice(0, nl).trim();
    stdinBuf = stdinBuf.slice(nl + 1);
    if (!line) continue;
    let req: WorkerRequest;
    try {
      req = JSON.parse(line) as WorkerRequest;
    } catch (err) {
      stderrLog("Invalid JSON request on stdin:", err instanceof Error ? err.message : String(err));
      continue;
    }
    queue = queue.then(() => dispatch(req));
  }
});

process.stdin.on("end", () => {
  queue = queue.finally(() => closeActive().finally(() => process.exit(0)));
});

armIdleTimer();
