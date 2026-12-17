import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { PluginWorkspaceTransferPlan } from "../mirador/api.ts";
import { urlSetsKrb5Config } from "./drivers/impala-config.ts";
import {
  DIALECT_META,
  isAlwaysReadOnly,
  takesTlsMode,
  urlCarriesSecrets,
  urlWithoutSecrets,
  type ConnectionSecret,
  type DbDialect,
  type SavedQuery,
  type TlsMode,
} from "./model.ts";
import { isMiradorStateFile } from "./state-lock.ts";

export interface NeedsValue {
  needsValue: true;
}

export interface ExportedConnection {
  name: string;
  dialect: DbDialect;
  url?: string;
  urlHadSecrets?: boolean;
  filePath?: string;
  host?: string;
  port?: number;
  database?: string;
  username?: string;
  password?: string | NeedsValue;
  authToken?: string | NeedsValue;
  tls?: TlsMode;
  readOnly?: boolean;
}

export interface ExportedSavedQuery {
  name: string;
  sql: string;
  description?: string;
  connectionName?: string;
  dialect?: DbDialect;
}

export interface SequelExportData {
  version: 1;
  connections?: ExportedConnection[];
  readOnlyByName?: Record<string, boolean>;
  savedQueries?: ExportedSavedQuery[];
}

export interface WorkspaceTransferSnapshot {
  workspaceFolder: string;
  manualConnections: ConnectionSecret[];
  discoveredConnections: ConnectionSecret[];
  readOnlyOverrides: Record<string, boolean>;
  savedQueries: SavedQuery[];
}

export interface WorkspaceImportResult {
  manualConnections: ConnectionSecret[];
  readOnlyOverrides: Record<string, boolean>;
  savedQueries: SavedQuery[];
  replacedConnections: ConnectionSecret[];
}

const VALID_DIALECTS = new Set<string>(Object.keys(DIALECT_META));
const VALID_TLS = new Set<string>(["disable", "prefer", "require"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNeedsValue(value: unknown): value is NeedsValue {
  return isPlainObject(value) && value.needsValue === true && Object.keys(value).length === 1;
}

function isForcedReadOnly(dialect: DbDialect, filePath: string | undefined): boolean {
  return isAlwaysReadOnly(dialect) || isMiradorStateFile(filePath);
}

function toPosixPath(p: string): string {
  return sep === "\\" ? p.replaceAll("\\", "/") : p;
}

/** Converts an absolute file path to a workspace-relative path or ~/… path when portable. */
export function portableFilePath(filePath: string, workspaceFolder: string): string {
  if (filePath === ":memory:") return filePath;
  const absFile = resolve(filePath);
  const absWorkspace = resolve(workspaceFolder);
  const rel = relative(absWorkspace, absFile);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
    return toPosixPath(rel);
  }
  const home = resolve(homedir());
  const relHome = relative(home, absFile);
  if (relHome && !relHome.startsWith("..") && !isAbsolute(relHome)) {
    return `~/${toPosixPath(relHome)}`;
  }
  return absFile;
}

/** Resolves a workspace-relative or ~/… path back to an absolute path on this machine. */
export function resolvePortableFilePath(filePath: string, workspaceFolder: string): string {
  if (filePath === ":memory:") return filePath;
  return resolve(workspaceFolder, filePath.replace(/^~(?=$|\/)/, homedir()));
}

function sameDatabaseAndUser(a: ConnectionSecret, b: ConnectionSecret): boolean {
  if (a.dialect !== b.dialect) return false;
  if (a.filePath || b.filePath) return a.filePath === b.filePath;
  if (a.url || b.url) return a.url !== undefined && b.url !== undefined && urlWithoutSecrets(a.url) === urlWithoutSecrets(b.url);
  return a.host === b.host && a.port === b.port && a.database === b.database && a.username === b.username;
}

function effectiveReadOnly(conn: ConnectionSecret, overrides: Record<string, boolean>): boolean {
  if (isForcedReadOnly(conn.dialect, conn.filePath)) return true;
  const override = overrides[conn.id];
  return override !== undefined ? override : Boolean(conn.readOnly);
}

function savedQueryKey(name: string, connectionName?: string): string {
  return `${name.trim().toLowerCase()}\u0000${(connectionName ?? "").trim().toLowerCase()}`;
}

function exportedConnectionOf(
  conn: ConnectionSecret,
  workspaceFolder: string,
  overrides: Record<string, boolean>,
  includeSecrets: boolean,
): ExportedConnection {
  const out: ExportedConnection = {
    name: conn.name,
    dialect: conn.dialect,
  };
  if (conn.url) {
    if (!includeSecrets && urlCarriesSecrets(conn.url)) {
      const stripped = urlWithoutSecrets(conn.url);
      if (urlCarriesSecrets(stripped)) {
        // Fail closed: never emit a URL that still appears to hold credentials.
        out.urlHadSecrets = true;
      } else {
        out.url = stripped;
        out.urlHadSecrets = true;
      }
    } else {
      out.url = conn.url;
    }
  }
  if (conn.filePath) out.filePath = portableFilePath(conn.filePath, workspaceFolder);
  if (conn.host) out.host = conn.host;
  if (conn.port !== undefined) out.port = conn.port;
  if (conn.database) out.database = conn.database;
  if (conn.username) out.username = conn.username;
  if (conn.password) out.password = includeSecrets ? conn.password : { needsValue: true };
  if (conn.authToken) out.authToken = includeSecrets ? conn.authToken : { needsValue: true };
  if (conn.tls && takesTlsMode(conn.dialect)) out.tls = conn.tls;
  const ro = effectiveReadOnly(conn, overrides);
  if (ro) out.readOnly = true;
  return out;
}

/** Builds the portable JSON payload for Mirador Settings export, or null when the workspace has nothing to export. */
export function buildWorkspaceExport(
  snapshot: WorkspaceTransferSnapshot,
  { includeSecrets }: { includeSecrets: boolean },
): Record<string, unknown> | null {
  const connections = snapshot.manualConnections.map((conn) =>
    exportedConnectionOf(conn, snapshot.workspaceFolder, snapshot.readOnlyOverrides, includeSecrets),
  );

  const readOnlyByName: Record<string, boolean> = {};
  for (const conn of snapshot.discoveredConnections) {
    if (isForcedReadOnly(conn.dialect, conn.filePath)) continue;
    const override = snapshot.readOnlyOverrides[conn.id];
    if (override !== undefined) readOnlyByName[conn.name] = override;
  }

  const allById = new Map<string, ConnectionSecret>();
  for (const conn of [...snapshot.manualConnections, ...snapshot.discoveredConnections]) {
    allById.set(conn.id, conn);
  }
  const savedQueries: ExportedSavedQuery[] = snapshot.savedQueries.map((q) => {
    const linked = q.connectionId ? allById.get(q.connectionId) : undefined;
    const connectionName = linked?.name ?? q.connectionName;
    const dialect = linked?.dialect ?? q.dialect;
    return {
      name: q.name,
      sql: q.sql,
      ...(q.description ? { description: q.description } : {}),
      ...(connectionName ? { connectionName } : {}),
      ...(dialect ? { dialect } : {}),
    };
  });

  if (connections.length === 0 && Object.keys(readOnlyByName).length === 0 && savedQueries.length === 0) {
    return null;
  }

  const payload: SequelExportData = {
    version: 1,
    ...(connections.length > 0 ? { connections } : {}),
    ...(Object.keys(readOnlyByName).length > 0 ? { readOnlyByName } : {}),
    ...(savedQueries.length > 0 ? { savedQueries } : {}),
  };
  return payload as unknown as Record<string, unknown>;
}

function parseOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`Sequel import: ${field} must be a string.`);
  const trimmed = value.trim();
  return trimmed || undefined;
}

function parseSecretField(value: unknown, field: string): string | NeedsValue | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") return value || undefined;
  if (isNeedsValue(value)) return { needsValue: true };
  throw new Error(`Sequel import: ${field} must be a string or { needsValue: true }.`);
}

function parseExportedConnection(raw: unknown, index: number): ExportedConnection {
  if (!isPlainObject(raw)) throw new Error(`Sequel import: connections[${index}] must be an object.`);
  const name = parseOptionalString(raw.name, `connections[${index}].name`);
  if (!name) throw new Error(`Sequel import: connections[${index}].name is required.`);
  if (typeof raw.dialect !== "string" || !VALID_DIALECTS.has(raw.dialect)) {
    throw new Error(`Sequel import: connections[${index}] has unsupported dialect "${String(raw.dialect)}".`);
  }
  const dialect = raw.dialect as DbDialect;
  const isFileDialect = dialect === "sqlite" || dialect === "duckdb";
  const url = parseOptionalString(raw.url, `connections[${index}].url`);
  const filePath = parseOptionalString(raw.filePath, `connections[${index}].filePath`);
  const host = parseOptionalString(raw.host, `connections[${index}].host`);

  if (raw.urlHadSecrets !== undefined && typeof raw.urlHadSecrets !== "boolean") {
    throw new Error(`Sequel import: connections[${index}].urlHadSecrets must be a boolean.`);
  }
  if (isFileDialect && !filePath) {
    throw new Error(`Sequel import: connections[${index}] (${name}) requires filePath.`);
  }
  if (!isFileDialect && !url && !host && raw.urlHadSecrets !== true) {
    throw new Error(`Sequel import: connections[${index}] (${name}) requires url or host.`);
  }
  if (dialect === "impala" && url && urlSetsKrb5Config(url)) {
    throw new Error(`Sequel import: connections[${index}] (${name}) uses a custom krb5conf parameter; configure custom krb5.conf paths manually.`);
  }

  let port: number | undefined;
  if (raw.port !== undefined) {
    if (typeof raw.port !== "number" || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
      throw new Error(`Sequel import: connections[${index}].port must be an integer from 1 to 65535.`);
    }
    port = raw.port;
  }

  let tls: TlsMode | undefined;
  if (raw.tls !== undefined) {
    if (typeof raw.tls !== "string" || !VALID_TLS.has(raw.tls)) {
      throw new Error(`Sequel import: connections[${index}].tls must be disable, prefer, or require.`);
    }
    if (takesTlsMode(dialect)) tls = raw.tls as TlsMode;
  }

  if (raw.readOnly !== undefined && typeof raw.readOnly !== "boolean") {
    throw new Error(`Sequel import: connections[${index}].readOnly must be a boolean.`);
  }

  const database = parseOptionalString(raw.database, `connections[${index}].database`);
  const username = parseOptionalString(raw.username, `connections[${index}].username`);
  const password = parseSecretField(raw.password, `connections[${index}].password`);
  const authToken = parseSecretField(raw.authToken, `connections[${index}].authToken`);

  return {
    name,
    dialect,
    ...(url && !isFileDialect ? { url } : {}),
    ...(raw.urlHadSecrets === true ? { urlHadSecrets: true } : {}),
    ...(filePath && isFileDialect ? { filePath } : {}),
    ...(host && !isFileDialect ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(database ? { database } : {}),
    ...(username ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
    ...(authToken !== undefined ? { authToken } : {}),
    ...(tls ? { tls } : {}),
    ...(raw.readOnly === true ? { readOnly: true } : {}),
  };
}

function parseExportedQuery(raw: unknown, index: number): ExportedSavedQuery {
  if (!isPlainObject(raw)) throw new Error(`Sequel import: savedQueries[${index}] must be an object.`);
  const name = parseOptionalString(raw.name, `savedQueries[${index}].name`);
  if (!name) throw new Error(`Sequel import: savedQueries[${index}].name is required.`);
  if (typeof raw.sql !== "string" || !raw.sql.trim()) {
    throw new Error(`Sequel import: savedQueries[${index}].sql is required.`);
  }
  const description = parseOptionalString(raw.description, `savedQueries[${index}].description`);
  const connectionName = parseOptionalString(raw.connectionName, `savedQueries[${index}].connectionName`);
  let dialect: DbDialect | undefined;
  if (raw.dialect !== undefined) {
    if (typeof raw.dialect !== "string" || !VALID_DIALECTS.has(raw.dialect)) {
      throw new Error(`Sequel import: savedQueries[${index}] has unsupported dialect "${String(raw.dialect)}".`);
    }
    dialect = raw.dialect as DbDialect;
  }
  return {
    name,
    sql: raw.sql.trim(),
    ...(description ? { description } : {}),
    ...(connectionName ? { connectionName } : {}),
    ...(dialect ? { dialect } : {}),
  };
}

/** Parses and validates exported Sequel workspace data before planning or applying an import. */
export function parseWorkspaceTransferData(raw: Record<string, unknown>): SequelExportData {
  if (!isPlainObject(raw)) throw new Error("Sequel import: data must be an object.");
  if (raw.version !== 1) {
    throw new Error(`Sequel import: unsupported data version "${String(raw.version)}".`);
  }

  let connections: ExportedConnection[] | undefined;
  if (raw.connections !== undefined) {
    if (!Array.isArray(raw.connections)) throw new Error("Sequel import: connections must be an array.");
    connections = raw.connections.map((item, idx) => parseExportedConnection(item, idx));
  }

  let readOnlyByName: Record<string, boolean> | undefined;
  if (raw.readOnlyByName !== undefined) {
    if (!isPlainObject(raw.readOnlyByName)) throw new Error("Sequel import: readOnlyByName must be an object.");
    readOnlyByName = {};
    for (const [k, v] of Object.entries(raw.readOnlyByName)) {
      if (typeof v !== "boolean") throw new Error(`Sequel import: readOnlyByName["${k}"] must be a boolean.`);
      const trimmed = k.trim();
      if (trimmed) readOnlyByName[trimmed] = v;
    }
  }

  let savedQueries: ExportedSavedQuery[] | undefined;
  if (raw.savedQueries !== undefined) {
    if (!Array.isArray(raw.savedQueries)) throw new Error("Sequel import: savedQueries must be an array.");
    savedQueries = raw.savedQueries.map((item, idx) => parseExportedQuery(item, idx));
  }

  return {
    version: 1,
    ...(connections ? { connections } : {}),
    ...(readOnlyByName ? { readOnlyByName } : {}),
    ...(savedQueries ? { savedQueries } : {}),
  };
}

function isDroppedSecretUrlOnly(imp: ExportedConnection): boolean {
  const isFileDialect = imp.dialect === "sqlite" || imp.dialect === "duckdb";
  return !isFileDialect && !imp.url && !imp.host && imp.urlHadSecrets === true;
}

function candidateFromExported(imp: ExportedConnection, workspaceFolder: string, id: string): ConnectionSecret {
  const filePath = imp.filePath ? resolvePortableFilePath(imp.filePath, workspaceFolder) : undefined;
  return {
    id,
    name: imp.name,
    dialect: imp.dialect,
    source: "manual",
    ...(imp.url ? { url: imp.url } : {}),
    ...(filePath ? { filePath } : {}),
    ...(imp.host ? { host: imp.host } : {}),
    ...(imp.port !== undefined ? { port: imp.port } : {}),
    ...(imp.database ? { database: imp.database } : {}),
    ...(imp.username ? { username: imp.username } : {}),
    ...(typeof imp.password === "string" ? { password: imp.password } : {}),
    ...(typeof imp.authToken === "string" ? { authToken: imp.authToken } : {}),
    ...(imp.tls ? { tls: imp.tls } : {}),
    readOnly: isForcedReadOnly(imp.dialect, filePath) ? true : Boolean(imp.readOnly),
  };
}

function mergeConnectionSecret(
  existing: ConnectionSecret,
  imp: ExportedConnection,
  workspaceFolder: string,
  overrides: Record<string, boolean>,
): { merged: ConnectionSecret; changed: boolean; signInChanged: boolean } {
  const candidate = candidateFromExported(imp, workspaceFolder, existing.id);

  // Replace a local secret only when the imported file carries an explicit secret string; never clear local secrets when absent.
  const url =
    imp.url && urlCarriesSecrets(imp.url)
      ? imp.url
      : imp.url
        ? existing.url && urlCarriesSecrets(existing.url) && urlWithoutSecrets(existing.url) === urlWithoutSecrets(imp.url)
          ? existing.url
          : imp.url
        : existing.url;
  const password = typeof imp.password === "string" ? imp.password : existing.password;
  const authToken = typeof imp.authToken === "string" ? imp.authToken : existing.authToken;

  const merged: ConnectionSecret = {
    ...existing,
    name: candidate.name,
    dialect: candidate.dialect,
    ...(url ? { url } : { url: undefined }),
    ...(candidate.filePath ? { filePath: candidate.filePath } : { filePath: undefined }),
    ...(candidate.host ? { host: candidate.host } : { host: undefined }),
    ...(candidate.port !== undefined ? { port: candidate.port } : { port: undefined }),
    ...(candidate.database ? { database: candidate.database } : { database: undefined }),
    ...(candidate.username ? { username: candidate.username } : { username: undefined }),
    ...(password ? { password } : { password: undefined }),
    ...(authToken ? { authToken } : { authToken: undefined }),
    ...(candidate.tls ? { tls: candidate.tls } : { tls: undefined }),
    readOnly: candidate.readOnly,
  };
  for (const key of Object.keys(merged) as (keyof ConnectionSecret)[]) {
    if (merged[key] === undefined) delete merged[key];
  }

  const signInChanged =
    existing.url !== merged.url ||
    existing.password !== merged.password ||
    existing.authToken !== merged.authToken ||
    existing.tls !== merged.tls;

  const localRo = effectiveReadOnly(existing, overrides);
  const changed = signInChanged || existing.name !== merged.name || localRo !== Boolean(merged.readOnly);

  return { merged, changed, signInChanged };
}

function queryConnectionName(q: SavedQuery, allById: Map<string, ConnectionSecret>): string | undefined {
  return (q.connectionId ? allById.get(q.connectionId)?.name : undefined) ?? q.connectionName;
}

/** Compares imported Sequel data with the current workspace state without modifying storage. */
export function planWorkspaceImport(
  rawData: Record<string, unknown>,
  snapshot: WorkspaceTransferSnapshot,
): PluginWorkspaceTransferPlan {
  const data = parseWorkspaceTransferData(rawData);
  const differs = new Set<string>();
  const needs: string[] = [];
  const cautions: string[] = [];
  let hasNew = false;

  const allById = new Map<string, ConnectionSecret>();
  for (const conn of [...snapshot.manualConnections, ...snapshot.discoveredConnections]) {
    allById.set(conn.id, conn);
  }

  for (const imp of data.connections ?? []) {
    if (isDroppedSecretUrlOnly(imp)) {
      const byName = snapshot.manualConnections.find((conn) => conn.dialect === imp.dialect && conn.name === imp.name);
      if (!byName) needs.push(`${imp.name} (connection URL)`);
      continue;
    }

    const candidate = candidateFromExported(imp, snapshot.workspaceFolder, "plan");
    const existing = snapshot.manualConnections.find((conn) => sameDatabaseAndUser(conn, candidate));

    const hasLocalUrlSecret = Boolean(existing?.url && urlCarriesSecrets(existing.url));
    const hasLocalPassword = Boolean(existing?.password || hasLocalUrlSecret);
    const hasLocalToken = Boolean(existing?.authToken || hasLocalUrlSecret);
    const hasAnyLocalSecret = hasLocalPassword || hasLocalToken;

    if (isNeedsValue(imp.password) && !hasLocalPassword) needs.push(`${imp.name} (password)`);
    if (isNeedsValue(imp.authToken) && !hasLocalToken) needs.push(`${imp.name} (auth token)`);
    if (imp.urlHadSecrets && !hasAnyLocalSecret) needs.push(`${imp.name} (URL secret)`);

    if (!existing) {
      hasNew = true;
      continue;
    }
    const { merged, changed } = mergeConnectionSecret(existing, imp, snapshot.workspaceFolder, snapshot.readOnlyOverrides);
    const localRo = effectiveReadOnly(existing, snapshot.readOnlyOverrides);
    if (changed) {
      differs.add("connections");
      if (localRo && !merged.readOnly) {
        cautions.push(`Turns read-only off for "${imp.name}"`);
      }
      if (existing.tls === "require" && merged.tls !== "require") {
        cautions.push(`Relaxes TLS for "${imp.name}" (was required)`);
      }
    }
  }

  if (data.readOnlyByName) {
    for (const [name, wanted] of Object.entries(data.readOnlyByName)) {
      const match = snapshot.discoveredConnections.find(
        (conn) => conn.name.toLowerCase() === name.toLowerCase() && !isForcedReadOnly(conn.dialect, conn.filePath),
      );
      if (!match) continue;
      const currentOverride = snapshot.readOnlyOverrides[match.id];
      const currentEffective = currentOverride !== undefined ? currentOverride : Boolean(match.readOnly);
      if (currentEffective !== wanted) {
        if (currentEffective && !wanted) {
          cautions.push(`Turns read-only off for "${match.name}"`);
        }
        if (currentOverride === undefined) hasNew = true;
        else differs.add("read-only");
      }
    }
  }

  const existingQueries = new Map<string, SavedQuery>();
  for (const q of snapshot.savedQueries) {
    existingQueries.set(savedQueryKey(q.name, queryConnectionName(q, allById)), q);
  }

  for (const imp of data.savedQueries ?? []) {
    const key = savedQueryKey(imp.name, imp.connectionName);
    const existing = existingQueries.get(key);
    if (!existing) {
      hasNew = true;
      continue;
    }
    if (
      existing.sql.trim() !== imp.sql.trim() ||
      (existing.description ?? "") !== (imp.description ?? "") ||
      (imp.dialect && existing.dialect && existing.dialect !== imp.dialect)
    ) {
      differs.add("saved queries");
    }
  }

  const cautionPart = cautions.length > 0 ? { cautions } : {};
  if (differs.size > 0) {
    return { state: "different", differs: [...differs], needs, ...cautionPart };
  }
  return { state: hasNew ? "new" : "same", needs, ...cautionPart };
}

/** Merges imported Sequel data into a workspace's manual connections, read-only overrides, and saved queries. */
export function applyWorkspaceImport(
  rawData: Record<string, unknown>,
  snapshot: WorkspaceTransferSnapshot,
  makeId: (prefix: string) => string,
  now = Date.now(),
): WorkspaceImportResult {
  const data = parseWorkspaceTransferData(rawData);
  const manualConnections = [...snapshot.manualConnections];
  const readOnlyOverrides = { ...snapshot.readOnlyOverrides };
  const replacedConnections: ConnectionSecret[] = [];

  for (const imp of data.connections ?? []) {
    if (isDroppedSecretUrlOnly(imp)) continue;
    const candidate = candidateFromExported(imp, snapshot.workspaceFolder, makeId("manual"));
    const idx = manualConnections.findIndex((conn) => sameDatabaseAndUser(conn, candidate));
    if (idx === -1) {
      manualConnections.push(candidate);
      continue;
    }
    const existing = manualConnections[idx]!;
    const { merged, signInChanged } = mergeConnectionSecret(existing, imp, snapshot.workspaceFolder, readOnlyOverrides);
    manualConnections[idx] = merged;
    if (isForcedReadOnly(merged.dialect, merged.filePath)) {
      delete readOnlyOverrides[existing.id];
    } else if (readOnlyOverrides[existing.id] !== undefined) {
      readOnlyOverrides[existing.id] = Boolean(merged.readOnly);
    }
    if (signInChanged) replacedConnections.push(existing);
  }

  const allConnections = [...manualConnections, ...snapshot.discoveredConnections];

  if (data.readOnlyByName) {
    for (const [name, wanted] of Object.entries(data.readOnlyByName)) {
      const match = snapshot.discoveredConnections.find(
        (conn) => conn.name.toLowerCase() === name.toLowerCase() && !isForcedReadOnly(conn.dialect, conn.filePath),
      );
      if (match) readOnlyOverrides[match.id] = wanted;
    }
  }

  const allById = new Map(allConnections.map((c) => [c.id, c] as const));
  const findConnectionByName = (name: string | undefined): ConnectionSecret | undefined => {
    if (!name) return undefined;
    const lower = name.toLowerCase();
    return allConnections.find((c) => c.name === name) ?? allConnections.find((c) => c.name.toLowerCase() === lower);
  };

  const savedQueries = [...snapshot.savedQueries];
  for (const imp of data.savedQueries ?? []) {
    const key = savedQueryKey(imp.name, imp.connectionName);
    const linked = findConnectionByName(imp.connectionName);
    const existingIdx = savedQueries.findIndex((q) => savedQueryKey(q.name, queryConnectionName(q, allById)) === key);
    if (existingIdx !== -1) {
      const prev = savedQueries[existingIdx]!;
      savedQueries[existingIdx] = {
        ...prev,
        name: imp.name,
        sql: imp.sql,
        ...(imp.description ? { description: imp.description } : { description: undefined }),
        ...(linked ? { connectionId: linked.id, connectionName: linked.name, dialect: linked.dialect } : {}),
        ...(!linked && imp.connectionName ? { connectionName: imp.connectionName } : {}),
        ...(!linked && imp.dialect ? { dialect: imp.dialect } : {}),
        updatedAt: now,
      };
      if (!savedQueries[existingIdx]!.description) delete savedQueries[existingIdx]!.description;
    } else {
      const created: SavedQuery = {
        id: makeId("sq"),
        name: imp.name,
        sql: imp.sql,
        ...(imp.description ? { description: imp.description } : {}),
        ...(linked
          ? { connectionId: linked.id, connectionName: linked.name, dialect: linked.dialect }
          : {
              ...(imp.connectionName ? { connectionName: imp.connectionName } : {}),
              ...(imp.dialect ? { dialect: imp.dialect } : {}),
            }),
        createdAt: now,
        updatedAt: now,
      };
      savedQueries.push(created);
    }
  }

  return { manualConnections, readOnlyOverrides, savedQueries, replacedConnections };
}
