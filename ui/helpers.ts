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

/** Picks the connection whose label matches, and waits until the schema list shows one of its tables. */
export async function chooseConnection(page: Page, label: RegExp, tableInIt: string) {
  const select = page.locator("select.conn-select").first();
  await select.waitFor();
  const value = await select
    .locator("option")
    .evaluateAll((options, source) => (options as HTMLOptionElement[]).find((option) => new RegExp(source).test(option.textContent ?? ""))?.value, label.source);
  if (!value) throw new Error(`No connection matches ${label}`);
  await select.selectOption(value);
  await page.getByLabel(`Select ${tableInIt}`, { exact: true }).waitFor({ state: "attached" });
}

/** Polls a condition on the test's side, such as what the harness recorded, until it holds. */
export async function waitUntil(condition: () => boolean, what: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`);
    await Bun.sleep(20);
  }
}
