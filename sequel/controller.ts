import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import type { CanvasPluginStorage, PluginWorkspaceTransferPlan } from "../mirador/api.ts";
import { discoverWorkspaceConnections } from "./discovery.ts";
import { AdapterRegistry } from "./drivers/index.ts";
import { urlSetsKrb5Config } from "./drivers/impala-config.ts";
import {
  DIALECT_META,
  inferDialectFromTarget,
  isAlwaysReadOnly,
  proposalIsOpen,
  sanitizePaneSizes,
  takesTlsMode,
  toPublicConnection,
  urlCarriesSecrets,
  urlWithoutSecrets,
  type ConnectionDraft,
  type ConnectionPublic,
  type ConnectionSecret,
  type DbDialect,
  type ExplainPlan,
  type MutationProposal,
  type PaneSizes,
  type QueryHistoryEntry,
  type QueryResult,
  type SavedConnection,
  type SavedQuery,
  type SchemaInfo,
  type SequelTabState,
  type TlsMode,
} from "./model.ts";
import { describeError } from "./connection-errors.ts";
import { analyzeSql, SQL_LEXING } from "./sql-guard.ts";
import { isMiradorStateFile } from "./state-lock.ts";
import { applyWorkspaceImport, buildWorkspaceExport, planWorkspaceImport, type WorkspaceTransferSnapshot } from "./transfer.ts";

const STATE_KEY = "sequel:workspace-state:v1";
const SECRETS_KEY = "sequel:workspace-secrets:v1";
const DRAFTS_KEY = "sequel:drafts:v1";
const PANE_SIZES_KEY = "sequel:pane-sizes:v1";
const MAX_HISTORY = 30;
const MAX_RESOLVED_PROPOSALS = 25;

interface PersistedTabMeta {
  activeConnectionId: string | null;
  readOnlyOverrides: Record<string, boolean>;
  proposals: MutationProposal[];
  history: QueryHistoryEntry[];
  savedQueries: SavedQuery[];
}

interface PersistedSecrets {
  manualConnections: ConnectionSecret[];
}

export interface SaveQueryInput {
  id?: string;
  name: string;
  sql: string;
  description?: string;
  connectionId?: string | null;
}

export interface AddConnectionInput {
  name?: string;
  dialect?: DbDialect;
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

function emptyMeta(): PersistedTabMeta {
  return {
    activeConnectionId: null,
    readOnlyOverrides: {},
    proposals: [],
    history: [],
    savedQueries: [],
  };
}

function absoluteFilePath(path: string, workspaceFolder: string): string {
  if (path === ":memory:") return path;
  return resolve(workspaceFolder, path.replace(/^~(?=$|\/)/, homedir()));
}

function hostAndDatabaseIn(url: string | undefined): { host?: string; database?: string } {
  if (!url) return {};
  try {
    const parsed = new URL(url);
    return { host: parsed.hostname || undefined, database: decodeURIComponent(parsed.pathname.replace(/^\//, "")) || undefined };
  } catch {
    return {};
  }
}

function defaultConnectionName(dialect: DbDialect, filePath: string | undefined, input: AddConnectionInput): string {
  if (filePath) return basename(filePath);
  const inUrl = hostAndDatabaseIn(input.url?.trim());
  const database = input.database?.trim() || inUrl.database;
  const host = input.host?.trim() || inUrl.host || "local";
  return `${DIALECT_META[dialect].label} (${database ?? host})`;
}

function connectionFromInput(input: AddConnectionInput, id: string, workspaceFolder: string): ConnectionSecret {
  const rawTarget = input.url?.trim() || input.filePath?.trim() || "";
  const dialect: DbDialect | null = input.dialect ?? (rawTarget ? inferDialectFromTarget(rawTarget) : null);
  if (!dialect) {
    throw new Error("Choose a database dialect or provide a connection URL with a scheme (postgres://, mysql://, mariadb://, sqlite://, clickhouse://, duckdb://, libsql://, mssql://, impala://).");
  }

  const isFileDialect = dialect === "sqlite" || dialect === "duckdb";
  const typedFilePath = isFileDialect
    ? (input.filePath?.trim() || rawTarget).replace(/^(?:sqlite3?|duckdb|file):\/\//i, "")
    : undefined;

  if (isFileDialect && !typedFilePath) {
    throw new Error(`Provide a file path for ${DIALECT_META[dialect].label}.`);
  }
  if (!isFileDialect && !input.url?.trim() && !input.host?.trim()) {
    throw new Error(`Provide a connection URL or host for ${DIALECT_META[dialect].label}.`);
  }
  if (input.port !== undefined && !(Number.isInteger(input.port) && input.port >= 1 && input.port <= 65535)) {
    throw new Error("The port must be a whole number from 1 to 65535.");
  }
  const filePath = typedFilePath ? absoluteFilePath(typedFilePath, workspaceFolder) : undefined;

  return {
    id,
    name: input.name?.trim() || defaultConnectionName(dialect, filePath, input),
    dialect,
    source: "manual",
    ...(input.url?.trim() && !isFileDialect ? { url: input.url.trim() } : {}),
    ...(filePath ? { filePath } : {}),
    ...(input.host?.trim() ? { host: input.host.trim() } : {}),
    ...(input.port !== undefined ? { port: input.port } : {}),
    ...(input.database?.trim() ? { database: input.database.trim() } : {}),
    ...(input.username?.trim() ? { username: input.username.trim() } : {}),
    ...(input.password ? { password: input.password } : {}),
    ...(input.authToken ? { authToken: input.authToken } : {}),
    ...(input.tls ? { tls: input.tls } : {}),
    readOnly: isMiradorStateFile(filePath) || isAlwaysReadOnly(dialect) ? true : Boolean(input.readOnly),
  };
}

/**
 * The card an agent publishes to have the user add `input`: checked as Save checks it, with the name Save gives it. A
 * password or token in its URL is refused rather than shown on the card.
 */
export function draftConnection(input: AddConnectionInput, workspaceFolder: string): { draft: ConnectionDraft; name: string } {
  if (input.password || input.authToken) {
    throw new Error("Leave the password or token out: the user types it on the card.");
  }
  if (input.url && urlCarriesSecrets(input.url)) {
    throw new Error(
      "Leave the password or token out of the URL: pass host, port, database and username instead, and the user types the password on the card.",
    );
  }
  if (input.url?.trim() && input.host?.trim()) {
    throw new Error("Pass either url or host, not both: the card shows one or the other.");
  }
  const checked = connectionFromInput(input, "draft", workspaceFolder);
  if (checked.dialect === "libsql" && !checked.url) {
    throw new Error("Pass url for LibSQL / Turso, such as libsql://my-db-my-org.turso.io: the card has no host field for it.");
  }
  if (checked.dialect === "impala" && !checked.url) {
    throw new Error(`Pass url for Impala, such as ${DIALECT_META.impala.sampleUrl}: the card has no host field for it.`);
  }
  if (checked.dialect === "impala" && checked.url && urlSetsKrb5Config(checked.url)) {
    throw new Error("Leave krb5conf out of agent-drafted Impala URLs; the user must configure custom krb5.conf paths manually.");
  }
  const draft: ConnectionDraft = {
    dialect: checked.dialect,
    ...(input.name?.trim() ? { name: input.name.trim() } : {}),
    ...(checked.url ? { url: checked.url } : {}),
    ...(checked.filePath ? { filePath: checked.filePath } : {}),
    ...(checked.host ? { host: checked.host } : {}),
    ...(checked.port !== undefined ? { port: checked.port } : {}),
    ...(checked.database ? { database: checked.database } : {}),
    ...(checked.username ? { username: checked.username } : {}),
    ...(checked.tls && takesTlsMode(checked.dialect) ? { tls: checked.tls } : {}),
    ...(checked.readOnly ? { readOnly: true } : {}),
  };
  return { draft, name: checked.name };
}

/** Whether both reach one database as one user, whatever password or token they sign in with. */
function sameDatabaseAndUser(a: ConnectionSecret, b: ConnectionSecret): boolean {
  if (a.dialect !== b.dialect) return false;
  if (a.filePath || b.filePath) return a.filePath === b.filePath;
  if (a.url || b.url) return a.url !== undefined && b.url !== undefined && urlWithoutSecrets(a.url) === urlWithoutSecrets(b.url);
  return a.host === b.host && a.port === b.port && a.database === b.database && a.username === b.username;
}

/** A typed connection that leaves TLS at the default keeps the listed one's mode. */
function sameSignIn(listed: ConnectionSecret, typed: ConnectionSecret): boolean {
  const sameTls = typed.tls === undefined || listed.tls === typed.tls;
  return listed.url === typed.url && listed.password === typed.password && listed.authToken === typed.authToken && sameTls;
}

/** The proposal with a new outcome; its agent hears again only when the outcome is a different one. */
function resolved(
  proposal: MutationProposal,
  outcome: Pick<MutationProposal, "status"> & Partial<MutationProposal>,
  at = Date.now(),
): MutationProposal {
  return {
    ...proposal,
    ...outcome,
    resolvedAt: at,
    agentToldOutcome: outcome.status === proposal.status ? proposal.agentToldOutcome : false,
  };
}

const asRejected = (proposal: MutationProposal, note?: string, at = Date.now()) =>
  resolved(proposal, { status: "rejected", applyError: undefined, rejectNote: note?.trim() || undefined }, at);

/** Every proposal the user can still act on, and the ones resolved most recently, whose cards and agents may still need to learn the outcome; in stored order. */
function keptProposals(proposals: MutationProposal[]): MutationProposal[] {
  const recentlyResolved = new Set(
    proposals
      .filter((proposal) => !proposalIsOpen(proposal))
      .sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0))
      .slice(0, MAX_RESOLVED_PROPOSALS),
  );
  return proposals.filter((proposal) => proposalIsOpen(proposal) || recentlyResolved.has(proposal));
}

/** An Apply whose SQL ran and failed, with the failure stored on its proposal; any other error left the proposal as it was. */
export class RecordedApplyFailure extends Error {}

function uniqueId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

/** Manages workspace connections (with host-only secrets), schema caching, read-only queries, EXPLAIN plans, and dry-run mutation proposals. */
export class SequelController {
  private readonly registry = new AdapterRegistry();
  private readonly discoveredCache = new Map<string, { folder: string; connections: ConnectionSecret[]; at: number }>();
  private readonly schemaCache = new Map<string, SchemaInfo>();
  private readonly lastQueries = new Map<string, { sql: string; connectionId: string; result: QueryResult }>();
  private readonly lastExplains = new Map<string, { sql: string; connectionId: string; plan: ExplainPlan }>();
  private readonly connErrors = new Map<string, string | null>();
  /** How many runs the tab started are still going, per tab key; overlapping runs on one connection each count. */
  private readonly runningInTab = new Map<string, number>();
  private readonly applyingProposals = new Set<string>();

  async close(): Promise<void> {
    await this.registry.closeAll();
  }

  private readMeta(storage: CanvasPluginStorage): PersistedTabMeta {
    const raw = storage.get(STATE_KEY);
    if (!raw || typeof raw !== "object") return emptyMeta();
    const s = raw as Partial<PersistedTabMeta>;
    return {
      activeConnectionId: typeof s.activeConnectionId === "string" ? s.activeConnectionId : null,
      readOnlyOverrides: s.readOnlyOverrides && typeof s.readOnlyOverrides === "object" ? { ...s.readOnlyOverrides } : {},
      proposals: Array.isArray(s.proposals) ? s.proposals : [],
      history: Array.isArray(s.history) ? s.history : [],
      savedQueries: Array.isArray(s.savedQueries) ? s.savedQueries : [],
    };
  }

  private writeMeta(storage: CanvasPluginStorage, meta: PersistedTabMeta) {
    storage.set(STATE_KEY, {
      ...meta,
      proposals: keptProposals(meta.proposals),
      history: meta.history.slice(0, MAX_HISTORY),
    });
  }

  private readSecrets(storage: CanvasPluginStorage): PersistedSecrets {
    const raw = storage.get(SECRETS_KEY);
    if (!raw || typeof raw !== "object") return { manualConnections: [] };
    const s = raw as Partial<PersistedSecrets>;
    return {
      manualConnections: Array.isArray(s.manualConnections) ? s.manualConnections : [],
    };
  }

  private writeSecrets(storage: CanvasPluginStorage, secrets: PersistedSecrets) {
    storage.set(SECRETS_KEY, secrets);
  }

  private discoveredFor(workspaceId: string, workspaceFolder: string, forceRefresh = false): ConnectionSecret[] {
    const cached = this.discoveredCache.get(workspaceId);
    if (!forceRefresh && cached && cached.folder === workspaceFolder && Date.now() - cached.at < 30_000) {
      return cached.connections;
    }
    const connections = discoverWorkspaceConnections(workspaceFolder);
    this.discoveredCache.set(workspaceId, { folder: workspaceFolder, connections, at: Date.now() });
    return connections;
  }

  /** Returns all host-only connection secrets for a workspace (discovered + manual), applying read-only overrides. */
  private allSecrets(workspaceId: string, workspaceFolder: string, storage: CanvasPluginStorage, forceDiscover = false): ConnectionSecret[] {
    const meta = this.readMeta(storage);
    const manual = this.readSecrets(storage).manualConnections;
    const discovered = this.discoveredFor(workspaceId, workspaceFolder, forceDiscover);
    const merged = [...manual, ...discovered];
    return merged.map((c) => {
      const forcedRo = isMiradorStateFile(c.filePath) || isAlwaysReadOnly(c.dialect);
      const override = meta.readOnlyOverrides[c.id];
      return {
        ...c,
        readOnly: forcedRo ? true : override !== undefined ? override : Boolean(c.readOnly),
      };
    });
  }

  listConnections(workspaceId: string, workspaceFolder: string, storage: CanvasPluginStorage, forceDiscover = false): ConnectionPublic[] {
    return this.allSecrets(workspaceId, workspaceFolder, storage, forceDiscover).map((c) =>
      toPublicConnection(c, this.connErrors.get(`${workspaceId}:${c.id}`) ?? null),
    );
  }

  resolveConnection(
    workspaceId: string,
    workspaceFolder: string,
    storage: CanvasPluginStorage,
    connectionIdOrName?: string,
  ): ConnectionSecret {
    const all = this.allSecrets(workspaceId, workspaceFolder, storage);
    if (all.length === 0) {
      throw new Error(
        "No database connections found in this workspace. Add one in the Sequel tab or with db_add_connection, or place a .sqlite file, .env DATABASE_URL, or docker-compose.yml in the workspace.",
      );
    }
    if (connectionIdOrName?.trim()) {
      const needle = connectionIdOrName.trim().toLowerCase();
      const match =
        all.find((c) => c.id.toLowerCase() === needle) ??
        all.find((c) => c.name.toLowerCase() === needle) ??
        all.find((c) => c.name.toLowerCase().includes(needle) || c.dialect === needle);
      if (!match) {
        throw new Error(`Database connection "${connectionIdOrName}" not found. Available: ${all.map((c) => `${c.name} (${c.id})`).join(", ")}.`);
      }
      return match;
    }
    const meta = this.readMeta(storage);
    const active = meta.activeConnectionId ? all.find((c) => c.id === meta.activeConnectionId) : undefined;
    return active ?? all[0]!;
  }

  tabState(
    workspaceId: string,
    workspaceName: string,
    workspaceFolder: string,
    storage: CanvasPluginStorage,
    sharedStorage: CanvasPluginStorage = storage,
  ): SequelTabState {
    const meta = this.readMeta(storage);
    const connections = this.listConnections(workspaceId, workspaceFolder, storage);
    const activeId =
      meta.activeConnectionId && connections.some((c) => c.id === meta.activeConnectionId)
        ? meta.activeConnectionId
        : connections[0]?.id ?? null;

    const schema = activeId ? this.schemaCache.get(`${workspaceId}:${activeId}`) ?? null : null;

    return {
      workspaceName,
      connections,
      activeConnectionId: activeId,
      schema,
      loading: activeId ? this.runningInTab.has(`${workspaceId}:${activeId}`) : false,
      lastQuery: activeId ? (this.lastQueries.get(`${workspaceId}:${activeId}`) ?? null) : null,
      lastExplain: activeId ? (this.lastExplains.get(`${workspaceId}:${activeId}`) ?? null) : null,
      proposals: meta.proposals,
      history: meta.history,
      savedQueries: meta.savedQueries,
      drafts: this.readDrafts(storage),
      paneSizes: this.readPaneSizes(sharedStorage),
    };
  }

  listSavedQueries(storage: CanvasPluginStorage): SavedQuery[] {
    return this.readMeta(storage).savedQueries;
  }

  saveQuery(workspaceId: string, workspaceFolder: string, storage: CanvasPluginStorage, input: SaveQueryInput): SavedQuery {
    const name = input.name.trim();
    if (!name) throw new Error("Enter a name for the saved query.");
    const sql = input.sql.trim();
    if (!sql) throw new Error("Enter a SQL query to save.");
    const description = input.description?.trim() || undefined;

    let linkedConn: ConnectionSecret | undefined;
    if (typeof input.connectionId === "string" && input.connectionId.trim()) {
      const targetId = input.connectionId.trim();
      linkedConn = this.allSecrets(workspaceId, workspaceFolder, storage).find((c) => c.id === targetId);
      if (!linkedConn) throw new Error(`Database connection "${targetId}" not found.`);
    }

    const meta = this.readMeta(storage);
    const now = Date.now();
    const scopeKey = linkedConn ? linkedConn.id : "";
    const matchByScope = (q: SavedQuery) =>
      q.name.trim().toLowerCase() === name.toLowerCase() && (q.connectionId ?? "") === scopeKey;

    if (input.id) {
      const idx = meta.savedQueries.findIndex((q) => q.id === input.id);
      if (idx === -1) throw new Error(`Saved query "${input.id}" not found.`);
      const collision = meta.savedQueries.find((q) => q.id !== input.id && matchByScope(q));
      if (collision) {
        throw new Error(`A saved query named "${name}" already exists${linkedConn ? ` for ${linkedConn.name}` : ""}.`);
      }
      const prev = meta.savedQueries[idx]!;
      const updated: SavedQuery = {
        id: prev.id,
        name,
        sql,
        ...(description ? { description } : {}),
        ...(linkedConn ? { connectionId: linkedConn.id, connectionName: linkedConn.name, dialect: linkedConn.dialect } : {}),
        createdAt: prev.createdAt,
        updatedAt: now,
      };
      meta.savedQueries = meta.savedQueries.map((q, i) => (i === idx ? updated : q));
      this.writeMeta(storage, meta);
      return updated;
    }

    const existingIdx = meta.savedQueries.findIndex(matchByScope);
    if (existingIdx !== -1) {
      throw new Error(`A saved query named "${name}" already exists${linkedConn ? ` for ${linkedConn.name}` : ""}. Choose another name or edit it to update.`);
    }

    const created: SavedQuery = {
      id: uniqueId("sq"),
      name,
      sql,
      ...(description ? { description } : {}),
      ...(linkedConn ? { connectionId: linkedConn.id, connectionName: linkedConn.name, dialect: linkedConn.dialect } : {}),
      createdAt: now,
      updatedAt: now,
    };
    meta.savedQueries = [created, ...meta.savedQueries];
    this.writeMeta(storage, meta);
    return created;
  }

  deleteSavedQuery(storage: CanvasPluginStorage, queryId: string): boolean {
    const meta = this.readMeta(storage);
    const next = meta.savedQueries.filter((q) => q.id !== queryId);
    if (next.length === meta.savedQueries.length) return false;
    meta.savedQueries = next;
    this.writeMeta(storage, meta);
    return true;
  }

  private transferSnapshot(
    workspaceId: string,
    workspaceFolder: string,
    storage: CanvasPluginStorage,
    includeDiscovered: boolean,
  ): WorkspaceTransferSnapshot {
    const meta = this.readMeta(storage);
    const secrets = this.readSecrets(storage);
    const discovered = includeDiscovered && workspaceId ? this.discoveredFor(workspaceId, workspaceFolder) : includeDiscovered ? discoverWorkspaceConnections(workspaceFolder) : [];
    return {
      workspaceFolder,
      manualConnections: secrets.manualConnections,
      discoveredConnections: discovered,
      readOnlyOverrides: meta.readOnlyOverrides,
      savedQueries: meta.savedQueries,
    };
  }

  exportWorkspaceConfig(
    workspaceId: string,
    workspaceFolder: string,
    storage: CanvasPluginStorage,
    options: { includeSecrets: boolean },
  ): Record<string, unknown> | null {
    const meta = this.readMeta(storage);
    const secrets = this.readSecrets(storage);
    const hasOverrides = Object.keys(meta.readOnlyOverrides).length > 0;
    // Skip filesystem discovery for workspaces that have nothing stored in Sequel.
    if (secrets.manualConnections.length === 0 && !hasOverrides && meta.savedQueries.length === 0) {
      return null;
    }
    const needsDiscovered = hasOverrides || meta.savedQueries.some((q) => Boolean(q.connectionId));
    return buildWorkspaceExport(this.transferSnapshot(workspaceId, workspaceFolder, storage, needsDiscovered), options);
  }

  planImportWorkspaceConfig(
    workspaceId: string,
    workspaceFolder: string,
    storage: CanvasPluginStorage,
    data: Record<string, unknown>,
  ): PluginWorkspaceTransferPlan {
    const needsDiscovered =
      (typeof data.readOnlyByName === "object" && data.readOnlyByName !== null && Object.keys(data.readOnlyByName).length > 0) ||
      this.readMeta(storage).savedQueries.some((q) => Boolean(q.connectionId));
    return planWorkspaceImport(data, this.transferSnapshot(workspaceId, workspaceFolder, storage, needsDiscovered));
  }

  async importWorkspaceConfig(
    workspaceId: string,
    workspaceFolder: string,
    storage: CanvasPluginStorage,
    data: Record<string, unknown>,
  ): Promise<void> {
    const meta = this.readMeta(storage);
    const result = applyWorkspaceImport(data, this.transferSnapshot(workspaceId, workspaceFolder, storage, true), uniqueId);
    this.writeSecrets(storage, { manualConnections: result.manualConnections });
    meta.readOnlyOverrides = result.readOnlyOverrides;
    meta.savedQueries = result.savedQueries;
    this.writeMeta(storage, meta);
    this.discoveredCache.delete(workspaceId);
    for (const replaced of result.replacedConnections) {
      await this.closeConnection(workspaceId, replaced);
    }
  }

  private readDrafts(storage: CanvasPluginStorage): Record<string, string> {
    const raw = storage.get(DRAFTS_KEY);
    return raw && typeof raw === "object" ? { ...(raw as Record<string, string>) } : {};
  }

  saveDraft(storage: CanvasPluginStorage, connectionId: string, sql: string) {
    storage.set(DRAFTS_KEY, { ...this.readDrafts(storage), [connectionId]: sql });
  }

  private readPaneSizes(storage: CanvasPluginStorage): PaneSizes {
    return sanitizePaneSizes(storage.get(PANE_SIZES_KEY));
  }

  savePaneSizes(storage: CanvasPluginStorage, update: PaneSizes): PaneSizes {
    const merged = { ...this.readPaneSizes(storage), ...sanitizePaneSizes(update) };
    storage.set(PANE_SIZES_KEY, merged);
    return merged;
  }

  /** The key of what the tab shows for a connection, when the tab started the run; runs from the chat leave the tab alone. */
  private tabRunKey(workspaceId: string, conn: ConnectionSecret, inTab: boolean | undefined): string | null {
    return inTab ? `${workspaceId}:${conn.id}` : null;
  }

  private startTabRun(tabKey: string | null) {
    if (tabKey) this.runningInTab.set(tabKey, (this.runningInTab.get(tabKey) ?? 0) + 1);
  }

  private endTabRun(tabKey: string | null) {
    if (!tabKey) return;
    const stillRunning = (this.runningInTab.get(tabKey) ?? 1) - 1;
    if (stillRunning > 0) this.runningInTab.set(tabKey, stillRunning);
    else this.runningInTab.delete(tabKey);
  }

  setActiveConnection(storage: CanvasPluginStorage, connectionId: string) {
    const meta = this.readMeta(storage);
    meta.activeConnectionId = connectionId;
    this.writeMeta(storage, meta);
  }

  setConnectionReadOnly(workspaceId: string, workspaceFolder: string, storage: CanvasPluginStorage, connectionId: string, readOnly: boolean) {
    const conn = this.resolveConnection(workspaceId, workspaceFolder, storage, connectionId);
    if (isMiradorStateFile(conn.filePath) && !readOnly) {
      throw new Error("~/.mirador/state.sqlite is always locked as read-only.");
    }
    if (isAlwaysReadOnly(conn.dialect) && !readOnly) {
      throw new Error(`${DIALECT_META[conn.dialect].label} connections are always read-only.`);
    }
    const meta = this.readMeta(storage);
    meta.readOnlyOverrides[conn.id] = readOnly;
    this.writeMeta(storage, meta);
  }

  async addManualConnection(workspaceId: string, workspaceFolder: string, storage: CanvasPluginStorage, input: AddConnectionInput): Promise<SavedConnection> {
    const typed = connectionFromInput(input, uniqueId("manual"), workspaceFolder);
    const listedAs = (find: (conn: ConnectionSecret) => boolean) => this.allSecrets(workspaceId, workspaceFolder, storage).find(find);
    const sameAsTyped = listedAs((conn) => sameDatabaseAndUser(conn, typed) && sameSignIn(conn, typed));
    const resignedId = sameAsTyped ? null : await this.signSavedTwinInAs(workspaceId, storage, typed);
    if (!sameAsTyped && !resignedId) {
      const secrets = this.readSecrets(storage);
      secrets.manualConnections = [typed, ...secrets.manualConnections];
      this.writeSecrets(storage, secrets);
    }
    const listed = sameAsTyped ?? listedAs((conn) => conn.id === resignedId);
    const locksListed = Boolean(listed && typed.readOnly && !listed.readOnly);
    const chosen = listed ? { ...listed, readOnly: listed.readOnly || typed.readOnly } : typed;

    const meta = this.readMeta(storage);
    meta.activeConnectionId = chosen.id;
    if (locksListed) meta.readOnlyOverrides[chosen.id] = true;
    this.writeMeta(storage, meta);

    return {
      connection: toPublicConnection(chosen, this.connErrors.get(`${workspaceId}:${chosen.id}`) ?? null),
      alreadyListed: Boolean(listed),
      signInUpdated: Boolean(resignedId),
    };
  }

  /**
   * Gives the entry saved here for the typed database and user the typed password or token, closing what its old one
   * opened, and returns its id; null when no such entry is saved. Discovered entries stay as their files say.
   */
  private async signSavedTwinInAs(workspaceId: string, storage: CanvasPluginStorage, typed: ConnectionSecret): Promise<string | null> {
    const secrets = this.readSecrets(storage);
    const outdated = secrets.manualConnections.find((conn) => sameDatabaseAndUser(conn, typed));
    if (!outdated) return null;
    const resigned: ConnectionSecret = { ...outdated, url: typed.url, password: typed.password, authToken: typed.authToken, tls: typed.tls ?? outdated.tls };
    secrets.manualConnections = secrets.manualConnections.map((conn) => (conn === outdated ? resigned : conn));
    this.writeSecrets(storage, secrets);
    await this.closeConnection(workspaceId, outdated);
    return outdated.id;
  }

  async testUnsavedConnection(workspaceFolder: string, input: AddConnectionInput): Promise<{ ok: boolean; version?: string; latencyMs: number }> {
    const conn = connectionFromInput(input, uniqueId("unsaved"), workspaceFolder);
    const adapter = this.registry.get(conn.dialect);
    try {
      return await adapter.testConnection(conn);
    } catch (err) {
      throw new Error(describeError(err, conn));
    } finally {
      await adapter.release?.(conn);
    }
  }

  async removeManualConnection(workspaceId: string, storage: CanvasPluginStorage, connectionId: string): Promise<void> {
    const secrets = this.readSecrets(storage);
    const removed = secrets.manualConnections.find((c) => c.id === connectionId);
    secrets.manualConnections = secrets.manualConnections.filter((c) => c.id !== connectionId);
    this.writeSecrets(storage, secrets);
    const meta = this.readMeta(storage);
    if (meta.activeConnectionId === connectionId) meta.activeConnectionId = null;
    if (meta.savedQueries.some((q) => q.connectionId === connectionId)) {
      meta.savedQueries = meta.savedQueries.map((q) => {
        if (q.connectionId !== connectionId) return q;
        const { connectionId: _removed, ...rest } = q;
        return rest;
      });
    }
    this.writeMeta(storage, meta);
    const { [connectionId]: _, ...otherDrafts } = this.readDrafts(storage);
    storage.set(DRAFTS_KEY, otherDrafts);
    if (removed) await this.closeConnection(workspaceId, removed);
  }

  /** Closes the pool `connection` opened and forgets its schema, last result, last plan and error. */
  private async closeConnection(workspaceId: string, connection: ConnectionSecret) {
    const key = `${workspaceId}:${connection.id}`;
    this.schemaCache.delete(key);
    this.lastQueries.delete(key);
    this.lastExplains.delete(key);
    this.connErrors.delete(key);
    await this.registry.get(connection.dialect).release?.(connection);
  }

  async testConnection(
    workspaceId: string,
    workspaceFolder: string,
    storage: CanvasPluginStorage,
    connectionIdOrName?: string,
  ): Promise<{ ok: boolean; connection: ConnectionPublic; version?: string; latencyMs: number }> {
    const conn = this.resolveConnection(workspaceId, workspaceFolder, storage, connectionIdOrName);
    try {
      const res = await this.registry.get(conn.dialect).testConnection(conn);
      this.connErrors.set(`${workspaceId}:${conn.id}`, null);
      return { ...res, connection: toPublicConnection(conn, null) };
    } catch (err) {
      const msg = describeError(err, conn);
      this.connErrors.set(`${workspaceId}:${conn.id}`, msg);
      throw new Error(msg);
    }
  }

  async introspectSchema(
    workspaceId: string,
    workspaceFolder: string,
    storage: CanvasPluginStorage,
    options: { connectionId?: string; forceRefresh?: boolean; inTab?: boolean } = {},
  ): Promise<{ connection: ConnectionPublic; schema: SchemaInfo }> {
    const conn = this.resolveConnection(workspaceId, workspaceFolder, storage, options.connectionId);
    const cacheKey = `${workspaceId}:${conn.id}`;
    if (!options.forceRefresh) {
      const cached = this.schemaCache.get(cacheKey);
      if (cached && Date.now() - cached.fetchedAt < 60_000) {
        return { connection: toPublicConnection(conn, null), schema: cached };
      }
    }

    const tabKey = this.tabRunKey(workspaceId, conn, options.inTab);
    this.startTabRun(tabKey);
    try {
      const schema = await this.registry.get(conn.dialect).introspectSchema(conn);
      this.schemaCache.set(cacheKey, schema);
      this.connErrors.set(cacheKey, null);
      return { connection: toPublicConnection(conn, null), schema };
    } catch (err) {
      const msg = describeError(err, conn);
      this.connErrors.set(cacheKey, msg);
      throw new Error(msg);
    } finally {
      this.endTabRun(tabKey);
    }
  }

  async runQuery(
    workspaceId: string,
    workspaceFolder: string,
    storage: CanvasPluginStorage,
    options: { connectionId?: string; sql: string; maxRows?: number; timeoutMs?: number; inTab?: boolean },
  ): Promise<{ connection: ConnectionPublic; result: QueryResult }> {
    const conn = this.resolveConnection(workspaceId, workspaceFolder, storage, options.connectionId);
    const sql = options.sql.trim();
    if (!sql) throw new Error("Enter a SQL query first.");

    const tabKey = this.tabRunKey(workspaceId, conn, options.inTab);
    this.startTabRun(tabKey);
    try {
      const result = await this.registry.get(conn.dialect).runReadOnlyQuery(conn, sql, {
        maxRows: options.maxRows,
        timeoutMs: options.timeoutMs,
      });
      this.connErrors.set(`${workspaceId}:${conn.id}`, null);
      if (tabKey) this.lastQueries.set(tabKey, { sql, connectionId: conn.id, result });

      const meta = this.readMeta(storage);
      meta.history = [
        {
          id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          connectionId: conn.id,
          sql,
          ranAt: Date.now(),
          durationMs: result.durationMs,
          rowCount: result.rowCount,
          ...(options.inTab ? {} : { fromChat: true }),
        },
        ...meta.history.filter((h) => h.sql !== sql || h.connectionId !== conn.id),
      ].slice(0, MAX_HISTORY);
      this.writeMeta(storage, meta);

      return { connection: toPublicConnection(conn, null), result };
    } catch (err) {
      const msg = describeError(err, conn);
      const meta = this.readMeta(storage);
      meta.history = [
        {
          id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          connectionId: conn.id,
          sql,
          ranAt: Date.now(),
          durationMs: 0,
          rowCount: 0,
          error: msg,
          ...(options.inTab ? {} : { fromChat: true }),
        },
        ...meta.history,
      ].slice(0, MAX_HISTORY);
      this.writeMeta(storage, meta);
      throw new Error(msg);
    } finally {
      this.endTabRun(tabKey);
    }
  }

  async explainQuery(
    workspaceId: string,
    workspaceFolder: string,
    storage: CanvasPluginStorage,
    options: { connectionId?: string; sql: string; analyze?: boolean; inTab?: boolean },
  ): Promise<{ connection: ConnectionPublic; plan: ExplainPlan }> {
    const conn = this.resolveConnection(workspaceId, workspaceFolder, storage, options.connectionId);
    const sql = options.sql.trim();
    if (!sql) throw new Error("Provide a SQL query to explain.");

    const tabKey = this.tabRunKey(workspaceId, conn, options.inTab);
    this.startTabRun(tabKey);
    try {
      const plan = await this.registry.get(conn.dialect).explainQuery(conn, sql, { analyze: options.analyze === true });
      if (tabKey) this.lastExplains.set(tabKey, { sql, connectionId: conn.id, plan });
      return { connection: toPublicConnection(conn, null), plan };
    } catch (err) {
      const msg = describeError(err, conn);
      throw new Error(msg);
    } finally {
      this.endTabRun(tabKey);
    }
  }

  async proposeMutation(
    workspaceId: string,
    workspaceFolder: string,
    storage: CanvasPluginStorage,
    options: { connectionId?: string; sql: string; reason: string; maxDiffRows?: number; proposedIn?: string; inTab?: boolean },
  ): Promise<{ connection: ConnectionPublic; proposal: MutationProposal }> {
    const conn = this.resolveConnection(workspaceId, workspaceFolder, storage, options.connectionId);
    if (conn.readOnly) {
      if (isAlwaysReadOnly(conn.dialect)) {
        throw new Error(`${DIALECT_META[conn.dialect].label} connections are read-only in Sequel.`);
      }
      throw new Error(`Connection "${conn.name}" is locked as read-only. Unlock it in the Sequel tab if you intend to propose mutations.`);
    }
    const sql = options.sql.trim();
    const analysis = analyzeSql(sql, SQL_LEXING[conn.dialect]);
    if (analysis.statements.length === 0) throw new Error("Proposal SQL is empty.");
    if (analysis.isReadOnly) {
      throw new Error("This SQL appears to be read-only. Use db_query instead of db_propose.");
    }

    const tabKey = this.tabRunKey(workspaceId, conn, options.inTab);
    this.startTabRun(tabKey);
    try {
      const dry = await this.registry.get(conn.dialect).dryRunMutation(conn, sql, { maxDiffRows: options.maxDiffRows });
      const proposal: MutationProposal = {
        id: `prop-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        connectionId: conn.id,
        connectionName: conn.name,
        dialect: conn.dialect,
        sql,
        reason: options.reason.trim(),
        statementKinds: analysis.kinds,
        isDdl: analysis.isDdl,
        dryRunMode: dry.dryRunMode,
        caveats: dry.caveats,
        affectedTables: dry.affectedTables,
        insertedCount: dry.insertedCount,
        updatedCount: dry.updatedCount,
        deletedCount: dry.deletedCount,
        affectedRows: dry.affectedRows,
        rowDiffs: dry.rowDiffs,
        truncated: dry.truncated,
        status: "pending",
        createdAt: Date.now(),
        proposedIn: options.proposedIn,
      };

      const meta = this.readMeta(storage);
      meta.proposals = [proposal, ...meta.proposals];
      this.writeMeta(storage, meta);
      return { connection: toPublicConnection(conn, null), proposal };
    } catch (err) {
      const msg = describeError(err, conn);
      throw new Error(msg);
    } finally {
      this.endTabRun(tabKey);
    }
  }

  async applyProposal(
    workspaceId: string,
    workspaceFolder: string,
    storage: CanvasPluginStorage,
    proposalId: string,
    { inTab }: { inTab?: boolean } = {},
  ): Promise<{ proposal: MutationProposal; message: string }> {
    const existing = this.openProposal(storage, proposalId);
    const conn = this.resolveConnection(workspaceId, workspaceFolder, storage, existing.connectionId);
    if (conn.readOnly) {
      throw new Error(
        isAlwaysReadOnly(conn.dialect)
          ? `${DIALECT_META[conn.dialect].label} connections are read-only in Sequel.`
          : `Connection "${conn.name}" is locked as read-only.`,
      );
    }

    const tabKey = this.tabRunKey(workspaceId, conn, inTab);
    this.applyingProposals.add(proposalId);
    this.startTabRun(tabKey);
    try {
      const applied = await this.registry.get(conn.dialect).applyMutation(conn, existing.sql);
      const updated = resolved(existing, { status: "applied", applyError: undefined, applyMessage: applied.message });
      this.replaceProposal(storage, updated);
      this.schemaCache.delete(`${workspaceId}:${conn.id}`);
      return { proposal: updated, message: applied.message };
    } catch (err) {
      const msg = describeError(err, conn);
      const failed = resolved(existing, { status: "failed", applyError: msg });
      this.replaceProposal(storage, failed);
      throw new RecordedApplyFailure(msg);
    } finally {
      this.applyingProposals.delete(proposalId);
      this.endTabRun(tabKey);
    }
  }

  rejectProposal(storage: CanvasPluginStorage, proposalId: string, note?: string): MutationProposal {
    const existing = this.getProposal(storage, proposalId);
    if (!existing) throw new Error(`Proposal "${proposalId}" not found.`);
    if (this.applyingProposals.has(proposalId)) throw new Error(`Proposal "${proposalId}" is being applied.`);
    if (!proposalIsOpen(existing)) return existing;
    const updated = asRejected(existing, note);
    this.replaceProposal(storage, updated);
    return updated;
  }

  /** Rejects those of the given proposals still open and not being applied, in one write, since each carries its row diffs. */
  rejectOpenProposals(storage: CanvasPluginStorage, proposalIds: string[]): MutationProposal[] {
    const asked = new Set(proposalIds);
    const meta = this.readMeta(storage);
    const rejectable = (proposal: MutationProposal) => asked.has(proposal.id) && proposalIsOpen(proposal) && !this.applyingProposals.has(proposal.id);
    const now = Date.now();
    const rejectedById = new Map(meta.proposals.filter(rejectable).map((proposal) => [proposal.id, asRejected(proposal, undefined, now)] as const));
    if (rejectedById.size === 0) return [];
    meta.proposals = meta.proposals.map((proposal) => rejectedById.get(proposal.id) ?? proposal);
    this.writeMeta(storage, meta);
    return [...rejectedById.values()];
  }

  /**
   * The resolved proposal, marked as told, when the agent of `conversationId` proposed it and hasn't heard the outcome
   * yet; null otherwise. Reading and marking happen without an await between them, so only one caller wins. A proposal
   * from before Sequel recorded who proposed it counts as this conversation's only when its card resolved it just now.
   */
  claimOutcomeNotice(
    storage: CanvasPluginStorage,
    proposalId: string,
    { conversationId, resolvedHere }: { conversationId: string; resolvedHere: boolean },
  ): MutationProposal | null {
    const proposal = this.getProposal(storage, proposalId);
    if (!proposal || proposal.status === "pending" || proposal.agentToldOutcome) return null;
    const proposedHere = proposal.proposedIn === conversationId || (resolvedHere && proposal.proposedIn === undefined);
    if (!proposedHere) return null;
    const told: MutationProposal = { ...proposal, agentToldOutcome: true };
    this.replaceProposal(storage, told);
    return told;
  }

  private openProposal(storage: CanvasPluginStorage, proposalId: string): MutationProposal {
    const existing = this.getProposal(storage, proposalId);
    if (!existing) throw new Error(`Proposal "${proposalId}" not found.`);
    if (!proposalIsOpen(existing)) throw new Error(`Proposal "${proposalId}" is already ${existing.status}.`);
    if (this.applyingProposals.has(proposalId)) throw new Error(`Proposal "${proposalId}" is already being applied.`);
    return existing;
  }

  private replaceProposal(storage: CanvasPluginStorage, updated: MutationProposal) {
    const meta = this.readMeta(storage);
    meta.proposals = meta.proposals.map((p) => (p.id === updated.id ? updated : p));
    this.writeMeta(storage, meta);
  }

  getProposal(storage: CanvasPluginStorage, proposalId: string): MutationProposal | null {
    return this.readMeta(storage).proposals.find((p) => p.id === proposalId) ?? null;
  }
}

export function summarizeSchemaForAgent(conn: ConnectionPublic, schema: SchemaInfo, filterTables?: string[]): string {
  const filterSet = filterTables && filterTables.length > 0 ? new Set(filterTables.map((t) => t.toLowerCase())) : null;
  const tables = filterSet
    ? schema.tables.filter((t) => filterSet.has(t.name.toLowerCase()) || (t.schema && filterSet.has(`${t.schema}.${t.name}`.toLowerCase())))
    : schema.tables;

  const lines: string[] = [
    `Schema for ${conn.name} (${DIALECT_META[schema.dialect].label}${schema.database ? ` · ${schema.database}` : ""}) — ${tables.length} ${tables.length === 1 ? "object" : "objects"}:`,
  ];
  for (const t of tables.slice(0, 60)) {
    const label = t.schema && t.schema !== "main" ? `${t.schema}.${t.name}` : t.name;
    const est = typeof t.rowEstimate === "number" ? ` (~${t.rowEstimate} rows)` : "";
    const cols = t.columns
      .map((c) => `${c.name}:${c.type}${c.primaryKey ? "[PK]" : ""}${c.nullable ? "?" : ""}`)
      .join(", ");
    lines.push(`- ${t.kind === "view" ? "VIEW " : ""}${label}${est}: ${cols}`);
    for (const fk of t.foreignKeys) {
      lines.push(`  FK ${fk.column} → ${fk.refSchema ? `${fk.refSchema}.` : ""}${fk.refTable}.${fk.refColumn}`);
    }
  }
  if (tables.length > 60) lines.push(`... (${tables.length - 60} more tables; pass tables: [...] to focus)`);
  return lines.join("\n");
}

export function summarizeQueryForAgent(conn: ConnectionPublic, result: QueryResult): string {
  const lines: string[] = [
    `${conn.name} (${DIALECT_META[conn.dialect].label}): ${result.rowCount} row(s) in ${result.durationMs}ms${result.truncated ? " [truncated]" : ""}`,
  ];
  if (result.columns.length > 0) {
    lines.push(`Columns: ${result.columns.map((c) => c.name).join(", ")}`);
  }
  const preview = result.rows.slice(0, 20);
  if (preview.length > 0) {
    lines.push(JSON.stringify(preview, null, 2).slice(0, 4500));
    if (result.rows.length > 20) lines.push(`... (${result.rows.length - 20} more rows visible in the canvas table)`);
  }
  return lines.join("\n");
}

export function summarizeExplainForAgent(conn: ConnectionPublic, plan: ExplainPlan): string {
  const lines: string[] = [
    `EXPLAIN (${DIALECT_META[plan.dialect].label}${plan.analyzed ? ", ANALYZE" : ""}) on ${conn.name}:`,
  ];
  if (typeof plan.totalCost === "number") lines.push(`Total cost: ${plan.totalCost.toFixed(2)}`);
  if (typeof plan.executionTimeMs === "number") lines.push(`Execution time: ${plan.executionTimeMs.toFixed(2)}ms`);
  if (plan.warnings.length > 0) {
    lines.push(`Warnings:\n${plan.warnings.map((w) => `- ${w}`).join("\n")}`);
  }
  const walk = (nodes: ExplainPlan["root"], depth: number) => {
    for (const n of nodes) {
      const pad = "  ".repeat(depth);
      const meta = [
        n.relation ? `on ${n.relation}` : "",
        n.index ? `via ${n.index}` : "",
        typeof n.cost === "number" ? `cost=${n.cost.toFixed(1)}` : "",
        typeof n.actualRows === "number" ? `actual=${n.actualRows}` : typeof n.estimatedRows === "number" ? `est=${n.estimatedRows}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      lines.push(`${pad}- ${n.operation}${meta ? ` (${meta})` : ""}${n.detail ? ` — ${n.detail}` : ""}`);
      walk(n.children, depth + 1);
    }
  };
  walk(plan.root, 0);
  return lines.join("\n");
}

export function summarizeProposalForAgent(proposal: MutationProposal): string {
  const lines: string[] = [
    `Published mutation proposal ${proposal.id} on ${proposal.connectionName} (${DIALECT_META[proposal.dialect].label}) for user approval on the canvas:`,
    `- Dry-run mode: ${proposal.dryRunMode}`,
    `- Statements: ${proposal.statementKinds.join(", ")}${proposal.isDdl ? " [DDL]" : ""}`,
    `- Affected tables: ${proposal.affectedTables.join(", ") || "(none detected)"}`,
    `- Row diff summary: +${proposal.insertedCount} inserted, ~${proposal.updatedCount} updated, -${proposal.deletedCount} deleted (${proposal.affectedRows} total affected)`,
  ];
  for (const c of proposal.caveats) lines.push(`- Note: ${c}`);
  lines.push("Waiting for the user to click Apply or Reject on the canvas card. Nothing has been committed yet.");
  return lines.join("\n");
}

export function summarizeSavedConnectionForAgent(saved: SavedConnection): string {
  const { connection } = saved;
  const what = `**${connection.name}** [id=${connection.id}] · ${DIALECT_META[connection.dialect].label} · ${connection.redactedTarget}${connection.readOnly ? " · READ-ONLY" : ""}`;
  const how = saved.alreadyListed
    ? saved.signInUpdated
      ? "It was already listed, and now signs in with what the user typed."
      : "It was already listed."
    : "It is saved in this workspace.";
  return `The user added the database connection ${what} from your Add database card. ${how} Pass connection="${connection.id}" to db_schema, db_query, db_explain or db_propose.`;
}

export function summarizeProposalOutcomeForAgent(proposal: MutationProposal): string {
  const which = `SQL proposal \`${proposal.id}\` on **${proposal.connectionName}**`;
  switch (proposal.status) {
    case "applied":
      return `Applied ${which}${proposal.applyMessage ? `: ${proposal.applyMessage}` : "."}`;
    case "rejected":
      return `Rejected ${which}.${proposal.rejectNote ? ` Reason: ${proposal.rejectNote}` : ""}`;
    case "failed":
      return `Applying ${which} failed: ${proposal.applyError ?? "unknown error"}`;
    case "pending":
      return `${which} is still waiting for the user.`;
  }
}
