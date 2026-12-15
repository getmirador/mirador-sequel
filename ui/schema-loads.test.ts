import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chooseConnection, saveUnreachableServer, startUiSession, waitUntil, type UiSession } from "./helpers.ts";

describe("loading the schema in the Sequel tab", () => {
  let ui: UiSession;

  beforeAll(async () => {
    ui = await startUiSession("ws-ui-schema-loads");
  });

  afterAll(async () => {
    await ui.close();
  });

  const schemaLoads = () => ui.harness.actions.filter((action) => action.type === "load-schema").length;

  /** Runs `step` and checks it asked for the schema exactly once, waiting a moment longer so that a second ask would count too. */
  async function expectOneSchemaLoad<T>(step: () => Promise<T>): Promise<T> {
    const before = schemaLoads();
    const result = await step();
    await waitUntil(() => schemaLoads() > before, "the schema loads");
    await Bun.sleep(300);
    expect(schemaLoads()).toBe(before + 1);
    return result;
  }

  const correctedNotice = "PostgreSQL (shop) was already listed, so it now signs in with what you typed.";

  test("asks for the schema once for each connection the tab turns to, and once when the selected one signs in anew", async () => {
    const page = await expectOneSchemaLoad(() => ui.openTab({ width: 1100, height: 500 }));
    await expectOneSchemaLoad(() => chooseConnection(page, /wide\.sqlite/, "t01_entity"));
    await expectOneSchemaLoad(() => chooseConnection(page, /shop\.sqlite/, "orders"));

    await expectOneSchemaLoad(async () => {
      await saveUnreachableServer(page, "wrong");
      await page.getByText("Saved PostgreSQL (shop).").waitFor();
    });
    await expectOneSchemaLoad(async () => {
      await saveUnreachableServer(page, "right");
      await page.getByText(correctedNotice).waitFor();
    });

    await expectOneSchemaLoad(() => chooseConnection(page, /wide\.sqlite/, "t01_entity"));
    await expectOneSchemaLoad(async () => {
      await saveUnreachableServer(page, "righter");
      await page.getByText(correctedNotice).waitFor();
    });

    await expectOneSchemaLoad(async () => {
      await page.getByRole("button", { name: "Remove" }).click();
      await page.locator("select.conn-select option", { hasText: "PostgreSQL (shop)" }).waitFor({ state: "detached" });
    });
    await page.close();
  });

  test("leaves no errors in the page", () => {
    expect(ui.pageErrors).toEqual([]);
  });
});
