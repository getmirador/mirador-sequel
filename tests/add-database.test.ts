import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkspaceTabContext } from "../mirador/api.ts";
import host from "../host.ts";
import { SequelController, type AddConnectionInput } from "../sequel/controller.ts";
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
    const { connection } = await controller.addManualConnection("ws-remove", dir, storage, { dialect: "postgres", host: "127.0.0.1", port: 1 });
    await controller.testConnection("ws-remove", dir, storage, connection.id).catch(() => {});
    expect(postgresPools.size).toBe(1);

    await controller.removeManualConnection("ws-remove", storage, connection.id);

    expect(postgresPools.size).toBe(0);
  });

  /** Saves `first`, opens it once so it has a pool and an error, then saves `corrected`; returns what the second save did. */
  async function saveThenCorrect(workspaceId: string, first: AddConnectionInput, corrected: AddConnectionInput) {
    const controller = new SequelController();
    const postgresPools = postgresPoolsOf(controller);
    const storage = memoryStorage();
    const saved = await controller.addManualConnection(workspaceId, dir, storage, first);
    await controller.testConnection(workspaceId, dir, storage, saved.connection.id).catch(() => {});
    expect(postgresPools.size).toBe(1);
    expect(controller.listConnections(workspaceId, dir, storage).find((c) => c.id === saved.connection.id)?.lastError).toContain("127.0.0.1:1");

    const again = await controller.addManualConnection(workspaceId, dir, storage, corrected);
    const manual = controller.listConnections(workspaceId, dir, storage).filter((c) => c.source === "manual");
    return { saved, again, manual, postgresPools, signIn: () => controller.resolveConnection(workspaceId, dir, storage, again.connection.id) };
  }

  test("correcting a saved server's password updates that entry and closes what the old password opened", async () => {
    const server = { dialect: "postgres", host: "127.0.0.1", port: 1, database: "shop", username: "app" } as const;
    const { saved, again, manual, postgresPools, signIn } = await saveThenCorrect("ws-resign-host", { ...server, password: "wrong" }, { ...server, password: "right" });

    expect(again).toMatchObject({ alreadyListed: true, signInUpdated: true, connection: { id: saved.connection.id, lastError: null } });
    expect(manual).toHaveLength(1);
    expect(postgresPools.size).toBe(0);
    expect(signIn().password).toBe("right");
  });

  test("adding the missing password to a saved server URL updates that entry and closes what the URL without it opened", async () => {
    const { saved, again, manual, postgresPools, signIn } = await saveThenCorrect(
      "ws-resign-url",
      { url: "postgres://app@127.0.0.1:1/shop" },
      { url: "postgres://app:right@127.0.0.1:1/shop" },
    );

    expect(again).toMatchObject({ alreadyListed: true, signInUpdated: true, connection: { id: saved.connection.id, lastError: null } });
    expect(manual).toHaveLength(1);
    expect(postgresPools.size).toBe(0);
    expect(signIn().url).toBe("postgres://app:right@127.0.0.1:1/shop");
  });

  test("saving a server again with TLS required updates that entry's TLS mode and closes what it opened without TLS", async () => {
    const server = { dialect: "postgres", host: "127.0.0.1", port: 1, database: "shop", username: "app", password: "right" } as const;
    const { saved, again, manual, postgresPools, signIn } = await saveThenCorrect("ws-resign-tls", server, { ...server, tls: "require" });

    expect(again).toMatchObject({ alreadyListed: true, signInUpdated: true, connection: { id: saved.connection.id } });
    expect(manual).toHaveLength(1);
    expect(postgresPools.size).toBe(0);
    expect(signIn().tls).toBe("require");
  });

  test("a new password saved with TLS left at the default keeps the server's TLS mode", async () => {
    const server = { dialect: "postgres", host: "127.0.0.1", port: 1, database: "shop", username: "app" } as const;
    const { saved, again, manual, signIn } = await saveThenCorrect("ws-resign-keeps-tls", { ...server, password: "old", tls: "require" }, { ...server, password: "new" });

    expect(again).toMatchObject({ alreadyListed: true, signInUpdated: true, connection: { id: saved.connection.id } });
    expect(manual).toHaveLength(1);
    expect(signIn()).toMatchObject({ password: "new", tls: "require" });
  });

  test("saving a server again with TLS left at the default selects it as it is", async () => {
    const server = { dialect: "postgres", host: "127.0.0.1", port: 1, database: "shop", username: "app", password: "right" } as const;
    const { saved, again, signIn } = await saveThenCorrect("ws-reselect-keeps-tls", { ...server, tls: "require" }, server);

    expect(again).toMatchObject({ alreadyListed: true, signInUpdated: false, connection: { id: saved.connection.id } });
    expect(signIn().tls).toBe("require");
  });

  test("another user on a saved server is saved as an entry of its own", async () => {
    const server = { dialect: "postgres", host: "127.0.0.1", port: 1, database: "shop" } as const;
    const { again, manual } = await saveThenCorrect("ws-resign-user", { ...server, username: "app" }, { ...server, username: "admin" });

    expect(again).toMatchObject({ alreadyListed: false, signInUpdated: false });
    expect(manual).toHaveLength(2);
  });
});
