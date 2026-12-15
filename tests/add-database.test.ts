import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkspaceTabContext } from "../mirador/api.ts";
import host from "../host.ts";
import { SequelController } from "../sequel/controller.ts";
import type { AdapterRegistry } from "../sequel/drivers/index.ts";
import type { SavedConnection, SequelTabState } from "../sequel/model.ts";
import { memoryStorage, openWorkspaceTab } from "./fakes.ts";

function postgresPoolsOf(controller: SequelController): Map<string, unknown> {
  const registry = (controller as unknown as { registry: AdapterRegistry }).registry;
  return (registry.get("postgres") as unknown as { pools: Map<string, unknown> }).pools;
}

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
  const tabState = async (tab: WorkspaceTabContext) => (await host.workspaceTab!.state(tab)) as SequelTabState;
  const connectionCount = async (tab: WorkspaceTabContext) => (await tabState(tab)).connections.length;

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

  test("saves a relative file path as the file it points at from the workspace folder", async () => {
    const workspaceFolder = join(dir, "app");
    mkdirSync(workspaceFolder, { recursive: true });
    const tab = openWorkspaceTab({ id: "ws-add-save", name: "App", folder: workspaceFolder });

    const saved = (await tabAction(tab, { type: "add-connection", dialect: "sqlite", filePath: "../notes.sqlite" })) as SavedConnection;

    expect(saved.alreadyListed).toBe(false);
    expect(saved.connection.redactedTarget).toBe(join(dir, "notes.sqlite"));
    expect((await tabState(tab)).activeConnectionId).toBe(saved.connection.id);
  });

  test("adding a database that's already listed selects it instead of listing it twice", async () => {
    const tab = openWorkspaceTab({ id: "ws-add-again", name: "Notes", folder: dir });
    const discovered = (await tabState(tab)).connections.find((connection) => connection.name === "notes.sqlite")!;
    const before = await connectionCount(tab);

    const saved = (await tabAction(tab, { type: "add-connection", dialect: "sqlite", filePath: "notes.sqlite", name: "Notes again" })) as SavedConnection;

    expect(saved.alreadyListed).toBe(true);
    expect(saved.connection.id).toBe(discovered.id);
    expect(await connectionCount(tab)).toBe(before);
    expect((await tabState(tab)).activeConnectionId).toBe(discovered.id);
  });

  test("asking for Read-only on a database that's already listed locks the listed one", async () => {
    const tab = openWorkspaceTab({ id: "ws-add-lock", name: "Notes", folder: dir });

    const saved = (await tabAction(tab, { type: "add-connection", dialect: "sqlite", filePath: "notes.sqlite", readOnly: true })) as SavedConnection;
    const unlockedAgain = (await tabAction(tab, { type: "add-connection", dialect: "sqlite", filePath: "notes.sqlite" })) as SavedConnection;

    expect(saved.alreadyListed).toBe(true);
    expect(saved.connection.readOnly).toBe(true);
    expect(unlockedAgain.connection.readOnly).toBe(true);
    expect((await tabState(tab)).connections.find((connection) => connection.id === saved.connection.id)?.readOnly).toBe(true);
  });

  test("names a database added by URL after the database or host in the URL", async () => {
    const tab = openWorkspaceTab({ id: "ws-add-names", name: "Names", folder: dir });
    const nameOf = async (url: string) => ((await tabAction(tab, { type: "add-connection", url })) as SavedConnection).connection.name;

    expect(await nameOf("postgres://app:pw@db.example.com:5432/shop")).toBe("PostgreSQL (shop)");
    expect(await nameOf("libsql://mydb-org.turso.io")).toBe("LibSQL / Turso (mydb-org.turso.io)");
    expect(await nameOf("mysql://root@127.0.0.1:3307")).toBe("MySQL (127.0.0.1)");
  });

  test("a server URL that's already listed is chosen, but one with another password is saved anew", async () => {
    const workspaceFolder = join(dir, "env-app");
    mkdirSync(workspaceFolder, { recursive: true });
    writeFileSync(join(workspaceFolder, ".env"), "DATABASE_URL=postgres://app:old@127.0.0.1:1/shop\n");
    const tab = openWorkspaceTab({ id: "ws-add-env", name: "Env", folder: workspaceFolder });

    const sameUrl = (await tabAction(tab, { type: "add-connection", url: "postgres://app:old@127.0.0.1:1/shop" })) as SavedConnection;
    const newPassword = (await tabAction(tab, { type: "add-connection", url: "postgres://app:new@127.0.0.1:1/shop" })) as SavedConnection;

    expect(sameUrl.alreadyListed).toBe(true);
    expect(newPassword.alreadyListed).toBe(false);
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
    const postgresPools = postgresPoolsOf(controller);

    await controller.testUnsavedConnection(dir, { dialect: "postgres", host: "127.0.0.1", port: 1 }).catch(() => {});

    expect(postgresPools.size).toBe(0);
  });

  test("removing a saved server closes the connection pool it kept open", async () => {
    const controller = new SequelController();
    const postgresPools = postgresPoolsOf(controller);
    const storage = memoryStorage();
    const { connection } = controller.addManualConnection("ws-remove", dir, storage, { dialect: "postgres", host: "127.0.0.1", port: 1 });
    await controller.testConnection("ws-remove", dir, storage, connection.id).catch(() => {});
    expect(postgresPools.size).toBe(1);

    await controller.removeManualConnection("ws-remove", storage, connection.id);

    expect(postgresPools.size).toBe(0);
  });
});
