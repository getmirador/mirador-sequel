import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import host from "../host.ts";
import { sanitizePaneSizes, type SequelTabState } from "../sequel/model.ts";
import {
  DEFAULT_PANE_SIZES,
  KEYBOARD_STEP_PX,
  PANE_BOUNDS,
  clampPaneSize,
  resolvePaneSizes,
  stepPaneSize,
} from "../view/pane-sizes.ts";
import { memoryStorage, openWorkspaceTab } from "./fakes.ts";

describe("pane size sanitization and clamping", () => {
  test("sanitizePaneSizes keeps rounded numbers within safe storage bounds and drops invalid fields", () => {
    expect(
      sanitizePaneSizes({
        sidebarWidth: 312.6,
        sqlEditorHeight: 12,
        inspectorHeight: 9999,
        extra: 123,
      }),
    ).toEqual({
      sidebarWidth: 313,
      sqlEditorHeight: 60,
      inspectorHeight: 2400,
    });

    expect(
      sanitizePaneSizes({
        sidebarWidth: Number.NaN,
        sqlEditorHeight: Number.POSITIVE_INFINITY,
        inspectorHeight: "200",
      }),
    ).toEqual({});

    expect(sanitizePaneSizes(null)).toEqual({});
    expect(sanitizePaneSizes("bad")).toEqual({});
  });

  test("resolvePaneSizes fills omitted keys from defaults", () => {
    expect(resolvePaneSizes()).toEqual(DEFAULT_PANE_SIZES);
    expect(resolvePaneSizes({ sidebarWidth: 340 })).toEqual({
      sidebarWidth: 340,
      sqlEditorHeight: DEFAULT_PANE_SIZES.sqlEditorHeight,
      inspectorHeight: DEFAULT_PANE_SIZES.inspectorHeight,
    });
  });

  test("clampPaneSize keeps both panes inside their minimums and honors optional max", () => {
    const sidebar = PANE_BOUNDS.sidebarWidth;
    expect(clampPaneSize(300, 1000, sidebar)).toBe(300);
    expect(clampPaneSize(80, 1000, sidebar)).toBe(sidebar.min);
    expect(clampPaneSize(900, 1000, sidebar)).toBe(sidebar.max!);
    expect(clampPaneSize(900, 600, sidebar)).toBe(600 - sidebar.otherMin);

    const editor = PANE_BOUNDS.sqlEditorHeight;
    expect(clampPaneSize(900, 600, editor)).toBe(600 - editor.otherMin);
    expect(clampPaneSize(20, 600, editor)).toBe(editor.min);
  });

  test("clampPaneSize shrinks below preferred minimum when the container cannot fit both minimums", () => {
    const editor = PANE_BOUNDS.sqlEditorHeight;
    expect(clampPaneSize(200, 160, editor)).toBe(Math.round(160 * 0.45));
    expect(clampPaneSize(0, 160, editor)).toBe(Math.round(160 * 0.45));
    expect(clampPaneSize(200, 0, editor)).toBe(editor.min);
    expect(clampPaneSize(200, Number.NaN, editor)).toBe(editor.min);
  });

  test("stepPaneSize nudges from the clamped size and respects limits", () => {
    const inspector = PANE_BOUNDS.inspectorHeight;
    expect(stepPaneSize(160, 1, 500, inspector)).toBe(160 + KEYBOARD_STEP_PX);
    expect(stepPaneSize(160, -1, 500, inspector)).toBe(160 - KEYBOARD_STEP_PX);
    expect(stepPaneSize(900, -1, 500, inspector)).toBe(500 - inspector.otherMin - KEYBOARD_STEP_PX);
    expect(stepPaneSize(inspector.min, -1, 500, inspector)).toBe(inspector.min);
  });
});

describe("persisting pane sizes across workspaces", () => {
  test("save-pane-sizes merges partial updates into sharedStorage and exposes them in tab state", async () => {
    const sharedStorage = memoryStorage();
    const firstDir = mkdtempSync(join(tmpdir(), "sequel-panes-1-"));
    const secondDir = mkdtempSync(join(tmpdir(), "sequel-panes-2-"));
    const first = openWorkspaceTab({ id: "ws-panes-1", name: "First", folder: firstDir });
    const second = openWorkspaceTab({ id: "ws-panes-2", name: "Second", folder: secondDir });
    first.sharedStorage = sharedStorage;
    second.sharedStorage = sharedStorage;

    try {
      await host.workspaceTab!.action!({ type: "save-pane-sizes", paneSizes: { sidebarWidth: 345.4 } }, first);
      await host.workspaceTab!.action!({ type: "save-pane-sizes", paneSizes: { sqlEditorHeight: 240, inspectorHeight: "ignored" } }, first);

      const firstState = (await host.workspaceTab!.state(first)) as SequelTabState;
      const secondState = (await host.workspaceTab!.state(second)) as SequelTabState;

      expect(firstState.paneSizes).toEqual({ sidebarWidth: 345, sqlEditorHeight: 240 });
      expect(secondState.paneSizes).toEqual({ sidebarWidth: 345, sqlEditorHeight: 240 });
    } finally {
      rmSync(firstDir, { recursive: true, force: true });
      rmSync(secondDir, { recursive: true, force: true });
    }
  });
});
