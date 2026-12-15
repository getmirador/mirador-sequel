import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkspaceTabContext } from "../mirador/api.ts";
import host from "../host.ts";
import { SequelController } from "../sequel/controller.ts";
import type { AdapterRegistry } from "../sequel/drivers/index.ts";
import type { ExplainPlan, SequelTabState } from "../sequel/model.ts";
import { fakeConversation, memoryStorage, openWorkspaceTab } from "./fakes.ts";

describe("what the Sequel tab shows for each connection", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sequel-tab-results-"));
    for (const name of ["alpha", "beta"]) {
      const db = new Database(join(dir, `${name}.sqlite`));
      db.exec(`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes (body) VALUES ('${name} note');`);
      db.close();
    }
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const tabState = async (tab: WorkspaceTabContext) => (await host.workspaceTab!.state(tab)) as SequelTabState;
  const tabAction = (tab: WorkspaceTabContext, action: Record<string, unknown>) => host.workspaceTab!.action!(action, tab);
  const connectionIdOf = async (tab: WorkspaceTabContext, name: string) =>
    (await tabState(tab)).connections.find((connection) => connection.name === name)!.id;

  test("each connection keeps its own last result and plan", async () => {
    const tab = openWorkspaceTab({ id: "ws-results", name: "Notes", folder: dir });
    const alpha = await connectionIdOf(tab, "alpha.sqlite");
    const beta = await connectionIdOf(tab, "beta.sqlite");

    await tabAction(tab, { type: "select-connection", connectionId: alpha });
    await tabAction(tab, { type: "run-query", connectionId: alpha, sql: "SELECT body FROM notes" });
    await tabAction(tab, { type: "explain-query", connectionId: alpha, sql: "SELECT body FROM notes" });
    await tabAction(tab, { type: "select-connection", connectionId: beta });
    expect((await tabState(tab)).lastQuery).toBeNull();
    expect((await tabState(tab)).lastExplain).toBeNull();

    await tabAction(tab, { type: "run-query", connectionId: beta, sql: "SELECT body AS beta_body FROM notes" });
    await tabAction(tab, { type: "select-connection", connectionId: alpha });
    const shown = await tabState(tab);
    expect(shown.lastQuery?.sql).toBe("SELECT body FROM notes");
    expect(shown.lastQuery?.result.rows).toEqual([{ body: "alpha note" }]);
    expect(shown.lastExplain?.sql).toBe("SELECT body FROM notes");
  });

  test("an agent's queries leave the tab's result and connection alone", async () => {
    const workspace = { id: "ws-agent", name: "Notes", folder: dir };
    const tab = openWorkspaceTab(workspace);
    const { ctx } = fakeConversation(memoryStorage(), workspace, "conv-agent");
    const alpha = await connectionIdOf(tab, "alpha.sqlite");
    await tabAction(tab, { type: "select-connection", connectionId: alpha });
    await tabAction(tab, { type: "run-query", connectionId: alpha, sql: "SELECT id FROM notes" });

    await host.tools.db_query!.run({ sql: "SELECT body FROM notes", connection: "beta.sqlite" }, ctx);
    await host.tools.db_query!.run({ sql: "SELECT body FROM notes WHERE id = 1", connection: "alpha.sqlite" }, ctx);

    const shown = await tabState(tab);
    expect(shown.activeConnectionId).toBe(alpha);
    expect(shown.lastQuery?.sql).toBe("SELECT id FROM notes");
    expect(shown.loading).toBe(false);
    expect(shown.history.map(({ sql, fromChat }) => [sql, fromChat ?? false])).toEqual([
      ["SELECT body FROM notes WHERE id = 1", true],
      ["SELECT body FROM notes", true],
      ["SELECT id FROM notes", false],
    ]);
  });

  test("the tab shows a run going until the last of overlapping runs on its connection ends", async () => {
    const controller = new SequelController();
    const sqlite = (controller as unknown as { registry: AdapterRegistry }).registry.get("sqlite");
    const runForReal = sqlite.runReadOnlyQuery.bind(sqlite);
    const held: Array<() => void> = [];
    sqlite.runReadOnlyQuery = async (conn, sql, options) => {
      await new Promise<void>((release) => held.push(release));
      return runForReal(conn, sql, options);
    };
    const storage = memoryStorage();
    const alpha = controller.listConnections("ws-overlap", dir, storage).find((connection) => connection.name === "alpha.sqlite")!.id;
    controller.setActiveConnection(storage, alpha);
    const shownAsRunning = () => controller.tabState("ws-overlap", "Notes", dir, storage).loading;
    const runInTab = (sql: string) => controller.runQuery("ws-overlap", dir, storage, { connectionId: alpha, sql, inTab: true });

    const first = runInTab("SELECT 1");
    const second = runInTab("SELECT 2");
    expect(held).toHaveLength(2);
    held[1]!();
    await second;
    expect(shownAsRunning()).toBe(true);

    held[0]!();
    await first;
    expect(shownAsRunning()).toBe(false);
  });

  test("the editor's draft is kept per connection", async () => {
    const tab = openWorkspaceTab({ id: "ws-drafts", name: "Notes", folder: dir });
    const alpha = await connectionIdOf(tab, "alpha.sqlite");
    const beta = await connectionIdOf(tab, "beta.sqlite");
    let refreshes = 0;
    const counted = { ...tab, changed: () => void refreshes++ };

    await tabAction(counted, { type: "save-draft", connectionId: alpha, sql: "SELECT 42" });
    await tabAction(counted, { type: "save-draft", connectionId: beta, sql: "SELECT body FROM notes WHERE id = 1" });

    expect((await tabState(tab)).drafts).toEqual({ [alpha]: "SELECT 42", [beta]: "SELECT body FROM notes WHERE id = 1" });
    expect(refreshes).toBe(0);
    expect(tab.storage.get("sequel:workspace-state:v1")).toBeUndefined();
  });

  test("the tab's plan names an aliased table by its real name", async () => {
    const tab = openWorkspaceTab({ id: "ws-plan", name: "Notes", folder: dir });
    const alpha = await connectionIdOf(tab, "alpha.sqlite");
    const { plan } = (await tabAction(tab, {
      type: "explain-query",
      connectionId: alpha,
      sql: "SELECT n.body FROM notes AS n ORDER BY n.body",
    })) as { plan: ExplainPlan };

    expect(plan.root.map(({ operation, relation, alias }) => [operation, relation, alias])).toEqual([
      ["SCAN", "notes", "n"],
      ["USE TEMP B-TREE FOR ORDER BY", undefined, undefined],
    ]);
    expect(plan.warnings).toEqual(["Full table scan on notes"]);
  });
});
