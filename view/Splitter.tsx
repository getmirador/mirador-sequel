import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { clampPaneSize, stepPaneSize, type PaneBounds } from "./pane-sizes.ts";

export type SplitAxis = "columns" | "rows";

export interface SplitterProps {
  axis: SplitAxis;
  /** +1 when moving right/down grows the controlled pane (leading pane); -1 when moving left/up grows it (trailing pane). */
  growDirection?: 1 | -1;
  /** Preferred pixel size of the controlled pane. */
  size: number;
  /** Default pixel size restored on double-click. */
  defaultSize: number;
  bounds: PaneBounds;
  /** Container room shared by the two panes (excluding the splitter's layout seam), in CSS pixels. */
  measureRoom: () => number;
  /** Current rendered pixel size of the controlled pane, so a drag starts from where the border sits. */
  measurePane: () => number;
  /** Called on every pointer move during a drag with the clamped pixel size. */
  onDrag?: (size: number) => void;
  /** Called once when a drag commits, on arrow-key resize, or on double-click reset. */
  onChange: (size: number) => void;
  label: string;
  className?: string;
}

/**
 * Accessible pane divider: drag to resize smoothly (updating CSS variables via `onDrag` and committing
 * once on release), press arrow keys to step, or double-click to reset to the default size.
 */
export function Splitter({
  axis,
  growDirection = 1,
  size,
  defaultSize,
  bounds,
  measureRoom,
  measurePane,
  onDrag,
  onChange,
  label,
  className,
}: SplitterProps) {
  const handle = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const cleanupDrag = useRef<(() => void) | null>(null);

  useEffect(() => () => cleanupDrag.current?.(), []);

  const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const element = handle.current;
    if (!element) return;
    event.preventDefault();
    cleanupDrag.current?.();

    const room = measureRoom();
    const rendered = measurePane();
    const startSize = clampPaneSize(rendered > 0 ? rendered : size, room, bounds);
    const startPointer = axis === "columns" ? event.clientX : event.clientY;
    const { pointerId } = event;
    let draggedSize: number | null = null;
    let active = true;

    // Focus the handle so Escape reaches this frame instead of the parent Mirador window when focus started outside.
    element.focus({ preventScroll: true });

    try {
      element.setPointerCapture(pointerId);
    } catch {}

    setDragging(true);
    document.body.classList.add("resizing");
    if (axis === "rows") document.body.classList.add("resizing-rows");

    const detach = () => {
      if (!active) return;
      active = false;
      window.removeEventListener("pointermove", follow);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("blur", commit);
      window.removeEventListener("keydown", cancelOnEscape, true);
      element.removeEventListener("lostpointercapture", commit);
      try {
        if (element.hasPointerCapture(pointerId)) element.releasePointerCapture(pointerId);
      } catch {}
      document.body.classList.remove("resizing", "resizing-rows");
      if (document.activeElement === element) element.blur();
      cleanupDrag.current = null;
      setDragging(false);
    };

    const follow = (move: PointerEvent) => {
      if (!active || move.pointerId !== pointerId) return;
      const pointer = axis === "columns" ? move.clientX : move.clientY;
      const delta = (pointer - startPointer) * growDirection;
      const next = clampPaneSize(startSize + delta, measureRoom(), bounds);
      draggedSize = next;
      element.setAttribute("aria-valuenow", String(next));
      if (onDrag) onDrag(next);
      else onChange(next);
    };

    const commit = () => {
      if (!active) return;
      detach();
      if (draggedSize !== null) onChange(draggedSize);
    };

    const cancel = () => {
      if (!active) return;
      detach();
      if (draggedSize !== null) {
        element.setAttribute("aria-valuenow", String(Math.round(size)));
        if (onDrag) onDrag(size);
        else onChange(size);
      }
    };

    const onPointerUp = (up: PointerEvent) => {
      if (up.pointerId === pointerId) commit();
    };

    const onPointerCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.pointerId === pointerId) cancel();
    };

    const cancelOnEscape = (key: KeyboardEvent) => {
      if (key.key !== "Escape") return;
      key.preventDefault();
      key.stopPropagation();
      cancel();
    };

    cleanupDrag.current = detach;
    window.addEventListener("pointermove", follow);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    window.addEventListener("blur", commit);
    window.addEventListener("keydown", cancelOnEscape, true);
    element.addEventListener("lostpointercapture", commit);
  };

  const nudge = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const rawDirection =
      axis === "columns"
        ? event.key === "ArrowRight"
          ? 1
          : event.key === "ArrowLeft"
            ? -1
            : 0
        : event.key === "ArrowDown"
          ? 1
          : event.key === "ArrowUp"
            ? -1
            : 0;
    if (!rawDirection) return;
    event.preventDefault();
    const room = measureRoom();
    const rendered = measurePane();
    const direction = (rawDirection * growDirection) as -1 | 1;
    const next = stepPaneSize(rendered > 0 ? rendered : size, direction, room, bounds);
    onDrag?.(next);
    onChange(next);
  };

  const reset = () => {
    onDrag?.(defaultSize);
    onChange(defaultSize);
  };

  return (
    <div
      ref={handle}
      className={["splitter", axis, dragging && "dragging", className].filter(Boolean).join(" ")}
      role="separator"
      aria-orientation={axis === "columns" ? "vertical" : "horizontal"}
      aria-label={label}
      aria-valuemin={bounds.min}
      aria-valuemax={bounds.max}
      aria-valuenow={Math.round(size)}
      tabIndex={0}
      title="Drag to resize, double-click to reset"
      onPointerDown={startDrag}
      onDoubleClick={reset}
      onKeyDown={nudge}
    />
  );
}
