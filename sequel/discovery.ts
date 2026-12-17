import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { DIALECT_META, inferDialectFromTarget, isAlwaysReadOnly, type ConnectionSecret, type DbDialect } from "./model.ts";

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".nuxt",
  "target",
  ".venv",
  "venv",
  "vendor",
  "coverage",
  ".turbo",
  ".cache",
  "out",
]);

const ENV_FILES = [".env", ".env.local", ".env.development", ".env.test"];
const COMPOSE_FILES = ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"];
const SQLITE_MAGIC = "SQLite format 3\0";

function stableId(prefix: string, seed: string): string {
  const hash = createHash("sha1").update(seed).digest("hex").slice(0, 10);
  return `${prefix}-${hash}`;
}

function isMiradorStateSqlite(filePath: string): boolean {
  const miradorDb = resolve(join(homedir(), ".mirador", "state.sqlite"));
  return resolve(filePath) === miradorDb;
}

function hasSqliteMagic(filePath: string): boolean {
  let fd: number | null = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size < 16) return false;
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(16);
    const bytesRead = readSync(fd, buf, 0, 16, 0);
    return bytesRead === 16 && buf.toString("utf8") === SQLITE_MAGIC;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function discoverLocalDbFiles(workspaceFolder: string): ConnectionSecret[] {
  const found: ConnectionSecret[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 3 || found.length >= 16) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= 16) break;
      if (entry.name.startsWith(".") && entry.name !== ".mirador") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      const rel = relative(workspaceFolder, full);

      if (lower.endsWith(".sqlite") || lower.endsWith(".sqlite3") || lower.endsWith(".db")) {
        if (!hasSqliteMagic(full)) continue;
        found.push({
          id: stableId("sqlite", rel),
          name: basename(full),
          dialect: "sqlite",
          source: "sqlite-file",
          sourceDetail: rel,
          filePath: full,
          database: basename(full),
          readOnly: isMiradorStateSqlite(full),
        });
      } else if (lower.endsWith(".duckdb") || lower.endsWith(".ddb")) {
        found.push({
          id: stableId("duckdb", rel),
          name: basename(full),
          dialect: "duckdb",
          source: "duckdb-file",
          sourceDetail: rel,
          filePath: full,
          database: basename(full),
          readOnly: false,
        });
      }
    }
  };
  walk(workspaceFolder, 0);
  return found;
}

function parseDotEnv(content: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).replace(/^export\s+/, "").trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    } else {
      const hash = val.indexOf(" #");
      if (hash !== -1) val = val.slice(0, hash).trim();
    }
    if (key && val) vars[key] = val;
  }
  return vars;
}

function databaseFromUrl(rawUrl: string): string | undefined {
  try {
    const normalized = rawUrl.replace(/^[a-z0-9+.-]+:\/\//i, "http://");
    const u = new URL(normalized);
    const db = u.pathname.replace(/^\/+/, "");
    return db ? decodeURIComponent(db) : undefined;
  } catch {
    return undefined;
  }
}

function discoverEnvFiles(workspaceFolder: string): ConnectionSecret[] {
  const found: ConnectionSecret[] = [];
  const seenUrls = new Set<string>();

  for (const fileName of ENV_FILES) {
    const full = join(workspaceFolder, fileName);
    if (!existsSync(full)) continue;
    let content: string;
    try {
      content = readFileSync(full, "utf8");
    } catch {
      continue;
    }
    const vars = parseDotEnv(content);

    // 1. URL-based DB variables
    for (const [key, val] of Object.entries(vars)) {
      if (!/(?:DATABASE|DB|POSTGRES|PG|MYSQL|MARIADB|CLICKHOUSE|TURSO|LIBSQL|MSSQL|SQLSERVER|IMPALA|DUCKDB|SQLITE).*URL$/i.test(key) && key !== "DATABASE_URI" && key !== "DIRECT_URL") {
        continue;
      }
      let dialect = inferDialectFromTarget(val);
      if (!dialect && val.startsWith("file:")) {
        // Prisma SQLite `DATABASE_URL="file:./dev.db"`
        const relPath = val.replace(/^file:/i, "").replace(/^\/\//, "");
        const resolved = resolve(workspaceFolder, relPath);
        if (existsSync(resolved)) {
          const id = stableId("env", `${fileName}:${key}`);
          if (!seenUrls.has(resolved)) {
            seenUrls.add(resolved);
            found.push({
              id,
              name: `${key} (${fileName})`,
              dialect: "sqlite",
              source: "env",
              sourceDetail: `${fileName} · ${key}`,
              filePath: resolved,
              database: basename(resolved),
              readOnly: isMiradorStateSqlite(resolved),
            });
          }
        }
        continue;
      }
      if (!dialect) continue;
      if (seenUrls.has(val)) continue;
      seenUrls.add(val);

      const authToken =
        dialect === "libsql"
          ? vars.TURSO_AUTH_TOKEN || vars.LIBSQL_AUTH_TOKEN || vars.DATABASE_AUTH_TOKEN
          : undefined;

      found.push({
        id: stableId("env", `${fileName}:${key}`),
        name: `${key} (${fileName})`,
        dialect,
        source: "env",
        sourceDetail: `${fileName} · ${key}`,
        url: val,
        database: databaseFromUrl(val),
        ...(authToken ? { authToken } : {}),
        readOnly: isAlwaysReadOnly(dialect),
      });
    }

    // 2. Discrete PG* variables
    if (vars.PGHOST || vars.PGDATABASE) {
      const host = vars.PGHOST || "127.0.0.1";
      const port = vars.PGPORT ? Number(vars.PGPORT) : 5432;
      const database = vars.PGDATABASE || "postgres";
      const sig = `pg:${host}:${port}:${database}`;
      if (!seenUrls.has(sig)) {
        seenUrls.add(sig);
        found.push({
          id: stableId("env-pg", `${fileName}:${sig}`),
          name: `Postgres ${database} (${fileName})`,
          dialect: "postgres",
          source: "env",
          sourceDetail: `${fileName} · PG*`,
          host,
          port: Number.isFinite(port) ? port : 5432,
          database,
          username: vars.PGUSER || "postgres",
          password: vars.PGPASSWORD,
          readOnly: false,
        });
      }
    }

    // 3. Discrete MYSQL_* variables
    if (vars.MYSQL_HOST || vars.MYSQL_DATABASE) {
      const host = vars.MYSQL_HOST || "127.0.0.1";
      const port = vars.MYSQL_PORT ? Number(vars.MYSQL_PORT) : 3306;
      const database = vars.MYSQL_DATABASE || "mysql";
      const sig = `mysql:${host}:${port}:${database}`;
      if (!seenUrls.has(sig)) {
        seenUrls.add(sig);
        found.push({
          id: stableId("env-my", `${fileName}:${sig}`),
          name: `MySQL ${database} (${fileName})`,
          dialect: "mysql",
          source: "env",
          sourceDetail: `${fileName} · MYSQL_*`,
          host,
          port: Number.isFinite(port) ? port : 3306,
          database,
          username: vars.MYSQL_USER || "root",
          password: vars.MYSQL_PASSWORD || vars.MYSQL_ROOT_PASSWORD,
          readOnly: false,
        });
      }
    }
  }

  return found;
}

function parseComposeEnv(rawEnv: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(rawEnv)) {
    for (const item of rawEnv) {
      if (typeof item !== "string") continue;
      const eq = item.indexOf("=");
      if (eq > 0) out[item.slice(0, eq).trim()] = item.slice(eq + 1).trim();
    }
  } else if (rawEnv && typeof rawEnv === "object") {
    for (const [k, v] of Object.entries(rawEnv as Record<string, unknown>)) {
      if (v !== null && v !== undefined) out[k] = String(v);
    }
  }
  return out;
}

function parseHostPort(ports: unknown, containerPort: number): number {
  if (!Array.isArray(ports)) return containerPort;
  for (const p of ports) {
    if (typeof p === "string") {
      // Matches "5433:5432", "127.0.0.1:5433:5432", "5433:5432/tcp"
      const cleaned = p.replace(/\/(?:tcp|udp)$/i, "");
      const parts = cleaned.split(":");
      if (parts.length >= 2) {
        const target = Number(parts.at(-1));
        const host = Number(parts.at(-2));
        if (target === containerPort && Number.isFinite(host)) return host;
      }
    } else if (p && typeof p === "object") {
      const obj = p as { target?: number; published?: number | string };
      if (Number(obj.target) === containerPort && obj.published) {
        const host = Number(obj.published);
        if (Number.isFinite(host)) return host;
      }
    }
  }
  return containerPort;
}

function detectComposeDialect(image: string): DbDialect | null {
  const lower = image.toLowerCase();
  if (/(?:postgres|postgis|timescaledb|pgvector|cockroach)/.test(lower)) return "postgres";
  if (/mariadb/.test(lower)) return "mariadb";
  if (/mysql|percona/.test(lower)) return "mysql";
  if (/clickhouse/.test(lower)) return "clickhouse";
  if (/mssql|sql-server|sqlserver/.test(lower)) return "mssql";
  return null;
}

function discoverDockerCompose(workspaceFolder: string): ConnectionSecret[] {
  const found: ConnectionSecret[] = [];
  for (const fileName of COMPOSE_FILES) {
    const full = join(workspaceFolder, fileName);
    if (!existsSync(full)) continue;
    let doc: unknown;
    try {
      doc = Bun.YAML.parse(readFileSync(full, "utf8"));
    } catch {
      continue;
    }
    if (!doc || typeof doc !== "object") continue;
    const services = (doc as { services?: Record<string, unknown> }).services;
    if (!services || typeof services !== "object") continue;

    for (const [svcName, rawSvc] of Object.entries(services)) {
      if (!rawSvc || typeof rawSvc !== "object") continue;
      const svc = rawSvc as { image?: unknown; ports?: unknown; environment?: unknown };
      if (typeof svc.image !== "string") continue;
      const dialect = detectComposeDialect(svc.image);
      if (!dialect) continue;

      const env = parseComposeEnv(svc.environment);
      const defaultPort = DIALECT_META[dialect].defaultPort ?? 5432;
      const port = parseHostPort(svc.ports, defaultPort);

      let database: string | undefined;
      let username: string | undefined;
      let password: string | undefined;

      if (dialect === "postgres") {
        database = env.POSTGRES_DB || "postgres";
        username = env.POSTGRES_USER || "postgres";
        password = env.POSTGRES_PASSWORD;
      } else if (dialect === "mysql" || dialect === "mariadb") {
        database = env.MYSQL_DATABASE || env.MARIADB_DATABASE || "mysql";
        username = env.MYSQL_USER || env.MARIADB_USER || "root";
        password = env.MYSQL_PASSWORD || env.MARIADB_PASSWORD || env.MYSQL_ROOT_PASSWORD || env.MARIADB_ROOT_PASSWORD;
      } else if (dialect === "clickhouse") {
        database = env.CLICKHOUSE_DB || "default";
        username = env.CLICKHOUSE_USER || "default";
        password = env.CLICKHOUSE_PASSWORD;
      } else if (dialect === "mssql") {
        database = "master";
        username = "sa";
        password = env.MSSQL_SA_PASSWORD || env.SA_PASSWORD;
      }

      found.push({
        id: stableId("compose", `${fileName}:${svcName}`),
        name: `${svcName} (${fileName})`,
        dialect,
        source: "docker-compose",
        sourceDetail: `${fileName} · ${svcName}`,
        composeService: svcName,
        host: "127.0.0.1",
        port,
        database,
        username,
        password,
        readOnly: false,
      });
    }
  }
  return found;
}

/** Discovers local SQLite/DuckDB files, .env DB URLs/vars, and docker-compose database services in a workspace. */
export function discoverWorkspaceConnections(workspaceFolder: string): ConnectionSecret[] {
  if (!workspaceFolder || !existsSync(workspaceFolder)) return [];
  const all = [
    ...discoverLocalDbFiles(workspaceFolder),
    ...discoverEnvFiles(workspaceFolder),
    ...discoverDockerCompose(workspaceFolder),
  ];
  const deduped: ConnectionSecret[] = [];
  const seenIds = new Set<string>();
  for (const conn of all) {
    if (seenIds.has(conn.id)) continue;
    seenIds.add(conn.id);
    deduped.push(conn);
  }
  return deduped;
}
