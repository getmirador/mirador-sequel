import { chromium, webkit, type Page } from "playwright";
import { makeFixtureWorkspace, type FixtureWorkspace } from "../harness/fixtures.ts";
import { startHarness, type Harness } from "../harness/server.ts";

export interface PageOptions {
  theme?: "light" | "dark";
  width?: number;
  height?: number;
}

export interface UiSession {
  harness: Harness;
  fixtures: FixtureWorkspace;
  /** Uncaught errors and console errors from every page this session opened. */
  pageErrors: string[];
  openTab(options?: PageOptions): Promise<Page>;
  openCard(itemId: string, options?: PageOptions): Promise<Page>;
  close(): Promise<void>;
}

/** A browser and a harness over a fresh copy of the fixture workspace; each spec file gets its own, under its own workspace id. */
export async function startUiSession(workspaceId: string): Promise<UiSession> {
  const fixtures = makeFixtureWorkspace();
  const harness = startHarness({ id: workspaceId, name: workspaceId, folder: fixtures.folder });
  const browser = await (process.env.SEQUEL_UI_BROWSER === "webkit" ? webkit : chromium).launch();
  const pageErrors: string[] = [];

  const open = async (query: string, { theme = "light", width = 1100, height = 640 }: PageOptions = {}) => {
    const page = await browser.newPage({ viewport: { width, height }, colorScheme: theme });
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("console", (message) => message.type() === "error" && pageErrors.push(message.text()));
    await page.goto(`${harness.origin}/?theme=${theme}${query}`);
    return page;
  };

  return {
    harness,
    fixtures,
    pageErrors,
    openTab: (options) => open("", options),
    openCard: (itemId, options) => open(`&place=canvas&item=${itemId}`, options),
    async close() {
      await browser.close();
      harness.stop();
      fixtures.remove();
    },
  };
}

/** The id of the connection whose label matches. */
export async function connectionIdOf(page: Page, label: RegExp): Promise<string> {
  const select = page.locator("select.conn-select").first();
  await select.waitFor();
  const value = await select
    .locator("option")
    .evaluateAll((options, source) => (options as HTMLOptionElement[]).find((option) => new RegExp(source).test(option.textContent ?? ""))?.value, label.source);
  if (!value) throw new Error(`No connection matches ${label}`);
  return value;
}

/** Picks the connection whose label matches, and waits until the schema list shows one of its tables. */
export async function chooseConnection(page: Page, label: RegExp, tableInIt: string) {
  await page.locator("select.conn-select").first().selectOption(await connectionIdOf(page, label));
  await page.getByLabel(`Select ${tableInIt}`, { exact: true }).waitFor({ state: "attached" });
}

/** The Query tab's SQL editor. */
export const sqlEditorOf = (page: Page) => page.getByRole("textbox", { name: "SQL" });

/** The SQL the Query tab's editor shows, line by line. */
export const sqlShownIn = async (page: Page) => (await sqlEditorOf(page).locator(".cm-line").allTextContents()).join("\n");

/** Replaces the SQL in the Query tab's editor with `sql`, as a paste would. */
export async function typeSql(page: Page, sql: string) {
  await sqlEditorOf(page).click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText(sql);
}

/** Saves the PostgreSQL database shop on 127.0.0.1:1, where nothing listens, as user app with `password`, through Add database. */
export async function saveUnreachableServer(page: Page, password: string) {
  await page.getByRole("button", { name: "Add database" }).click();
  const form = page.locator(".add-conn-panel");
  await form.getByLabel("Database type").selectOption("postgres");
  await form.getByRole("radio", { name: "Host and port" }).click();
  for (const [label, value] of [["Host", "127.0.0.1"], ["Port", "1"], ["Database", "shop"], ["User", "app"], ["Password", password]]) {
    await form.getByLabel(label!, { exact: true }).fill(value!);
  }
  await form.getByRole("button", { name: "Save" }).click();
}

/** Polls a condition on the test's side, such as what the harness recorded, until it holds. */
export async function waitUntil(condition: () => boolean, what: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`);
    await Bun.sleep(20);
  }
}
