import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ConnectionSecret } from "../model.ts";
import { SQL_LEXING } from "../sql-guard.ts";

export type ImpalaAuthMode = "kerberos" | "plain" | "none";

export interface ResolvedImpalaConfig {
  host: string;
  port: number;
  database: string;
  auth: ImpalaAuthMode;
  tls: boolean;
  caPath?: string;
  insecure: boolean;
  service: string;
  fqdn: string;
  principal?: string;
  krb5Config?: string;
  username?: string;
  password?: string;
  protocol: string;
}

const DEFAULT_IMPALA_PORT = 21050;
const DEFAULT_PROTOCOL = "HIVE_CLI_SERVICE_PROTOCOL_V6";

function expandHome(filePath: string): string {
  if (filePath === "~") return homedir();
  if (filePath.startsWith("~/")) return join(homedir(), filePath.slice(2));
  return filePath;
}

function parseBoolParam(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "1" || lower === "true" || lower === "yes" || lower === "require" || lower === "on") return true;
  if (lower === "0" || lower === "false" || lower === "no" || lower === "disable" || lower === "off") return false;
  return undefined;
}

function getParam(params: URLSearchParams, ...names: string[]): string | undefined {
  const lowered = new Set(names.map((n) => n.toLowerCase()));
  for (const [k, v] of params.entries()) {
    if (lowered.has(k.toLowerCase())) {
      const trimmed = v.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function parseAuthMode(raw: string | undefined, hasPassword: boolean): ImpalaAuthMode {
  if (!raw) return hasPassword ? "plain" : "kerberos";
  switch (raw.toLowerCase()) {
    case "kerberos":
    case "gssapi":
    case "krb5":
      return "kerberos";
    case "plain":
    case "ldap":
      return "plain";
    case "none":
    case "nosasl":
      return "none";
    default:
      throw new Error(`Unsupported Impala auth mode "${raw}". Use auth=kerberos, auth=plain, or auth=none.`);
  }
}

function normalizeProtocol(raw: string | undefined): string {
  if (!raw) return DEFAULT_PROTOCOL;
  const upper = raw.trim().toUpperCase();
  if (/^HIVE_CLI_SERVICE_PROTOCOL_V(?:[1-9]|10)$/.test(upper)) return upper;
  if (/^V(?:[1-9]|10)$/.test(upper)) return `HIVE_CLI_SERVICE_PROTOCOL_${upper}`;
  throw new Error(`Unsupported Impala HS2 protocol "${raw}". Expected V1..V10 (default V6).`);
}

/** Resolves an Impala ConnectionSecret (URL or host/port fields) into validated connection parameters. */
export function resolveImpala(conn: ConnectionSecret): ResolvedImpalaConfig {
  let host = conn.host?.trim() || "";
  let port = conn.port ?? DEFAULT_IMPALA_PORT;
  let database = conn.database?.trim() || "default";
  let username = conn.username?.trim() || undefined;
  let password = conn.password || undefined;
  let schemeTls = false;
  let tlsParam: boolean | undefined;
  let caPath: string | undefined;
  let insecure = false;
  let service = "impala";
  let fqdn: string | undefined;
  let principal: string | undefined;
  let krb5Config: string | undefined;
  let authRaw: string | undefined;
  let protocolRaw: string | undefined;

  if (conn.url) {
    const rawUrl = conn.url.trim();
    schemeTls = /^impalas:\/\//i.test(rawUrl);
    const normalized = rawUrl.replace(/^impalas?:\/\//i, "http://");
    let parsed: URL;
    try {
      parsed = new URL(normalized);
    } catch {
      throw new Error("Invalid Impala connection URL. Expected impala://host:21050/database?auth=kerberos&tls=require&ca=/path/to/ca.pem.");
    }
    if (parsed.hostname) host = parsed.hostname;
    if (parsed.port) {
      const n = Number(parsed.port);
      if (!Number.isInteger(n) || n < 1 || n > 65535) {
        throw new Error("Impala port must be a whole number from 1 to 65535.");
      }
      port = n;
    }
    if (parsed.pathname && parsed.pathname !== "/") {
      const db = decodeURIComponent(parsed.pathname.replace(/^\//, "").split("/")[0] ?? "").trim();
      if (db) database = db;
    }
    if (parsed.username) username = decodeURIComponent(parsed.username);
    if (parsed.password) password = decodeURIComponent(parsed.password);

    const params = parsed.searchParams;
    authRaw = getParam(params, "auth", "authMech", "auth_mechanism");
    tlsParam = parseBoolParam(getParam(params, "tls", "ssl"));
    const rawCa = getParam(params, "ca", "caPath", "sslrootcert");
    if (rawCa) caPath = expandHome(rawCa);

    const insecureParam = parseBoolParam(getParam(params, "insecure", "tlsInsecure"));
    const rejectUnauthorizedParam = parseBoolParam(getParam(params, "rejectUnauthorized"));
    if (insecureParam !== undefined) insecure = insecureParam;
    else if (rejectUnauthorizedParam !== undefined) insecure = !rejectUnauthorizedParam;

    service = getParam(params, "service", "krbServiceName") ?? service;
    fqdn = getParam(params, "fqdn", "krbHostFQDN");
    principal = getParam(params, "principal");
    const rawKrb5 = getParam(params, "krb5conf", "krb5Config");
    if (rawKrb5) {
      if (conn.source !== "manual") {
        throw new Error("Custom krb5conf URL parameters are only allowed on manually added Impala connections.");
      }
      krb5Config = expandHome(rawKrb5);
    }
    protocolRaw = getParam(params, "protocol");
  }

  if (!host) {
    throw new Error("Impala connection requires a host name.");
  }

  if (caPath && /\.(?:jks|p12|pfx)$/i.test(caPath)) {
    throw new Error(
      "Impala TLS expects a PEM CA certificate file, not a keystore. Convert a JKS truststore with: keytool -exportcert -rfc -keystore <truststore.jks> -alias <alias> -file ca.pem",
    );
  }

  const tlsFromConn = conn.tls === "require" ? true : conn.tls === "disable" ? false : undefined;
  const tls = tlsFromConn ?? tlsParam ?? (schemeTls || Boolean(caPath) || insecure);
  const auth = parseAuthMode(authRaw, Boolean(password));
  const protocol = normalizeProtocol(protocolRaw);

  return {
    host,
    port,
    database,
    auth,
    tls,
    ...(caPath ? { caPath } : {}),
    insecure,
    service,
    fqdn: fqdn || host,
    ...(principal ? { principal } : {}),
    ...(krb5Config ? { krb5Config } : {}),
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    protocol,
  };
}

/** Returns true when an Impala URL carries a custom `krb5conf` parameter (blocked on agent-drafted cards). */
export function urlSetsKrb5Config(rawUrl: string): boolean {
  try {
    const normalized = rawUrl.trim().replace(/^impalas?:\/\//i, "http://");
    const parsed = new URL(normalized);
    return getParam(parsed.searchParams, "krb5conf", "krb5Config") !== undefined;
  } catch {
    return /(?:[?&])krb5conf(?:ig)?=/i.test(rawUrl);
  }
}

/**
 * Validates a manually specified `krb5.conf` before passing it to MIT `libkrb5` via `KRB5_CONFIG`.
 * Rejects `[plugins]`, `module`, `include`, and `includedir` directives that could cause `libkrb5`
 * to `dlopen` arbitrary shared libraries or pull in untrusted files.
 */
export function validateKrb5ConfigFile(krb5Path: string): void {
  // MIT libkrb5 splits KRB5_CONFIG on `:` (on POSIX), so forbid colons in custom paths.
  if (krb5Path.includes(":")) {
    throw new Error(`Impala krb5.conf path must not contain ':': ${krb5Path}`);
  }
  if (!existsSync(krb5Path)) {
    throw new Error(`Impala krb5.conf file not found: ${krb5Path}`);
  }
  const st = statSync(krb5Path);
  if (!st.isFile()) {
    throw new Error(`Impala krb5.conf path must be a regular file: ${krb5Path}`);
  }
  const text = readFileSync(krb5Path, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (/^\[\s*plugins\s*\]/i.test(line)) {
      throw new Error(`Refusing custom krb5.conf with [plugins] section: ${krb5Path}`);
    }
    if (/^(?:include|includedir)\s+/i.test(line)) {
      throw new Error(`Refusing custom krb5.conf with include/includedir directive: ${krb5Path}`);
    }
    if (/(?:^|[{\s;])(?:module|plugin_base_dir)\s*=/i.test(line)) {
      throw new Error(`Refusing custom krb5.conf with plugin/module directive: ${krb5Path}`);
    }
  }
}

/**
 * Validates and normalizes an Impala query for `EXPLAIN`.
 * Blocks writes (including `EXPLAIN INSERT ...`), preserves a leading `EXPLAIN` (with or without leading comments),
 * and prepends `EXPLAIN ` only when the caller passed a bare read-only query.
 */
export function prepareImpalaExplainSql(sql: string, analyze: typeof import("../sql-guard.ts").analyzeSql): string {
  const analysis = analyze(sql, SQL_LEXING.impala);
  if (!analysis.isReadOnly || analysis.statements.length !== 1) {
    throw new Error("EXPLAIN requires a single read-only query.");
  }
  const stmt = analysis.statements[0]!;
  if (analysis.kinds[0] !== "EXPLAIN") {
    return `EXPLAIN ${stmt}`;
  }
  // Skip leading whitespace and SQL comments to verify the statement after EXPLAIN is also read-only.
  let i = 0;
  const n = stmt.length;
  while (i < n) {
    if (/\s/.test(stmt[i]!)) {
      i++;
    } else if (stmt[i] === "-" && stmt[i + 1] === "-") {
      i += 2;
      while (i < n && stmt[i] !== "\n" && stmt[i] !== "\r") i++;
    } else if (stmt[i] === "/" && stmt[i + 1] === "*") {
      i += 2;
      while (i < n - 1 && !(stmt[i] === "*" && stmt[i + 1] === "/")) i++;
      i += 2;
    } else {
      break;
    }
  }
  const afterExplain = stmt.slice(i).replace(/^EXPLAIN\b/i, "").trim();
  const inner = analyze(afterExplain, SQL_LEXING.impala);
  if (!inner.isReadOnly || inner.statements.length !== 1) {
    throw new Error("EXPLAIN requires a single read-only query.");
  }
  return stmt;
}

/** Stable pool/worker cache key for a resolved Impala connection (never logged or returned to UI). */
export function impalaWorkerKey(cfg: ResolvedImpalaConfig): string {
  return JSON.stringify([
    cfg.host,
    cfg.port,
    cfg.database,
    cfg.auth,
    cfg.tls,
    cfg.caPath ?? "",
    cfg.insecure,
    cfg.service,
    cfg.fqdn,
    cfg.principal ?? "",
    cfg.krb5Config ?? "",
    cfg.username ?? "",
    cfg.password ?? "",
    cfg.protocol,
  ]);
}
