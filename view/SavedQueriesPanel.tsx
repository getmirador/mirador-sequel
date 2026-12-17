import { useState, type RefObject } from "react";
import { DIALECT_META, type ConnectionPublic, type SavedQuery } from "../sequel/model.ts";

interface SavedQueriesPanelProps {
  queries: SavedQuery[];
  connections: ConnectionPublic[];
  activeConnection: ConnectionPublic | null;
  activeQueryId: string | null;
  busy: boolean;
  filterInputRef?: RefObject<HTMLInputElement | null>;
  onLoad(query: SavedQuery): void;
  onRun(query: SavedQuery): void;
  onEdit(query: SavedQuery): void;
  onDelete(query: SavedQuery): void;
}

function queryMatchesConnection(query: SavedQuery, conn: ConnectionPublic): boolean {
  if (query.connectionId) return query.connectionId === conn.id;
  if (query.connectionName) return query.connectionName.toLowerCase() === conn.name.toLowerCase();
  return false;
}

export function SavedQueriesPanel({
  queries,
  connections,
  activeConnection,
  activeQueryId,
  busy,
  filterInputRef,
  onLoad,
  onRun,
  onEdit,
  onDelete,
}: SavedQueriesPanelProps) {
  const [filter, setFilter] = useState("");
  const [scope, setScope] = useState<"all" | "active">("all");

  const connById = new Map(connections.map((c) => [c.id, c] as const));
  const needle = filter.trim().toLowerCase();

  const visible = queries.filter((q) => {
    if (scope === "active" && activeConnection && !queryMatchesConnection(q, activeConnection)) {
      return false;
    }
    if (!needle) return true;
    return (
      q.name.toLowerCase().includes(needle) ||
      (q.description && q.description.toLowerCase().includes(needle)) ||
      (q.connectionName && q.connectionName.toLowerCase().includes(needle)) ||
      q.sql.toLowerCase().includes(needle)
    );
  });

  return (
    <>
      <div className="sidebar-search saved-controls">
        <input
          ref={filterInputRef}
          type="text"
          className="inline-input sidebar-filter"
          placeholder="Filter saved queries…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        {activeConnection && (
          <div className="seg-group seg-xs saved-scope-seg" role="group" aria-label="Saved query scope">
            <button
              type="button"
              className={scope === "all" ? "active" : ""}
              aria-pressed={scope === "all"}
              onClick={() => setScope("all")}
            >
              All workspace
            </button>
            <button
              type="button"
              className={scope === "active" ? "active" : ""}
              aria-pressed={scope === "active"}
              onClick={() => setScope("active")}
            >
              This DB
            </button>
          </div>
        )}
      </div>

      <div className="schema-list saved-list">
        {queries.length === 0 ? (
          <div className="muted-text pad-sm">
            No saved queries yet. Click <strong>Save</strong> below the SQL editor to keep a query for this workspace.
          </div>
        ) : visible.length === 0 ? (
          <div className="muted-text pad-sm">No matching saved queries.</div>
        ) : (
          visible.map((query) => {
            const linked = query.connectionId ? connById.get(query.connectionId) : undefined;
            const badgeText = linked?.name ?? query.connectionName ?? (query.dialect ? DIALECT_META[query.dialect].badge : null);
            const canLoad = Boolean(activeConnection || linked);
            return (
              <div key={query.id} className={`saved-item ${activeQueryId === query.id ? "active" : ""}`}>
                <div className="saved-item-top">
                  <button
                    type="button"
                    className="saved-item-main"
                    disabled={!canLoad}
                    onClick={() => onLoad(query)}
                    title={canLoad ? "Load query into SQL editor" : "Connect a database to load this query"}
                  >
                    <span className="saved-item-title-row">
                      <span className="saved-item-name">{query.name}</span>
                      {badgeText && <span className="saved-item-tag">{badgeText}</span>}
                    </span>
                    {query.description && <span className="saved-item-desc">{query.description}</span>}
                    <span className="saved-item-sql mono">{query.sql.replace(/\s+/g, " ")}</span>
                  </button>
                  <div className="saved-item-actions">
                    <button
                      type="button"
                      className="btn-ghost btn-xs saved-icon-btn"
                      disabled={busy || !canLoad}
                      onClick={() => onRun(query)}
                      aria-label={`Run ${query.name}`}
                      title="Load and run"
                    >
                      ▶
                    </button>
                    <button
                      type="button"
                      className="btn-ghost btn-xs saved-icon-btn"
                      disabled={busy || !canLoad}
                      onClick={() => onEdit(query)}
                      aria-label={`Edit ${query.name}`}
                      title="Edit saved query"
                    >
                      ✎
                    </button>
                    <button
                      type="button"
                      className="btn-ghost btn-xs saved-icon-btn"
                      disabled={busy}
                      onClick={() => onDelete(query)}
                      aria-label={`Delete ${query.name}`}
                      title="Delete saved query"
                    >
                      ✕
                    </button>
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </>
  );
}
