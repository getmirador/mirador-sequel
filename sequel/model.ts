export type DbDialect =
  | "postgres"
  | "mysql"
  | "mariadb"
  | "sqlite"
  | "clickhouse"
  | "duckdb"
  | "libsql"
  | "mssql"
  | "impala";

export interface DialectMeta {
  id: DbDialect;
  label: string;
  badge: string;
  defaultPort?: number;
  supportsTransactionalDml: boolean;
  supportsTransactionalDdl: boolean;
  quoteId(identifier: string): string;
  sampleUrl: string;
}

const doubleQuote = (id: string) => `"${id.replace(/"/g, '""')}"`;
const backtickQuote = (id: string) => `\`${id.replace(/`/g, "``")}\``;
const bracketQuote = (id: string) => `[${id.replace(/]/g, "]]")}]`;

export const DIALECT_META: Record<DbDialect, DialectMeta> = {
  postgres: {
    id: "postgres",
    label: "PostgreSQL",
    badge: "PG",
    defaultPort: 5432,
    supportsTransactionalDml: true,
    supportsTransactionalDdl: true,
    quoteId: doubleQuote,
    sampleUrl: "postgres://user:pass@localhost:5432/mydb",
  },
  mysql: {
    id: "mysql",
    label: "MySQL",
    badge: "MySQL",
    defaultPort: 3306,
    supportsTransactionalDml: true,
    supportsTransactionalDdl: false,
    quoteId: backtickQuote,
    sampleUrl: "mysql://user:pass@localhost:3306/mydb",
  },
  mariadb: {
    id: "mariadb",
    label: "MariaDB",
    badge: "Maria",
    defaultPort: 3306,
    supportsTransactionalDml: true,
    supportsTransactionalDdl: false,
    quoteId: backtickQuote,
    sampleUrl: "mariadb://user:pass@localhost:3306/mydb",
  },
  sqlite: {
    id: "sqlite",
    label: "SQLite",
    badge: "SQLite",
    supportsTransactionalDml: true,
    supportsTransactionalDdl: true,
    quoteId: doubleQuote,
    sampleUrl: "sqlite:///path/to/app.sqlite",
  },
  clickhouse: {
    id: "clickhouse",
    label: "ClickHouse",
    badge: "CH",
    defaultPort: 8123,
    supportsTransactionalDml: false,
    supportsTransactionalDdl: false,
    quoteId: backtickQuote,
    sampleUrl: "clickhouse://default:pass@localhost:8123/default",
  },
  duckdb: {
    id: "duckdb",
    label: "DuckDB",
    badge: "Duck",
    supportsTransactionalDml: true,
    supportsTransactionalDdl: true,
    quoteId: doubleQuote,
    sampleUrl: "duckdb:///path/to/analytics.duckdb",
  },
  libsql: {
    id: "libsql",
    label: "LibSQL / Turso",
    badge: "Turso",
    defaultPort: 443,
    supportsTransactionalDml: true,
    supportsTransactionalDdl: false,
    quoteId: doubleQuote,
    sampleUrl: "libsql://mydb-org.turso.io",
  },
  mssql: {
    id: "mssql",
    label: "SQL Server",
    badge: "MSSQL",
    defaultPort: 1433,
    supportsTransactionalDml: true,
    supportsTransactionalDdl: true,
    quoteId: bracketQuote,
    sampleUrl: "mssql://sa:pass@localhost:1433/master",
  },
  impala: {
    id: "impala",
    label: "Impala",
    badge: "Impala",
    defaultPort: 21050,
    supportsTransactionalDml: false,
    supportsTransactionalDdl: false,
    quoteId: backtickQuote,
    sampleUrl: "impala://host:21050/default?auth=kerberos&tls=require&ca=/path/to/ca.pem",
  },
};

export type ConnectionSource = "sqlite-file" | "duckdb-file" | "env" | "docker-compose" | "manual";

/** Host-only connection configuration — NEVER serialized directly to UI or agents. */
export interface ConnectionSecret {
  id: string;
  name: string;
  dialect: DbDialect;
  source: ConnectionSource;
  sourceDetail?: string;
  composeService?: string;
  url?: string;
  filePath?: string;
  host?: string;
  port?: number;
  database?: string;
  username?: string;
  password?: string;
  authToken?: string;
  tls?: TlsMode;
  readOnly?: boolean;
}

export type TlsMode = "disable" | "prefer" | "require";

/** The dialects whose drivers take a TLS mode Sequel can set. */
export function takesTlsMode(dialect: DbDialect): boolean {
  return dialect === "postgres" || dialect === "mysql" || dialect === "mariadb" || dialect === "mssql";
}

/** Dialects Sequel only ever reads from (no dry-run or write proposals). */
export function isAlwaysReadOnly(dialect: DbDialect): boolean {
  return dialect === "impala";
}

/** What an agent knows of a database it asks the user to add. It never holds a password or token: the user types those on its card. */
export interface ConnectionDraft {
  dialect: DbDialect;
  name?: string;
  url?: string;
  filePath?: string;
  host?: string;
  port?: number;
  database?: string;
  username?: string;
  tls?: TlsMode;
  readOnly?: boolean;
}

/** What the user types on an agent's Add database card, out of the agent's sight; null when there's no field for it. */
export function secretTypedOnCard(draft: ConnectionDraft): "password" | "auth token" | null {
  if (draft.dialect === "libsql") return "auth token";
  if (draft.dialect === "sqlite" || draft.dialect === "duckdb" || draft.dialect === "impala" || draft.url) return null;
  return "password";
}

/** Redacted connection summary safe to send to the React view and MCP agents. */
export interface ConnectionPublic {
  id: string;
  name: string;
  dialect: DbDialect;
  source: ConnectionSource;
  sourceDetail?: string;
  redactedTarget: string;
  database?: string;
  readOnly: boolean;
  lastError?: string | null;
}

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  primaryKey: boolean;
  defaultValue?: string | null;
}

export interface ForeignKeyInfo {
  column: string;
  refSchema?: string;
  refTable: string;
  refColumn: string;
  name?: string;
}

export interface IndexInfo {
  name: string;
  columns: string[];
  unique: boolean;
}

export interface TableInfo {
  schema?: string;
  name: string;
  kind: "table" | "view";
  rowEstimate?: number | null;
  columns: ColumnInfo[];
  foreignKeys: ForeignKeyInfo[];
  indexes: IndexInfo[];
}

export interface SchemaInfo {
  dialect: DbDialect;
  database?: string;
  tables: TableInfo[];
  fetchedAt: number;
}

export interface QueryColumn {
  name: string;
  type?: string;
}

export interface QueryResult {
  columns: QueryColumn[];
  rows: Record<string, unknown>[];
  rowCount: number;
  truncated: boolean;
  durationMs: number;
  notice?: string;
}

export interface ExplainNode {
  id: string;
  operation: string;
  relation?: string;
  /** The name the query gave the relation, when it differs from the relation's own. */
  alias?: string;
  index?: string;
  detail?: string;
  cost?: number | null;
  estimatedRows?: number | null;
  actualRows?: number | null;
  actualTimeMs?: number | null;
  /** A likely bottleneck, also listed in the plan's warnings. */
  warning?: string;
  /** A hint that isn't a bottleneck. */
  note?: string;
  children: ExplainNode[];
}

export interface ExplainPlan {
  dialect: DbDialect;
  analyzed: boolean;
  totalCost?: number | null;
  executionTimeMs?: number | null;
  warnings: string[];
  root: ExplainNode[];
  rawText: string;
}

export type RowChangeKind = "insert" | "update" | "delete";

export interface RowDiffEntry {
  kind: RowChangeKind;
  table: string;
  key?: string;
  keyColumns?: string[];
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  changedColumns?: string[];
}

export type DryRunMode = "transaction-rollback" | "temp-copy" | "preview-only";

/** Pending, or failed and so worth another try: Apply and Reject still act on it. */
export function proposalIsOpen(proposal: Pick<MutationProposal, "status">): boolean {
  return proposal.status === "pending" || proposal.status === "failed";
}

export interface MutationProposal {
  id: string;
  connectionId: string;
  connectionName: string;
  dialect: DbDialect;
  sql: string;
  reason: string;
  statementKinds: string[];
  isDdl: boolean;
  dryRunMode: DryRunMode;
  caveats: string[];
  affectedTables: string[];
  insertedCount: number;
  updatedCount: number;
  deletedCount: number;
  affectedRows: number;
  rowDiffs: RowDiffEntry[];
  truncated: boolean;
  status: "pending" | "applied" | "rejected" | "failed";
  createdAt: number;
  resolvedAt?: number;
  applyError?: string;
  applyMessage?: string;
  rejectNote?: string;
  /** The conversation whose agent proposed it, which hears the outcome once, from its card. */
  proposedIn?: string;
  agentToldOutcome?: boolean;
}

export interface QueryHistoryEntry {
  id: string;
  connectionId: string;
  sql: string;
  ranAt: number;
  durationMs: number;
  rowCount: number;
  error?: string;
  fromChat?: boolean;
}

export interface SavedQuery {
  id: string;
  name: string;
  sql: string;
  description?: string;
  connectionId?: string;
  connectionName?: string;
  dialect?: DbDialect;
  createdAt: number;
  updatedAt: number;
}

/** What Save in the Add database form did: stored a new connection, or chose the listed one it matches. */
export interface SavedConnection {
  connection: ConnectionPublic;
  alreadyListed: boolean;
  /** The listed entry was saved here with another password or token, and now signs in with the typed one. */
  signInUpdated: boolean;
}

/** Remembered pixel sizes of the Sequel tab's resizable panes. */
export interface PaneSizes {
  sidebarWidth?: number;
  sqlEditorHeight?: number;
  inspectorHeight?: number;
}

const MIN_STORED_PANE_PX = 60;
const MAX_STORED_PANE_PX = 2400;

function validPanePx(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.round(Math.min(MAX_STORED_PANE_PX, Math.max(MIN_STORED_PANE_PX, value)));
}

/** Keeps only finite pixel sizes for known panes, clamped to safe storage bounds. */
export function sanitizePaneSizes(raw: unknown): PaneSizes {
  if (!raw || typeof raw !== "object") return {};
  const input = raw as Record<string, unknown>;
  const out: PaneSizes = {};
  const sidebarWidth = validPanePx(input.sidebarWidth);
  const sqlEditorHeight = validPanePx(input.sqlEditorHeight);
  const inspectorHeight = validPanePx(input.inspectorHeight);
  if (sidebarWidth !== undefined) out.sidebarWidth = sidebarWidth;
  if (sqlEditorHeight !== undefined) out.sqlEditorHeight = sqlEditorHeight;
  if (inspectorHeight !== undefined) out.inspectorHeight = inspectorHeight;
  return out;
}

export interface SequelTabState {
  workspaceName: string;
  connections: ConnectionPublic[];
  activeConnectionId: string | null;
  schema: SchemaInfo | null;
  loading: boolean;
  lastQuery: { sql: string; connectionId: string; result: QueryResult } | null;
  lastExplain: { sql: string; connectionId: string; plan: ExplainPlan } | null;
  proposals: MutationProposal[];
  history: QueryHistoryEntry[];
  savedQueries: SavedQuery[];
  drafts: Record<string, string>;
  paneSizes: PaneSizes;
}

export type SequelCanvasItemData =
  | {
      kind: "query";
      connectionId: string;
      connectionName: string;
      dialect: DbDialect;
      sql: string;
      result: QueryResult;
      createdAt: number;
    }
  | {
      kind: "schema";
      connectionId: string;
      connectionName: string;
      dialect: DbDialect;
      schema: SchemaInfo;
      focusTables?: string[];
      createdAt: number;
    }
  | {
      kind: "explain";
      connectionId: string;
      connectionName: string;
      dialect: DbDialect;
      sql: string;
      plan: ExplainPlan;
      createdAt: number;
    }
  | {
      kind: "proposal";
      proposal: MutationProposal;
      workspaceId?: string;
    }
  | {
      kind: "connection";
      draft: ConnectionDraft;
      reason?: string;
      saved?: ConnectionPublic;
      createdAt: number;
    };

/** Infers dialect from a connection URL scheme or file extension. */
export function inferDialectFromTarget(raw: string): DbDialect | null {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("postgres://") || lower.startsWith("postgresql://") || lower.startsWith("cockroachdb://")) return "postgres";
  if (lower.startsWith("mariadb://")) return "mariadb";
  if (lower.startsWith("mysql://") || lower.startsWith("mysql2://")) return "mysql";
  if (lower.startsWith("clickhouse://") || lower.startsWith("clickhouses://")) return "clickhouse";
  if (lower.startsWith("libsql://") || lower.includes(".turso.io")) return "libsql";
  if (lower.startsWith("mssql://") || lower.startsWith("sqlserver://")) return "mssql";
  if (lower.startsWith("impala://") || lower.startsWith("impalas://")) return "impala";
  if (lower.startsWith("duckdb://") || /\.(?:duckdb|ddb)$/i.test(lower)) return "duckdb";
  if (lower.startsWith("sqlite://") || lower.startsWith("sqlite3://") || lower === ":memory:" || /\.(?:sqlite|sqlite3|db)$/i.test(lower)) {
    return "sqlite";
  }
  return null;
}

const SECRET_URL_PARAMS = ["password", "pass", "pwd", "token", "authToken", "auth_token", "secret", "apikey", "api_key"];
const SECRET_URL_PARAMS_LOWER = new Set(SECRET_URL_PARAMS.map((key) => key.toLowerCase()));
const SECRET_PARAM_PATTERN = `(?:ssl)?(?:${SECRET_URL_PARAMS.join("|")})`;
const SECRET_KEY = new RegExp(`(?:^|[?&;])\\s*${SECRET_PARAM_PATTERN}\\s*=`, "i");
const SECRET_PARAM_VALUE = new RegExp(`((?:^|[?&;])\\s*${SECRET_PARAM_PATTERN}\\s*=)[^&;]*`, "gi");
const SECRET_PARAM_PAIR = new RegExp(`(^|[?&;])\\s*${SECRET_PARAM_PATTERN}\\s*=[^&;]*`, "gi");

function isSecretUrlParam(key: string): boolean {
  const lower = key.trim().toLowerCase();
  return SECRET_URL_PARAMS_LOWER.has(lower) || (lower.startsWith("ssl") && SECRET_URL_PARAMS_LOWER.has(lower.slice(3)));
}

/** Strips password and auth tokens from a URL for safe display/logging. */
export function redactUrl(rawUrl: string): string {
  const MARKER = "__SEQUEL_REDACTED__";
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) parsed.password = MARKER;
    for (const key of new Set(parsed.searchParams.keys())) {
      if (isSecretUrlParam(key)) parsed.searchParams.set(key, MARKER);
    }
    return parsed.toString().split(MARKER).join("••••");
  } catch {
    return rawUrl.replace(/(:\/\/[^:/@\s]+:)[^@\s]+(@)/g, "$1••••$2").replace(SECRET_PARAM_VALUE, "$1••••");
  }
}

const PASSWORD_BEFORE_HOST = /:\/\/[^/@\s]*:[^/@\s]*@/;

/** Read as text rather than parsed, so a URL `new URL` rejects or a `key=value;` connection string is caught as well. */
export function urlCarriesSecrets(rawUrl: string): boolean {
  return PASSWORD_BEFORE_HOST.test(rawUrl) || SECRET_KEY.test(rawUrl);
}

/** The URL with its password and secret parameters left out, so two URLs to one database compare equal whatever they sign in with. */
export function urlWithoutSecrets(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.password = "";
    for (const key of new Set(parsed.searchParams.keys())) {
      if (isSecretUrlParam(key)) parsed.searchParams.delete(key);
    }
    return parsed.toString();
  } catch {
    return rawUrl
      .replace(/(:\/\/[^:/@\s]+):[^@\s]+@/g, "$1@")
      .replace(SECRET_PARAM_PAIR, (_m, sep: string) => (sep === "?" ? "?" : ""))
      .replace(/^[;&]+/, "")
      .replace(/\?&/, "?")
      .replace(/\?$/, "");
  }
}

function secretsInUrl(url: string | undefined): string[] {
  if (!url) return [];
  try {
    const parsed = new URL(url);
    const found: string[] = [];
    if (parsed.password) found.push(decodeURIComponent(parsed.password));
    for (const [key, value] of parsed.searchParams.entries()) {
      if (isSecretUrlParam(key) && value) found.push(value);
    }
    return found;
  } catch {
    return [];
  }
}

/** Scrubs known secret strings (passwords, tokens) out of error messages before returning to UI or agents. */
export function scrubSecrets(text: string, secret?: ConnectionSecret): string {
  let cleaned = redactUrl(text);
  const sensitive = [secret?.password, secret?.authToken, ...secretsInUrl(secret?.url)].filter(
    (v): v is string => typeof v === "string" && v.length >= 3,
  );
  for (const s of sensitive) {
    cleaned = cleaned.split(s).join("••••");
  }
  return cleaned;
}

/** Converts a host-only ConnectionSecret into a safe redacted ConnectionPublic. */
export function toPublicConnection(conn: ConnectionSecret, lastError?: string | null): ConnectionPublic {
  let redactedTarget: string;
  if (conn.filePath) {
    redactedTarget = conn.filePath;
  } else if (conn.url) {
    redactedTarget = redactUrl(conn.url);
  } else {
    const userPart = conn.username ? `${conn.username}${conn.password ? ":••••" : ""}@` : "";
    const portPart = conn.port ? `:${conn.port}` : "";
    const dbPart = conn.database ? `/${conn.database}` : "";
    redactedTarget = `${conn.dialect}://${userPart}${conn.host ?? "localhost"}${portPart}${dbPart}`;
  }
  return {
    id: conn.id,
    name: conn.name,
    dialect: conn.dialect,
    source: conn.source,
    sourceDetail: conn.sourceDetail,
    redactedTarget,
    database: conn.database,
    readOnly: Boolean(conn.readOnly),
    lastError: lastError ?? null,
  };
}

/** Normalizes arbitrary DB cell values into clean JSON-serializable values. */
export function normalizeCellValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : value.toString();
  }
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    const buf = Buffer.from(value);
    if (buf.length <= 32) return `0x${buf.toString("hex")}`;
    return `0x${buf.subarray(0, 24).toString("hex")}… (${buf.length} bytes)`;
  }
  if (Array.isArray(value)) return value.map(normalizeCellValue);
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = normalizeCellValue(v);
    }
    return out;
  }
  return value;
}

export function qualifiedTableName(dialect: DbDialect, table: Pick<TableInfo, "schema" | "name">): string {
  const q = DIALECT_META[dialect].quoteId;
  if (table.schema && table.schema !== "main" && table.schema !== "public" && table.schema !== "dbo") {
    return `${q(table.schema)}.${q(table.name)}`;
  }
  if (table.schema && (dialect === "postgres" || dialect === "mssql") && table.schema !== "public" && table.schema !== "dbo") {
    return `${q(table.schema)}.${q(table.name)}`;
  }
  return q(table.name);
}

/** Formats selected tables' schema into compact markdown for agent chat handoff. */
export function formatSchemaForPrompt(connName: string, dialect: DbDialect, tables: TableInfo[], extraNote?: string): string {
  const lines: string[] = [`Database schema context from Sequel — **${connName}** (${DIALECT_META[dialect].label}):`, ""];
  for (const t of tables) {
    const label = t.schema ? `${t.schema}.${t.name}` : t.name;
    const est = typeof t.rowEstimate === "number" ? ` (~${t.rowEstimate.toLocaleString()} rows)` : "";
    lines.push(`### ${t.kind === "view" ? "VIEW " : ""}\`${label}\`${est}`);
    for (const col of t.columns) {
      const flags = [col.primaryKey ? "PK" : "", col.nullable ? "NULL" : "NOT NULL", col.defaultValue ? `default ${col.defaultValue}` : ""]
        .filter(Boolean)
        .join(", ");
      lines.push(`- \`${col.name}\` ${col.type}${flags ? ` (${flags})` : ""}`);
    }
    for (const fk of t.foreignKeys) {
      lines.push(`- FK \`${fk.column}\` → \`${fk.refSchema ? `${fk.refSchema}.` : ""}${fk.refTable}.${fk.refColumn}\``);
    }
    lines.push("");
  }
  if (extraNote?.trim()) lines.push(extraNote.trim());
  return lines.join("\n").trim();
}
