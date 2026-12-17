import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chooseConnection, sqlEditorOf, sqlShownIn, startUiSession, typeSql, type UiSession } from "./helpers.ts";

describe("Sequel workspace saved queries UI", () => {
  let ui: UiSession;

  beforeAll(async () => {
    ui = await startUiSession("ws-ui-saved-queries");
  });

  afterAll(async () => {
    await ui.close();
  });

  test("saves, filters, switches connections on load, runs, edits, and deletes workspace queries", async () => {
    const page = await ui.openTab({ width: 1100, height: 640 });
    await chooseConnection(page, /shop\.sqlite/, "orders");

    // 1. Write SQL and save a query tied to shop.sqlite using Enter.
    await typeSql(page, "SELECT id, status FROM orders ORDER BY id LIMIT 3;");
    await page.getByRole("button", { name: "Save query" }).click();
    await page.getByLabel("Saved query name").fill("Latest orders");
    await page.getByLabel("Saved query note").fill("First three orders");
    await page.getByLabel("Saved query note").press("Enter");

    // Sidebar switches to Saved (1) and shows the saved query.
    await page.getByRole("tab", { name: "Saved (1)" }).waitFor();
    await page.locator(".saved-item-name", { hasText: "Latest orders" }).waitFor();
    expect(await page.locator(".saved-item-desc").textContent()).toBe("First three orders");

    // 2. Save a workspace-wide query (untied) while on wide.sqlite.
    await page.getByRole("tab", { name: "Schema" }).click();
    await chooseConnection(page, /wide\.sqlite/, "t01_entity");
    await typeSql(page, "SELECT 42 AS answer;");
    await page.getByRole("button", { name: "Save query" }).click();
    await page.getByLabel("Saved query name").fill("Quick ping");
    await page.locator(".save-query-bar input[type='checkbox']").uncheck();
    await page.locator(".save-query-bar").getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("tab", { name: "Saved (2)" }).waitFor();

    // 3. Scope filter ("This DB" vs "All workspace") and text filter.
    await page.getByRole("button", { name: "This DB" }).click();
    await page.getByText("No matching saved queries.").waitFor();
    await page.getByRole("button", { name: "All workspace" }).click();
    expect(await page.locator(".saved-item").count()).toBe(2);

    await page.getByPlaceholder("Filter saved queries…").fill("orders");
    expect(await page.locator(".saved-item").count()).toBe(1);
    await page.getByPlaceholder("Filter saved queries…").fill("");
    expect(await page.locator(".saved-item").count()).toBe(2);

    // 4. Clicking a saved query tied to shop.sqlite while on wide.sqlite switches connection and loads its SQL.
    await page.locator(".saved-item-main", { hasText: "Latest orders" }).click();
    await page.waitForFunction(() => {
      const sel = document.querySelector("select.conn-select") as HTMLSelectElement | null;
      return Boolean(sel && sel.selectedOptions[0]?.textContent?.includes("shop.sqlite"));
    });
    expect(await sqlShownIn(page)).toBe("SELECT id, status FROM orders ORDER BY id LIMIT 3;");

    // 5. Clicking Run (▶) executes the saved query and renders rows in DataGrid.
    await page.getByRole("button", { name: "Run Latest orders" }).click();
    await page.locator(".data-table tbody tr").first().waitFor();
    expect(await page.locator(".data-table tbody tr").count()).toBe(3);

    // 6. Clicking Edit (✎) opens the inline bar prefilled; Update modifies SQL + name; Save as new duplicates.
    await page.getByRole("button", { name: "Edit Latest orders" }).click();
    expect(await page.getByLabel("Saved query name").inputValue()).toBe("Latest orders");
    await typeSql(page, "SELECT id FROM orders ORDER BY id LIMIT 2;");
    await page.getByLabel("Saved query name").fill("Top 2 orders");
    await page.locator(".save-query-bar").getByRole("button", { name: "Update", exact: true }).click();
    await page.locator(".saved-item-name", { hasText: "Top 2 orders" }).waitFor();
    expect(await page.locator(".saved-item").count()).toBe(2);

    // Edit again and Escape closes the bar without saving.
    await page.getByRole("button", { name: "Edit Top 2 orders" }).click();
    await page.getByLabel("Saved query name").press("Escape");
    await page.locator(".save-query-bar").waitFor({ state: "hidden" });

    // 7. Save selection captures only the selected statement.
    await typeSql(page, "SELECT 1 AS a;\nSELECT 2 AS b;");
    await sqlEditorOf(page).click();
    await page.keyboard.press("End");
    for (let i = 0; i < "SELECT 2 AS b;".length; i++) {
      await page.keyboard.press("Shift+ArrowLeft");
    }
    await page.getByRole("button", { name: "Save selection" }).click();
    await page.getByText("Saving selection").waitFor();
    await page.getByLabel("Saved query name").fill("Second line only");
    await page.locator(".save-query-bar").getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("tab", { name: "Saved (3)" }).waitFor();
    expect(await page.locator(".saved-item", { hasText: "Second line only" }).locator(".saved-item-sql").textContent()).toBe("SELECT 2 AS b;");

    // 8. Delete removes the saved query.
    await page.getByRole("button", { name: "Delete Second line only" }).click();
    await page.getByRole("tab", { name: "Saved (2)" }).waitFor();
    expect(await page.locator(".saved-item", { hasText: "Second line only" }).count()).toBe(0);

    await page.close();
  });

  test("leaves no errors in the page", () => {
    expect(ui.pageErrors).toEqual([]);
  });
});
