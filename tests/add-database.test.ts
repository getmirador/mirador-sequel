import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkspaceTabContext } from "../mirador/api.ts";
import host from "../host.ts";
import { SequelController } from "../sequel/controller.ts";
import type { AdapterRegistry } from "../sequel/drivers/index.ts";
import type { ConnectionPublic, SequelTabState } from "../sequel/model.ts";
import { openWorkspaceTab } from "./fakes.ts";

describe("adding a database in the Sequel tab", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sequel-add-database-"));
    const db = new Database(join(dir, "notes.sqlite"));
    db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)");
    db.close();
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const tabAction = (tab: WorkspaceTabContext, action: Record<string, unknown>) => Promise.resolve(host.workspaceTab!.action!(action, tab));
  const connectionCount = async (tab: WorkspaceTabContext) => ((await host.workspaceTab!.state(tab)) as SequelTabState).connections.length;

  test("tests a database without saving it, finding a relative file in the workspace folder", async () => {
    const tab = openWorkspaceTab({ id: "ws-add-test", name: "Notes", folder: dir });
    const before = await connectionCount(tab);

    const result = (await tabAction(tab, { type: "test-new-connection", dialect: "sqlite", filePath: "notes.sqlite" })) as { version?: string };

    expect(result.version).toStartWith("SQLite");
    expect(await connectionCount(tab)).toBe(before);
  });

  test("a test of a missing file fails without creating it", async () => {
    const tab = openWorkspaceTab({ id: "ws-add-missing", name: "Notes", folder: dir });

    await expect(tabAction(tab, { type: "test-new-connection", dialect: "sqlite", filePath: "typo.sqlite" })).rejects.toThrow();
    expect(existsSync(join(dir, "typo.sqlite"))).toBe(false);
  });

  test("saves a relative file path as the file in the workspace folder", async () => {
    const tab = openWorkspaceTab({ id: "ws-add-save", name: "Notes", folder: dir });

    const saved = (await tabAction(tab, { type: "add-connection", dialect: "sqlite", filePath: "notes.sqlite" })) as ConnectionPublic;

    expect(saved.redactedTarget).toBe(join(dir, "notes.sqlite"));
  });

  test("a failed test of a server says where it points, without the typed password", async () => {
    const tab = openWorkspaceTab({ id: "ws-add-server", name: "Notes", folder: dir });
    const before = await connectionCount(tab);

    const failure = await tabAction(tab, {
      type: "test-new-connection",
      dialect: "postgres",
      host: "127.0.0.1",
      port: "1",
      username: "app",
      password: "hunter2",
    }).catch((err: Error) => err.message);

    expect(failure).toContain("Couldn't connect to");
    expect(failure).toContain("127.0.0.1:1");
    expect(failure).not.toContain("hunter2");
    expect(await connectionCount(tab)).toBe(before);
  });

  test("a mistyped port fails the test instead of trying the default port", async () => {
    const tab = openWorkspaceTab({ id: "ws-add-port", name: "Notes", folder: dir });

    await expect(
      tabAction(tab, { type: "test-new-connection", dialect: "postgres", host: "127.0.0.1", port: "54x" }),
    ).rejects.toThrow("The port must be a whole number from 1 to 65535.");
  });

  test("testing an unsaved server leaves no connection pool open", async () => {
    const controller = new SequelController();
    const registry = (controller as unknown as { registry: AdapterRegistry }).registry;
    const postgresPools = (registry.get("postgres") as unknown as { pools: Map<string, unknown> }).pools;

    await controller.testUnsavedConnection(dir, { dialect: "postgres", host: "127.0.0.1", port: 1 }).catch(() => {});

    expect(postgresPools.size).toBe(0);
  });
});
