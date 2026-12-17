import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startUiSession, waitUntil, type UiSession } from "./helpers.ts";

describe("Impala in Sequel UI", () => {
  let ui: UiSession;

  beforeAll(async () => {
    ui = await startUiSession("ws-ui-impala");
  });

  afterAll(async () => {
    await ui.close();
  });

  test("Add database form keeps Impala URL-only and read-only locked, and toolbar keeps Read-only locked", async () => {
    const page = await ui.openTab({ width: 1100, height: 550 });
    await page.getByRole("button", { name: "Add database" }).click();
    const form = page.locator(".add-conn-panel");

    await form.getByLabel("Database type").selectOption("impala");
    expect(await form.getByRole("radio", { name: "Host and port" }).count()).toBe(0);
    expect(await form.getByLabel("TLS").count()).toBe(0);
    expect(await form.getByLabel("Connection URL").getAttribute("placeholder")).toContain("impala://");

    const roCheckbox = form.getByRole("checkbox", { name: "Read-only" });
    expect(await roCheckbox.isChecked()).toBe(true);
    expect(await roCheckbox.isDisabled()).toBe(true);

    await form.getByLabel("Connection URL").fill("impala://coord.example.com:21050/analytics_metrics?auth=kerberos&tls=require");
    await form.getByRole("button", { name: "Save" }).click();
    await page.getByText("Saved Impala (analytics_metrics).").waitFor();

    const roSwitch = page.getByRole("switch", { name: "Read-only" });
    expect(await roSwitch.getAttribute("aria-checked")).toBe("true");
    expect(await roSwitch.isDisabled()).toBe(true);
    expect(await page.getByRole("button", { name: "Dry-run write" }).isDisabled()).toBe(true);

    await page.close();
  });

  test("an agent's Impala Add database card asks for no password and saves as read-only", async () => {
    const { published } = await ui.harness.callTool("db_add_connection", {
      dialect: "impala",
      name: "Warehouse Impala",
      url: "impala://impala-prod.example.com:21050/analytics_metrics?auth=kerberos&tls=require&ca=/tmp/impala-ca.pem",
      reason: "Warehouse Impala coordinator for analytics metrics.",
    });
    const card = await ui.openCard(published[0]!, { width: 900, height: 400 });
    const form = card.locator(".add-conn-panel");
    await form.waitFor();

    await card.getByText("Warehouse Impala coordinator for analytics metrics.").waitFor();
    await card.getByText(/^Check it, then test and save it\./).waitFor();
    expect(await form.getByLabel("Password", { exact: true }).count()).toBe(0);
    expect(await form.getByRole("checkbox", { name: "Read-only" }).isChecked()).toBe(true);
    expect(await form.getByRole("checkbox", { name: "Read-only" }).isDisabled()).toBe(true);

    const promptsBefore = ui.harness.prompts.length;
    await form.getByRole("button", { name: "Save" }).click();
    await card.getByText(/^Saved Warehouse Impala: /).waitFor();
    await card.getByText(/read-only/).waitFor();
    await waitUntil(() => ui.harness.prompts.length > promptsBefore, "the agent hears Impala was added");
    expect(ui.harness.prompts.at(-1)).toMatch(/READ-ONLY/);

    await card.close();
  });

  test("leaves no errors in the page", () => {
    expect(ui.pageErrors).toEqual([]);
  });
});
