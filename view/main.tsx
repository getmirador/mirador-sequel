import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { PluginItem } from "../mirador/api.ts";
import {
  DIALECT_META,
  isAlwaysReadOnly,
  proposalIsOpen,
  qualifiedTableName,
  type ConnectionPublic,
  type DbDialect,
  type MutationProposal,
  type SavedConnection,
  type SavedQuery,
  type SequelCanvasItemData,
  type SequelTabState,
  type TableInfo,
} from "../sequel/model.ts";
import { AddDatabaseForm } from "./AddDatabaseForm.tsx";
import { bridge, errorText, sendAction } from "./bridge.ts";
import { ConnectionCard } from "./ConnectionCard.tsx";
import { COMPOSER_HINT } from "./composer-hint.ts";
import { DataGrid } from "./DataGrid.tsx";
import { ErGraph } from "./ErGraph.tsx";
import { ExplainTree } from "./ExplainTree.tsx";
import { ProposalCard } from "./ProposalCard.tsx";
import { RejectAllOpen } from "./RejectAllOpen.tsx";
import { DEFAULT_PANE_SIZES, PANE_BOUNDS, SPLITTER_TRACK_PX } from "./pane-sizes.ts";
import { SavedQueriesPanel } from "./SavedQueriesPanel.tsx";
import { Splitter } from "./Splitter.tsx";
import { SqlCaption } from "./SqlCaption.tsx";
import type { SqlEditorHandle } from "./SqlEditor.tsx";
import { tableKeyOf } from "./table-keys.ts";
import { TextWithCode } from "./TextWithCode.tsx";
import { useConnectionDraft } from "./useConnectionDraft.ts";
import { usePaneSizes } from "./usePaneSizes.ts";
import viewStyles from "./view.css" with { type: "text" };

const SqlEditor = lazy(() => import("./SqlEditor.tsx").then((module) => ({ default: module.SqlEditor })));

type WorkbenchTab = "query" | "er" | "explain" | "proposals";

function WorkspaceTabApp() {
  const [state, setState] = useState<SequelTabState | null>(null);
  const [activeTab, setActiveTab] = useState<WorkbenchTab>("query");
  const [busy, setBusy] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [infoNotice, setInfoNotice] = useState<string | null>(null);

  // Schema & Saved queries sidebar state
  const [sidebarTab, setSidebarTab] = useState<"schema" | "saved">("schema");
  const [schemaFilter, setSchemaFilter] = useState("");
  const [expandedTables, setExpandedTables] = useState<Record<string, boolean>>({});
  const [checkedTables, setCheckedTables] = useState<string[]>([]);

  // Inline Save query bar state
  const [saveBarOpen, setSaveBarOpen] = useState(false);
  const [editingSavedId, setEditingSavedId] = useState<string | null>(null);
  const [activeSavedId, setActiveSavedId] = useState<string | null>(null);
  const [saveName, setSaveName] = useState("");
  const [saveDescription, setSaveDescription] = useState("");
  const [saveTieToConn, setSaveTieToConn] = useState(true);
  const [capturedSelectionSql, setCapturedSelectionSql] = useState<string | null>(null);
  const saveNameInput = useRef<HTMLInputElement>(null);

  const [showAddConn, setShowAddConn] = useState(false);
  const [schemaDrawerOpen, setSchemaDrawerOpen] = useState(false);
  const schemaFilterInput = useRef<HTMLInputElement>(null);
  const savedFilterInput = useRef<HTMLInputElement>(null);
  const schemaDrawerToggle = useRef<HTMLButtonElement>(null);
  const workbenchBodyRef = useRef<HTMLDivElement>(null);
  const schemaSidebarRef = useRef<HTMLElement>(null);
  const queryWorkspaceRef = useRef<HTMLDivElement>(null);
  const sqlEditorWrapRef = useRef<HTMLDivElement>(null);
  const { sizes: paneSizes, setPaneSize } = usePaneSizes(state?.paneSizes);

  useEffect(() => {
    if (!schemaDrawerOpen) return;
    if (sidebarTab === "saved") savedFilterInput.current?.focus();
    else schemaFilterInput.current?.focus();
  }, [schemaDrawerOpen, sidebarTab]);

  useEffect(() => {
    if (saveBarOpen) saveNameInput.current?.focus();
  }, [saveBarOpen]);

  const closeSchemaDrawer = () => {
    setSchemaDrawerOpen(false);
    schemaDrawerToggle.current?.focus();
  };

  useEffect(() => {
    return bridge().onState(setState);
  }, []);

  const activeConn = useMemo(
    () => state?.connections.find((c) => c.id === state.activeConnectionId) ?? state?.connections[0] ?? null,
    [state],
  );
  const { sql: sqlText, sqlConnectionId, outsideEdit, editSql, replaceSql, replaceSqlFor } = useConnectionDraft(activeConn?.id ?? null, state?.drafts);
  const sqlEditor = useRef<SqlEditorHandle | null>(null);
  const [sqlSelected, setSqlSelected] = useState(false);
  const sqlToRun = () => sqlEditor.current?.sqlToRun() ?? sqlText;

  useEffect(() => setCheckedTables([]), [activeConn?.id]);

  useEffect(() => {
    if (activeTab !== "query") sqlEditor.current?.blur();
  }, [activeTab]);

  const loadSchemaShowingErrorsInSidebar = (connectionId: string, forceRefresh = false) =>
    sendAction({ type: "load-schema", connectionId, forceRefresh }).catch(() => {});

  useEffect(() => {
    if (activeConn) loadSchemaShowingErrorsInSidebar(activeConn.id);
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

  const handleConnectionSaved = ({ connection, alreadyListed, signInUpdated }: SavedConnection) => {
    setShowAddConn(false);
    setBannerError(null);
    const staysSelected = connection.id === activeConn?.id;
    if (signInUpdated && staysSelected) void loadSchemaShowingErrorsInSidebar(connection.id);
    setInfoNotice(
      signInUpdated
        ? `${connection.name} was already listed, so it now signs in with what you typed.`
        : alreadyListed
          ? `${connection.name} was already listed, so it's selected now.`
          : `Saved ${connection.name}.`,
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
    const query = (overrideSql ?? sqlToRun()).trim();
    if (!query) return;
    setActiveTab("query");
    await runAction({ type: "run-query", connectionId: activeConn.id, sql: query });
  };

  const handleExplain = async (analyze = false) => {
    const query = sqlToRun();
    if (!activeConn || !query.trim()) return;
    await runAction(
      { type: "explain-query", connectionId: activeConn.id, sql: query, analyze },
      () => setActiveTab("explain"),
    );
  };

  const handleDryRunWrite = async () => {
    const query = sqlToRun();
    if (!activeConn || !query.trim()) return;
    await runAction(
      { type: "propose-mutation", connectionId: activeConn.id, sql: query },
      () => setActiveTab("proposals"),
    );
  };

  const targetConnectionForSaved = (query: SavedQuery): string | null => {
    if (!state) return null;
    if (query.connectionId && state.connections.some((c) => c.id === query.connectionId)) return query.connectionId;
    if (query.connectionName) {
      const lower = query.connectionName.toLowerCase();
      const byName = state.connections.find((c) => c.name.toLowerCase() === lower);
      if (byName) return byName.id;
    }
    return activeConn?.id ?? null;
  };

  const handleLoadSavedQuery = async (query: SavedQuery, options: { openEdit?: boolean; runAfter?: boolean } = {}) => {
    const targetId = targetConnectionForSaved(query);
    if (!targetId) return;
    replaceSqlFor(targetId, query.sql);
    setActiveSavedId(query.id);
    setActiveTab("query");
    setSchemaDrawerOpen(false);
    if (!options.openEdit) {
      setSaveBarOpen(false);
      setEditingSavedId(null);
      setCapturedSelectionSql(null);
    }
    if (targetId !== activeConn?.id) {
      await runAction({ type: "select-connection", connectionId: targetId });
    }
    if (options.openEdit) {
      setEditingSavedId(query.id);
      setSaveName(query.name);
      setSaveDescription(query.description ?? "");
      setSaveTieToConn(Boolean(query.connectionId || query.connectionName));
      setCapturedSelectionSql(null);
      setSaveBarOpen(true);
    }
    if (options.runAfter) {
      await runAction({ type: "run-query", connectionId: targetId, sql: query.sql });
    }
  };

  const handleDeleteSavedQuery = async (query: SavedQuery) => {
    await runAction({ type: "delete-saved-query", queryId: query.id }, () => {
      if (editingSavedId === query.id) {
        setSaveBarOpen(false);
        setEditingSavedId(null);
        setCapturedSelectionSql(null);
      }
      if (activeSavedId === query.id) setActiveSavedId(null);
      setInfoNotice(`Deleted saved query "${query.name}".`);
    });
  };

  const handleToggleSaveBar = () => {
    if (saveBarOpen) {
      setSaveBarOpen(false);
      setCapturedSelectionSql(null);
      setEditingSavedId(null);
      return;
    }
    const sel = sqlSelected ? sqlToRun().trim() : "";
    setCapturedSelectionSql(sel || null);
    setEditingSavedId(null);
    setSaveName("");
    setSaveDescription("");
    setSaveTieToConn(true);
    setSaveBarOpen(true);
  };

  const handleSubmitSaveQuery = async (asNew = false) => {
    const sql = (capturedSelectionSql ?? sqlText).trim();
    if (!sql) {
      setBannerError("Write a SQL query before saving.");
      return;
    }
    if (!saveName.trim()) {
      setBannerError("Enter a name for the saved query.");
      saveNameInput.current?.focus();
      return;
    }
    const idToUpdate = !asNew && editingSavedId ? editingSavedId : undefined;
    await runAction<{ query: SavedQuery }>(
      {
        type: "save-query",
        ...(idToUpdate ? { id: idToUpdate } : {}),
        name: saveName.trim(),
        sql,
        ...(saveDescription.trim() ? { description: saveDescription.trim() } : {}),
        connectionId: saveTieToConn && activeConn ? activeConn.id : null,
      },
      ({ query }) => {
        setSaveBarOpen(false);
        setCapturedSelectionSql(null);
        setEditingSavedId(null);
        setActiveSavedId(query.id);
        setSidebarTab("saved");
        setInfoNotice(`Saved query "${query.name}".`);
      },
    );
  };

  const handleBrowseTable = (table: TableInfo) => {
    if (!activeConn) return;
    const ref = qualifiedTableName(activeConn.dialect, table);
    const previewSql =
      activeConn.dialect === "mssql" ? `SELECT TOP 100 * FROM ${ref};` : `SELECT * FROM ${ref} LIMIT 100;`;
    replaceSql(previewSql);
    setSchemaDrawerOpen(false);
    void handleRunQuery(previewSql);
  };

  const handleSendCheckedSchema = async () => {
    if (!activeConn) return;
    const res = await runAction<{ text: string }>({
      type: "format-schema-prompt",
      connectionId: activeConn.id,
      tableNames: checkedTables.length > 0 ? checkedTables : undefined,
    });
    if (res?.text) await putInComposer(res.text);
  };

  const putInComposer = async (text: string) => {
    try {
      await bridge().addToComposer(text);
    } catch (err) {
      setBannerError(errorText(err));
    }
  };

  if (!state) return <div className="loading-state">Loading Sequel…</div>;

  const isBusy = busy || state.loading;
  const openProposals = state.proposals.filter(proposalIsOpen);
  const sharedNames = namesUsedTwice(state.connections.map((c) => c.name));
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

  return (
    <div className="sequel-shell">
      <header className="toolbar">
        <div className="conn-row">
          {state.connections.length > 0 ? (
            <select
              className="conn-select"
              value={activeConn?.id ?? ""}
              onChange={(e) => void runAction({ type: "select-connection", connectionId: e.target.value })}
              aria-label="Active database connection"
            >
              {groupedByDialect(state.connections).map(([dialect, connections]) => (
                <optgroup key={dialect} label={DIALECT_META[dialect].label}>
                  {connections.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.lastError ? "⚠ " : ""}
                      {c.name}
                      {sharedNames.has(c.name) ? ` — ${c.redactedTarget}` : ""}
                      {c.readOnly ? " · read-only" : ""}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          ) : (
            <span className="muted-text">No databases discovered yet</span>
          )}

          {activeConn && (
            <>
              <button type="button" className="btn-secondary btn-xs" disabled={isBusy} onClick={() => void handleTestConnection()}>
                Test connection
              </button>
              <button
                type="button"
                role="switch"
                aria-checked={activeConn.readOnly}
                className="switch"
                disabled={isBusy || isAlwaysReadOnly(activeConn.dialect)}
                onClick={() => void runAction({ type: "set-readonly", connectionId: activeConn.id, readOnly: !activeConn.readOnly })}
                title={
                  isAlwaysReadOnly(activeConn.dialect)
                    ? `${DIALECT_META[activeConn.dialect].label} connections are read-only in Sequel`
                    : "Block dry-runs and writes on this connection"
                }
              >
                <span className="switch-track" aria-hidden="true" />
                Read-only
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
            title="Look for SQLite and DuckDB files, .env database URLs and docker-compose services in this workspace"
          >
            Discover
          </button>
          <button
            type="button"
            className={`btn-secondary btn-xs ${showAddConn ? "active-btn" : ""}`}
            aria-expanded={showAddConn}
            onClick={() => setShowAddConn((v) => !v)}
          >
            Add database
          </button>
        </div>

        {showAddConn && <AddDatabaseForm onSaved={handleConnectionSaved} onClose={() => setShowAddConn(false)} />}

        <div className="tabs-row">
          <button
            ref={schemaDrawerToggle}
            type="button"
            className="btn-secondary btn-xs schema-drawer-toggle"
            aria-expanded={schemaDrawerOpen}
            aria-controls="schema-sidebar"
            onClick={() => setSchemaDrawerOpen((open) => !open)}
          >
            Schema{checkedTables.length > 0 ? ` (${checkedTables.length})` : ""}
          </button>
          <div className="seg-group mode-seg" role="tablist" aria-label="Workbench views">
            <WorkbenchTabButton tab="query" activeTab={activeTab} onSelect={setActiveTab}>
              Query
            </WorkbenchTabButton>
            <WorkbenchTabButton tab="er" activeTab={activeTab} onSelect={setActiveTab}>
              ER graph{state.schema ? ` (${state.schema.tables.length})` : ""}
            </WorkbenchTabButton>
            <WorkbenchTabButton tab="explain" activeTab={activeTab} onSelect={setActiveTab}>
              Explain
            </WorkbenchTabButton>
            <WorkbenchTabButton tab="proposals" activeTab={activeTab} onSelect={setActiveTab}>
              Proposals{openProposals.length > 0 ? ` (${openProposals.length})` : state.proposals.length > 0 ? ` (${state.proposals.length})` : ""}
            </WorkbenchTabButton>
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

      <div
        ref={workbenchBodyRef}
        className="workbench-body"
        style={{ "--sidebar-width": `${paneSizes.sidebarWidth}px` } as CSSProperties}
      >
        {schemaDrawerOpen && <div className="drawer-backdrop" onClick={closeSchemaDrawer} />}
        <aside
          ref={schemaSidebarRef}
          id="schema-sidebar"
          className={`schema-sidebar ${schemaDrawerOpen ? "open" : ""}`}
          onKeyDown={(event) => {
            if (event.key === "Escape" && schemaDrawerOpen) closeSchemaDrawer();
          }}
        >
          <div className="sidebar-head">
            <div className="seg-group seg-xs sidebar-seg" role="tablist" aria-label="Sidebar views">
              <button
                type="button"
                role="tab"
                aria-selected={sidebarTab === "schema"}
                className={sidebarTab === "schema" ? "active" : ""}
                onClick={() => setSidebarTab("schema")}
              >
                Schema
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sidebarTab === "saved"}
                className={sidebarTab === "saved" ? "active" : ""}
                onClick={() => setSidebarTab("saved")}
              >
                Saved{state.savedQueries.length > 0 ? ` (${state.savedQueries.length})` : ""}
              </button>
            </div>
            <span className="spacer" />
            {sidebarTab === "schema" && activeConn && (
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
            <button type="button" className="btn-ghost btn-xs drawer-close" aria-label="Close schema" onClick={closeSchemaDrawer}>
              ✕
            </button>
          </div>
          {sidebarTab === "saved" ? (
            <SavedQueriesPanel
              queries={state.savedQueries}
              connections={state.connections}
              activeConnection={activeConn}
              activeQueryId={activeSavedId}
              busy={isBusy}
              filterInputRef={savedFilterInput}
              onLoad={(q) => void handleLoadSavedQuery(q)}
              onRun={(q) => void handleLoadSavedQuery(q, { runAfter: true })}
              onEdit={(q) => void handleLoadSavedQuery(q, { openEdit: true })}
              onDelete={(q) => void handleDeleteSavedQuery(q)}
            />
          ) : (
            <>
              <div className="sidebar-search">
                <input
                  ref={schemaFilterInput}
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
                    const key = tableKeyOf(table);
                    const expanded = Boolean(expandedTables[key]);
                    const checked = checkedTables.includes(key);
                    const fkSet = new Set(table.foreignKeys.map((fk) => fk.column));
                    return (
                      <div key={key} className="schema-item">
                        <div className="schema-item-row">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              setCheckedTables((prev) => (prev.includes(key) ? prev.filter((picked) => picked !== key) : [...prev, key]))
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
                  <button
                    type="button"
                    className="btn-secondary btn-xs full-w"
                    onClick={() => void handleSendCheckedSchema()}
                    title={COMPOSER_HINT}
                  >
                    {checkedTables.length === 0
                      ? "Ask agent about the schema…"
                      : `Ask agent about ${checkedTables.length} ${checkedTables.length === 1 ? "table" : "tables"}…`}
                  </button>
                </div>
              )}
            </>
          )}
        </aside>

        <Splitter
          axis="columns"
          size={paneSizes.sidebarWidth}
          defaultSize={DEFAULT_PANE_SIZES.sidebarWidth}
          bounds={PANE_BOUNDS.sidebarWidth}
          measureRoom={() => (workbenchBodyRef.current?.getBoundingClientRect().width ?? 0) - SPLITTER_TRACK_PX}
          measurePane={() => schemaSidebarRef.current?.getBoundingClientRect().width ?? paneSizes.sidebarWidth}
          onDrag={(next) => workbenchBodyRef.current?.style.setProperty("--sidebar-width", `${next}px`)}
          onChange={(next) => setPaneSize("sidebarWidth", next)}
          label="Resize schema sidebar"
          className="sidebar-splitter"
        />

        {/* Main Panel */}
        <main className="workbench-main">
          {!activeConn ? (
            <div className="welcome-empty">
              <h2>Connect a database</h2>
              <p>Sequel works with PostgreSQL, MySQL, MariaDB, SQLite, ClickHouse, DuckDB, LibSQL / Turso, SQL Server and Impala.</p>
              <p>
                Discover looks in this workspace for SQLite and DuckDB files, database URLs in <code>.env</code> files, and{" "}
                <code>docker-compose.yml</code> services.
              </p>
              <div className="welcome-actions">
                <button type="button" className="btn-primary" onClick={() => setShowAddConn(true)}>
                  Add database
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={isBusy}
                  onClick={() => void runAction({ type: "refresh-connections" }, () => setInfoNotice("Workspace scanned for databases."))}
                >
                  Discover databases
                </button>
              </div>
            </div>
          ) : (
            <>
              <div
                ref={queryWorkspaceRef}
                className="query-workspace"
                style={{ "--sql-editor-height": `${paneSizes.sqlEditorHeight}px` } as CSSProperties}
                hidden={activeTab !== "query"}
              >
                <div ref={sqlEditorWrapRef} className="sql-editor-wrap">
                  <Suspense fallback={<div className="sql-editor" />}>
                    <SqlEditor
                      handle={sqlEditor}
                      connectionId={sqlConnectionId ?? ""}
                      sql={sqlText}
                      outsideEdit={outsideEdit}
                      dialect={activeConn.dialect}
                      schema={state.schema}
                      placeholder="Write SQL. ⌘↵ runs it read-only, or just the selected part; ⇧⌘↵ explains it."
                      onType={editSql}
                      onRun={() => void handleRunQuery()}
                      onExplain={() => void handleExplain(false)}
                      onSelectionChange={setSqlSelected}
                    />
                  </Suspense>
                  <div className="sql-bar">
                    <button type="button" className="btn-primary btn-xs" disabled={isBusy} onClick={() => void handleRunQuery()}>
                      {isBusy ? "Running…" : sqlSelected ? "▶ Run selection (⌘↵)" : "▶ Run (⌘↵)"}
                    </button>
                    <button type="button" className="btn-secondary btn-xs" disabled={isBusy} onClick={() => void handleExplain(false)}>
                      Explain
                    </button>
                    {activeConn.dialect === "postgres" && (
                      <button type="button" className="btn-ghost btn-xs" disabled={isBusy} onClick={() => void handleExplain(true)}>
                        Explain analyze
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
                    <button
                      type="button"
                      className={`btn-secondary btn-xs ${saveBarOpen ? "active-btn" : ""}`}
                      disabled={isBusy}
                      aria-expanded={saveBarOpen}
                      aria-label={sqlSelected ? "Save selection" : "Save query"}
                      onClick={handleToggleSaveBar}
                      title={sqlSelected ? "Save selected SQL for this workspace" : "Save this query for this workspace"}
                    >
                      Save
                    </button>

                    {connectionHistory.length > 0 && (
                      <select
                        className="history-select mono"
                        value=""
                        onChange={(e) => {
                          if (e.target.value) replaceSql(e.target.value);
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
                  {saveBarOpen && (
                    <div
                      className="save-query-bar"
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          setSaveBarOpen(false);
                          setCapturedSelectionSql(null);
                          setEditingSavedId(null);
                        } else if (event.key === "Enter" && event.target instanceof HTMLInputElement && event.target.type !== "checkbox") {
                          event.preventDefault();
                          if (!isBusy) void handleSubmitSaveQuery(false);
                        }
                      }}
                    >
                      <input
                        ref={saveNameInput}
                        type="text"
                        className="inline-input save-query-name"
                        placeholder="Query name"
                        aria-label="Saved query name"
                        value={saveName}
                        onChange={(e) => setSaveName(e.target.value)}
                      />
                      <input
                        type="text"
                        className="inline-input save-query-desc"
                        placeholder="Optional note…"
                        aria-label="Saved query note"
                        value={saveDescription}
                        onChange={(e) => setSaveDescription(e.target.value)}
                      />
                      <label className="inline-check">
                        <input
                          type="checkbox"
                          checked={saveTieToConn}
                          onChange={(e) => setSaveTieToConn(e.target.checked)}
                        />
                        Tie to {activeConn.name}
                      </label>
                      {capturedSelectionSql && <span className="muted-text">Saving selection</span>}
                      <button
                        type="button"
                        className="btn-primary btn-xs"
                        disabled={isBusy}
                        onClick={() => void handleSubmitSaveQuery(false)}
                      >
                        {editingSavedId ? "Update" : "Save"}
                      </button>
                      {editingSavedId && (
                        <button
                          type="button"
                          className="btn-secondary btn-xs"
                          disabled={isBusy}
                          onClick={() => void handleSubmitSaveQuery(true)}
                        >
                          Save as new
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn-ghost btn-xs"
                        onClick={() => {
                          setSaveBarOpen(false);
                          setCapturedSelectionSql(null);
                          setEditingSavedId(null);
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </div>

                <Splitter
                  axis="rows"
                  size={paneSizes.sqlEditorHeight}
                  defaultSize={DEFAULT_PANE_SIZES.sqlEditorHeight}
                  bounds={PANE_BOUNDS.sqlEditorHeight}
                  measureRoom={() => (queryWorkspaceRef.current?.getBoundingClientRect().height ?? 0) - SPLITTER_TRACK_PX}
                  measurePane={() => sqlEditorWrapRef.current?.getBoundingClientRect().height ?? paneSizes.sqlEditorHeight}
                  onDrag={(next) => queryWorkspaceRef.current?.style.setProperty("--sql-editor-height", `${next}px`)}
                  onChange={(next) => setPaneSize("sqlEditorHeight", next)}
                  label="Resize SQL editor"
                  className="sql-splitter"
                />

                <div className="query-results">
                  {state.lastQuery ? (
                    <>
                      <SqlCaption dialect={activeConn.dialect} connectionName={activeConn.name} sql={state.lastQuery.sql} />
                      <DataGrid
                        result={state.lastQuery.result}
                        sql={state.lastQuery.sql}
                        onAskAgent={(text) => void putInComposer(text)}
                        asksInComposer
                        inspectorHeight={paneSizes.inspectorHeight}
                        onInspectorHeightChange={(next) => setPaneSize("inspectorHeight", next)}
                      />
                    </>
                  ) : (
                    <div className="empty-card">Click a table on the left to preview it, or write SQL and press ⌘↵ to run it read-only.</div>
                  )}
                </div>
              </div>
              {activeTab === "er" ? (
                state.schema ? (
                  <ErGraph
                    connectionName={activeConn.name}
                    schema={state.schema}
                    selectedTables={checkedTables}
                    onSelectedTablesChange={setCheckedTables}
                    onBrowseTable={handleBrowseTable}
                  />
                ) : (
                  <div className="empty-card">
                    <p>Load the schema to draw the ER graph.</p>
                    <button type="button" className="btn-secondary btn-xs" disabled={isBusy} onClick={() => void loadSchemaShowingErrorsInSidebar(activeConn.id, true)}>
                      Load schema
                    </button>
                  </div>
                )
              ) : activeTab === "explain" ? (
                state.lastExplain ? (
                  <>
                    <SqlCaption dialect={activeConn.dialect} connectionName={activeConn.name} sql={state.lastExplain.sql} />
                    <ExplainTree plan={state.lastExplain.plan} sql={state.lastExplain.sql} onAskAgent={(text) => void putInComposer(text)} asksInComposer />
                  </>
                ) : (
                  <div className="empty-card">Run Explain on a query in the Query tab to visualize the execution plan tree.</div>
                )
              ) : activeTab === "proposals" ? (
                <div className="proposals-list">
                  {state.proposals.length === 0 ? (
                    <div className="empty-card">
                      No mutation proposals yet. Ask your agent to propose a data/schema change (via <code>db_propose</code>) or click <strong>Dry-run write</strong> in the Query tab.
                    </div>
                  ) : (
                    <>
                      {openProposals.length >= 2 && (
                        <RejectAllOpen
                          count={openProposals.length}
                          busy={isBusy}
                          onConfirm={() =>
                            void runAction<{ rejected: MutationProposal[] }>(
                              { type: "reject-open-proposals", proposalIds: openProposals.map((prop) => prop.id) },
                              ({ rejected }) => setInfoNotice(bulkRejectedNotice(rejected)),
                            )
                          }
                        />
                      )}
                      {state.proposals.map((prop) => (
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
                      ))}
                    </>
                  )}
                </div>
              ) : null}
            </>
          )}
        </main>
      </div>
    </div>
  );
}

function groupedByDialect(connections: ConnectionPublic[]): [DbDialect, ConnectionPublic[]][] {
  const groups = new Map<DbDialect, ConnectionPublic[]>();
  connections.forEach((connection) => groups.set(connection.dialect, [...(groups.get(connection.dialect) ?? []), connection]));
  return [...groups];
}

function namesUsedTwice(names: string[]): Set<string> {
  return new Set(names.filter((name, index) => names.indexOf(name) !== index));
}

function WorkbenchTabButton({
  tab,
  activeTab,
  onSelect,
  children,
}: {
  tab: WorkbenchTab;
  activeTab: WorkbenchTab;
  onSelect(tab: WorkbenchTab): void;
  children: ReactNode;
}) {
  const selected = tab === activeTab;
  return (
    <button type="button" role="tab" aria-selected={selected} className={selected ? "active" : ""} onClick={() => onSelect(tab)}>
      {children}
    </button>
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

function bulkRejectedNotice(rejected: MutationProposal[]): string {
  if (rejected.length === 0) return "No open proposals left to reject.";
  if (rejected.length === 1) return resolvedNotice(rejected[0]!);
  const outcome = `Rejected ${rejected.length} proposals.`;
  return rejected.some((proposal) => proposal.proposedIn)
    ? `${outcome} Any agent that proposed one hears of it once its card shows again.`
    : outcome;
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

      {data.kind === "connection" && <ConnectionCard data={data} />}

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
