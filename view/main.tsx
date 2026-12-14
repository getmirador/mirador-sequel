import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createRoot } from "react-dom/client";
import type { PluginItem } from "../mirador/api.ts";
import {
  DIALECT_META,
  qualifiedTableName,
  type DbDialect,
  type MutationProposal,
  type SequelCanvasItemData,
  type SequelTabState,
  type TableInfo,
} from "../sequel/model.ts";
import { bridge, errorText, sendAction } from "./bridge.ts";
import { DataGrid } from "./DataGrid.tsx";
import { ErGraph } from "./ErGraph.tsx";
import { ExplainTree } from "./ExplainTree.tsx";
import { ProposalCard } from "./ProposalCard.tsx";
import { SqlCaption } from "./SqlCaption.tsx";
import { TextWithCode } from "./TextWithCode.tsx";
import { useConnectionDraft } from "./useConnectionDraft.ts";
import viewStyles from "./view.css" with { type: "text" };

type WorkbenchTab = "query" | "er" | "explain" | "proposals";

const ALL_DIALECTS: DbDialect[] = ["postgres", "mysql", "mariadb", "sqlite", "clickhouse", "duckdb", "libsql", "mssql"];

function WorkspaceTabApp() {
  const [state, setState] = useState<SequelTabState | null>(null);
  const [activeTab, setActiveTab] = useState<WorkbenchTab>("query");
  const [busy, setBusy] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [infoNotice, setInfoNotice] = useState<string | null>(null);

  // Schema explorer state
  const [schemaFilter, setSchemaFilter] = useState("");
  const [expandedTables, setExpandedTables] = useState<Record<string, boolean>>({});
  const [checkedTables, setCheckedTables] = useState<string[]>([]);

  // Add connection form state
  const [showAddConn, setShowAddConn] = useState(false);
  const [newDialect, setNewDialect] = useState<DbDialect>("postgres");
  const [newName, setNewName] = useState("");
  const [newUrl, setNewUrl] = useState("");
  const [newHost, setNewHost] = useState("localhost");
  const [newPort, setNewPort] = useState("5432");
  const [newDatabase, setNewDatabase] = useState("");
  const [newUser, setNewUser] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newToken, setNewToken] = useState("");
  const [newReadOnly, setNewReadOnly] = useState(false);

  useEffect(() => {
    return bridge().onState(setState);
  }, []);

  const activeConn = useMemo(
    () => state?.connections.find((c) => c.id === state.activeConnectionId) ?? state?.connections[0] ?? null,
    [state],
  );
  const [sqlText, editSql] = useConnectionDraft(activeConn?.id ?? null, state?.drafts);

  const loadSchemaShowingErrorsInSidebar = (connectionId: string, forceRefresh = false) =>
    sendAction({ type: "load-schema", connectionId, forceRefresh }).catch(() => {});

  // Auto-load schema when switching to a connection with no cached schema
  useEffect(() => {
    if (!activeConn || state?.schema || busy) return;
    loadSchemaShowingErrorsInSidebar(activeConn.id);
  }, [activeConn?.id]);

  const runAction = useCallback(async <T,>(action: Record<string, unknown>, onSuccess?: (res: T) => void) => {
    setBusy(true);
    setBannerError(null);
    setInfoNotice(null);
    try {
      const res = await sendAction<T>(action);
      onSuccess?.(res);
      return res;
    } catch (err) {
      setBannerError(errorText(err));
      return undefined;
    } finally {
      setBusy(false);
    }
  }, []);

  const handleDialectChange = (dialect: DbDialect) => {
    setNewDialect(dialect);
    const defPort = DIALECT_META[dialect].defaultPort;
    setNewPort(defPort ? String(defPort) : "");
  };

  const handleAddConnection = async () => {
    const isFile = newDialect === "sqlite" || newDialect === "duckdb";
    await runAction(
      {
        type: "add-connection",
        name: newName.trim() || undefined,
        dialect: newDialect,
        ...(isFile ? { filePath: newUrl.trim() } : newUrl.trim() ? { url: newUrl.trim() } : {
          host: newHost.trim(),
          port: newPort.trim() ? Number(newPort) : undefined,
          database: newDatabase.trim() || undefined,
          username: newUser.trim() || undefined,
          password: newPassword || undefined,
        }),
        ...(newToken.trim() ? { authToken: newToken.trim() } : {}),
        readOnly: newReadOnly,
      },
      () => {
        setShowAddConn(false);
        setNewName("");
        setNewUrl("");
        setNewPassword("");
        setNewToken("");
        setInfoNotice("Connection saved (credentials stay host-only).");
      },
    );
  };

  const handleTestConnection = async () => {
    if (!activeConn) return;
    await runAction<{ version?: string; latencyMs: number }>(
      { type: "test-connection", connectionId: activeConn.id },
      (res) => setInfoNotice(`Connected: ${res.version ?? activeConn.name} (${res.latencyMs}ms)`),
    );
  };

  const handleRunQuery = async (overrideSql?: string) => {
    if (!activeConn) return;
    const query = (overrideSql ?? sqlText).trim();
    if (!query) return;
    setActiveTab("query");
    await runAction({ type: "run-query", connectionId: activeConn.id, sql: query });
  };

  const handleExplain = async (analyze = false) => {
    if (!activeConn || !sqlText.trim()) return;
    await runAction(
      { type: "explain-query", connectionId: activeConn.id, sql: sqlText, analyze },
      () => setActiveTab("explain"),
    );
  };

  const handleDryRunWrite = async () => {
    if (!activeConn || !sqlText.trim()) return;
    await runAction(
      { type: "propose-mutation", connectionId: activeConn.id, sql: sqlText },
      () => setActiveTab("proposals"),
    );
  };

  const handleBrowseTable = (table: TableInfo) => {
    if (!activeConn) return;
    const ref = qualifiedTableName(activeConn.dialect, table);
    const previewSql =
      activeConn.dialect === "mssql" ? `SELECT TOP 100 * FROM ${ref};` : `SELECT * FROM ${ref} LIMIT 100;`;
    editSql(previewSql);
    void handleRunQuery(previewSql);
  };

  const handleSqlKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      if (event.shiftKey) void handleExplain(false);
      else void handleRunQuery();
    }
  };

  const handleSendCheckedSchema = async () => {
    if (!activeConn) return;
    const res = await runAction<{ text: string }>({
      type: "format-schema-prompt",
      connectionId: activeConn.id,
      tableNames: checkedTables.length > 0 ? checkedTables : undefined,
    });
    if (res?.text) await bridge().prompt(res.text);
  };

  const handleAskAgent = async (text: string) => {
    try {
      await bridge().prompt(text);
    } catch (err) {
      setBannerError(errorText(err));
    }
  };

  if (!state) return <div className="loading-state">Loading Sequel…</div>;

  const isBusy = busy || state.loading;
  const pendingProposals = state.proposals.filter((p) => p.status === "pending").length;
  const connectionHistory = state.history.filter((entry) => entry.connectionId === activeConn?.id);
  const filteredTables = (state.schema?.tables ?? []).filter((t) => {
    const q = schemaFilter.trim().toLowerCase();
    if (!q) return true;
    return (
      t.name.toLowerCase().includes(q) ||
      (t.schema && t.schema.toLowerCase().includes(q)) ||
      t.columns.some((c) => c.name.toLowerCase().includes(q))
    );
  });

  const isFileDialect = newDialect === "sqlite" || newDialect === "duckdb";

  return (
    <div className="sequel-shell">
      <header className="toolbar">
        <div className="conn-row">
          {state.connections.length > 0 ? (
            <select
              className="conn-select"
              value={activeConn?.id ?? ""}
              onChange={(e) => {
                const nextId = e.target.value;
                void runAction({ type: "select-connection", connectionId: nextId }).then(() =>
                  loadSchemaShowingErrorsInSidebar(nextId),
                );
              }}
              aria-label="Active database connection"
            >
              {state.connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.lastError ? "⚠ " : ""}[{DIALECT_META[c.dialect].badge}] {c.name}
                  {c.readOnly ? " (RO)" : ""} — {c.redactedTarget}
                </option>
              ))}
            </select>
          ) : (
            <span className="muted-text">No databases discovered yet</span>
          )}

          {activeConn && (
            <>
              <button type="button" className="btn-secondary btn-xs" disabled={isBusy} onClick={() => void handleTestConnection()}>
                Test
              </button>
              <button
                type="button"
                className={`btn-toggle btn-xs ${activeConn.readOnly ? "active" : ""}`}
                disabled={isBusy}
                onClick={() =>
                  void runAction({ type: "set-readonly", connectionId: activeConn.id, readOnly: !activeConn.readOnly })
                }
                title="Lock connection as strictly read-only to prevent mutations"
              >
                {activeConn.readOnly ? "🔒 Read-only" : "🔓 Read/Write"}
              </button>
              {activeConn.source === "manual" && (
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  disabled={isBusy}
                  onClick={() => void runAction({ type: "remove-connection", connectionId: activeConn.id })}
                  title="Remove saved manual connection"
                >
                  Remove
                </button>
              )}
            </>
          )}

          <span className="spacer" />

          <button
            type="button"
            className="btn-ghost btn-xs"
            disabled={isBusy}
            onClick={() => void runAction({ type: "refresh-connections" }, () => setInfoNotice("Workspace scanned for databases."))}
            title="Re-scan workspace for SQLite/DuckDB files, .env URLs, and docker-compose services"
          >
            ↻ Discover
          </button>
          <button
            type="button"
            className={`btn-secondary btn-xs ${showAddConn ? "active-btn" : ""}`}
            onClick={() => setShowAddConn((v) => !v)}
          >
            + Add DB
          </button>
        </div>

        {showAddConn && (
          <div className="add-conn-panel">
            <div className="add-conn-row">
              <div className="seg-group seg-xs" aria-label="Database dialect">
                {ALL_DIALECTS.map((d) => (
                  <button key={d} type="button" className={newDialect === d ? "active" : ""} onClick={() => handleDialectChange(d)}>
                    {DIALECT_META[d].badge}
                  </button>
                ))}
              </div>
              <input
                type="text"
                className="inline-input"
                placeholder="Display name (optional)"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
              />
              <label className="inline-check">
                <input type="checkbox" checked={newReadOnly} onChange={(e) => setNewReadOnly(e.target.checked)} />
                Read-only lock
              </label>
            </div>

            <div className="add-conn-row">
              <input
                type="text"
                className="inline-input url-wide mono"
                placeholder={isFileDialect ? `/path/to/database.${newDialect === "sqlite" ? "sqlite" : "duckdb"}` : `Connection URL (${DIALECT_META[newDialect].sampleUrl})`}
                value={newUrl}
                onChange={(e) => setNewUrl(e.target.value)}
              />
              {newDialect === "libsql" && (
                <input
                  type="password"
                  className="inline-input mono"
                  placeholder="Turso / LibSQL auth token"
                  value={newToken}
                  onChange={(e) => setNewToken(e.target.value)}
                />
              )}
              <button type="button" className="btn-primary btn-xs" disabled={isBusy} onClick={() => void handleAddConnection()}>
                Save connection
              </button>
            </div>

            {!isFileDialect && !newUrl.trim() && (
              <div className="add-conn-row">
                <input type="text" className="inline-input mono" placeholder="Host" value={newHost} onChange={(e) => setNewHost(e.target.value)} />
                <input type="text" className="inline-input-sm mono" placeholder="Port" value={newPort} onChange={(e) => setNewPort(e.target.value)} />
                <input type="text" className="inline-input mono" placeholder="Database" value={newDatabase} onChange={(e) => setNewDatabase(e.target.value)} />
                <input type="text" className="inline-input mono" placeholder="User" value={newUser} onChange={(e) => setNewUser(e.target.value)} />
                <input type="password" className="inline-input mono" placeholder="Password (host-only)" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
              </div>
            )}
          </div>
        )}

        <div className="tabs-row">
          <div className="seg-group mode-seg" role="tablist">
            <button type="button" className={activeTab === "query" ? "active" : ""} onClick={() => setActiveTab("query")}>
              ▦ Query
            </button>
            <button type="button" className={activeTab === "er" ? "active" : ""} onClick={() => setActiveTab("er")}>
              ◫ ER Graph{state.schema ? ` (${state.schema.tables.length})` : ""}
            </button>
            <button type="button" className={activeTab === "explain" ? "active" : ""} onClick={() => setActiveTab("explain")}>
              ⑂ Explain
            </button>
            <button type="button" className={activeTab === "proposals" ? "active" : ""} onClick={() => setActiveTab("proposals")}>
              ± Proposals{pendingProposals > 0 ? ` (${pendingProposals})` : state.proposals.length > 0 ? ` (${state.proposals.length})` : ""}
            </button>
          </div>
          {activeConn && (
            <span className="muted-text mono target-preview">
              {DIALECT_META[activeConn.dialect].label} · {activeConn.redactedTarget}
            </span>
          )}
        </div>
      </header>

      {infoNotice && (
        <div className="info-banner">
          <span>{infoNotice}</span>
          <button type="button" className="btn-ghost btn-xs" onClick={() => setInfoNotice(null)}>
            Dismiss
          </button>
        </div>
      )}
      {bannerError && (
        <div className="error-banner">
          <span>
            <TextWithCode text={bannerError} />
          </span>
          <button type="button" className="btn-ghost btn-xs" onClick={() => setBannerError(null)}>
            Dismiss
          </button>
        </div>
      )}

      <div className="workbench-body">
        {/* Left Schema Explorer */}
        <aside className="schema-sidebar">
          <div className="sidebar-head">
            <strong>Schema</strong>
            {activeConn && (
              <button
                type="button"
                className="btn-ghost btn-xs"
                disabled={isBusy}
                onClick={() => void runAction({ type: "load-schema", connectionId: activeConn.id, forceRefresh: true })}
                title="Refresh schema from database"
              >
                ↻
              </button>
            )}
          </div>
          <div className="sidebar-search">
            <input
              type="text"
              className="inline-input sidebar-filter"
              placeholder="Filter tables…"
              value={schemaFilter}
              onChange={(e) => setSchemaFilter(e.target.value)}
            />
          </div>
          <div className="schema-list">
            {!activeConn ? (
              <div className="muted-text pad-sm">Add or discover a database to inspect its schema.</div>
            ) : !state.schema && isBusy ? (
              <div className="muted-text pad-sm">Loading schema…</div>
            ) : !state.schema && activeConn.lastError ? (
              <div className="sidebar-error pad-sm">
                <p>
                  <TextWithCode text={activeConn.lastError} />
                </p>
                <button type="button" className="btn-secondary btn-xs" onClick={() => void loadSchemaShowingErrorsInSidebar(activeConn.id, true)}>
                  Try again
                </button>
              </div>
            ) : !state.schema ? (
              <div className="muted-text pad-sm">Click ↻ to load schema.</div>
            ) : filteredTables.length === 0 ? (
              <div className="muted-text pad-sm">No matching tables.</div>
            ) : (
              filteredTables.map((table) => {
                const key = table.schema && table.schema !== "main" ? `${table.schema}.${table.name}` : table.name;
                const expanded = Boolean(expandedTables[key]);
                const checked = checkedTables.includes(table.name);
                const fkSet = new Set(table.foreignKeys.map((fk) => fk.column));
                return (
                  <div key={key} className="schema-item">
                    <div className="schema-item-row">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setCheckedTables((prev) =>
                            prev.includes(table.name) ? prev.filter((n) => n !== table.name) : [...prev, table.name],
                          )
                        }
                        aria-label={`Select ${key}`}
                      />
                      <button
                        type="button"
                        className="expand-btn"
                        onClick={() => setExpandedTables((prev) => ({ ...prev, [key]: !prev[key] }))}
                      >
                        {expanded ? "▾" : "▸"}
                      </button>
                      <button
                        type="button"
                        className="table-name-btn mono"
                        onClick={() => handleBrowseTable(table)}
                        title="Click to preview top 100 rows"
                      >
                        {table.kind === "view" ? "◧ " : ""}
                        {key}
                      </button>
                      {typeof table.rowEstimate === "number" && (
                        <span className="row-est mono">{table.rowEstimate.toLocaleString()}</span>
                      )}
                    </div>
                    {expanded && (
                      <div className="schema-cols mono">
                        {table.columns.map((col) => (
                          <div key={col.name} className="schema-col-row">
                            <span className="col-name">
                              {col.primaryKey ? "🔑 " : fkSet.has(col.name) ? "→ " : ""}
                              {col.name}
                            </span>
                            <span className="muted-text">{col.type}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
          {activeConn && state.schema && state.schema.tables.length > 0 && (
            <div className="sidebar-foot">
              <button type="button" className="btn-secondary btn-xs full-w" onClick={() => void handleSendCheckedSchema()}>
                {checkedTables.length > 0 ? `Ask agent (${checkedTables.length} tables)` : "Send schema to agent"}
              </button>
            </div>
          )}
        </aside>

        {/* Main Panel */}
        <main className="workbench-main">
          {!activeConn ? (
            <div className="welcome-empty">
              <h2>Multi-database SQL workbench for Mirador</h2>
              <p>
                Connect to <strong>PostgreSQL</strong>, <strong>MySQL</strong>, <strong>MariaDB</strong>, <strong>SQLite</strong>,{" "}
                <strong>ClickHouse</strong>, <strong>DuckDB</strong>, <strong>LibSQL / Turso</strong>, or <strong>SQL Server</strong>.
              </p>
              <p>
                Click <strong>+ Add DB</strong> above to paste a URL or file path, or click <strong>↻ Discover</strong> to scan <code>.env</code>, <code>docker-compose.yml</code>, and local <code>.sqlite</code>/<code>.duckdb</code> files.
              </p>
            </div>
          ) : activeTab === "query" ? (
            <div className="query-workspace">
              <div className="sql-editor-wrap">
                <textarea
                  className="sql-editor mono"
                  rows={5}
                  value={sqlText}
                  onChange={(e) => editSql(e.target.value)}
                  onKeyDown={handleSqlKeyDown}
                  placeholder="Write SQL here… (⌘Enter to run read-only query, ⌘⇧Enter to EXPLAIN)"
                  spellCheck={false}
                />
                <div className="sql-bar">
                  <button type="button" className="btn-primary btn-xs" disabled={isBusy} onClick={() => void handleRunQuery()}>
                    {isBusy ? "Running…" : "▶ Run (⌘↵)"}
                  </button>
                  <button type="button" className="btn-secondary btn-xs" disabled={isBusy} onClick={() => void handleExplain(false)}>
                    Explain
                  </button>
                  {activeConn.dialect === "postgres" && (
                    <button type="button" className="btn-ghost btn-xs" disabled={isBusy} onClick={() => void handleExplain(true)}>
                      Explain Analyze
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-secondary btn-xs"
                    disabled={isBusy || activeConn.readOnly}
                    onClick={() => void handleDryRunWrite()}
                    title="Dry-run INSERT/UPDATE/DELETE/DDL inside a rollback transaction or temp copy and preview row diffs"
                  >
                    Dry-run write
                  </button>

                  {connectionHistory.length > 0 && (
                    <select
                      className="history-select mono"
                      value=""
                      onChange={(e) => {
                        if (e.target.value) editSql(e.target.value);
                      }}
                      aria-label="Recent SQL queries"
                    >
                      <option value="">History ({connectionHistory.length})…</option>
                      {connectionHistory.map((h) => (
                        <option key={h.id} value={h.sql}>
                          {h.fromChat ? "chat · " : ""}
                          {h.error ? "✗ " : `${h.rowCount}r · `}
                          {h.sql.replace(/\s+/g, " ").slice(0, 70)}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              </div>

              {state.lastQuery ? (
                <>
                  <SqlCaption dialect={activeConn.dialect} connectionName={activeConn.name} sql={state.lastQuery.sql} />
                  <DataGrid result={state.lastQuery.result} sql={state.lastQuery.sql} onAskAgent={(text) => void handleAskAgent(text)} />
                </>
              ) : (
                <div className="empty-card">Click any table in the left Schema Explorer or press ⌘Enter to run a read-only query.</div>
              )}
            </div>
          ) : activeTab === "er" ? (
            state.schema ? (
              <ErGraph
                connectionName={activeConn.name}
                schema={state.schema}
                onBrowseTable={handleBrowseTable}
                onAskAgent={(text) => void handleAskAgent(text)}
              />
            ) : (
              <div className="empty-card">Click ↻ in the Schema sidebar to introspect tables and render the ER graph.</div>
            )
          ) : activeTab === "explain" ? (
            state.lastExplain ? (
              <>
                <SqlCaption dialect={activeConn.dialect} connectionName={activeConn.name} sql={state.lastExplain.sql} />
                <ExplainTree plan={state.lastExplain.plan} sql={state.lastExplain.sql} onAskAgent={(text) => void handleAskAgent(text)} />
              </>
            ) : (
              <div className="empty-card">Run Explain on a query in the Query tab to visualize the execution plan tree.</div>
            )
          ) : (
            <div className="proposals-list">
              {state.proposals.length === 0 ? (
                <div className="empty-card">
                  No mutation proposals yet. Ask your agent to propose a data/schema change (via <code>db_propose</code>) or click <strong>Dry-run write</strong> in the Query tab.
                </div>
              ) : (
                state.proposals.map((prop) => (
                  <ProposalCard
                    key={prop.id}
                    proposal={prop}
                    busy={isBusy}
                    onApply={async (id) => {
                      await runAction<{ proposal: MutationProposal }>({ type: "apply-proposal", proposalId: id }, ({ proposal }) =>
                        setInfoNotice(resolvedNotice(proposal)),
                      );
                    }}
                    onReject={async (id, note) => {
                      await runAction<{ proposal: MutationProposal }>({ type: "reject-proposal", proposalId: id, note }, ({ proposal }) =>
                        setInfoNotice(resolvedNotice(proposal)),
                      );
                    }}
                  />
                ))
              )}
            </div>
          )}
        </main>
      </div>
    </div>
  );
}

const OUTCOME_WORDS: Record<MutationProposal["status"], string> = {
  pending: "Pending",
  applied: "Applied",
  rejected: "Rejected",
  failed: "Apply failed",
};

function oneLine(sql: string, maxLength = 80): string {
  const flat = sql.replace(/\s+/g, " ").trim();
  return flat.length > maxLength ? `${flat.slice(0, maxLength - 1)}…` : flat;
}

function resolvedNotice(proposal: MutationProposal): string {
  const what = (proposal.reason || oneLine(proposal.sql)).replace(/[.;\s]+$/, "");
  const outcome = `${OUTCOME_WORDS[proposal.status]}: ${what}`;
  return proposal.proposedIn ? `${outcome}. The agent that proposed it hears of it once its card shows again.` : outcome;
}

function CanvasItemApp() {
  const [item, setItem] = useState<PluginItem<SequelCanvasItemData> | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const proposalSynced = useRef(false);

  useEffect(() => {
    return bridge().onItem((next) => {
      setItem(next);
      if (next.data.kind !== "proposal" || proposalSynced.current) return;
      proposalSynced.current = true;
      sendAction({ type: "sync-proposal" }).catch((err) => setBannerError(errorText(err)));
    });
  }, []);

  if (!item) return <div className="loading-state">Loading Sequel card…</div>;
  const data = item.data;

  const askAgent = async (text: string) => {
    try {
      await sendAction({ type: "ask-agent", text });
    } catch (err) {
      setBannerError(errorText(err));
    }
  };

  return (
    <div className="sequel-shell">
      {bannerError && (
        <div className="error-banner">
          <span>
            <TextWithCode text={bannerError} />
          </span>
          <button type="button" className="btn-ghost btn-xs" onClick={() => setBannerError(null)}>
            Dismiss
          </button>
        </div>
      )}

      {data.kind === "query" && (
        <div className="canvas-item-body">
          <SqlCaption dialect={data.dialect} connectionName={data.connectionName} sql={data.sql} />
          <DataGrid result={data.result} sql={data.sql} onAskAgent={(t) => void askAgent(t)} />
        </div>
      )}

      {data.kind === "schema" && (
        <div className="canvas-item-body">
          <ErGraph
            connectionName={data.connectionName}
            schema={data.schema}
            focusTables={data.focusTables}
            onAskAgent={(t) => void askAgent(t)}
          />
        </div>
      )}

      {data.kind === "explain" && (
        <div className="canvas-item-body">
          <SqlCaption dialect={data.dialect} connectionName={data.connectionName} sql={data.sql} />
          <ExplainTree plan={data.plan} sql={data.sql} onAskAgent={(t) => void askAgent(t)} />
        </div>
      )}

      {data.kind === "proposal" && (
        <div className="canvas-item-body pad-md">
          <ProposalCard
            proposal={data.proposal}
            busy={busy}
            onApply={async () => {
              setBusy(true);
              setBannerError(null);
              try {
                await sendAction({ type: "apply-proposal" });
              } catch (err) {
                setBannerError(errorText(err));
              } finally {
                setBusy(false);
              }
            }}
            onReject={async (_id, note) => {
              setBusy(true);
              setBannerError(null);
              try {
                await sendAction({ type: "reject-proposal", ...(note ? { note } : {}) });
              } catch (err) {
                setBannerError(errorText(err));
              } finally {
                setBusy(false);
              }
            }}
          />
        </div>
      )}
    </div>
  );
}

function mount() {
  const styleEl = document.createElement("style");
  styleEl.textContent = viewStyles;
  document.head.appendChild(styleEl);

  let rootEl = document.getElementById("root");
  if (!rootEl) {
    rootEl = document.createElement("div");
    rootEl.id = "root";
    document.body.appendChild(rootEl);
  }

  const place = bridge().place;
  createRoot(rootEl).render(place === "canvas" ? <CanvasItemApp /> : <WorkspaceTabApp />);
}

mount();
