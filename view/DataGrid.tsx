import { useMemo, useRef, useState, type CSSProperties } from "react";
import type { QueryResult } from "../sequel/model.ts";
import { COMPOSER_HINT } from "./composer-hint.ts";
import { DEFAULT_PANE_SIZES, PANE_BOUNDS, SPLITTER_TRACK_PX } from "./pane-sizes.ts";
import { Splitter } from "./Splitter.tsx";

interface DataGridProps {
  result: QueryResult;
  sql?: string;
  onAskAgent?(promptText: string): void;
  asksInComposer?: boolean;
  inspectorHeight?: number;
  onInspectorHeightChange?(height: number): void;
}

interface SelectedCell {
  rowIndex: number;
  column: string;
  value: unknown;
}

function formatCellPreview(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "object") {
    const s = JSON.stringify(val);
    return s.length > 90 ? `${s.slice(0, 90)}…` : s;
  }
  const str = String(val);
  return str.length > 100 ? `${str.slice(0, 100)}…` : str;
}

function formatCellFull(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "object") return JSON.stringify(val, null, 2);
  const str = String(val);
  const trimmed = str.trim();
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return str;
    }
  }
  return str;
}

function toCsv(columns: string[], rows: Record<string, unknown>[]): string {
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.map(esc).join(","), ...rows.map((r) => columns.map((c) => esc(r[c])).join(","))].join("\n");
}

function toMarkdown(columns: string[], rows: Record<string, unknown>[]): string {
  const head = `| ${columns.join(" | ")} |`;
  const sep = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.slice(0, 50).map(
    (r) =>
      `| ${columns
        .map((c) => formatCellPreview(r[c]).replace(/\|/g, "\\|").replace(/\n/g, " "))
        .join(" | ")} |`,
  );
  return [head, sep, ...body].join("\n");
}

/** Sortable, filterable SQL result grid with JSON cell inspector and CSV/JSON/Markdown export. */
export function DataGrid({
  result,
  sql,
  onAskAgent,
  asksInComposer = false,
  inspectorHeight,
  onInspectorHeightChange,
}: DataGridProps) {
  const [filter, setFilter] = useState("");
  const [sortCol, setSortCol] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [selectedCell, setSelectedCell] = useState<SelectedCell | null>(null);
  const [pageSize, setPageSize] = useState(150);
  const [copyMsg, setCopyMsg] = useState<string | null>(null);
  const [ownInspectorHeight, setOwnInspectorHeight] = useState(DEFAULT_PANE_SIZES.inspectorHeight);
  const gridSplitRef = useRef<HTMLDivElement>(null);
  const inspectorRef = useRef<HTMLDivElement>(null);

  const shownInspectorHeight = inspectorHeight ?? ownInspectorHeight;
  const commitInspectorHeight = (next: number) => {
    setOwnInspectorHeight(next);
    onInspectorHeightChange?.(next);
  };

  const colNames = useMemo(
    () => (result.columns.length > 0 ? result.columns.map((c) => c.name) : result.rows[0] ? Object.keys(result.rows[0]) : []),
    [result],
  );

  const processedRows = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    let list = needle
      ? result.rows.filter((row) =>
          colNames.some((c) => {
            const v = row[c];
            if (v === null || v === undefined) return "null".includes(needle);
            const str = typeof v === "object" ? JSON.stringify(v) : String(v);
            return str.toLowerCase().includes(needle);
          }),
        )
      : result.rows;

    if (sortCol) {
      const dir = sortDir === "asc" ? 1 : -1;
      list = [...list].sort((a, b) => {
        const av = a[sortCol];
        const bv = b[sortCol];
        if (av === bv) return 0;
        if (av === null || av === undefined) return 1;
        if (bv === null || bv === undefined) return -1;
        if (typeof av === "number" && typeof bv === "number") return (av - bv) * dir;
        return String(av).localeCompare(String(bv), undefined, { numeric: true }) * dir;
      });
    }
    return list;
  }, [result.rows, colNames, filter, sortCol, sortDir]);

  const visibleRows = processedRows.slice(0, pageSize);

  const toggleSort = (col: string) => {
    if (sortCol !== col) {
      setSortCol(col);
      setSortDir("asc");
    } else if (sortDir === "asc") {
      setSortDir("desc");
    } else {
      setSortCol(null);
    }
  };

  const copyText = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopyMsg(`Copied ${label}`);
      setTimeout(() => setCopyMsg(null), 1500);
    } catch {
      setCopyMsg("Copy failed");
      setTimeout(() => setCopyMsg(null), 1500);
    }
  };

  const handleAsk = () => {
    if (!onAskAgent) return;
    const sample = JSON.stringify(processedRows.slice(0, 15), null, 2).slice(0, 3500);
    const parts = [
      sql ? `Analyze these query results for:\n\`\`\`sql\n${sql}\n\`\`\`` : "Analyze these database query results:",
      `Returned ${processedRows.length} row(s) (${result.durationMs}ms). Sample rows:\n\`\`\`json\n${sample}\n\`\`\``,
    ];
    onAskAgent(parts.join("\n\n"));
  };

  return (
    <div className="grid-panel">
      <div className="grid-toolbar">
        <span className="pill pill-ok">
          {processedRows.length}
          {filter ? ` / ${result.rowCount}` : ""} {processedRows.length === 1 ? "row" : "rows"}
        </span>
        <span className="muted-text mono">{result.durationMs}ms</span>
        {result.truncated && <span className="pill pill-warn">Capped</span>}
        {result.notice && <span className="muted-text">{result.notice}</span>}

        <input
          type="text"
          className="inline-input grid-filter"
          placeholder="Filter rows…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          aria-label="Filter result rows"
        />

        <div className="grid-actions">
          {copyMsg && <span className="muted-text">{copyMsg}</span>}
          <button type="button" className="btn-ghost btn-xs" onClick={() => void copyText("CSV", toCsv(colNames, processedRows))}>
            CSV
          </button>
          <button type="button" className="btn-ghost btn-xs" onClick={() => void copyText("JSON", JSON.stringify(processedRows, null, 2))}>
            JSON
          </button>
          <button type="button" className="btn-ghost btn-xs" onClick={() => void copyText("Markdown", toMarkdown(colNames, processedRows))}>
            MD
          </button>
          {onAskAgent && (
            <button
              type="button"
              className="btn-secondary btn-xs"
              onClick={handleAsk}
              title={asksInComposer ? COMPOSER_HINT : undefined}
            >
              {asksInComposer ? "Ask agent…" : "Ask agent"}
            </button>
          )}
        </div>
      </div>

      {colNames.length === 0 ? (
        <div className="empty-card">Query returned no columns or rows.</div>
      ) : (
        <div
          ref={gridSplitRef}
          className={`grid-split ${selectedCell ? "has-inspector" : ""}`}
          style={{ "--inspector-height": `${shownInspectorHeight}px` } as CSSProperties}
        >
          <div className="grid-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th className="row-num-col">#</th>
                  {colNames.map((col) => {
                    const meta = result.columns.find((c) => c.name === col);
                    const arrow = sortCol === col ? (sortDir === "asc" ? " ▲" : " ▼") : "";
                    return (
                      <th key={col}>
                        <button type="button" className="th-btn" onClick={() => toggleSort(col)}>
                          <span className="mono">{col}</span>
                          {meta?.type && <span className="col-type">{meta.type}</span>}
                          {arrow && <span className="sort-ind">{arrow}</span>}
                        </button>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((row, idx) => (
                  <tr key={idx}>
                    <td className="row-num-col mono">{idx + 1}</td>
                    {colNames.map((col) => {
                      const val = row[col];
                      const isNull = val === null || val === undefined;
                      const isSelected = selectedCell?.rowIndex === idx && selectedCell?.column === col;
                      return (
                        <td
                          key={col}
                          className={`mono ${isNull ? "cell-null" : ""} ${typeof val === "number" ? "cell-num" : ""} ${isSelected ? "cell-selected" : ""}`}
                          onClick={() => setSelectedCell({ rowIndex: idx, column: col, value: val })}
                          title="Click to inspect full cell value"
                        >
                          {formatCellPreview(val)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>

            {processedRows.length > visibleRows.length && (
              <div className="grid-more">
                <button type="button" className="btn-secondary btn-xs" onClick={() => setPageSize((n) => n + 200)}>
                  Show more ({processedRows.length - visibleRows.length} remaining)
                </button>
              </div>
            )}
          </div>

          {selectedCell && (
            <>
              <Splitter
                axis="rows"
                growDirection={-1}
                size={shownInspectorHeight}
                defaultSize={DEFAULT_PANE_SIZES.inspectorHeight}
                bounds={PANE_BOUNDS.inspectorHeight}
                measureRoom={() => (gridSplitRef.current?.getBoundingClientRect().height ?? 0) - SPLITTER_TRACK_PX}
                measurePane={() => inspectorRef.current?.getBoundingClientRect().height ?? shownInspectorHeight}
                onDrag={(next) => gridSplitRef.current?.style.setProperty("--inspector-height", `${next}px`)}
                onChange={commitInspectorHeight}
                label="Resize cell inspector"
                className="inspector-splitter"
              />
              <div ref={inspectorRef} className="cell-inspector">
                <div className="cell-inspector-head">
                  <span className="mono">
                    Row #{selectedCell.rowIndex + 1} · <strong>{selectedCell.column}</strong>
                  </span>
                  <div className="cell-inspector-btns">
                    <button type="button" className="btn-ghost btn-xs" onClick={() => void copyText("cell", formatCellFull(selectedCell.value))}>
                      Copy value
                    </button>
                    <button type="button" className="btn-ghost btn-xs" onClick={() => setSelectedCell(null)}>
                      Close
                    </button>
                  </div>
                </div>
                <pre className="cell-inspector-pre mono">{formatCellFull(selectedCell.value)}</pre>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
