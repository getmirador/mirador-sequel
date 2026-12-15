import { describe, expect, test } from "bun:test";
import { keysOfTablesNamed } from "../view/table-keys.ts";

describe("the tables an agent's focus names mean", () => {
  const tables = [
    { schema: "public", name: "orders" },
    { schema: "sales", name: "orders" },
    { schema: "public", name: "users" },
    { schema: "main", name: "notes" },
  ];

  test("a bare name means that table in every schema that has it", () => {
    expect(keysOfTablesNamed(tables, ["orders"])).toEqual(["public.orders", "sales.orders"]);
  });

  test("a name with its schema means just that table", () => {
    expect(keysOfTablesNamed(tables, ["sales.orders"])).toEqual(["sales.orders"]);
  });

  test("names match whatever their case, and SQLite's main tables go by their bare names", () => {
    expect(keysOfTablesNamed(tables, ["USERS", "Notes"])).toEqual(["public.users", "notes"]);
    expect(keysOfTablesNamed(tables, ["main.notes"])).toEqual(["notes"]);
  });

  test("a name of no table drops out", () => {
    expect(keysOfTablesNamed(tables, ["missing", "public.notes"])).toEqual([]);
  });
});
