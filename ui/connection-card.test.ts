import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startUiSession, waitUntil, type UiSession } from "./helpers.ts";

describe("an agent's Add database card", () => {
  let ui: UiSession;

  beforeAll(async () => {
    ui = await startUiSession("ws-ui-connection-card");
  });

  afterAll(async () => {
    await ui.close();
  });

  const lastAction = (type: string) => ui.harness.actions.filter((action) => action.type === type).at(-1);

  test("comes filled in with what the agent knows; typing the password and saving lists the database and tells the agent", async () => {
    const { published } = await ui.harness.callTool("db_add_connection", {
      dialect: "postgres",
      host: "127.0.0.1",
      port: 1,
      database: "shop",
      username: "app",
      tls: "require",
      readOnly: true,
      name: "Staging",
      reason: "Staging, from the IDE's data source.",
    });
    const card = await ui.openCard(published[0]!, { width: 900, height: 400 });
    const form = card.locator(".add-conn-panel");
    await form.waitFor();

    await card.getByText("Staging, from the IDE's data source.").waitFor();
    expect(await form.getByRole("radio", { name: "Host and port" }).getAttribute("aria-checked")).toBe("true");
    for (const [label, value] of [["Host", "127.0.0.1"], ["Port", "1"], ["Database", "shop"], ["User", "app"], ["Password", ""]]) {
      expect(await form.getByLabel(label!, { exact: true }).inputValue()).toBe(value!);
    }
    expect(await form.getByLabel("TLS").inputValue()).toBe("require");
    expect(await form.getByRole("checkbox", { name: "Read-only" }).isChecked()).toBe(true);
    expect(await form.getByRole("button", { name: "Cancel" }).count()).toBe(0);

    const promptsBefore = ui.harness.prompts.length;
    await form.getByLabel("Password", { exact: true }).fill("hunter22");
    await form.getByRole("button", { name: "Save" }).click();
    await card.getByText(/^Saved Staging: /).waitFor();
    expect(await card.getByLabel("Password", { exact: true }).count()).toBe(0);

    expect(lastAction("add-connection")).toMatchObject({ host: "127.0.0.1", port: "1", database: "shop", username: "app", password: "hunter22", tls: "require", readOnly: true });
    await waitUntil(() => ui.harness.prompts.length > promptsBefore, "the agent hears the database was added");
    expect(ui.harness.prompts.at(-1)).toMatch(/connection="manual-[^"]+"/);
    expect(ui.harness.prompts.at(-1)).not.toContain("hunter22");
    await card.close();

    const tab = await ui.openTab();
    await tab.locator("select.conn-select").first().locator("option", { hasText: "Staging" }).waitFor({ state: "attached" });
    await tab.close();

    const reopened = await ui.openCard(published[0]!, { width: 900, height: 400 });
    await reopened.getByText(/^Saved Staging: /).waitFor();
    await reopened.close();
  });

  test("Test on a card for a file tests it without saving it or telling the agent, and Escape leaves the card as it is", async () => {
    const { published } = await ui.harness.callTool("db_add_connection", { dialect: "sqlite", filePath: "data/shop.sqlite" });
    const card = await ui.openCard(published[0]!, { width: 900, height: 400 });
    const form = card.locator(".add-conn-panel");
    expect(await form.getByLabel("File path").inputValue()).toEndWith("data/shop.sqlite");
    expect(await form.getByLabel("TLS").count()).toBe(0);
    const promptsBefore = ui.harness.prompts.length;
    const savesBefore = ui.harness.actions.filter((action) => action.type === "add-connection").length;

    await form.getByRole("button", { name: "Test" }).click();
    expect(await form.locator(".add-conn-status.ok").textContent()).toStartWith("Connected to SQLite");
    await form.getByLabel("File path").press("Escape");

    expect(await form.isVisible()).toBe(true);
    expect(ui.harness.prompts).toHaveLength(promptsBefore);
    expect(ui.harness.actions.filter((action) => action.type === "add-connection")).toHaveLength(savesBefore);
    await card.close();
  });

  test("the tab's Add database form sends the chosen TLS mode, and offers none for a file", async () => {
    const page = await ui.openTab({ width: 1100, height: 500 });
    await page.getByRole("button", { name: "Add database" }).click();
    const form = page.locator(".add-conn-panel");
    const type = form.getByLabel("Database type");

    await type.selectOption("sqlite");
    expect(await form.getByLabel("TLS").count()).toBe(0);

    await type.selectOption("postgres");
    expect(await form.getByLabel("TLS").inputValue()).toBe("");
    await form.getByRole("radio", { name: "Host and port" }).click();
    for (const [label, value] of [["Host", "127.0.0.1"], ["Port", "1"], ["Database", "billing"], ["User", "app"]]) {
      await form.getByLabel(label!, { exact: true }).fill(value!);
    }
    await form.getByRole("button", { name: "Save" }).click();
    await page.getByText("Saved PostgreSQL (billing).").waitFor();
    expect(lastAction("add-connection")).not.toHaveProperty("tls");

    await page.getByRole("button", { name: "Add database" }).click();
    await type.selectOption("postgres");
    await form.getByRole("radio", { name: "Host and port" }).click();
    for (const [label, value] of [["Host", "127.0.0.1"], ["Port", "2"], ["Database", "billing"], ["User", "app"]]) {
      await form.getByLabel(label!, { exact: true }).fill(value!);
    }
    await form.getByLabel("TLS").selectOption("require");
    const savesBefore = ui.harness.actions.filter((action) => action.type === "add-connection").length;
    await form.getByRole("button", { name: "Save" }).click();
    await form.waitFor({ state: "detached" });
    expect(ui.harness.actions.filter((action) => action.type === "add-connection")).toHaveLength(savesBefore + 1);
    expect(lastAction("add-connection")).toMatchObject({ port: "2", tls: "require" });
    await page.close();
  });

  test("leaves no errors in the page", () => {
    expect(ui.pageErrors).toEqual([]);
  });
});
