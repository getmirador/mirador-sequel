import { describe, expect, test } from "bun:test";
import { computeTableRowDiffs } from "../sequel/diff-engine.ts";
import type { RowDiffEntry } from "../sequel/model.ts";
import { layoutDiffTables } from "../view/diff-columns.ts";

function wideRow(id: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const columns = Array.from({ length: 20 }, (_, n) => [`c${n + 1}`, `v${n + 1}`]);
  return { id, ...Object.fromEntries(columns), ...overrides };
}

describe("diff card columns", () => {
  test("keeps a changed column that sits past the twelfth column of a wide table", () => {
    const diff = computeTableRowDiffs("settings_wide", [wideRow(1), wideRow(2)], [wideRow(1, { c15: "changed" }), wideRow(2)], ["id"]);
    const [layout] = layoutDiffTables(diff.diffs);
    expect(layout!.keyColumns).toEqual(["id"]);
    expect(layout!.changedColumns).toEqual(["c15"]);
    expect(layout!.unchangedColumns).toHaveLength(19);
    expect(layout!.unchangedColumns).not.toContain("c15");
  });

  test("lays out one table per affected table in the order they first appear", () => {
    const diffs: RowDiffEntry[] = [
      { kind: "delete", table: "orders", keyColumns: ["id"], before: { id: 7, total: 10 } },
      { kind: "delete", table: "order_items", keyColumns: ["id"], before: { id: 70, order_id: 7 } },
      { kind: "delete", table: "orders", keyColumns: ["id"], before: { id: 8, total: 12 } },
    ];
    const layouts = layoutDiffTables(diffs);
    expect(layouts.map((layout) => layout.table)).toEqual(["orders", "order_items"]);
    expect(layouts[0]!.rows).toHaveLength(2);
  });

  test("shows every column of inserted rows, after the columns an update changed", () => {
    const diffs: RowDiffEntry[] = [
      { kind: "insert", table: "users", keyColumns: ["id"], after: { id: 3, name: "Cara", role: "editor" } },
      { kind: "update", table: "users", keyColumns: ["id"], before: { id: 1, name: "Al", role: "user" }, after: { id: 1, name: "Al", role: "admin" }, changedColumns: ["role"] },
    ];
    const [layout] = layoutDiffTables(diffs);
    expect(layout!.changedColumns).toEqual(["role", "name"]);
    expect(layout!.unchangedColumns).toEqual([]);
  });

  test("keeps the first column to recognize rows when the table has no primary key", () => {
    const diff = computeTableRowDiffs("events", [{ code: "a", hits: 1, note: "x" }], [{ code: "a", hits: 2, note: "x" }], []);
    const [layout] = layoutDiffTables(diff.diffs);
    expect(layout!.keyColumns).toEqual(["code"]);
    expect(layout!.changedColumns).toEqual(["hits"]);
    expect(layout!.unchangedColumns).toEqual(["note"]);
  });
});
