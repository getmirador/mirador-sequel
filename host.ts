import type {
  CanvasActionContext,
  CanvasHost,
  CanvasToolContext,
  PluginBackgroundContext,
  PluginItem,
  WorkspaceTabContext,
} from "./mirador/api.ts";
import {
  RecordedApplyFailure,
  SequelController,
  draftConnection,
  type AddConnectionInput,
  summarizeExplainForAgent,
  summarizeProposalForAgent,
  summarizeProposalOutcomeForAgent,
  summarizeQueryForAgent,
  summarizeSavedConnectionForAgent,
  summarizeSchemaForAgent,
} from "./sequel/controller.ts";
import {
  DIALECT_META,
  formatSchemaForPrompt,
  proposalIsOpen,
  sanitizePaneSizes,
  secretTypedOnCard,
  type DbDialect,
  type MutationProposal,
  type SequelCanvasItemData,
} from "./sequel/model.ts";

const controller = new SequelController();
let bgContext: PluginBackgroundContext | null = null;

const VALID_DIALECTS = new Set<DbDialect>(["postgres", "mysql", "mariadb", "sqlite", "clickhouse", "duckdb", "libsql", "mssql", "impala"]);

function asDialect(value: unknown): DbDialect | undefined {
  return typeof value === "string" && VALID_DIALECTS.has(value as DbDialect) ? (value as DbDialect) : undefined;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asPort(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  return typeof value === "string" && value.trim() ? Number(value) : undefined;
}

function connectionInputOf(action: Record<string, unknown>): AddConnectionInput {
  return {
    name: asOptionalString(action.name),
    dialect: asDialect(action.dialect),
    url: asOptionalString(action.url),
    filePath: asOptionalString(action.filePath),
    host: asOptionalString(action.host),
    port: asPort(action.port),
    database: asOptionalString(action.database),
    username: asOptionalString(action.username),
    password: asOptionalString(action.password),
    authToken: asOptionalString(action.authToken),
    tls: action.tls === "disable" || action.tls === "prefer" || action.tls === "require" ? action.tls : undefined,
    readOnly: action.readOnly === true,
  };
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((v): v is string => typeof v === "string" && v.trim() !== "");
  return items.length > 0 ? items : undefined;
}

function workspaceHandle(workspaceId: string): { storage: WorkspaceTabContext["storage"]; changed: () => void } | null {
  if (!bgContext) return null;
  try {
    const ctx = bgContext.inWorkspace(workspaceId);
    return { storage: ctx.storage, changed: () => ctx.changed() };
  } catch {
    return null;
  }
}

function notifyWorkspace(workspaceId: string) {
  workspaceHandle(workspaceId)?.changed();
}

function workspaceStorageOf(workspaceId: string, fallback: CanvasToolContext["storage"]) {
  return workspaceHandle(workspaceId)?.storage ?? fallback;
}

function proposalItemData(proposal: MutationProposal, workspaceId: string): SequelCanvasItemData {
  return { kind: "proposal", proposal, workspaceId };
}

function showProposalOnItems(context: CanvasActionContext<SequelCanvasItemData>, proposal: MutationProposal) {
  for (const existing of context.items()) {
    if (existing.data.kind === "proposal" && existing.data.proposal.id === proposal.id && showsAnotherOutcome(existing.data.proposal, proposal)) {
      context.change(existing.id, { data: proposalItemData(proposal, context.workspace.id) });
    }
  }
}

function withStoredProposal(data: SequelCanvasItemData): SequelCanvasItemData {
  if (data.kind !== "proposal" || !data.workspaceId) return data;
  const storage = workspaceHandle(data.workspaceId)?.storage;
  const stored = storage ? controller.getProposal(storage, data.proposal.id) : null;
  return stored && showsAnotherOutcome(data.proposal, stored) ? { ...data, proposal: stored } : data;
}

async function showOutcomeAndTellAgent(
  context: CanvasActionContext<SequelCanvasItemData>,
  storage: CanvasToolContext["storage"],
  proposalId: string,
  resolvedHere: boolean,
): Promise<{ proposal: MutationProposal | null }> {
  const stored = controller.getProposal(storage, proposalId);
  if (!stored) return { proposal: null };
  showProposalOnItems(context, stored);
  const told = controller.claimOutcomeNotice(storage, proposalId, { conversationId: context.conversationId, resolvedHere });
  if (told) await context.prompt(summarizeProposalOutcomeForAgent(told), { afterTurn: true });
  return { proposal: stored };
}

/** A note or message comes only with a new status, so the status and the apply error are all a card can show differently. */
function showsAnotherOutcome(shown: MutationProposal, stored: MutationProposal): boolean {
  return shown.status !== stored.status || shown.applyError !== stored.applyError;
}

/** Whether Apply or Reject on its card acts on it; a proposal Sequel no longer has counts, so the card hears why. */
function isOpen(storage: CanvasToolContext["storage"], proposalId: string): boolean {
  const stored = controller.getProposal(storage, proposalId);
  return !stored || proposalIsOpen(stored);
}

type ConnectionCard = Extract<SequelCanvasItemData, { kind: "connection" }>;

function connectionCardOf(item: PluginItem<SequelCanvasItemData>): ConnectionCard {
  if (item.data.kind !== "connection") throw new Error("Not an Add database card.");
  return item.data;
}

function whatTheUserDoesOn(draft: ConnectionCard["draft"]): string {
  const secret = secretTypedOnCard(draft);
  return secret ? `types the ${secret} on it, if it needs one, and clicks Save` : "checks it and clicks Save";
}

function proposalIdOf(item: PluginItem<SequelCanvasItemData>): string {
  if (item.data.kind !== "proposal") throw new Error("Not a proposal item.");
  return item.data.proposal.id;
}

const host: CanvasHost<SequelCanvasItemData> = {
  guidance: {
    summary:
      "multi-database SQL workbench (PostgreSQL, MySQL, MariaDB, SQLite, ClickHouse, DuckDB, LibSQL/Turso, SQL Server, Impala), interactive ER schema graphs, read-only queries, EXPLAIN plans, and transactional dry-run row-diff approvals; when inspecting schemas, querying databases, optimizing SQL, proposing data/schema changes, or adding a database connection.",
    instructions:
      "Sequel discovers workspace databases (.sqlite/.duckdb files, .env URLs, docker-compose services) and connects across PostgreSQL, MySQL, MariaDB, SQLite, ClickHouse, DuckDB, LibSQL/Turso, SQL Server, and Impala (read-only) while keeping credentials host-only. Start with db_connections or db_schema to see tables, columns, and foreign keys. When the database isn't listed, call db_add_connection with its host, port, database, username and TLS mode (never a password) — or url for LibSQL/Impala: it publishes an Add database card where the user finishes and saves it, and you hear the new connection's id. Then run strictly read-only SELECTs with db_query; inspect bottlenecks with db_explain; and ALWAYS propose writes/DDL through db_propose, which dry-runs inside BEGIN…ROLLBACK (or on a SQLite/DuckDB copy) and publishes a before/after row-diff card for the user to Apply or Reject. Call plugin_guide({ plugin: \"sequel\" }) for full guidance.",
    often:
      "When the user asks about database tables, data rows, query performance, or data fixes, use Sequel's db_schema, db_query, db_explain, and db_propose tools so results render visually on the canvas instead of ASCII tables.",
  },

  items: {
    query: {
      icon: "▦",
      placement: "page",
      opensWithRoom: { setting: "open-items" },
      outcome: (data) =>
        data.kind === "query"
          ? `${data.result.rowCount} ${data.result.rowCount === 1 ? "row" : "rows"} · ${data.result.durationMs}ms`
          : undefined,
    },
    schema: {
      icon: "◫",
      placement: "page",
      opensWithRoom: { setting: "open-items" },
      outcome: (data) =>
        data.kind === "schema"
          ? `${data.schema.tables.length} ${data.schema.tables.length === 1 ? "table" : "tables"} · ${DIALECT_META[data.dialect].badge}`
          : undefined,
    },
    explain: {
      icon: "⑂",
      placement: "page",
      opensWithRoom: { setting: "open-items" },
      outcome: (data) => {
        if (data.kind !== "explain") return undefined;
        const parts: string[] = [];
        if (typeof data.plan.totalCost === "number") parts.push(`cost ${data.plan.totalCost.toFixed(1)}`);
        if (data.plan.warnings.length > 0) parts.push(`${data.plan.warnings.length} warn`);
        return parts.join(" · ") || DIALECT_META[data.dialect].badge;
      },
    },
    proposal: {
      icon: "±",
      placement: "page",
      opensWithRoom: { setting: "open-items" },
      outcome: (data) => {
        if (data.kind !== "proposal") return undefined;
        const p = data.proposal;
        if (p.status !== "pending") return p.status;
        const delta = `+${p.insertedCount} ~${p.updatedCount} -${p.deletedCount}`;
        return `pending · ${delta}`;
      },
      listed: (item) => withStoredProposal(item.data),
    },
    connection: {
      icon: "⛁",
      placement: "page",
      opensWithRoom: { setting: "open-items" },
      outcome: (data) => (data.kind === "connection" ? (data.saved ? "saved" : "waiting for you") : undefined),
    },
  },

  tools: {
    db_connections: {
      description:
        "List all auto-discovered and manually saved database connections in this workspace (SQLite, PostgreSQL, MySQL, MariaDB, ClickHouse, DuckDB, LibSQL/Turso, SQL Server, Impala). Credentials are always redacted.",
      input: {
        type: "object",
        properties: {
          refresh: { type: "boolean", description: "Re-scan the workspace for .sqlite/.duckdb files, .env variables, and docker-compose services." },
        },
      },
      async run(rawInput, context) {
        const input = (rawInput ?? {}) as Record<string, unknown>;
        const wsStorage = workspaceStorageOf(context.workspace.id, context.storage);
        const list = controller.listConnections(context.workspace.id, context.workspace.folder, wsStorage, input.refresh === true);
        if (input.refresh === true) notifyWorkspace(context.workspace.id);
        if (list.length === 0) {
          return "No database connections found in this workspace. Call db_add_connection with what you know of the database (host, port, database, username, TLS mode; never a password) to publish an Add database card, where the user types the password and saves it.";
        }
        const lines = [`Database connections in ${context.workspace.name} (${list.length}):`];
        for (const c of list) {
          lines.push(
            `- ${c.name} [id=${c.id}] · ${DIALECT_META[c.dialect].label} · ${c.redactedTarget} · source=${c.source}${c.readOnly ? " · READ-ONLY" : ""}`,
          );
        }
        return lines.join("\n");
      },
    },

    db_add_connection: {
      description:
        "Have the user add a database connection: publishes an Add database card on the canvas, filled in with what you pass, where the user types the password or token, tests the connection and saves it. You hear the new connection's id once it's saved. Never pass or ask in chat for a password or token. For a server that needs a password, pass host, port, database and username rather than url, so the card has a Password field.",
      input: {
        type: "object",
        properties: {
          dialect: { type: "string", enum: [...VALID_DIALECTS], description: "Database type; optional when url or filePath implies it." },
          name: { type: "string", description: "Name the connection is listed under, such as \"staging\"." },
          host: { type: "string", description: "Server host name or IP address." },
          port: { type: "number", description: "Server port; the dialect's default when left out." },
          database: { type: "string", description: "Database name." },
          username: { type: "string", description: "User to sign in as." },
          tls: {
            type: "string",
            enum: ["disable", "prefer", "require"],
            description:
              "PostgreSQL, MySQL, MariaDB and SQL Server. \"require\" for a server that refuses connections without TLS, such as AWS RDS with rds.force_ssl. Leave out for the driver's default: none for PostgreSQL, TLS when offered for the others.",
          },
          url: {
            type: "string",
            description:
              "Connection URL, for a database that needs no password, for LibSQL/Turso (the user types the token), or for Impala (e.g. impala://host:21050/default?auth=kerberos&tls=require&ca=/path/to/ca.pem). A URL with a password or token in it is refused.",
          },
          filePath: { type: "string", description: "SQLite or DuckDB file, absolute or relative to the workspace folder." },
          readOnly: { type: "boolean", description: "Ticks Read-only on the card, such as for a shared or production database." },
          reason: { type: "string", description: "One sentence for the user: which database this is and where its details came from." },
        },
      },
      async run(rawInput, context) {
        const input = (rawInput ?? {}) as Record<string, unknown>;
        const { draft, name } = draftConnection(connectionInputOf(input), context.workspace.folder);
        const reason = asOptionalString(input.reason)?.trim();
        context.publish({
          type: "connection",
          title: `Add database · ${name}`,
          data: { kind: "connection", draft, ...(reason ? { reason } : {}), createdAt: Date.now() },
        });
        return `Published an Add database card for ${name} (${DIALECT_META[draft.dialect].label}). The user ${whatTheUserDoesOn(draft)}; you hear the connection's id once it's saved.`;
      },
    },

    db_schema: {
      description:
        "Introspect database schemas, tables, views, columns, primary keys, foreign keys, indexes, and row estimates. Publishes an interactive ER schema diagram on the canvas.",
      input: {
        type: "object",
        properties: {
          connection: { type: "string", description: "Optional connection ID, name, or dialect (defaults to active workspace connection)." },
          tables: { type: "array", items: { type: "string" }, description: "Optional table names to focus on in the summary and ER diagram." },
          refresh: { type: "boolean", description: "Bypass cached schema and re-introspect the database." },
          publish: { type: "boolean", description: "Publish an interactive ER diagram on the canvas (default true)." },
        },
      },
      async run(rawInput, context) {
        const input = (rawInput ?? {}) as Record<string, unknown>;
        const wsStorage = workspaceStorageOf(context.workspace.id, context.storage);
        const focusTables = asStringArray(input.tables);
        const { connection, schema } = await controller.introspectSchema(context.workspace.id, context.workspace.folder, wsStorage, {
          connectionId: typeof input.connection === "string" ? input.connection : undefined,
          forceRefresh: input.refresh === true,
        });
        notifyWorkspace(context.workspace.id);

        if (input.publish !== false) {
          context.publish({
            type: "schema",
            title: `Schema · ${connection.name}`,
            data: {
              kind: "schema",
              connectionId: connection.id,
              connectionName: connection.name,
              dialect: connection.dialect,
              schema,
              focusTables,
              createdAt: Date.now(),
            },
          });
        }
        return summarizeSchemaForAgent(connection, schema, focusTables);
      },
    },

    db_query: {
      description:
        "Execute a strictly read-only SQL query (SELECT, WITH ... SELECT, SHOW, DESCRIBE, PRAGMA) against any configured database with row caps and read-only transaction enforcement. Publishes a sortable/filterable result table card on the canvas.",
      command: { description: "Run a read-only SQL query and show the table on the canvas (e.g. sql=SELECT * FROM users LIMIT 20)" },
      input: {
        type: "object",
        required: ["sql"],
        properties: {
          sql: { type: "string", description: "Read-only SQL query to execute." },
          connection: { type: "string", description: "Optional connection ID, name, or dialect." },
          maxRows: { type: "number", description: "Maximum rows to return (default 200, max 1000)." },
          title: { type: "string", description: "Optional short title for the canvas result card." },
        },
      },
      async run(rawInput, context) {
        const input = (rawInput ?? {}) as Record<string, unknown>;
        const sql = typeof input.sql === "string" ? input.sql : "";
        if (!sql.trim()) throw new Error("sql is required.");
        const wsStorage = workspaceStorageOf(context.workspace.id, context.storage);
        const { connection, result } = await controller.runQuery(context.workspace.id, context.workspace.folder, wsStorage, {
          connectionId: typeof input.connection === "string" ? input.connection : undefined,
          sql,
          maxRows: typeof input.maxRows === "number" ? input.maxRows : undefined,
        });
        notifyWorkspace(context.workspace.id);

        const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : `Query · ${connection.name}`;
        context.publish({
          type: "query",
          title,
          data: {
            kind: "query",
            connectionId: connection.id,
            connectionName: connection.name,
            dialect: connection.dialect,
            sql,
            result,
            createdAt: Date.now(),
          },
        });
        return summarizeQueryForAgent(connection, result);
      },
    },

    db_explain: {
      description:
        "Run EXPLAIN (or safe read-only EXPLAIN ANALYZE on SELECTs) to inspect query execution plans, scan costs, index usage, and full-table scan warnings, and publish a visual plan tree to the canvas.",
      input: {
        type: "object",
        required: ["sql"],
        properties: {
          sql: { type: "string", description: "Read-only SQL query to explain." },
          connection: { type: "string", description: "Optional connection ID, name, or dialect." },
          analyze: { type: "boolean", description: "Run EXPLAIN ANALYZE inside a read-only transaction (PostgreSQL)." },
        },
      },
      async run(rawInput, context) {
        const input = (rawInput ?? {}) as Record<string, unknown>;
        const sql = typeof input.sql === "string" ? input.sql : "";
        if (!sql.trim()) throw new Error("sql is required.");
        const wsStorage = workspaceStorageOf(context.workspace.id, context.storage);
        const { connection, plan } = await controller.explainQuery(context.workspace.id, context.workspace.folder, wsStorage, {
          connectionId: typeof input.connection === "string" ? input.connection : undefined,
          sql,
          analyze: input.analyze === true,
        });
        notifyWorkspace(context.workspace.id);

        context.publish({
          type: "explain",
          title: `Explain · ${connection.name}`,
          data: {
            kind: "explain",
            connectionId: connection.id,
            connectionName: connection.name,
            dialect: connection.dialect,
            sql,
            plan,
            createdAt: Date.now(),
          },
        });
        return summarizeExplainForAgent(connection, plan);
      },
    },

    db_propose: {
      description:
        "Propose a database write or DDL migration (INSERT, UPDATE, DELETE, CREATE, ALTER, DROP). Executes a safe dry-run inside BEGIN…ROLLBACK (Postgres/MySQL/MariaDB/MSSQL) or on an isolated temp copy (SQLite/DuckDB) to compute exact before/after row diffs without committing anything, and publishes an Apply/Reject approval card on the canvas.",
      input: {
        type: "object",
        required: ["sql", "reason"],
        properties: {
          sql: { type: "string", description: "Write or DDL SQL statement(s) to preview and propose." },
          reason: { type: "string", description: "Short plain-English explanation of why this change is proposed." },
          connection: { type: "string", description: "Optional connection ID, name, or dialect." },
          maxDiffRows: { type: "number", description: "Maximum before/after diff rows to capture (default 100)." },
        },
      },
      async run(rawInput, context) {
        const input = (rawInput ?? {}) as Record<string, unknown>;
        const sql = typeof input.sql === "string" ? input.sql : "";
        const reason = typeof input.reason === "string" ? input.reason : "";
        if (!sql.trim()) throw new Error("sql is required.");
        const wsStorage = workspaceStorageOf(context.workspace.id, context.storage);
        const { proposal } = await controller.proposeMutation(context.workspace.id, context.workspace.folder, wsStorage, {
          connectionId: typeof input.connection === "string" ? input.connection : undefined,
          sql,
          reason,
          maxDiffRows: typeof input.maxDiffRows === "number" ? input.maxDiffRows : undefined,
          proposedIn: context.caller === "agent" ? context.conversationId : undefined,
        });
        notifyWorkspace(context.workspace.id);

        context.publish({
          type: "proposal",
          title: `Proposal · ${proposal.affectedTables[0] ?? proposal.connectionName}`,
          data: proposalItemData(proposal, context.workspace.id),
        });
        return summarizeProposalForAgent(proposal);
      },
    },
  },

  async action(item: PluginItem<SequelCanvasItemData>, rawAction: unknown, context: CanvasActionContext<SequelCanvasItemData>) {
    const action = (rawAction ?? {}) as Record<string, unknown>;
    const wsStorage = workspaceStorageOf(context.workspace.id, context.storage);

    switch (action.type) {
      case "apply-proposal": {
        const proposalId = proposalIdOf(item);
        const resolvedHere = isOpen(wsStorage, proposalId);
        if (resolvedHere) {
          try {
            await controller.applyProposal(context.workspace.id, context.workspace.folder, wsStorage, proposalId);
          } catch (err) {
            if (!(err instanceof RecordedApplyFailure)) throw err;
          }
          notifyWorkspace(context.workspace.id);
        }
        return showOutcomeAndTellAgent(context, wsStorage, proposalId, resolvedHere);
      }
      case "reject-proposal": {
        const proposalId = proposalIdOf(item);
        const note = typeof action.note === "string" ? action.note : undefined;
        const resolvedHere = isOpen(wsStorage, proposalId);
        controller.rejectProposal(wsStorage, proposalId, note);
        notifyWorkspace(context.workspace.id);
        return showOutcomeAndTellAgent(context, wsStorage, proposalId, resolvedHere);
      }
      case "sync-proposal":
        return showOutcomeAndTellAgent(context, wsStorage, proposalIdOf(item), false);
      case "test-new-connection":
        connectionCardOf(item);
        return controller.testUnsavedConnection(context.workspace.folder, connectionInputOf(action));
      case "add-connection": {
        const card = connectionCardOf(item);
        if (card.saved) throw new Error(`${card.saved.name} is saved already.`);
        const saved = await controller.addManualConnection(context.workspace.id, context.workspace.folder, wsStorage, connectionInputOf(action));
        notifyWorkspace(context.workspace.id);
        context.change(item.id, { data: { ...card, saved: saved.connection } });
        await context.prompt(summarizeSavedConnectionForAgent(saved), { afterTurn: true });
        return saved;
      }
      case "ask-agent": {
        const text = typeof action.text === "string" ? action.text.trim() : "";
        if (!text) throw new Error("Message is empty.");
        await context.prompt(text);
        return { ok: true };
      }
      default:
        throw new Error(`Unknown Sequel item action: ${String(action.type)}`);
    }
  },

  workspaceTab: {
    state(context: WorkspaceTabContext) {
      return controller.tabState(context.workspace.id, context.workspace.name, context.workspace.folder, context.storage, context.sharedStorage);
    },

    async action(rawAction: unknown, context: WorkspaceTabContext) {
      const action = (rawAction ?? {}) as Record<string, unknown>;
      const wsId = context.workspace.id;
      const wsFolder = context.workspace.folder;

      const withRefresh = async <T>(fn: () => Promise<T>): Promise<T> => {
        context.changed();
        try {
          return await fn();
        } finally {
          context.changed();
        }
      };

      switch (action.type) {
        case "refresh-connections": {
          const list = controller.listConnections(wsId, wsFolder, context.storage, true);
          context.changed();
          return { connections: list };
        }
        case "select-connection": {
          const connectionId = String(action.connectionId ?? "");
          controller.setActiveConnection(context.storage, connectionId);
          context.changed();
          return { ok: true };
        }
        case "add-connection": {
          const saved = await controller.addManualConnection(wsId, wsFolder, context.storage, connectionInputOf(action));
          context.changed();
          return saved;
        }
        case "test-new-connection":
          return controller.testUnsavedConnection(wsFolder, connectionInputOf(action));
        case "remove-connection": {
          await controller.removeManualConnection(wsId, context.storage, String(action.connectionId ?? ""));
          context.changed();
          return { ok: true };
        }
        case "set-readonly": {
          controller.setConnectionReadOnly(wsId, wsFolder, context.storage, String(action.connectionId ?? ""), action.readOnly === true);
          context.changed();
          return { ok: true };
        }
        case "test-connection": {
          return withRefresh(async () => {
            return controller.testConnection(
              wsId,
              wsFolder,
              context.storage,
              typeof action.connectionId === "string" ? action.connectionId : undefined,
            );
          });
        }
        case "load-schema": {
          return withRefresh(async () => {
            return controller.introspectSchema(wsId, wsFolder, context.storage, {
              connectionId: typeof action.connectionId === "string" ? action.connectionId : undefined,
              forceRefresh: action.forceRefresh === true,
              inTab: true,
            });
          });
        }
        case "run-query": {
          return withRefresh(async () => {
            return controller.runQuery(wsId, wsFolder, context.storage, {
              connectionId: typeof action.connectionId === "string" ? action.connectionId : undefined,
              sql: String(action.sql ?? ""),
              maxRows: typeof action.maxRows === "number" ? action.maxRows : undefined,
              inTab: true,
            });
          });
        }
        case "explain-query": {
          return withRefresh(async () => {
            return controller.explainQuery(wsId, wsFolder, context.storage, {
              connectionId: typeof action.connectionId === "string" ? action.connectionId : undefined,
              sql: String(action.sql ?? ""),
              analyze: action.analyze === true,
              inTab: true,
            });
          });
        }
        case "propose-mutation": {
          return withRefresh(async () => {
            return controller.proposeMutation(wsId, wsFolder, context.storage, {
              connectionId: typeof action.connectionId === "string" ? action.connectionId : undefined,
              sql: String(action.sql ?? ""),
              reason: typeof action.reason === "string" ? action.reason : "",
              inTab: true,
            });
          });
        }
        case "apply-proposal": {
          return withRefresh(async () => {
            return controller.applyProposal(wsId, wsFolder, context.storage, String(action.proposalId ?? ""), { inTab: true });
          });
        }
        case "reject-proposal": {
          const note = typeof action.note === "string" ? action.note : undefined;
          const proposal = controller.rejectProposal(context.storage, String(action.proposalId ?? ""), note);
          context.changed();
          return { proposal };
        }
        case "reject-open-proposals": {
          const rejected = controller.rejectOpenProposals(context.storage, asStringArray(action.proposalIds) ?? []);
          context.changed();
          return { rejected };
        }
        case "save-draft": {
          controller.saveDraft(context.storage, String(action.connectionId ?? ""), String(action.sql ?? ""));
          return { ok: true };
        }
        case "save-pane-sizes": {
          const paneSizes = controller.savePaneSizes(context.sharedStorage, sanitizePaneSizes(action.paneSizes));
          return { paneSizes };
        }
        case "save-query": {
          const saved = controller.saveQuery(wsId, wsFolder, context.storage, {
            id: asOptionalString(action.id),
            name: String(action.name ?? ""),
            sql: String(action.sql ?? ""),
            description: asOptionalString(action.description),
            connectionId: action.connectionId === null ? null : asOptionalString(action.connectionId),
          });
          context.changed();
          return { query: saved };
        }
        case "delete-saved-query": {
          const deleted = controller.deleteSavedQuery(context.storage, String(action.queryId ?? ""));
          if (deleted) context.changed();
          return { deleted };
        }
        case "format-schema-prompt": {
          const { connection, schema } = await controller.introspectSchema(wsId, wsFolder, context.storage, {
            connectionId: typeof action.connectionId === "string" ? action.connectionId : undefined,
          });
          const names = asStringArray(action.tableNames);
          const chosen = names
            ? schema.tables.filter((t) => names.includes(t.name) || (t.schema && names.includes(`${t.schema}.${t.name}`)))
            : schema.tables.slice(0, 12);
          return {
            text: formatSchemaForPrompt(connection.name, connection.dialect, chosen, typeof action.note === "string" ? action.note : undefined),
          };
        }
        default:
          throw new Error(`Unknown Sequel tab action: ${String(action.type)}`);
      }
    },
  },

  workspaceTransfer: {
    exportWorkspace(context, options) {
      return controller.exportWorkspaceConfig(context.workspace.id, context.workspace.folder, context.storage, options);
    },
    planImportWorkspace(data, context) {
      return controller.planImportWorkspaceConfig(context.workspace.id, context.workspace.folder, context.storage, data);
    },
    async importWorkspace(data, context) {
      await controller.importWorkspaceConfig(context.workspace.id, context.workspace.folder, context.storage, data);
      context.changed();
    },
  },

  background(context: PluginBackgroundContext) {
    bgContext = context;
  },
};

export default host;
