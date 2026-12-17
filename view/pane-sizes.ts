import { sanitizePaneSizes, type PaneSizes } from "../sequel/model.ts";

export interface PaneBounds {
  /** Preferred minimum size of the controlled pane, in CSS pixels. */
  min: number;
  /** Preferred minimum size of the sibling pane, in CSS pixels. */
  otherMin: number;
  /** Optional upper cap on the controlled pane, in CSS pixels. */
  max?: number;
}

export type PaneSizeKey = keyof Required<PaneSizes>;
export type ResolvedPaneSizes = Record<PaneSizeKey, number>;

/** Layout room taken by a splitter's seam; its interactive hit target extends 3px onto each side. */
export const SPLITTER_TRACK_PX = 1;
export const KEYBOARD_STEP_PX = 24;

export const DEFAULT_PANE_SIZES: ResolvedPaneSizes = {
  sidebarWidth: 232,
  sqlEditorHeight: 150,
  inspectorHeight: 160,
};

export const PANE_BOUNDS: Record<PaneSizeKey, PaneBounds> = {
  sidebarWidth: { min: 150, otherMin: 280, max: 640 },
  sqlEditorHeight: { min: 104, otherMin: 180 },
  inspectorHeight: { min: 76, otherMin: 96 },
};

/**
 * Clamps a pane's pixel size inside the room shared by both panes (container size minus the splitter seam).
 * When the container is smaller than both minimums combined, the controlled pane stays within 45% of the room
 * so neither pane overflows.
 */
export function clampPaneSize(wanted: number, room: number, bounds: PaneBounds): number {
  if (!Number.isFinite(room) || room <= 0) return Math.round(bounds.min);
  const low = Math.min(bounds.min, room * 0.45);
  const highByRoom = Math.max(low, room - bounds.otherMin);
  const high = bounds.max !== undefined ? Math.max(low, Math.min(bounds.max, highByRoom)) : highByRoom;
  return Math.round(Math.min(Math.max(wanted, low), high));
}

export function stepPaneSize(
  current: number,
  direction: -1 | 1,
  room: number,
  bounds: PaneBounds,
  step = KEYBOARD_STEP_PX,
): number {
  const base = clampPaneSize(current, room, bounds);
  return clampPaneSize(base + direction * step, room, bounds);
}

export function resolvePaneSizes(saved?: PaneSizes): ResolvedPaneSizes {
  const clean = sanitizePaneSizes(saved);
  return {
    sidebarWidth: clean.sidebarWidth ?? DEFAULT_PANE_SIZES.sidebarWidth,
    sqlEditorHeight: clean.sqlEditorHeight ?? DEFAULT_PANE_SIZES.sqlEditorHeight,
    inspectorHeight: clean.inspectorHeight ?? DEFAULT_PANE_SIZES.inspectorHeight,
  };
}
