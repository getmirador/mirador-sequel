import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseImpalaExplain } from "../explain-parser.ts";
import type { ConnectionSecret, ExplainPlan, QueryResult, SchemaInfo } from "../model.ts";
import { analyzeSql } from "../sql-guard.ts";
import {
  impalaWorkerKey,
  prepareImpalaExplainSql,
  resolveImpala,
  validateKrb5ConfigFile,
  type ResolvedImpalaConfig,
} from "./impala-config.ts";
import { ensureKerberosAddonDir } from "./impala-krb5.ts";
import type { ApplyResult, DbAdapter, DryRunResult, QueryOptions } from "./types.ts";

const DEFAULT_MAX_ROWS = 200;
const DEFAULT_QUERY_TIMEOUT_MS = 60_000;
const CONNECT_TIMEOUT_MS = 30_000;
const WORKER_SCRIPT = join(import.meta.dir, "impala-worker.ts");

interface RpcResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: { message?: string; code?: string };
}

export interface ImpalaWorkerClient {
  call<T>(op: string, payload: Record<string, unknown>, timeoutMs: number): Promise<T>;
  close(): Promise<void>;
  readonly alive: boolean;
}

class ChildProcessWorker implements ImpalaWorkerClient {
  private readonly proc: ReturnType<typeof Bun.spawn>;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private nextId = 1;
  private stderrTail = "";
  private closed = false;
  private chain: Promise<void> = Promise.resolve();

  constructor(scriptPath: string, env: Record<string, string | undefined>) {
    this.proc = Bun.spawn([process.execPath, "--no-env-file", scriptPath], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env,
    });
    void this.readStdout();
    void this.readStderr();
    void this.proc.exited.then((code) => {
      this.closed = true;
      const tail = this.stderrTail.trim();
      const err = new Error(`Impala worker exited unexpectedly (code ${code})${tail ? `: ${tail.slice(-300)}` : "."}`);
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      this.pending.clear();
    });
  }

  get alive(): boolean {
    return !this.closed;
  }

  private async readStdout(): Promise<void> {
    const stdout = this.proc.stdout;
    if (!stdout || typeof stdout === "number") return;
    const reader = stdout.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        while (true) {
          const nl = buf.indexOf("\n");
          if (nl === -1) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let msg: RpcResponse;
          try {
            msg = JSON.parse(line) as RpcResponse;
          } catch {
            continue;
          }
          const entry = this.pending.get(msg.id);
          if (!entry) continue;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.ok) {
            entry.resolve(msg.result);
          } else {
            const err = new Error(msg.error?.message || "Impala worker request failed.");
            if (msg.error?.code) (err as Error & { code?: string }).code = msg.error.code;
            entry.reject(err);
          }
        }
      }
    } catch {
      // Process exited; `proc.exited` rejects any pending calls.
    }
  }

  private async readStderr(): Promise<void> {
    const stderr = this.proc.stderr;
    if (!stderr || typeof stderr === "number") return;
    const reader = stderr.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        this.stderrTail = (this.stderrTail + decoder.decode(value, { stream: true })).slice(-2000);
      }
    } catch {
      // Ignore stream shutdown errors.
    }
  }

  call<T>(op: string, payload: Record<string, unknown>, timeoutMs: number): Promise<T> {
    const run = async (): Promise<T> => {
      if (this.closed) throw new Error("Impala worker is no longer running.");
      const id = this.nextId++;
      const line = `${JSON.stringify({ id, op, ...payload })}\n`;
      const stdin = this.proc.stdin;
      if (!stdin || typeof stdin === "number") throw new Error("Impala worker stdin is unavailable.");

      const responsePromise = new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          this.forceKill();
          reject(new Error(`Impala ${op} timed out after ${Math.round(timeoutMs / 1000)}s.`));
        }, timeoutMs + 5_000);
        this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      });

      try {
        stdin.write(line);
        await stdin.flush();
      } catch (err) {
        const entry = this.pending.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(id);
        }
        throw err instanceof Error ? err : new Error(String(err));
      }

      return responsePromise;
    };

    const next = this.chain.then(run, run);
    this.chain = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private forceKill(): void {
    this.closed = true;
    try {
      this.proc.kill();
    } catch {
      // Already exited.
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.call("close", {}, 2_000),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2_000);
        }),
      ]);
    } catch {
      // Ignore errors while shutting down.
    } finally {
      if (timer) clearTimeout(timer);
    }
    this.forceKill();
  }
}

export interface ImpalaAdapterOptions {
  ensureKrb5?: () => Promise<string>;
  createWorker?: (env: Record<string, string | undefined>, cfg: ResolvedImpalaConfig) => ImpalaWorkerClient;
  workerScript?: string;
}

function childEnvFor(cfg: ResolvedImpalaConfig): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.SEQUEL_KRB5_DIR;
  delete env.SEQUEL_KRB5_BUNDLE_URL;
  delete env.SEQUEL_KRB5_BUNDLE_SHA256;
  delete env.SEQUEL_KRB5_CACHE_DIR;
  if (cfg.krb5Config) {
    validateKrb5ConfigFile(cfg.krb5Config);
    env.KRB5_CONFIG = cfg.krb5Config;
  } else if (!env.KRB5_CONFIG && existsSync("/etc/krb5.conf")) {
    env.KRB5_CONFIG = "/etc/krb5.conf";
  }
  return env;
}

function isRetryableSessionDrop(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /worker exited|no longer running|worker is not connected|ECONNRESET|EPIPE|broken pipe|socket closed|Connection closed|Invalid session (?:id|handle)|Session closed/i.test(msg);
}

/**
 * Read-only Apache Impala adapter speaking binary HiveServer2 over an isolated Bun child process
 * so native Kerberos libraries and KRB5_CONFIG stay outside Mirador's host process.
 */
export class ImpalaAdapter implements DbAdapter {
  readonly dialect = "impala" as const;
  private readonly workers = new Map<string, Promise<ImpalaWorkerClient>>();
  private readonly ensureKrb5: () => Promise<string>;
  private readonly createWorker: (env: Record<string, string | undefined>, cfg: ResolvedImpalaConfig) => ImpalaWorkerClient;

  constructor(options: ImpalaAdapterOptions = {}) {
    this.ensureKrb5 = options.ensureKrb5 ?? (() => ensureKerberosAddonDir());
    const script = options.workerScript ?? WORKER_SCRIPT;
    this.createWorker = options.createWorker ?? ((env) => new ChildProcessWorker(script, env));
  }

  private async openWorker(cfg: ResolvedImpalaConfig): Promise<ImpalaWorkerClient> {
    const kerberosAddonDir = cfg.auth === "kerberos" ? await this.ensureKrb5() : undefined;
    const worker = this.createWorker(childEnvFor(cfg), cfg);
    try {
      await worker.call(
        "connect",
        { config: cfg, ...(kerberosAddonDir ? { kerberosAddonDir } : {}), timeoutMs: CONNECT_TIMEOUT_MS },
        CONNECT_TIMEOUT_MS,
      );
      return worker;
    } catch (err) {
      await worker.close().catch(() => {});
      throw err;
    }
  }

  private async acquireWorker(cfg: ResolvedImpalaConfig): Promise<{ key: string; worker: ImpalaWorkerClient; reused: boolean }> {
    const key = impalaWorkerKey(cfg);
    const existing = this.workers.get(key);
    if (existing) {
      try {
        const worker = await existing;
        if (worker.alive) return { key, worker, reused: true };
      } catch {
        // Evict failed pending worker below.
      }
      if (this.workers.get(key) === existing) this.workers.delete(key);
    }

    const opening = this.openWorker(cfg);
    this.workers.set(key, opening);
    try {
      const worker = await opening;
      return { key, worker, reused: false };
    } catch (err) {
      if (this.workers.get(key) === opening) this.workers.delete(key);
      throw err;
    }
  }

  private async dropWorker(key: string, worker?: ImpalaWorkerClient): Promise<void> {
    const existing = this.workers.get(key);
    if (!worker) {
      if (existing) {
        this.workers.delete(key);
        const resolved = await existing.catch(() => null);
        await resolved?.close().catch(() => {});
      }
      return;
    }
    if (existing) {
      const resolved = await existing.catch(() => null);
      if (resolved === worker && this.workers.get(key) === existing) {
        this.workers.delete(key);
      }
    }
    await worker.close().catch(() => {});
  }

  private async withWorker<T>(conn: ConnectionSecret, work: (worker: ImpalaWorkerClient, cfg: ResolvedImpalaConfig) => Promise<T>): Promise<T> {
    const cfg = resolveImpala(conn);
    const first = await this.acquireWorker(cfg);
    try {
      return await work(first.worker, cfg);
    } catch (err) {
      if (!first.worker.alive || isRetryableSessionDrop(err)) {
        await this.dropWorker(first.key, first.worker);
        if (first.reused) {
          const fresh = await this.acquireWorker(cfg);
          try {
            return await work(fresh.worker, cfg);
          } catch (retryErr) {
            if (!fresh.worker.alive) await this.dropWorker(fresh.key, fresh.worker);
            throw retryErr;
          }
        }
      }
      throw err;
    }
  }

  async testConnection(conn: ConnectionSecret): Promise<{ ok: boolean; version?: string; latencyMs: number }> {
    const start = performance.now();
    const res = await this.withWorker(conn, (worker) =>
      worker.call<{ ok: boolean; version?: string; latencyMs?: number }>("test", { timeoutMs: CONNECT_TIMEOUT_MS }, CONNECT_TIMEOUT_MS),
    );
    return {
      ok: true,
      version: res.version || "Impala",
      latencyMs: Math.round(performance.now() - start),
    };
  }

  async introspectSchema(conn: ConnectionSecret): Promise<SchemaInfo> {
    return this.withWorker(conn, (worker, cfg) =>
      worker.call<SchemaInfo>("schema", { database: cfg.database, timeoutMs: DEFAULT_QUERY_TIMEOUT_MS }, DEFAULT_QUERY_TIMEOUT_MS),
    );
  }

  async runReadOnlyQuery(conn: ConnectionSecret, sql: string, options: QueryOptions = {}): Promise<QueryResult> {
    const analysis = analyzeSql(sql, { doubleQuoteBackslashEscape: true });
    if (!analysis.isReadOnly) {
      throw new Error(analysis.reason ?? "Only read-only queries are allowed in db_query.");
    }
    if (analysis.statements.length !== 1) {
      throw new Error("db_query runs one read-only statement at a time.");
    }
    const maxRows = Math.min(1000, Math.max(1, options.maxRows ?? DEFAULT_MAX_ROWS));
    const timeoutMs = options.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
    return this.withWorker(conn, (worker) =>
      worker.call<QueryResult>("query", { sql: analysis.statements[0]!, maxRows, timeoutMs }, timeoutMs),
    );
  }

  async explainQuery(conn: ConnectionSecret, sql: string): Promise<ExplainPlan> {
    const explainSql = prepareImpalaExplainSql(sql, analyzeSql);
    const { lines } = await this.withWorker(conn, (worker) =>
      worker.call<{ lines: string[] }>("explain", { sql: explainSql, timeoutMs: DEFAULT_QUERY_TIMEOUT_MS }, DEFAULT_QUERY_TIMEOUT_MS),
    );
    return parseImpalaExplain(lines);
  }

  async dryRunMutation(_conn: ConnectionSecret, _sql: string): Promise<DryRunResult> {
    throw new Error("Impala connections are read-only in Sequel.");
  }

  async applyMutation(_conn: ConnectionSecret, _sql: string): Promise<ApplyResult> {
    throw new Error("Impala connections are read-only in Sequel.");
  }

  async release(conn: ConnectionSecret): Promise<void> {
    try {
      const key = impalaWorkerKey(resolveImpala(conn));
      await this.dropWorker(key);
    } catch {
      // Invalid config never opened a worker.
    }
  }

  async close(): Promise<void> {
    const keys = [...this.workers.keys()];
    await Promise.all(keys.map((key) => this.dropWorker(key)));
  }
}
