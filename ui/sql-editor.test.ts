import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Page } from "playwright";
import { chooseConnection, connectionIdOf, sqlEditorOf, sqlShownIn, startUiSession, typeSql, waitUntil, type UiSession } from "./helpers.ts";

describe("the Sequel tab's SQL editor", () => {
  let ui: UiSession;

  beforeAll(async () => {
    ui = await startUiSession("ws-ui-sql-editor");
  });

  afterAll(async () => {
    await ui.close();
  });

  const actionsOf = (type: string) => ui.harness.actions.filter((action) => action.type === type);
  const lastActionOf = (type: string) => actionsOf(type).at(-1);
  const completionOptions = (page: Page) => page.locator(".cm-tooltip-autocomplete li");

  /** CodeMirror ignores keys for 75 ms after its list opens, so that keys pressed before it shows don't pick from it. */
  const COMPLETION_INTERACTION_DELAY_MS = 75;

  async function pickCompletion(page: Page, label: string) {
    await page.locator(".cm-tooltip-autocomplete li[aria-selected=true]", { hasText: label }).waitFor();
    await Bun.sleep(COMPLETION_INTERACTION_DELAY_MS * 2);
    await page.keyboard.press("Enter");
  }

  async function openOn(label: RegExp, tableInIt: string) {
    const page = await ui.openTab({ width: 1100, height: 600 });
    await chooseConnection(page, label, tableInIt);
    await sqlEditorOf(page).waitFor();
    return page;
  }

  test("highlights keywords", async () => {
    const page = await openOn(/shop\.sqlite/, "orders");
    await typeSql(page, "SELECT sku FROM products WHERE id = 1");

    const keywords = await sqlEditorOf(page).locator(".tok-keyword").allTextContents();
    expect(keywords).toEqual(expect.arrayContaining(["SELECT", "FROM", "WHERE"]));
    expect(keywords).not.toContain("products");
    await page.close();
  });

  test("completes tables, a table's columns after its name and a dot, and the other connection's tables after a switch", async () => {
    const page = await openOn(/wide\.sqlite/, "t01_entity");
    await typeSql(page, "SELECT * FROM ");
    await page.keyboard.type("t0");
    await pickCompletion(page, "t01_entity");
    expect(await sqlShownIn(page)).toBe("SELECT * FROM t01_entity");

    await typeSql(page, "SELECT ");
    await page.keyboard.type("t01_entity.");
    await completionOptions(page).filter({ hasText: "prev_id" }).first().waitFor();

    await chooseConnection(page, /shop\.sqlite/, "orders");
    await typeSql(page, "SELECT * FROM ");
    await page.keyboard.type("ord");
    await completionOptions(page).filter({ hasText: "orders" }).first().waitFor();
    await page.close();
  });

  test("⌘↵, Dry-run and ⇧⌘↵ take just the selected part when there is one, and all of it otherwise", async () => {
    const page = await openOn(/shop\.sqlite/, "orders");
    const runSelection = page.getByRole("button", { name: "▶ Run selection (⌘↵)" });
    const runAll = page.getByRole("button", { name: "▶ Run (⌘↵)" });
    await typeSql(page, "SELECT id FROM orders;\nSELECT id FROM products;");
    await page.keyboard.press("Shift+Home");
    await runSelection.waitFor();

    await page.keyboard.press("ControlOrMeta+Enter");
    await waitUntil(() => lastActionOf("run-query")?.sql === "SELECT id FROM products;", "the selected line runs");
    await page.getByRole("button", { name: "Dry-run write" }).click();
    await waitUntil(() => lastActionOf("propose-mutation")?.sql === "SELECT id FROM products;", "the selected line is dry-run");
    await sqlEditorOf(page).focus();
    await page.keyboard.press("ControlOrMeta+Shift+Enter");
    await waitUntil(() => lastActionOf("explain-query")?.sql === "SELECT id FROM products;", "the selected line is explained");

    await page.getByRole("tab", { name: "Explain", selected: true }).waitFor();
    const runsBefore = actionsOf("run-query").length;
    await page.keyboard.type("x");
    await page.keyboard.press("ControlOrMeta+Enter");
    await Bun.sleep(300);
    expect(actionsOf("run-query").length).toBe(runsBefore);

    await page.getByRole("tab", { name: "Query" }).click();
    await sqlEditorOf(page).waitFor();
    expect(await sqlShownIn(page)).toBe("SELECT id FROM orders;\nSELECT id FROM products;");
    await runSelection.waitFor();
    await sqlEditorOf(page).focus();
    await page.keyboard.press("ArrowRight");
    await runAll.waitFor();
    await page.keyboard.press("ControlOrMeta+Enter");
    await waitUntil(() => lastActionOf("run-query")?.sql === "SELECT id FROM orders;\nSELECT id FROM products;", "all of it runs");
    await page.close();
  });

  test("coming back from another tab finds the editor as it was left: text, selection, undo history and scroll", async () => {
    const page = await openOn(/shop\.sqlite/, "orders");
    const scroller = sqlEditorOf(page).locator("xpath=ancestor::*[contains(@class, 'cm-scroller')]");
    const lines = Array.from({ length: 30 }, (_, i) => `SELECT ${i + 1} AS n UNION ALL`);
    await typeSql(page, [...lines, "SELECT 31 AS n"].join("\n"));
    await Bun.sleep(600);
    await page.keyboard.type(" -- last");
    await page.keyboard.press("Shift+Home");
    await page.getByRole("button", { name: "▶ Run selection (⌘↵)" }).waitFor();
    const scrolledTo = await scroller.evaluate((box) => box.scrollTop);
    expect(scrolledTo).toBeGreaterThan(0);

    await page.getByRole("tab", { name: /ER graph/ }).click();
    await sqlEditorOf(page).waitFor({ state: "hidden" });
    await page.getByRole("tab", { name: "Query" }).click();

    await page.getByRole("button", { name: "▶ Run selection (⌘↵)" }).waitFor();
    expect(await scroller.evaluate((box) => box.scrollTop)).toBe(scrolledTo);
    await sqlEditorOf(page).focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ControlOrMeta+z");
    await sqlEditorOf(page).locator(".cm-line", { hasText: /^SELECT 31 AS n$/ }).waitFor();
    await page.close();
  });

  test("in a narrow tab, selecting part of the SQL relabels Run without moving the results", async () => {
    const page = await ui.openTab({ width: 760, height: 600 });
    await chooseConnection(page, /shop\.sqlite/, "orders");
    await typeSql(page, "SELECT id FROM orders;\nSELECT id FROM products;");
    await page.keyboard.press("ControlOrMeta+Enter");
    await page.getByRole("button", { name: "▶ Run (⌘↵)" }).waitFor();
    const results = page.locator(".grid-panel");
    await results.waitFor();
    const topBefore = (await results.boundingBox())!.y;

    await page.keyboard.press("Shift+Home");
    await page.getByRole("button", { name: "▶ Run selection (⌘↵)" }).waitFor();

    expect((await results.boundingBox())!.y).toBe(topBefore);
    await page.close();
  });

  test("switching connections starts the editor afresh: undo stays with each connection, and typing and running go to the shown one", async () => {
    const page = await openOn(/wide\.sqlite/, "t01_entity");
    const shop = await connectionIdOf(page, /shop\.sqlite/);
    const wide = await connectionIdOf(page, /wide\.sqlite/);
    const draftSaved = (connectionId: string, sql: string) =>
      waitUntil(() => actionsOf("save-draft").some((action) => action.connectionId === connectionId && action.sql === sql), `${sql} is saved`);
    await typeSql(page, "SELECT 'wide draft'");
    await draftSaved(wide, "SELECT 'wide draft'");
    await chooseConnection(page, /shop\.sqlite/, "orders");
    await typeSql(page, "SELECT 'shop draft'");
    await draftSaved(shop, "SELECT 'shop draft'");

    await chooseConnection(page, /wide\.sqlite/, "t01_entity");
    await sqlEditorOf(page).locator(".cm-line", { hasText: "SELECT 'wide draft'" }).waitFor();
    await sqlEditorOf(page).focus();
    await page.keyboard.press("ControlOrMeta+z");
    await Bun.sleep(600);
    expect(await sqlShownIn(page)).toBe("SELECT 'wide draft'");
    expect(actionsOf("save-draft").filter((action) => action.connectionId === wide && String(action.sql).includes("shop draft"))).toEqual([]);

    await page.keyboard.press("ControlOrMeta+Enter");
    await waitUntil(() => lastActionOf("run-query")?.sql === "SELECT 'wide draft'", "the query runs");
    expect(lastActionOf("run-query")?.connectionId).toBe(wide);
    await page.close();
  });

  test("a history pick and browsing a table put their SQL in the editor", async () => {
    const page = await openOn(/shop\.sqlite/, "orders");
    await typeSql(page, "SELECT id FROM customers");
    await page.keyboard.press("ControlOrMeta+Enter");
    await page.locator(".grid-panel").waitFor();
    await typeSql(page, "SELECT 1");

    await page.getByLabel("Recent SQL queries").selectOption("SELECT id FROM customers");
    expect(await sqlShownIn(page)).toBe("SELECT id FROM customers");

    await page.getByRole("tab", { name: /ER graph/ }).click();
    await page.locator(".er-table-group", { hasText: "reviews" }).dblclick();
    await page.getByRole("tab", { name: "Query", selected: true }).waitFor();
    expect(await sqlShownIn(page)).toMatch(/^SELECT \* FROM .?reviews.? LIMIT 100;$/);
    await page.close();
  });

  test("leaves no errors in the page", () => {
    expect(ui.pageErrors).toEqual([]);
  });
});
