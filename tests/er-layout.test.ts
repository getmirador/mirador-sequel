import { describe, expect, test } from "bun:test";
import type { ColumnInfo, TableInfo } from "../sequel/model.ts";
import { HEADER_H, ROW_H, layoutErGraph, pathThrough, touchesAny, type CardLayout, type EdgeLayout, type ErLayout, type Point } from "../view/er-layout.ts";

const column = (name: string, primaryKey = false): ColumnInfo => ({ name, type: "TEXT", nullable: !primaryKey, primaryKey });
const fillerColumns = (count: number, prefix = "note") => Array.from({ length: count }, (_, index) => column(`${prefix}_${index + 1}`));

/** A table with an `id` key, one column per reference (`column: "table.column"`, or just `"table"` for its id), and fillers. */
function table(name: string, references: Record<string, string> = {}, fillers = 0): TableInfo {
  return {
    name,
    kind: "table",
    rowEstimate: 0,
    columns: [column("id", true), ...Object.keys(references).map((name) => column(name)), ...fillerColumns(fillers)],
    foreignKeys: Object.entries(references).map(([name, target]) => {
      const [refTable, refColumn = "id"] = target.split(".");
      return { column: name, refTable: refTable!, refColumn };
    }),
    indexes: [],
  };
}

function hubSchema(): TableInfo[] {
  const wideLog: TableInfo = {
    ...table("wide_log"),
    columns: [column("id", true), ...fillerColumns(18), column("conversation_id"), ...fillerColumns(3, "extra")],
    foreignKeys: [{ column: "conversation_id", refTable: "conversations", refColumn: "id" }],
  };
  const tags: TableInfo = { ...table("tags"), columns: [column("id", true), ...fillerColumns(15), column("slug"), ...fillerColumns(4, "extra")] };
  return [
    table("workspaces", {}, 4),
    table("people", {}, 3),
    table("conversations", { workspace_id: "workspaces" }, 12),
    table("rooms", { workspace_id: "workspaces" }, 10),
    ...["events", "canvas_items", "terminal_tabs", "job_waits", "loaded_plugins", "running_turns"].map((name) => table(name, { conversation_id: "conversations" }, 2)),
    table("open_apps", { conversation_id: "conversations", workspace_id: "workspaces" }, 2),
    ...["room_messages", "room_threads", "room_invites", "share_keys"].map((name) => table(name, { room_id: "rooms" }, 3)),
    ...["room_readers", "room_people"].map((name) => table(name, { room_id: "rooms", person_id: "people" }, 1)),
    table("room_votes", { item_id: "canvas_items", room_id: "rooms", person_id: "people" }, 1),
    table("terminal_scrollback", { tab_id: "terminal_tabs" }, 1),
    table("categories", { parent_id: "categories" }, 2),
    table("alpha", { beta_id: "beta" }, 1),
    table("beta", { alpha_id: "alpha" }, 1),
    wideLog,
    tags,
    table("posts", { tag_slug: "tags.slug" }, 2),
    ...["settings", "profiles", "invites", "plugin_settings", "prompt_templates", "sign_in_codes", "tunnel_keys", "hidden_machines", "join_requests", "quota_samples", "sandbox_folders", "deleted_canvases"].map(
      (name) => table(name, {}, 3),
    ),
  ];
}

const chainSchema = (length: number) =>
  Array.from({ length }, (_, index) => table(`t${String(index + 1).padStart(2, "0")}_entity`, index > 0 ? { prev_id: `t${String(index).padStart(2, "0")}_entity` } : {}, 2));

const cardNamed = (layout: ErLayout, key: string) => layout.cards.find((card) => card.key === key)!;
const edgeFrom = (layout: ErLayout, label: string) => layout.edges.find((edge) => edge.label === label)!;

function rowCenterY(card: CardLayout, columnName: string): number {
  const row = card.shownCols.findIndex((shown) => shown.name === columnName);
  expect(row).toBeGreaterThanOrEqual(0);
  return card.y + HEADER_H + row * ROW_H + ROW_H / 2;
}

/** Whether a right-angled segment comes nearer than `clearance` to the card, or into it when `clearance` is negative. */
function enters(a: Point, b: Point, card: CardLayout, clearance = -0.5): boolean {
  const [left, right, top, bottom] = [card.x - clearance, card.x + card.w + clearance, card.y - clearance, card.y + card.h + clearance];
  if (a.y === b.y) return a.y > top && a.y < bottom && Math.max(a.x, b.x) > left && Math.min(a.x, b.x) < right;
  return a.x > left && a.x < right && Math.max(a.y, b.y) > top && Math.min(a.y, b.y) < bottom;
}

const segmentsOf = (edge: EdgeLayout) => edge.points.slice(1).map((end, index) => [edge.points[index]!, end] as const);
const LINE_CLEARANCE = 3;

/** Lines to different rows may cross, but never run along the same stretch, so none seems to join another's trunk. */
function expectSeparateLanes(layout: ErLayout) {
  const runs = layout.edges.flatMap((edge) => {
    const target = `${edge.toKey}@${edge.points.at(-1)!.y}`;
    return segmentsOf(edge).map(([a, b]) =>
      a.x === b.x
        ? { target, label: edge.label, along: "x", at: a.x, from: Math.min(a.y, b.y), to: Math.max(a.y, b.y) }
        : { target, label: edge.label, along: "y", at: a.y, from: Math.min(a.x, b.x), to: Math.max(a.x, b.x) },
    );
  });
  const shared = runs.flatMap((run, index) =>
    runs
      .slice(index + 1)
      .filter((other) => other.target !== run.target && other.along === run.along && other.at === run.at && Math.min(run.to, other.to) - Math.max(run.from, other.from) > 1)
      .map((other) => `${run.label} and ${other.label}`),
  );
  expect(shared).toEqual([]);
}

function expectSoundGeometry(layout: ErLayout) {
  layout.cards.forEach((card) => {
    expect(card.x).toBeGreaterThanOrEqual(0);
    expect(card.y).toBeGreaterThanOrEqual(0);
    expect(card.x + card.w).toBeLessThanOrEqual(layout.width);
    expect(card.y + card.h).toBeLessThanOrEqual(layout.height);
  });
  layout.cards.forEach((card, index) =>
    layout.cards.slice(index + 1).forEach((other) => {
      const apart = card.x + card.w <= other.x || other.x + other.w <= card.x || card.y + card.h <= other.y || other.y + other.h <= card.y;
      expect(apart ? "apart" : `${card.key} overlaps ${other.key}`).toBe("apart");
    }),
  );
  for (const edge of layout.edges) {
    const [fromPart, toPart] = edge.label.split(" → ");
    const from = cardNamed(layout, edge.fromKey);
    const to = cardNamed(layout, edge.toKey);
    const first = edge.points[0]!;
    const last = edge.points.at(-1)!;
    expect([from.x, from.x + from.w]).toContain(first.x);
    expect(Math.abs(first.y - rowCenterY(from, fromPart!.slice(edge.fromKey.length + 1)))).toBeLessThan(ROW_H / 2);
    expect([to.x, to.x + to.w]).toContain(last.x);
    expect(last.y).toBe(rowCenterY(to, toPart!.slice(edge.toKey.length + 1)));
    expect(edge.points.length).toBeGreaterThanOrEqual(2);
    expect(edge.path).toStartWith("M ");
    expect(edge.path).not.toContain("NaN");
    const segments = segmentsOf(edge);
    segments.forEach(([a, b], index) => {
      expect(a.x === b.x || a.y === b.y).toBe(true);
      const ownEnds = [...(index === 0 ? [from] : []), ...(index === segments.length - 1 ? [to] : [])];
      const crossed = layout.cards.filter((card) => enters(a, b, card, ownEnds.includes(card) ? -0.5 : LINE_CLEARANCE)).map((card) => card.key);
      expect(crossed.length === 0 ? "clear" : `${edge.label} comes within ${LINE_CLEARANCE}px of ${crossed.join(", ")}`).toBe("clear");
      expect(Math.min(a.x, b.x)).toBeGreaterThanOrEqual(0);
      expect(Math.min(a.y, b.y)).toBeGreaterThanOrEqual(0);
      expect(Math.max(a.x, b.x)).toBeLessThanOrEqual(layout.width);
      expect(Math.max(a.y, b.y)).toBeLessThanOrEqual(layout.height);
    });
  }
}

const tableWith = (name: string, columns: ColumnInfo[], references: TableInfo["foreignKeys"] = [], schema?: string): TableInfo => ({
  schema,
  name,
  kind: "table",
  rowEstimate: 0,
  columns,
  foreignKeys: references,
  indexes: [],
});

/** Six to 45 tables from `seed`, each with up to three foreign keys, a quarter of them to any table, so cycles and self-references abound. */
function tangledSchema(seed: number): TableInfo[] {
  let state = seed >>> 0;
  const random = () => (state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const count = 6 + Math.floor(random() * 40);
  const names = Array.from({ length: count }, (_, index) => `t${index}`);
  return names.map((name, index) => {
    const references = Array.from({ length: Math.floor(random() * 4) }, (_, k) => {
      const anywhere = random() < 0.25 || index === 0;
      const refTable = names[Math.floor(random() * (anywhere ? count : index))]!;
      return { column: `fk${k}`, refTable, refColumn: random() < 0.8 ? "id" : "code" };
    });
    const columns = [column("id", true), column("code"), ...references.map((reference) => column(reference.column)), ...fillerColumns(Math.floor(random() * 8), "c")];
    return tableWith(name, columns, references);
  });
}

describe("the ER graph's layout", () => {
  test("a schema with hub tables, a cycle, a self-reference and unlinked tables lays out with no overlaps and no line through a card", () => {
    const layout = layoutErGraph(hubSchema());
    expect(layout.cards).toHaveLength(hubSchema().length);
    expect(layout.edges).toHaveLength(hubSchema().reduce((count, t) => count + t.foreignKeys.length, 0));
    expectSoundGeometry(layout);
    expectSeparateLanes(layout);
  });

  test("a table sits right of the tables it references", () => {
    const layout = layoutErGraph(hubSchema());
    const leftOf = (parent: string, child: string) => expect(cardNamed(layout, parent).x).toBeLessThan(cardNamed(layout, child).x);
    leftOf("workspaces", "conversations");
    leftOf("workspaces", "rooms");
    leftOf("conversations", "events");
    leftOf("rooms", "room_messages");
    leftOf("canvas_items", "room_votes");
    leftOf("terminal_tabs", "terminal_scrollback");
  });

  test("tables with no foreign keys either way go in a grid below the linked ones", () => {
    const layout = layoutErGraph(hubSchema());
    const unlinked = new Set(["settings", "profiles", "invites", "plugin_settings", "prompt_templates", "sign_in_codes", "tunnel_keys", "hidden_machines", "join_requests", "quota_samples", "sandbox_folders", "deleted_canvases"]);
    const linkedBottom = Math.max(...layout.cards.filter((card) => !unlinked.has(card.key)).map((card) => card.y + card.h));
    layout.cards.filter((card) => unlinked.has(card.key)).forEach((card) => expect(card.y).toBeGreaterThan(linkedBottom));
    expect(layout.cards.slice(-unlinked.size).every((card) => unlinked.has(card.key))).toBe(true);
  });

  test("lines to the same row share one lane into it", () => {
    const layout = layoutErGraph(hubSchema());
    const intoConversations = layout.edges.filter((edge) => edge.toKey === "conversations");
    expect(intoConversations.length).toBeGreaterThan(5);
    expect(new Set(intoConversations.map((edge) => edge.points.at(-2)!.x)).size).toBe(1);
  });

  test("a self-reference loops out of the card's right side and back", () => {
    const layout = layoutErGraph(hubSchema());
    const categories = cardNamed(layout, "categories");
    const loop = edgeFrom(layout, "categories.parent_id → categories.id");
    expect(loop.points[0]!.x).toBe(categories.x + categories.w);
    expect(loop.points.at(-1)!.x).toBe(categories.x + categories.w);
    expect(Math.max(...loop.points.map((point) => point.x))).toBeGreaterThan(categories.x + categories.w);
  });

  test("key columns stay on the card past the shown fourteen, in their own order, and lines meet their rows", () => {
    const layout = layoutErGraph(hubSchema());
    const wideLog = cardNamed(layout, "wide_log");
    expect(wideLog.shownCols).toHaveLength(14);
    expect(wideLog.hiddenColCount).toBe(9);
    expect(wideLog.shownCols.at(-1)!.name).toBe("conversation_id");
    expect(Math.abs(edgeFrom(layout, "wide_log.conversation_id → conversations.id").points[0]!.y - rowCenterY(wideLog, "conversation_id"))).toBeLessThan(ROW_H / 2);

    const tags = cardNamed(layout, "tags");
    expect(tags.shownCols.map((shown) => shown.name)).toContain("slug");
    expect(edgeFrom(layout, "posts.tag_slug → tags.slug").points.at(-1)!.y).toBe(rowCenterY(tags, "slug"));
  });

  test("in tangled schemas, full of cycles, no line runs along another's stretch or comes near a card", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const layout = layoutErGraph(tangledSchema(seed));
      expectSoundGeometry(layout);
      expectSeparateLanes(layout);
    }
  });

  test("lines crossing neighbouring columns through gaps at one height keep to their own stretch in the channel between", () => {
    const schemasWithAlignedGaps = [832, 1162, 1483, 1883, 2885];
    for (const seed of schemasWithAlignedGaps) {
      const layout = layoutErGraph(tangledSchema(seed));
      expectSoundGeometry(layout);
      expectSeparateLanes(layout);
    }
  });

  test("lines that would each need their lane left of the other's still get lanes, so the layout finishes", () => {
    const schemasWithLanesAskedInACircle = [509, 966];
    for (const seed of schemasWithLanesAskedInACircle) {
      const layout = layoutErGraph(tangledSchema(seed));
      expectSoundGeometry(layout);
      expectSeparateLanes(layout);
    }
  });

  test("a long chain wraps into bands instead of one long row, and its lines still stay clear of the cards", () => {
    const layout = layoutErGraph(chainSchema(24));
    expect(layout.width).toBeLessThan(2400);
    expect(layout.height).toBeGreaterThan(layout.width / 3);
    expectSoundGeometry(layout);
    const cards = Array.from({ length: 24 }, (_, index) => cardNamed(layout, `t${String(index + 1).padStart(2, "0")}_entity`));
    cards.slice(1).forEach((card, index) => {
      const parent = cards[index]!;
      expect(card.x > parent.x || card.y > parent.y + parent.h).toBe(true);
    });
    expect(layout.cards[0]!.key).toBe("t01_entity");
    expectSeparateLanes(layout);
  });

  test("a tall layer wraps into several columns", () => {
    const children = Array.from({ length: 30 }, (_, index) => table(`child_${index}`, { hub_id: "hub" }, 4));
    const layout = layoutErGraph([table("hub", {}, 2), ...children]);
    const childColumns = new Set(layout.cards.filter((card) => card.key.startsWith("child_")).map((card) => card.x));
    expect(childColumns.size).toBeGreaterThan(2);
    expectSoundGeometry(layout);
    expectSeparateLanes(layout);
  });

  test("the same tables give the same layout", () => {
    expect(JSON.stringify(layoutErGraph(hubSchema()))).toBe(JSON.stringify(layoutErGraph(hubSchema())));
  });

  test("a schema with no foreign keys is a plain grid, and an empty one is empty", () => {
    const layout = layoutErGraph(["a", "b", "c", "d", "e"].map((name) => table(name, {}, 2)));
    expect(layout.edges).toEqual([]);
    expect(new Set(layout.cards.map((card) => card.x)).size).toBeGreaterThan(1);
    expectSoundGeometry(layout);
    expect(layoutErGraph([])).toMatchObject({ cards: [], edges: [] });
  });

  test("lines that must pass under a full-height column stay inside the canvas", () => {
    const keyed = (count: number) => [column("id", true), ...fillerColumns(count, "k")];
    const layout = layoutErGraph([
      tableWith("left", keyed(13)),
      tableWith("mid", keyed(13), [{ column: "k_1", refTable: "left", refColumn: "id" }]),
      tableWith("right", keyed(13), [
        { column: "k_1", refTable: "mid", refColumn: "id" },
        ...[11, 12, 13].map((n) => ({ column: `k_${n}`, refTable: "left", refColumn: `k_${n}` })),
      ]),
    ]);
    const cardsBottom = Math.max(...layout.cards.map((card) => card.y + card.h));
    expect(Math.max(...layout.edges.flatMap((edge) => edge.points.map((point) => point.y)))).toBeGreaterThan(cardsBottom);
    expectSoundGeometry(layout);
  });

  test("a gap of a few pixels under a column isn't used as a way through", () => {
    const layout = layoutErGraph([
      tableWith("left", [column("id", true), ...fillerColumns(14)]),
      ...[2, 2, 3].map((count, index) => tableWith(`m${index + 1}`, [column("id", true), column("left_id"), ...fillerColumns(count - 2)], [{ column: "left_id", refTable: "left", refColumn: "id" }])),
      tableWith("right", [column("id", true), column("m1_id"), ...fillerColumns(11), column("l_last")], [
        { column: "m1_id", refTable: "m1", refColumn: "id" },
        { column: "l_last", refTable: "left", refColumn: "note_13" },
      ]),
    ]);
    expectSoundGeometry(layout);
  });

  test("a key naming its schema links only to that schema's table, and one naming none prefers its own schema", () => {
    const users = (schema: string) => tableWith("users", [column("id", true)], [], schema);
    const orders = (references: TableInfo["foreignKeys"]) => tableWith("orders", [column("id", true), column("user_id")], references, "sales");
    const toSalesUsers = [{ column: "user_id", refSchema: "sales", refTable: "users", refColumn: "id" }];

    expect(layoutErGraph([users("public"), orders(toSalesUsers)]).edges).toEqual([]);
    expect(layoutErGraph([users("public"), users("sales"), orders(toSalesUsers)]).edges.map((edge) => edge.toKey)).toEqual(["sales.users"]);
    const unnamed = [{ column: "user_id", refTable: "users", refColumn: "id" }];
    expect(layoutErGraph([users("sales"), users("public"), orders(unnamed)]).edges.map((edge) => edge.toKey)).toEqual(["sales.users"]);
    expect(layoutErGraph([users("public"), orders(unnamed)]).edges.map((edge) => edge.toKey)).toEqual(["public.users"]);

    const toMainUsers = [{ column: "user_id", refSchema: "main", refTable: "users", refColumn: "id" }];
    expect(layoutErGraph([users("sales"), orders(toMainUsers)]).edges).toEqual([]);
    const blankSchema = [{ column: "user_id", refSchema: "", refTable: "users", refColumn: "id" }];
    expect(layoutErGraph([users("public"), users("sales"), orders(blankSchema)]).edges.map((edge) => edge.toKey)).toEqual(["sales.users"]);
  });

  test("a self-reference from a row to that same row still draws a visible loop within the row", () => {
    const layout = layoutErGraph([tableWith("selfy", [column("id", true), column("name")], [{ column: "id", refTable: "selfy", refColumn: "id" }])]);
    const selfy = cardNamed(layout, "selfy");
    const [loop] = layout.edges;
    expect(loop!.points).toHaveLength(4);
    expect(loop!.points[0]!.y).toBeLessThan(loop!.points.at(-1)!.y);
    for (const point of [loop!.points[0]!, loop!.points.at(-1)!]) expect(Math.abs(point.y - rowCenterY(selfy, "id"))).toBeLessThan(ROW_H / 2);
    expect(loop!.path).not.toContain("NaN");
  });

  test("rounding corners skips repeated points instead of giving NaN", () => {
    expect(pathThrough([{ x: 0, y: 0 }, { x: 0, y: 0 }, { x: 10, y: 0 }])).toBe("M 0 0 L 0 0 Q 0 0 0 0 L 10 0");
  });

  test("a line belongs to the tables at its ends, matched with the key's own case", () => {
    const layout = layoutErGraph([table("Users"), table("Orders", { user_id: "Users" })]);
    const [line] = layout.edges;
    expect(touchesAny(line!, new Set(["Users"]))).toBe(true);
    expect(touchesAny(line!, new Set(["Orders"]))).toBe(true);
    expect(touchesAny(line!, new Set(["Products"]))).toBe(false);
  });
});
