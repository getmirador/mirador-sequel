import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent } from "react";
import { DIALECT_META, formatSchemaForPrompt, type SchemaInfo, type TableInfo } from "../sequel/model.ts";

interface ErGraphProps {
  connectionName: string;
  schema: SchemaInfo;
  focusTables?: string[];
  onBrowseTable?(table: TableInfo): void;
  onAskAgent?(promptText: string): void;
  /** Given with its onChange, the selection is the caller's, shared with whatever else shows it. */
  selectedTables?: string[];
  onSelectedTablesChange?(tables: string[]): void;
}

interface TableLayout {
  key: string;
  table: TableInfo;
  x: number;
  y: number;
  w: number;
  h: number;
  shownCols: TableInfo["columns"];
  hiddenColCount: number;
}

const CARD_W = 236;
const HEADER_H = 34;
const ROW_H = 22;
const MAX_COLS = 14;
const GAP_X = 64;
const GAP_Y = 36;
const PAD = 28;
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 2;
const ZOOM_STEP = 1.15;
const DRAG_THRESHOLD_PX = 4;
const FIT_MARGIN_PX = 8;
const ZOOM_KEY = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";

interface Point {
  x: number;
  y: number;
}

interface ZoomAnchor {
  pointer: Point;
  content: Point;
}

interface Pan {
  startX: number;
  startY: number;
  left: number;
  top: number;
  moved: boolean;
}

function tableKeyOf(t: Pick<TableInfo, "schema" | "name">): string {
  return t.schema && t.schema !== "main" ? `${t.schema}.${t.name}` : t.name;
}

function clampZoom(zoom: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

function wheelZoomFactor(deltaY: number): number {
  return Math.exp(-Math.max(-50, Math.min(50, deltaY)) * 0.005);
}

function layoutsNamed(layouts: TableLayout[], names: string[]): TableLayout[] {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  return layouts.filter((layout) => wanted.has(layout.key.toLowerCase()) || wanted.has(layout.table.name.toLowerCase()));
}

function centerOf(layouts: TableLayout[]): { x: number; y: number } {
  const left = Math.min(...layouts.map((l) => l.x));
  const right = Math.max(...layouts.map((l) => l.x + l.w));
  const top = Math.min(...layouts.map((l) => l.y));
  const bottom = Math.max(...layouts.map((l) => l.y + l.h));
  return { x: (left + right) / 2, y: (top + bottom) / 2 };
}

/** Interactive SVG Entity-Relationship diagram with FK connectors, zoom, table selection, and agent handoff. */
export function ErGraph({
  connectionName,
  schema,
  focusTables,
  onBrowseTable,
  onAskAgent,
  selectedTables,
  onSelectedTablesChange,
}: ErGraphProps) {
  const [search, setSearch] = useState("");
  const [ownSelection, setOwnSelection] = useState<string[]>(() => focusTables ?? []);
  const selected = selectedTables ?? ownSelection;
  const setSelected = onSelectedTablesChange ?? setOwnSelection;
  const [zoom, setZoom] = useState(1);
  const scrollBox = useRef<HTMLDivElement>(null);
  const shownZoom = useRef(zoom);
  shownZoom.current = zoom;
  const zoomAnchor = useRef<ZoomAnchor | null>(null);
  const pan = useRef<Pan | null>(null);
  const clickEndsPan = useRef(false);

  const visibleTables = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return schema.tables;
    return schema.tables.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        (t.schema && t.schema.toLowerCase().includes(q)) ||
        t.columns.some((c) => c.name.toLowerCase().includes(q)),
    );
  }, [schema.tables, search]);

  const { layouts, edges, width, height } = useMemo(() => {
    // Sort tables with more foreign key connections earlier for cleaner reading
    const degree = new Map<string, number>();
    for (const t of visibleTables) {
      const k = tableKeyOf(t);
      degree.set(k, (degree.get(k) ?? 0) + t.foreignKeys.length);
      for (const fk of t.foreignKeys) {
        const rk = fk.refSchema && fk.refSchema !== "main" ? `${fk.refSchema}.${fk.refTable}` : fk.refTable;
        degree.set(rk, (degree.get(rk) ?? 0) + 1);
      }
    }
    const ordered = [...visibleTables].sort((a, b) => (degree.get(tableKeyOf(b)) ?? 0) - (degree.get(tableKeyOf(a)) ?? 0) || a.name.localeCompare(b.name));

    const colsPerRow = Math.max(1, Math.min(4, Math.ceil(Math.sqrt(ordered.length))));
    const colHeights = new Array<number>(colsPerRow).fill(PAD);
    const placed: TableLayout[] = [];
    const byKey = new Map<string, TableLayout>();
    const byName = new Map<string, TableLayout>();

    for (const table of ordered) {
      // Place into shortest column for balanced masonry layout
      let bestCol = 0;
      for (let c = 1; c < colsPerRow; c++) {
        if (colHeights[c]! < colHeights[bestCol]!) bestCol = c;
      }
      const shownCols = table.columns.slice(0, MAX_COLS);
      const hiddenColCount = Math.max(0, table.columns.length - shownCols.length);
      const h = HEADER_H + Math.max(1, shownCols.length) * ROW_H + (hiddenColCount > 0 ? 20 : 8);
      const x = PAD + bestCol * (CARD_W + GAP_X);
      const y = colHeights[bestCol]!;
      colHeights[bestCol] = y + h + GAP_Y;

      const key = tableKeyOf(table);
      const layout: TableLayout = { key, table, x, y, w: CARD_W, h, shownCols, hiddenColCount };
      placed.push(layout);
      byKey.set(key.toLowerCase(), layout);
      byName.set(table.name.toLowerCase(), layout);
    }

    const fkEdges: {
      id: string;
      fromKey: string;
      toKey: string;
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      label: string;
    }[] = [];

    for (const src of placed) {
      for (let idx = 0; idx < src.table.foreignKeys.length; idx++) {
        const fk = src.table.foreignKeys[idx]!;
        const targetKey = fk.refSchema && fk.refSchema !== "main" ? `${fk.refSchema}.${fk.refTable}`.toLowerCase() : fk.refTable.toLowerCase();
        const dst = byKey.get(targetKey) ?? byName.get(fk.refTable.toLowerCase());
        if (!dst) continue;

        const srcColIdx = Math.max(0, src.shownCols.findIndex((c) => c.name === fk.column));
        const dstColIdx = Math.max(0, dst.shownCols.findIndex((c) => c.name === fk.refColumn));
        const y1 = src.y + HEADER_H + srcColIdx * ROW_H + ROW_H / 2;
        const y2 = dst.y + HEADER_H + dstColIdx * ROW_H + ROW_H / 2;

        const srcLeftOfDst = src.x + src.w <= dst.x;
        const dstLeftOfSrc = dst.x + dst.w <= src.x;
        const x1 = srcLeftOfDst ? src.x + src.w : dstLeftOfSrc ? src.x : src.x + src.w;
        const x2 = srcLeftOfDst ? dst.x : dstLeftOfSrc ? dst.x + dst.w : dst.x + dst.w;

        fkEdges.push({
          id: `${src.key}.${fk.column}->${dst.key}.${fk.refColumn}-${idx}`,
          fromKey: src.key,
          toKey: dst.key,
          x1,
          y1,
          x2,
          y2,
          label: `${fk.column} → ${fk.refColumn}`,
        });
      }
    }

    const totalW = Math.max(540, colsPerRow * (CARD_W + GAP_X) - GAP_X + PAD * 2);
    const totalH = Math.max(360, Math.max(...colHeights, 300) + PAD);
    return { layouts: placed, edges: fkEdges, width: totalW, height: totalH };
  }, [visibleTables]);

  const selectedSet = useMemo(() => new Set(selected.map((s) => s.toLowerCase())), [selected]);

  const zoomAround = (factor: number, point?: Point) => {
    const box = scrollBox.current;
    if (!box) return;
    const pointer = point ?? { x: box.clientWidth / 2, y: box.clientHeight / 2 };
    const content = { x: (box.scrollLeft + pointer.x) / shownZoom.current, y: (box.scrollTop + pointer.y) / shownZoom.current };
    zoomAnchor.current = { pointer, content };
    setZoom((current) => clampZoom(current * factor));
  };

  const fitToBox = () => {
    const box = scrollBox.current;
    if (!box) return;
    zoomAnchor.current = null;
    const fittingZoom = Math.min((box.clientWidth - FIT_MARGIN_PX) / width, (box.clientHeight - FIT_MARGIN_PX) / height);
    setZoom(clampZoom(Math.min(1, fittingZoom)));
    box.scrollTo({ left: 0, top: 0 });
  };

  useLayoutEffect(() => {
    const box = scrollBox.current;
    const anchor = zoomAnchor.current;
    zoomAnchor.current = null;
    if (!box || !anchor) return;
    box.scrollLeft = anchor.content.x * zoom - anchor.pointer.x;
    box.scrollTop = anchor.content.y * zoom - anchor.pointer.y;
  }, [zoom]);

  useLayoutEffect(() => {
    const box = scrollBox.current;
    const focused = layoutsNamed(layouts, focusTables ?? []);
    if (!box || focused.length === 0) return;
    const center = centerOf(focused);
    box.scrollTo({ left: Math.max(0, center.x * zoom - box.clientWidth / 2), top: Math.max(0, center.y * zoom - box.clientHeight / 2) });
  }, []);

  useEffect(() => {
    const box = scrollBox.current;
    if (!box) return;
    const zoomOnModifiedWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const bounds = box.getBoundingClientRect();
      zoomAround(wheelZoomFactor(event.deltaY), { x: event.clientX - bounds.left, y: event.clientY - bounds.top });
    };
    box.addEventListener("wheel", zoomOnModifiedWheel, { passive: false });
    return () => box.removeEventListener("wheel", zoomOnModifiedWheel);
  }, []);

  const startPan = (event: PointerEvent<HTMLDivElement>) => {
    const box = scrollBox.current;
    clickEndsPan.current = false;
    if (!box || event.pointerType !== "mouse" || event.button !== 0 || !(event.target as Element).closest("svg")) return;
    pan.current = { startX: event.clientX, startY: event.clientY, left: box.scrollLeft, top: box.scrollTop, moved: false };
  };

  const continuePan = (event: PointerEvent<HTMLDivElement>) => {
    const box = scrollBox.current;
    const current = pan.current;
    if (!box || !current) return;
    if (event.buttons === 0) {
      endPan();
      return;
    }
    const dx = event.clientX - current.startX;
    const dy = event.clientY - current.startY;
    if (!current.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      current.moved = true;
      box.setPointerCapture(event.pointerId);
      box.dataset.panning = "";
    }
    box.scrollLeft = current.left - dx;
    box.scrollTop = current.top - dy;
  };

  const endPan = () => {
    clickEndsPan.current = pan.current?.moved ?? false;
    pan.current = null;
    if (scrollBox.current) delete scrollBox.current.dataset.panning;
  };

  const swallowClickEndingPan = (event: MouseEvent<HTMLDivElement>) => {
    if (!clickEndsPan.current) return;
    clickEndsPan.current = false;
    event.stopPropagation();
  };

  const toggleSelect = (key: string) => {
    const sameTable = (picked: string) => picked.toLowerCase() === key.toLowerCase();
    setSelected(selected.some(sameTable) ? selected.filter((picked) => !sameTable(picked)) : [...selected, key]);
  };

  const handleSendSelected = () => {
    if (!onAskAgent) return;
    const chosen =
      selected.length > 0
        ? schema.tables.filter((t) => selectedSet.has(tableKeyOf(t).toLowerCase()) || selectedSet.has(t.name.toLowerCase()))
        : visibleTables.slice(0, 10);
    onAskAgent(formatSchemaForPrompt(connectionName, schema.dialect, chosen));
  };

  return (
    <div className="er-panel">
      <div className="er-toolbar">
        <span className="pill pill-accent">
          {DIALECT_META[schema.dialect].badge} · {visibleTables.length} {visibleTables.length === 1 ? "table" : "tables"} · {edges.length} FK
        </span>
        <input
          type="text"
          className="inline-input"
          placeholder="Filter tables or columns…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <div className="seg-group seg-xs" role="group" aria-label="Zoom">
          <button type="button" aria-label="Zoom out" onClick={() => zoomAround(1 / ZOOM_STEP)}>
            −
          </button>
          <button type="button" title="Back to 100%" onClick={() => zoomAround(1 / zoom)}>
            {Math.round(zoom * 100)}%
          </button>
          <button type="button" aria-label="Zoom in" onClick={() => zoomAround(ZOOM_STEP)}>
            +
          </button>
          <button type="button" title="Show every table" onClick={fitToBox}>
            Fit
          </button>
        </div>
        {selected.length > 0 && (
          <button type="button" className="btn-ghost btn-xs" onClick={() => setSelected([])}>
            Clear selection ({selected.length})
          </button>
        )}
        {onAskAgent && (
          <button type="button" className="btn-primary btn-xs er-ask-btn" onClick={handleSendSelected}>
            {selected.length > 0 ? `Ask agent (${selected.length} selected)` : "Send schema to agent"}
          </button>
        )}
        <span className="muted-text er-hint">
          Click a table to select it{onBrowseTable ? ", double-click to browse it" : ""}. Drag to pan, {ZOOM_KEY}-scroll to zoom.
        </span>
      </div>

      <div
        ref={scrollBox}
        className="er-scroll"
        onPointerDown={startPan}
        onPointerMove={continuePan}
        onPointerUp={endPan}
        onPointerCancel={endPan}
        onClickCapture={swallowClickEndingPan}
      >
        {layouts.length === 0 ? (
          <div className="empty-card">No tables or views found in this database.</div>
        ) : (
          <svg
            className="er-svg"
            width={Math.round(width * zoom)}
            height={Math.round(height * zoom)}
            viewBox={`0 0 ${width} ${height}`}
          >
            <defs>
              <marker id="er-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="currentColor" />
              </marker>
            </defs>

            {/* Foreign-key bezier edges */}
            {edges.map((e) => {
              const highlighted = selectedSet.has(e.fromKey.toLowerCase()) || selectedSet.has(e.toKey.toLowerCase());
              const dx = Math.abs(e.x2 - e.x1);
              const curve = Math.max(36, dx * 0.45);
              const c1x = e.x1 <= e.x2 ? e.x1 + curve : e.x1 - curve;
              const c2x = e.x1 <= e.x2 ? e.x2 - curve : e.x2 + curve;
              const d =
                e.fromKey === e.toKey
                  ? `M ${e.x1} ${e.y1} C ${e.x1 + 50} ${e.y1 - 24}, ${e.x2 + 50} ${e.y2 + 24}, ${e.x2} ${e.y2}`
                  : `M ${e.x1} ${e.y1} C ${c1x} ${e.y1}, ${c2x} ${e.y2}, ${e.x2} ${e.y2}`;
              return (
                <path
                  key={e.id}
                  d={d}
                  className={`er-edge ${highlighted ? "highlighted" : ""}`}
                  markerEnd="url(#er-arrow)"
                >
                  <title>{e.label}</title>
                </path>
              );
            })}

            {/* Table nodes */}
            {layouts.map((node) => {
              const isSelected = selectedSet.has(node.key.toLowerCase()) || selectedSet.has(node.table.name.toLowerCase());
              const fkCols = new Set(node.table.foreignKeys.map((fk) => fk.column));
              return (
                <g
                  key={node.key}
                  transform={`translate(${node.x}, ${node.y})`}
                  className={`er-table-group ${isSelected ? "selected" : ""}`}
                  onClick={() => toggleSelect(node.key)}
                  onDoubleClick={() => onBrowseTable?.(node.table)}
                >
                  <rect width={node.w} height={node.h} rx="7" className="er-card-bg" />
                  <rect width={node.w} height={HEADER_H} rx="7" className="er-card-head" />
                  <rect y={HEADER_H - 6} width={node.w} height={6} className="er-card-head" />
                  <text x="10" y="21" className="er-card-title">
                    {node.table.kind === "view" ? "◧ " : ""}
                    {node.key.length > 23 ? `${node.key.slice(0, 22)}…` : node.key}
                  </text>
                  {typeof node.table.rowEstimate === "number" && (
                    <text x={node.w - 9} y="21" textAnchor="end" className="er-card-rows">
                      ~{node.table.rowEstimate.toLocaleString()}
                    </text>
                  )}

                  {node.shownCols.map((col, idx) => {
                    const cy = HEADER_H + idx * ROW_H + 15;
                    const badge = col.primaryKey ? "PK" : fkCols.has(col.name) ? "FK" : "";
                    const colLabel = col.name.length > 18 ? `${col.name.slice(0, 17)}…` : col.name;
                    const typeLabel = col.type.length > 12 ? `${col.type.slice(0, 11)}…` : col.type;
                    return (
                      <g key={col.name}>
                        {badge && (
                          <text x="8" y={cy} className={`er-col-badge ${col.primaryKey ? "pk" : "fk"}`}>
                            {badge}
                          </text>
                        )}
                        <text x={badge ? 29 : 10} y={cy} className="er-col-name">
                          {colLabel}
                        </text>
                        <text x={node.w - 9} y={cy} textAnchor="end" className="er-col-type">
                          {typeLabel}
                        </text>
                      </g>
                    );
                  })}

                  {node.hiddenColCount > 0 && (
                    <text x="10" y={node.h - 7} className="er-col-type">
                      +{node.hiddenColCount} more columns
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
        )}
      </div>
    </div>
  );
}
