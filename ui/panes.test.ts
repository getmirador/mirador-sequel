import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Locator, Page } from "playwright";
import { DEFAULT_PANE_SIZES, KEYBOARD_STEP_PX, PANE_BOUNDS } from "../view/pane-sizes.ts";
import { chooseConnection, startUiSession, typeSql, waitUntil, type UiSession } from "./helpers.ts";

describe("resizing Sequel's internal panes", () => {
  let ui: UiSession;

  beforeAll(async () => {
    ui = await startUiSession("ws-ui-panes");
  });

  afterAll(async () => {
    await ui.close();
  });

  const savePaneActions = () => ui.harness.actions.filter((action) => action.type === "save-pane-sizes");

  async function dragBy(
    page: Page,
    locator: Locator,
    dx: number,
    dy: number,
    options: { cancelWithEscape?: boolean; whileDragging?: () => Promise<void> } = {},
  ) {
    const box = await locator.boundingBox();
    if (!box) throw new Error("Splitter has no bounding box");
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + dx, cy + dy, { steps: 6 });
    await options.whileDragging?.();
    if (options.cancelWithEscape) {
      await page.keyboard.press("Escape");
    }
    await page.mouse.up();
  }

  async function boxOf(locator: Locator) {
    const box = await locator.boundingBox();
    if (!box) throw new Error("Element has no bounding box");
    return box;
  }

  test("the schema sidebar drags wider and narrower within limits, persists across reloads, and resets on double-click", async () => {
    const page = await ui.openTab({ width: 1100, height: 640 });
    await chooseConnection(page, /shop\.sqlite/, "orders");
    const sidebar = page.locator(".schema-sidebar");
    const splitter = page.getByRole("separator", { name: "Resize schema sidebar" });

    const initialWidth = (await boxOf(sidebar)).width;
    expect(Math.abs(initialWidth - DEFAULT_PANE_SIZES.sidebarWidth)).toBeLessThanOrEqual(2);

    const savesBefore = savePaneActions().length;
    await dragBy(page, splitter, 120, 0);
    await waitUntil(() => savePaneActions().length > savesBefore, "sidebar width is saved");
    const widened = (await boxOf(sidebar)).width;
    expect(Math.abs(widened - (initialWidth + 120))).toBeLessThanOrEqual(4);
    await page.close();

    // Reopen a fresh tab and verify the resized sidebar width comes back immediately.
    const reopened = await ui.openTab({ width: 1100, height: 640 });
    await chooseConnection(reopened, /shop\.sqlite/, "orders");
    const restoredWidth = (await boxOf(reopened.locator(".schema-sidebar"))).width;
    expect(Math.abs(restoredWidth - widened)).toBeLessThanOrEqual(2);

    const reopenedSplitter = reopened.getByRole("separator", { name: "Resize schema sidebar" });
    await dragBy(reopened, reopenedSplitter, -600, 0);
    expect(Math.round((await boxOf(reopened.locator(".schema-sidebar"))).width)).toBe(PANE_BOUNDS.sidebarWidth.min);

    await dragBy(reopened, reopenedSplitter, 900, 0);
    expect(Math.round((await boxOf(reopened.locator(".schema-sidebar"))).width)).toBe(PANE_BOUNDS.sidebarWidth.max!);
    expect((await boxOf(reopened.locator(".workbench-main"))).width).toBeGreaterThanOrEqual(PANE_BOUNDS.sidebarWidth.otherMin);

    const savesBeforeReset = savePaneActions().length;
    await reopenedSplitter.dblclick();
    await waitUntil(() => savePaneActions().length > savesBeforeReset, "sidebar reset is saved");
    expect(Math.abs((await boxOf(reopened.locator(".schema-sidebar"))).width - DEFAULT_PANE_SIZES.sidebarWidth)).toBeLessThanOrEqual(2);
    expect((await boxOf(reopened.locator(".workbench-main"))).width).toBeGreaterThan(280);
    await reopened.close();
  });

  test("the SQL editor resizes by drag and arrow keys, cancels on Escape, persists, and resets on double-click", async () => {
    const page = await ui.openTab({ width: 1100, height: 640 });
    await chooseConnection(page, /shop\.sqlite/, "orders");
    await typeSql(page, "SELECT * FROM orders");
    await page.keyboard.press("ControlOrMeta+Enter");
    await page.locator(".grid-panel").waitFor();

    const editorWrap = page.locator(".sql-editor-wrap");
    const results = page.locator(".query-results");
    const splitter = page.getByRole("separator", { name: "Resize SQL editor" });

    const initialHeight = (await boxOf(editorWrap)).height;
    expect(Math.abs(initialHeight - DEFAULT_PANE_SIZES.sqlEditorHeight)).toBeLessThanOrEqual(2);

    const savesBefore = savePaneActions().length;
    await dragBy(page, splitter, 0, 100);
    await waitUntil(() => savePaneActions().length > savesBefore, "editor height is saved");
    const grown = (await boxOf(editorWrap)).height;
    expect(Math.abs(grown - (initialHeight + 100))).toBeLessThanOrEqual(4);
    expect((await boxOf(results)).height).toBeGreaterThanOrEqual(PANE_BOUNDS.sqlEditorHeight.otherMin);

    const savesBeforeEscape = savePaneActions().length;
    let midDragHeight = 0;
    await dragBy(page, splitter, 0, 80, {
      cancelWithEscape: true,
      whileDragging: async () => {
        midDragHeight = (await boxOf(editorWrap)).height;
      },
    });
    expect(Math.abs(midDragHeight - (grown + 80))).toBeLessThanOrEqual(4);
    expect(Math.abs((await boxOf(editorWrap)).height - grown)).toBeLessThanOrEqual(2);
    expect(savePaneActions().length).toBe(savesBeforeEscape);

    await splitter.focus();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    const nudged = (await boxOf(editorWrap)).height;
    expect(Math.abs(nudged - (grown - KEYBOARD_STEP_PX * 2))).toBeLessThanOrEqual(3);
    await page.close();

    const reopened = await ui.openTab({ width: 1100, height: 640 });
    await chooseConnection(reopened, /shop\.sqlite/, "orders");
    expect(Math.abs((await boxOf(reopened.locator(".sql-editor-wrap"))).height - nudged)).toBeLessThanOrEqual(2);

    const savesBeforeReset = savePaneActions().length;
    await reopened.getByRole("separator", { name: "Resize SQL editor" }).dblclick();
    await waitUntil(() => savePaneActions().length > savesBeforeReset, "editor reset is saved");
    expect(Math.abs((await boxOf(reopened.locator(".sql-editor-wrap"))).height - DEFAULT_PANE_SIZES.sqlEditorHeight)).toBeLessThanOrEqual(2);
    await reopened.close();
  });

  test("the cell inspector resizes in both the Sequel tab and a query canvas card", async () => {
    const page = await ui.openTab({ width: 1100, height: 680 });
    await chooseConnection(page, /shop\.sqlite/, "orders");
    await typeSql(page, "SELECT * FROM orders");
    await page.keyboard.press("ControlOrMeta+Enter");
    await page.locator(".data-table tbody td").nth(1).click();

    const inspector = page.locator(".cell-inspector");
    const gridScroll = page.locator(".grid-scroll");
    const splitter = page.getByRole("separator", { name: "Resize cell inspector" });
    await inspector.waitFor();

    const initialHeight = (await boxOf(inspector)).height;
    const initialGridHeight = (await boxOf(gridScroll)).height;
    expect(Math.abs(initialHeight - DEFAULT_PANE_SIZES.inspectorHeight)).toBeLessThanOrEqual(2);

    // Dragging UP grows the bottom cell inspector and shrinks the grid above it.
    const savesBefore = savePaneActions().length;
    await dragBy(page, splitter, 0, -70);
    await waitUntil(() => savePaneActions().length > savesBefore, "inspector height is saved");
    const taller = (await boxOf(inspector)).height;
    expect(Math.abs(taller - (initialHeight + 70))).toBeLessThanOrEqual(4);
    expect((await boxOf(gridScroll)).height).toBeLessThan(initialGridHeight);

    await splitter.focus();
    await page.keyboard.press("ArrowDown");
    const shorter = (await boxOf(inspector)).height;
    expect(Math.abs(shorter - (taller - KEYBOARD_STEP_PX))).toBeLessThanOrEqual(3);

    await page.keyboard.press("ArrowUp");
    expect(Math.abs((await boxOf(inspector)).height - taller)).toBeLessThanOrEqual(3);

    await splitter.dblclick();
    expect(Math.abs((await boxOf(inspector)).height - DEFAULT_PANE_SIZES.inspectorHeight)).toBeLessThanOrEqual(2);
    await page.close();

    // Query canvas cards share DataGrid, so their cell inspector is resizable too.
    const { published } = await ui.harness.callTool("db_query", { connection: "shop.sqlite", sql: "SELECT * FROM orders LIMIT 10" });
    const card = await ui.openCard(published[0]!, { width: 900, height: 560 });
    await card.locator(".data-table tbody td").nth(1).click();
    const cardInspector = card.locator(".cell-inspector");
    await cardInspector.waitFor();
    const cardStart = (await boxOf(cardInspector)).height;
    await dragBy(card, card.getByRole("separator", { name: "Resize cell inspector" }), 0, -60);
    expect(Math.abs((await boxOf(cardInspector)).height - (cardStart + 60))).toBeLessThanOrEqual(4);
    await card.close();
  });

  test("in a narrow tab, the sidebar splitter hides while the SQL splitter still resizes without overflow", async () => {
    const page = await ui.openTab({ width: 640, height: 500 });
    await chooseConnection(page, /shop\.sqlite/, "orders");
    await expect(page.getByRole("separator", { name: "Resize schema sidebar" }).isVisible()).resolves.toBe(false);

    const sqlSplitter = page.getByRole("separator", { name: "Resize SQL editor" });
    expect(await sqlSplitter.isVisible()).toBe(true);
    const editorWrap = page.locator(".sql-editor-wrap");
    const before = (await boxOf(editorWrap)).height;
    await dragBy(page, sqlSplitter, 0, 50);
    expect(Math.abs((await boxOf(editorWrap)).height - (before + 50))).toBeLessThanOrEqual(4);

    // Shrinking the viewport keeps all panes inside the shell without spilling past it.
    await page.setViewportSize({ width: 640, height: 340 });
    const shellBox = await boxOf(page.locator(".sequel-shell"));
    const resultsBox = await boxOf(page.locator(".query-results"));
    expect(resultsBox.y + resultsBox.height).toBeLessThanOrEqual(shellBox.y + shellBox.height + 1);
    expect(resultsBox.height).toBeGreaterThanOrEqual(80);
    await page.close();
  });

  test("cancelling a drag with Escape restores the preferred size after CSS clamping and catches Escape inside a sandboxed iframe", async () => {
    // 1. Escape on a CSS-clamped sidebar preserves the underlying preferred width when the tab widens again.
    const page = await ui.openTab({ width: 1400, height: 640 });
    await chooseConnection(page, /shop\.sqlite/, "orders");
    const sidebar = page.locator(".schema-sidebar");
    const splitter = page.getByRole("separator", { name: "Resize schema sidebar" });

    await dragBy(page, splitter, 368, 0);
    const preferred = (await boxOf(sidebar)).width;
    expect(Math.abs(preferred - 600)).toBeLessThanOrEqual(4);

    await page.setViewportSize({ width: 800, height: 640 });
    const clamped = (await boxOf(sidebar)).width;
    expect(clamped).toBeLessThan(550);

    let midDragWidth = 0;
    await dragBy(page, splitter, -100, 0, {
      cancelWithEscape: true,
      whileDragging: async () => {
        midDragWidth = (await boxOf(sidebar)).width;
      },
    });
    expect(midDragWidth).toBeLessThan(clamped - 50);
    expect(Math.abs((await boxOf(sidebar)).width - clamped)).toBeLessThanOrEqual(2);

    await page.setViewportSize({ width: 1400, height: 640 });
    expect(Math.abs((await boxOf(sidebar)).width - preferred)).toBeLessThanOrEqual(2);

    await splitter.dblclick();
    await page.close();

    // 2. When Sequel sits inside a sandboxed iframe and focus starts in the parent page,
    // starting a splitter drag moves focus into the iframe so Escape cancels the drag instead of hitting the parent.
    const hostPage = await ui.openTab({ width: 1100, height: 680 });
    await hostPage.setContent(
      `<!doctype html>
      <html>
        <body style="margin:0;display:flex;flex-direction:column;height:100vh">
          <input id="parent-composer" aria-label="Parent composer" />
          <iframe id="sequel-frame" sandbox="allow-scripts allow-same-origin" src="${ui.harness.origin}/" style="flex:1;border:0;width:100%"></iframe>
        </body>
      </html>`,
    );
    await hostPage.evaluate(() => {
      (window as any).__parentEscapes = 0;
      window.addEventListener("keydown", (event) => {
        if (event.key === "Escape") (window as any).__parentEscapes++;
      });
    });
    const frame = hostPage.frameLocator("#sequel-frame");
    await frame.locator("select.conn-select").first().waitFor();
    await hostPage.locator("#parent-composer").focus();

    const frameSidebar = frame.locator(".schema-sidebar");
    const frameSplitter = frame.getByRole("separator", { name: "Resize schema sidebar" });
    const startWidth = (await boxOf(frameSidebar)).width;
    let movedWidth = 0;
    await dragBy(hostPage, frameSplitter, 120, 0, {
      cancelWithEscape: true,
      whileDragging: async () => {
        movedWidth = (await boxOf(frameSidebar)).width;
      },
    });

    expect(Math.abs(movedWidth - (startWidth + 120))).toBeLessThanOrEqual(4);
    expect(Math.abs((await boxOf(frameSidebar)).width - startWidth)).toBeLessThanOrEqual(2);
    expect(await hostPage.evaluate(() => (window as any).__parentEscapes)).toBe(0);
    await hostPage.close();
  });

  test("leaves no errors in the page", () => {
    expect(ui.pageErrors).toEqual([]);
  });
});
