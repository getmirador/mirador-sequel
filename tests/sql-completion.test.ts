import { describe, expect, test } from "bun:test";
import type { SchemaInfo, TableInfo } from "../sequel/model.ts";
import { completionSchemaOf } from "../view/sql-completion.ts";

const table = (schema: string | undefined, name: string, ...columns: string[]): TableInfo => ({
  schema,
  name,
  kind: "table",
  columns: columns.map((column) => ({ name: column, type: "INTEGER", nullable: false, primaryKey: column === "id" })),
  foreignKeys: [],
  indexes: [],
});

const schemaOf = (dialect: SchemaInfo["dialect"], tables: TableInfo[], database?: string): SchemaInfo => ({ dialect, database, tables, fetchedAt: 0 });

const labels = (entries: unknown) => (entries as { label: string }[]).map((entry) => entry.label);

describe("what the SQL editor completes", () => {
  test("SQLite's tables complete at the top, with their columns", () => {
    const { namespace, defaultSchema } = completionSchemaOf(schemaOf("sqlite", [table("main", "orders", "id", "total_cents"), table("main", "notes", "id")]));

    expect(Object.keys(namespace)).toEqual(["orders", "notes"]);
    expect(labels((namespace as Record<string, unknown>).orders)).toEqual(["id", "total_cents"]);
    expect(defaultSchema).toBeUndefined();
  });

  test("PostgreSQL's tables complete under their schema, and public's by their bare names too", () => {
    const { namespace, defaultSchema } = completionSchemaOf(
      schemaOf("postgres", [table("public", "orders", "id"), table("sales", "orders", "id", "region"), table("public", "users", "id")]),
    );

    expect(Object.keys(namespace)).toEqual(["public", "sales"]);
    expect(Object.keys((namespace as Record<string, object>).public)).toEqual(["orders", "users"]);
    expect(labels((namespace as Record<string, Record<string, unknown>>).sales.orders)).toEqual(["id", "region"]);
    expect(defaultSchema).toBe("public");
  });

  test("MySQL's tables complete bare in the connected database", () => {
    expect(completionSchemaOf(schemaOf("mysql", [table("shop", "orders", "id")], "shop")).defaultSchema).toBe("shop");
  });

  test("a default schema with no tables isn't offered as one", () => {
    expect(completionSchemaOf(schemaOf("postgres", [table("sales", "orders", "id")])).defaultSchema).toBeUndefined();
  });
});
