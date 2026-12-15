import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chooseConnection, startUiSession, waitUntil, type UiSession } from "./helpers.ts";

describe("the Sequel tab", () => {
  let ui: UiSession;

  beforeAll(async () => {
    ui = await startUiSession("ws-ui-tab");
  });

  afterAll(async () => {
    await ui.close();
  });

  test("in a narrow tab, the schema opens as a drawer that takes focus and gives it back on Escape", async () => {
    const page = await ui.openTab({ width: 640, height: 500 });
    await chooseConnection(page, /shop\.sqlite/, "orders");
    const toggle = page.getByRole("button", { name: /^Schema/ });

    await toggle.click();
    await page.locator(".schema-sidebar.open").waitFor();
    expect(await page.evaluate(() => document.activeElement?.getAttribute("placeholder"))).toBe("Filter tables…");

    await page.keyboard.press("Escape");
    await page.locator(".schema-sidebar").waitFor({ state: "hidden" });
    expect(await toggle.evaluate((button) => button === document.activeElement)).toBe(true);
    await page.close();
  });

  test("Add database follows a pasted URL's type, checks the port, and tests and selects a listed file", async () => {
    const page = await ui.openTab({ width: 1100, height: 500 });
    await chooseConnection(page, /wide\.sqlite/, "t01_entity");
    await page.getByRole("button", { name: "Add database" }).click();
    const form = page.locator(".add-conn-panel");
    const type = form.getByLabel("Database type");

    await form.getByLabel("Connection URL").fill("mysql://root:pw@127.0.0.1:3307/analytics");
    expect(await type.inputValue()).toBe("mysql");

    await type.selectOption("postgres");
    await form.getByRole("radio", { name: "Host and port" }).click();
    await form.getByLabel("Port").fill("54x");
    await form.getByRole("button", { name: "Test" }).click();
    expect(await form.locator(".add-conn-status.error").textContent()).toContain("The port must be a whole number from 1 to 65535.");

    await type.selectOption("sqlite");
    await form.getByLabel("File path").fill("data/shop.sqlite");
    await form.getByRole("button", { name: "Test" }).click();
    expect(await form.locator(".add-conn-status.ok").textContent()).toStartWith("Connected to SQLite");

    await form.getByRole("button", { name: "Save" }).click();
    await page.getByText("shop.sqlite was already listed, so it's selected now.").waitFor();
    expect(await page.locator("select.conn-select").first().locator("option:checked").textContent()).toContain("shop.sqlite");
    await page.close();
  });

  test("saving a server again with a corrected password updates it instead of listing it twice", async () => {
    const page = await ui.openTab({ width: 1100, height: 500 });
    await chooseConnection(page, /shop\.sqlite/, "orders");
    const saveServer = async (password: string) => {
      await page.getByRole("button", { name: "Add database" }).click();
      const form = page.locator(".add-conn-panel");
      await form.getByLabel("Database type").selectOption("postgres");
      await form.getByRole("radio", { name: "Host and port" }).click();
      for (const [label, value] of [["Host", "127.0.0.1"], ["Port", "1"], ["Database", "shop"], ["User", "app"], ["Password", password]]) {
        await form.getByLabel(label!, { exact: true }).fill(value!);
      }
      await form.getByRole("button", { name: "Save" }).click();
    };

    const schemaLoads = () => ui.harness.actions.filter((action) => action.type === "load-schema").length;
    await saveServer("wrong");
    await page.getByText("Saved PostgreSQL (shop).").waitFor();
    const loadsBeforeCorrecting = schemaLoads();
    await saveServer("right");
    await page.getByText("PostgreSQL (shop) was already listed, so it now signs in with what you typed.").waitFor();
    await waitUntil(() => schemaLoads() > loadsBeforeCorrecting, "the schema loads again with the corrected password");

    expect(await page.locator("select.conn-select").first().locator("option", { hasText: "PostgreSQL (shop)" }).count()).toBe(1);
    await page.close();
  });

  test("Ask agent about the schema puts it in your message instead of sending it", async () => {
    const page = await ui.openTab();
    await chooseConnection(page, /shop\.sqlite/, "orders");
    const promptsBefore = ui.harness.prompts.length;

    await page.getByRole("button", { name: "Ask agent about the schema…" }).click();
    await waitUntil(() => ui.harness.composed.length > 0, "the schema is in the composer");

    expect(ui.harness.composed.at(-1)).toContain("orders");
    expect(ui.harness.prompts.length).toBe(promptsBefore);
    await page.close();
  });

  test("leaves no errors in the page", () => {
    expect(ui.pageErrors).toEqual([]);
  });
});
