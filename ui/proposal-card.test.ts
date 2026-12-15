import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { startUiSession, type UiSession } from "./helpers.ts";

describe("a proposal card", () => {
  let ui: UiSession;

  beforeAll(async () => {
    ui = await startUiSession("ws-ui-proposal");
  });

  afterAll(async () => {
    await ui.close();
  });

  const onShopDb = (sql: string) => {
    const db = new Database(ui.fixtures.shopDb);
    db.exec(sql);
    db.close();
  };

  test("offers Try again after a failed Apply, and applies on the retry", async () => {
    const { published } = await ui.harness.callTool("db_propose", {
      connection: "shop.sqlite",
      sql: "UPDATE products SET stock = stock + 5 WHERE id = 1",
      reason: "Restock product 1",
    });
    const page = await ui.openCard(published[0]!, { width: 900, height: 600 });
    await page.getByRole("button", { name: "Apply to database" }).waitFor();

    onShopDb("ALTER TABLE products RENAME TO products_away");
    await page.getByRole("button", { name: "Apply to database" }).click();
    await page.getByText("Apply failed").waitFor();
    expect(await page.locator(".error-banner").first().textContent()).toContain("products");

    onShopDb("ALTER TABLE products_away RENAME TO products");
    await page.getByRole("button", { name: "Try again" }).click();
    await page.getByText("Applied", { exact: true }).waitFor();
    expect(await page.getByRole("button", { name: "Try again" }).count()).toBe(0);
    await page.close();
  });

  test("the Sequel tab counts a failed proposal among those still waiting for you", async () => {
    const propose = async (sql: string) => (await ui.harness.callTool("db_propose", { connection: "shop.sqlite", sql, reason: sql })).published[0]!;
    const rejectedItem = await propose("UPDATE products SET stock = 0 WHERE id = 2");
    const failingItem = await propose("UPDATE products SET stock = stock - 1 WHERE id = 3");
    const rejecting = await ui.openCard(rejectedItem, { width: 900, height: 600 });
    await rejecting.getByRole("button", { name: "Reject" }).click();
    await rejecting.getByText("Rejected", { exact: true }).waitFor();
    await rejecting.close();

    const failing = await ui.openCard(failingItem, { width: 900, height: 600 });
    onShopDb("ALTER TABLE products RENAME TO products_away");
    await failing.getByRole("button", { name: "Apply to database" }).click();
    await failing.getByText("Apply failed").waitFor();
    onShopDb("ALTER TABLE products_away RENAME TO products");
    await failing.close();

    const tab = await ui.openTab();
    await tab.getByRole("tab", { name: "Proposals (1)", exact: true }).waitFor();
    await tab.close();
  });

  test("Reject all open waits for two open proposals, confirms in place, cancels on Escape or Cancel, and clears pending and failed ones together", async () => {
    const tab = await ui.openTab();
    await tab.getByRole("tab", { name: "Proposals (1)", exact: true }).click();
    await tab.locator(".proposal-card").first().waitFor();
    expect(await tab.getByRole("button", { name: /^Reject all open/ }).count()).toBe(0);

    const { published } = await ui.harness.callTool("db_propose", {
      connection: "shop.sqlite",
      sql: "UPDATE products SET stock = stock + 1 WHERE id = 2",
      reason: "Bump product 2",
    });
    const offer = tab.getByRole("button", { name: "Reject all open (2)", exact: true });
    await offer.waitFor();

    await offer.click();
    await tab.getByText("Reject all 2 open proposals?").waitFor();
    await tab.keyboard.press("Escape");
    await offer.waitFor();
    expect(await offer.evaluate((button) => button === document.activeElement)).toBe(true);

    await offer.click();
    await tab.getByRole("button", { name: "Cancel", exact: true }).click();
    await offer.waitFor();
    expect(await offer.evaluate((button) => button === document.activeElement)).toBe(true);
    await tab.getByRole("tab", { name: "Proposals (2)", exact: true }).waitFor();

    const promptsBefore = ui.harness.prompts.length;
    await offer.click();
    await tab.getByRole("button", { name: "Reject all", exact: true }).click();
    await tab.getByText("Rejected 2 proposals. Any agent that proposed one hears of it once its card shows again.").waitFor();
    expect(await tab.getByRole("button", { name: /^Reject all open/ }).count()).toBe(0);
    expect(await tab.getByRole("button", { name: /Apply to database|Try again/ }).count()).toBe(0);
    await tab.getByRole("tab", { name: "Proposals (4)", exact: true }).waitFor();
    expect(await tab.locator(".proposal-card.status-applied").count()).toBe(1);
    expect(await tab.locator(".proposal-card.status-rejected").count()).toBe(3);

    const card = await ui.openCard(published[0]!, { width: 900, height: 600 });
    await card.getByText("Rejected", { exact: true }).waitFor();
    expect(await card.getByRole("button", { name: "Apply to database" }).count()).toBe(0);
    expect(ui.harness.prompts).toHaveLength(promptsBefore + 1);
    expect(ui.harness.prompts.at(-1)).toContain("Rejected SQL proposal");
    await card.close();
    await tab.close();
  });

  test("leaves no errors in the page", () => {
    expect(ui.pageErrors).toEqual([]);
  });
});
