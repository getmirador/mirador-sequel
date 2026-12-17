import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Page } from "playwright";
import { chooseConnection, startUiSession, type UiSession } from "./helpers.ts";

interface GraphGeometry {
  zoom: number;
  left: number;
  top: number;
  maxLeft: number;
  maxTop: number;
  boxLeft: number;
  boxTop: number;
  boxWidth: number;
  boxHeight: number;
  svgWidth: number;
  svgHeight: number;
}

const geometry = (page: Page): Promise<GraphGeometry> =>
  page.locator(".er-scroll").evaluate((box) => {
    const svg = box.querySelector("svg")!;
    const bounds = box.getBoundingClientRect();
    return {
      zoom: svg.width.baseVal.value / svg.viewBox.baseVal.width,
      left: box.scrollLeft,
      top: box.scrollTop,
      maxLeft: box.scrollWidth - box.clientWidth,
      maxTop: box.scrollHeight - box.clientHeight,
      boxLeft: bounds.left,
      boxTop: bounds.top,
      boxWidth: box.clientWidth,
      boxHeight: box.clientHeight,
      svgWidth: svg.width.baseVal.value,
      svgHeight: svg.height.baseVal.value,
    };
  });

/** The graph coordinate under a point of the scroll box, in unzoomed pixels. */
const graphPointUnder = (g: GraphGeometry, x: number, y: number) => ({ x: (g.left + x) / g.zoom, y: (g.top + y) / g.zoom });

/** WebKit reports the cursor and keeps scroll offsets in whole pixels, so a held point may drift by under a pixel. */
function expectSamePoint(actual: { x: number; y: number }, expected: { x: number; y: number }) {
  expect(Math.abs(actual.x - expected.x)).toBeLessThan(1.5);
  expect(Math.abs(actual.y - expected.y)).toBeLessThan(1.5);
}

const zoomLabel = (page: Page) => page.getByRole("group", { name: "Zoom" }).getByRole("button").nth(1);

async function untilZoomChangesFrom(page: Page, before: string) {
  await page.waitForFunction(
    (label) => document.querySelectorAll("[role=group][aria-label=Zoom] button")[1]?.textContent !== label,
    before,
  );
}

async function scrollGraphTo(page: Page, left: number, top: number) {
  await page.locator(".er-scroll").evaluate((box, [l, t]) => box.scrollTo({ left: l!, top: t! }), [left, top]);
}

async function wheelWith(page: Page, modifier: "Meta" | "Control", deltaY: number) {
  await page.keyboard.down(modifier);
  await page.mouse.wheel(0, deltaY);
  await page.keyboard.up(modifier);
}

/** The scroll offset from which zooming out by `factor` around `pointer` would push the old offset past the new maximum, yet still leave room to hold the point. */
function offsetThatClampsAfterZoomingOut(size: number, box: number, pointer: number, factor: number) {
  const clampsAfterZoom = factor * size - box;
  const stillAnchorable = size - (box - pointer) / factor - pointer;
  return Math.round((clampsAfterZoom + stillAnchorable) / 2);
}

const WHEEL_STEP_FACTOR = Math.exp(-0.25);

/** What's wrong with the drawn lines: each one too short to see, and, sampled along its length, each card it passes through. */
const problemsWithLines = (page: Page) =>
  page.locator(".er-svg").evaluate((svg) => {
    const cards = [...svg.querySelectorAll<SVGGElement>(".er-table-group")].map((group) => {
      const { e: x, f: y } = group.transform.baseVal.consolidate()!.matrix;
      const card = group.querySelector<SVGRectElement>(".er-card-bg")!;
      const name = group.querySelector(".er-card-title")!.textContent;
      return { name, left: x + 1, top: y + 1, right: x + card.width.baseVal.value - 1, bottom: y + card.height.baseVal.value - 1 };
    });
    return [...svg.querySelectorAll<SVGPathElement>("path.er-edge")].flatMap((line) => {
      if (!(line.getTotalLength() > 12)) return [`${line.querySelector("title")!.textContent} is too short to see`];
      const crossed = new Set<string | null>();
      for (let along = 2; along < line.getTotalLength() - 2; along += 3) {
        const point = line.getPointAtLength(along);
        cards.filter((card) => point.x > card.left && point.x < card.right && point.y > card.top && point.y < card.bottom).forEach((card) => crossed.add(card.name));
      }
      return [...crossed].map((name) => `${line.querySelector("title")!.textContent} crosses ${name}`);
    });
  });

const raisedLineTitles = (page: Page) =>
  page.locator(".er-edges-raised path.er-edge title").evaluateAll((titles) => titles.map((title) => title.textContent).sort());

async function untilRaisedLinesAre(page: Page, count: number) {
  await page.waitForFunction((wanted) => document.querySelectorAll(".er-edges-raised path.er-edge").length === wanted, count);
}

describe("the ER graph", () => {
  let ui: UiSession;

  beforeAll(async () => {
    ui = await startUiSession("ws-ui-er");
  });

  afterAll(async () => {
    await ui.close();
  });

  async function openWideGraph(width = 1100) {
    const page = await ui.openTab({ width });
    await chooseConnection(page, /wide\.sqlite/, "t01_entity");
    await page.getByRole("tab", { name: /ER graph/ }).click();
    await page.locator(".er-table-group", { hasText: "t24_entity" }).waitFor();
    return page;
  }

  async function openShopGraph() {
    const page = await ui.openTab({ width: 1100 });
    await chooseConnection(page, /shop\.sqlite/, "orders");
    await page.getByRole("tab", { name: /ER graph/ }).click();
    await page.locator(".er-table-group", { hasText: "order_items" }).waitFor();
    return page;
  }

  const cardTitled = (page: Page, name: string) => page.locator(".er-table-group").filter({ has: page.locator(".er-card-title", { hasText: new RegExp(`^${name}$`) }) });

  test("no line passes through a card, in a chain that wraps into bands or in a schema with a self-reference", async () => {
    const wide = await openWideGraph();
    expect(await wide.locator("path.er-edge").count()).toBe(23);
    expect(await problemsWithLines(wide)).toEqual([]);
    await wide.close();

    const shop = await openShopGraph();
    expect(await shop.locator("path.er-edge").count()).toBe(7);
    expect(await problemsWithLines(shop)).toEqual([]);
    await shop.close();
  });

  test("hovering a table draws its own lines above the cards, and moving off puts them back", async () => {
    const page = await openShopGraph();
    expect(await raisedLineTitles(page)).toEqual([]);

    await cardTitled(page, "orders").hover();
    await untilRaisedLinesAre(page, 2);
    expect(await raisedLineTitles(page)).toEqual(["order_items.order_id → orders.id", "orders.customer_id → customers.id"]);
    expect(await page.locator(".er-svg").evaluate((svg) => svg.lastElementChild!.classList.contains("er-edges-raised"))).toBe(true);
    expect(await page.locator("path.er-edge").count()).toBe(7);

    await page.getByPlaceholder("Filter tables or columns…").hover();
    await untilRaisedLinesAre(page, 0);
    expect(await page.locator("path.er-edge").count()).toBe(7);
    await page.close();
  });

  test("a hovered table that the filter hides doesn't come back with its lines raised", async () => {
    const page = await openShopGraph();
    await cardTitled(page, "orders").hover();
    await untilRaisedLinesAre(page, 2);

    const filter = page.getByPlaceholder("Filter tables or columns…");
    await filter.fill("reviews");
    await cardTitled(page, "orders").waitFor({ state: "detached" });
    await filter.hover();
    await filter.fill("");
    await cardTitled(page, "orders").waitFor();

    expect(await raisedLineTitles(page)).toEqual([]);
    await page.close();
  });

  test("dragging pans the graph without selecting the table it started on, and a plain click still selects", async () => {
    const page = await openWideGraph();
    const card = page.locator(".er-table-group").first();
    const box = (await card.boundingBox())!;
    const before = await geometry(page);

    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 - 150, box.y + box.height / 2 - 120, { steps: 8 });
    await page.mouse.up();
    const after = await geometry(page);

    expect(after.left - before.left).toBe(150);
    expect(after.top - before.top).toBe(120);
    expect(await page.locator(".er-table-group.selected").count()).toBe(0);

    await card.click();
    expect(await page.locator(".er-table-group.selected").count()).toBe(1);
    await page.close();
  });

  test("⌘- and Ctrl-scroll zoom around the cursor", async () => {
    const page = await openWideGraph();
    const pointer = { x: 300, y: 200 };
    const start = await geometry(page);
    const pointBefore = graphPointUnder(start, pointer.x, pointer.y);
    await page.mouse.move(start.boxLeft + pointer.x, start.boxTop + pointer.y);

    const label = (await zoomLabel(page).textContent())!;
    await wheelWith(page, "Meta", -100);
    await untilZoomChangesFrom(page, label);
    const zoomedIn = await geometry(page);
    expect(zoomedIn.zoom).toBeGreaterThan(1.2);
    expectSamePoint(graphPointUnder(zoomedIn, pointer.x, pointer.y), pointBefore);

    const zoomedLabel = (await zoomLabel(page).textContent())!;
    await wheelWith(page, "Control", 100);
    await untilZoomChangesFrom(page, zoomedLabel);
    expect(await zoomLabel(page).textContent()).toBe("100%");
    await page.close();
  });

  test("plain scrolling scrolls the graph and leaves the zoom alone", async () => {
    const page = await openWideGraph();
    const before = await geometry(page);
    await page.mouse.move(before.boxLeft + 300, before.boxTop + 200);

    await page.mouse.wheel(0, 200);
    await page.waitForFunction((top) => document.querySelector(".er-scroll")!.scrollTop !== top, before.top);
    const scrolled = await geometry(page);

    expect(scrolled.top).toBeGreaterThan(before.top);
    expect(scrolled.zoom).toBe(before.zoom);
    await page.close();
  });

  test("zooming out holds the point under the cursor even where the old offset no longer fits", async () => {
    const page = await openWideGraph();
    const pointer = { x: 50, y: 50 };
    const start = await geometry(page);
    await scrollGraphTo(
      page,
      offsetThatClampsAfterZoomingOut(start.svgWidth, start.boxWidth, pointer.x, WHEEL_STEP_FACTOR),
      offsetThatClampsAfterZoomingOut(start.svgHeight, start.boxHeight, pointer.y, WHEEL_STEP_FACTOR),
    );
    const scrolled = await geometry(page);
    const pointBefore = graphPointUnder(scrolled, pointer.x, pointer.y);
    await page.mouse.move(scrolled.boxLeft + pointer.x, scrolled.boxTop + pointer.y);

    await wheelWith(page, "Meta", 100);
    await untilZoomChangesFrom(page, "100%");
    const zoomedOut = await geometry(page);

    expectSamePoint(graphPointUnder(zoomedOut, pointer.x, pointer.y), pointBefore);
    await page.close();
  });

  test("zooming out from the far corner stays in the far corner", async () => {
    const page = await openWideGraph();
    const start = await geometry(page);
    await scrollGraphTo(page, start.maxLeft, start.maxTop);

    await page.getByRole("button", { name: "Zoom out" }).click();
    await untilZoomChangesFrom(page, "100%");
    const after = await geometry(page);

    expect(Math.abs(after.left - after.maxLeft)).toBeLessThanOrEqual(1);
    expect(Math.abs(after.top - after.maxTop)).toBeLessThanOrEqual(1);
    await page.close();
  });

  test("Fit shows every table, the percentage goes back to 100%, and zooming out stops at 20%", async () => {
    const page = await openWideGraph();
    await page.getByRole("button", { name: "Fit" }).click();
    await untilZoomChangesFrom(page, "100%");
    const fitted = await geometry(page);
    expect(fitted.svgWidth).toBeLessThanOrEqual(fitted.boxWidth);
    expect(fitted.svgHeight).toBeLessThanOrEqual(fitted.boxHeight);
    expect([fitted.left, fitted.top]).toEqual([0, 0]);

    const fittedLabel = (await zoomLabel(page).textContent())!;
    await zoomLabel(page).click();
    await untilZoomChangesFrom(page, fittedLabel);
    expect(await zoomLabel(page).textContent()).toBe("100%");

    for (let step = 0; step < 20; step++) await page.getByRole("button", { name: "Zoom out" }).click();
    expect(await zoomLabel(page).textContent()).toBe("20%");
    await page.close();
  });

  test("releasing the button outside the graph ends a pan that never started", async () => {
    const page = await openWideGraph();
    await scrollGraphTo(page, 100, 400);
    const box = (await page.locator(".er-scroll").boundingBox())!;

    await page.mouse.move(box.x + 120, box.y + 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 120, box.y - 12);
    await page.mouse.up();
    await page.mouse.move(box.x + 120, box.y + 300, { steps: 6 });
    const after = await geometry(page);

    expect([after.left, after.top]).toEqual([100, 400]);
    await page.close();
  });

  test("the tab's hint mentions double-click, and double-clicking a table previews it", async () => {
    const page = await openWideGraph();
    expect(await page.locator(".er-hint").textContent()).toContain("double-click to browse it");

    await page.locator(".er-table-group", { hasText: "t03_entity" }).dblclick();
    await page.getByRole("tab", { name: "Query", selected: true }).waitFor();
    await page.locator(".grid-panel").waitFor();
    await page.close();
  });

  test("a schema card opens scrolled to the agent's focus tables, with no double-click hint, and a click deselects one", async () => {
    const { published } = await ui.harness.callTool("db_schema", { connection: "wide.sqlite", tables: ["T21_Entity"] });
    const page = await ui.openCard(published[0]!, { width: 900, height: 560 });
    const focused = page.locator(".er-table-group.selected");
    await focused.waitFor();

    const inView = await focused.evaluate((group) => {
      const box = document.querySelector(".er-scroll")!.getBoundingClientRect();
      const table = group.getBoundingClientRect();
      return table.left >= box.left && table.right <= box.right && table.top >= box.top && table.bottom <= box.bottom;
    });
    expect(inView).toBe(true);
    expect(await page.locator(".er-hint").textContent()).not.toContain("double-click");
    expect(await raisedLineTitles(page)).toEqual(["t21_entity.prev_id → t20_entity.id", "t22_entity.prev_id → t21_entity.id"]);

    await focused.click();
    expect(await page.locator(".er-table-group.selected").count()).toBe(0);
    await page.close();
  });

  test("leaves no errors in the page", () => {
    expect(ui.pageErrors).toEqual([]);
  });
});
