import { describe, expect, test } from "bun:test";
import { type StoredCode, whyRollbackKeepsWrites } from "../sequel/drivers/mysql-rollback.ts";

const lines = { name: "lines", db: "journal" };
const view = (name: string, definition: string, db = "shop"): StoredCode => ({ kind: "view", name, db, runsFor: name, definition, reachesUnseen: false });
const trigger = (name: string, table: string, definition: string, db = "shop"): StoredCode => ({ kind: "trigger", name, db, runsFor: table, definition, reachesUnseen: false });
const why = (sql: string, ...code: StoredCode[]) => whyRollbackKeepsWrites(sql, "shop", { tablesWithoutTransactions: [lines], code });

describe("what a rollback on MySQL doesn't take back", () => {
  test("a table without transactions counts in its own database only, unless the SQL names that database", () => {
    expect(why("DELETE FROM `lines`")).toBeUndefined();
    expect(why("DELETE FROM Journal.`Lines`")).toBe(`The storage engine of "lines" has no transactions, so a write there can't be rolled back.`);
    expect(whyRollbackKeepsWrites("DELETE FROM `lines`", "journal", { tablesWithoutTransactions: [lines], code: [] })).toContain("no transactions");
  });

  test("a trigger's text names the tables of its own database", () => {
    expect(why("INSERT INTO journal.entries VALUES (1)", trigger("added", "entries", "INSERT INTO `lines` VALUES (NEW.id)", "journal"))).toContain(
      '"lines", which the trigger "added" uses,',
    );
    expect(why("INSERT INTO entries VALUES (1)", trigger("added", "entries", "INSERT INTO `lines` VALUES (NEW.id)"))).toBeUndefined();
  });

  test("only what the SQL reaches counts, however the stored code goes round", () => {
    const round = [trigger("a_changed", "a", "UPDATE b SET x = 1"), trigger("b_changed", "b", "UPDATE a SET x = 1")];
    expect(why("UPDATE a SET x = 2", ...round, view("journal_lines", "select * from `journal`.`lines`"))).toBeUndefined();
    expect(why("UPDATE a SET x = 2", ...round, trigger("b_noted", "b", "INSERT INTO journal.`lines` VALUES (1)"))).toContain('the trigger "b_noted"');
  });

  test("a definition the account may not read counts only when the SQL reaches it", () => {
    expect(why("INSERT INTO hidden VALUES (1)", view("hidden", ""))).toContain('may not read the definition of the view "hidden"');
    expect(why("INSERT INTO plain VALUES (1)", view("hidden", ""))).toBeUndefined();
  });

  test("code that runs as another account may write where this one sees no table", () => {
    const asAnother = { ...trigger("noted", "stock", "INSERT INTO unseen.notes VALUES (1)"), reachesUnseen: true };
    expect(why("UPDATE stock SET id = 1", asAnother)).toContain('The trigger "noted" runs as another account');
    expect(why("UPDATE stock SET id = 1", { ...asAnother, definition: "INSERT INTO journal.`lines` VALUES (1)" })).toContain('"lines", which the trigger "noted" uses,');
  });

  test("a file or a sequence that stored code writes stays written", () => {
    expect(why("SELECT exported(1)", { ...view("exported", "SELECT 1 INTO OUTFILE '/tmp/out'"), kind: "function" })).toBe('The function "exported" uses OUTFILE, which a rollback doesn\'t take back.');
  });

  test("a name with quotes in it is found however the SQL writes them", () => {
    for (const [name, written] of [['a"b', '"a""b"'], ['a""b', '`a""b`'], ["a`b", "`a``b`"]] as const) {
      expect([name, whyRollbackKeepsWrites(`DELETE FROM ${written}`, "shop", { tablesWithoutTransactions: [{ name, db: "shop" }], code: [] })]).toEqual([name, expect.stringContaining("no transactions")]);
    }
  });
});
