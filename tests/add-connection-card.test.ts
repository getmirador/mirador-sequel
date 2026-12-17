import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginItem, PluginWorkspace, WorkspaceTabContext } from "../mirador/api.ts";
import host from "../host.ts";
import type { ConnectionSecret, SavedConnection, SequelCanvasItemData, SequelTabState } from "../sequel/model.ts";
import { fakeConversation, memoryStorage, openWorkspaceTab } from "./fakes.ts";

const STAGING = { dialect: "postgres", host: "127.0.0.1", port: 1, database: "shop", username: "app" };

describe("an agent's Add database card", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sequel-add-card-"));
    const db = new Database(join(dir, "notes.sqlite"));
    db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)");
    db.close();
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const openConversation = (id: string) => {
    const workspace: PluginWorkspace = { id, name: "Notes", folder: dir };
    const tab = openWorkspaceTab(workspace);
    return { tab, ...fakeConversation(memoryStorage(), workspace, `conversation-${id}`) };
  };

  const addConnection = (ctx: ReturnType<typeof fakeConversation>["ctx"], input: Record<string, unknown>) =>
    Promise.resolve(host.tools.db_add_connection!.run(input, ctx));

  const cardAction = (item: PluginItem<SequelCanvasItemData>, ctx: ReturnType<typeof fakeConversation>["ctx"], action: Record<string, unknown>) =>
    Promise.resolve(host.action!(item, action, ctx));

  const tabState = async (tab: WorkspaceTabContext) => (await host.workspaceTab!.state(tab)) as SequelTabState;

  const savedSecrets = (tab: WorkspaceTabContext) =>
    (tab.storage.get("sequel:workspace-secrets:v1") as { manualConnections: ConnectionSecret[] }).manualConnections;

  test("holds what the agent passed and tells it the user types the password", async () => {
    const { ctx, published } = openConversation("ws-card-draft");

    const text = await addConnection(ctx, { ...STAGING, name: "Staging", tls: "require", readOnly: true, reason: "Staging from the IDE's data source." });

    expect(published).toHaveLength(1);
    expect(published[0]!.title).toBe("Add database · Staging");
    expect(published[0]!.data).toMatchObject({
      kind: "connection",
      draft: { ...STAGING, name: "Staging", tls: "require", readOnly: true },
      reason: "Staging from the IDE's data source.",
    });
    expect(text).toContain("types the password on it");
  });

  test("refuses a password or token, in the input or in a URL, publishing nothing", async () => {
    const { ctx, published } = openConversation("ws-card-secret");

    await expect(addConnection(ctx, { ...STAGING, password: "hunter22" })).rejects.toThrow("Leave the password or token out");
    await expect(addConnection(ctx, { dialect: "libsql", url: "libsql://db.turso.io", authToken: "tok-123" })).rejects.toThrow("Leave the password or token out");
    await expect(addConnection(ctx, { url: "postgres://app:hunter22@db.example/shop" })).rejects.toThrow("pass host, port, database and username instead");
    for (const url of [
      "clickhouse://db.example/shop?password=hunter22",
      "libsql://db.turso.io?authtoken=hunter22",
      "postgres://db.example/shop?Password=hunter22",
      "postgres://db.example/shop?sslpassword=hunter22",
      "postgres://:hunter22@db.example:badport/shop",
    ]) {
      await expect(addConnection(ctx, { url })).rejects.toThrow("pass host, port, database and username instead");
    }
    await expect(addConnection(ctx, { dialect: "mssql", url: "Server=db.example;User Id=sa;Password=hunter22;" })).rejects.toThrow(
      "pass host, port, database and username instead",
    );

    expect(published).toHaveLength(0);
    expect(await addConnection(ctx, { url: "postgres://app@db.example:5432/shop?sslmode=require" })).toContain("checks it and clicks Save");
  });

  test("refuses what Save would refuse, so the agent hears it rather than the user", async () => {
    const { ctx, published } = openConversation("ws-card-invalid");

    await expect(addConnection(ctx, { dialect: "postgres", database: "shop" })).rejects.toThrow("Provide a connection URL or host");
    await expect(addConnection(ctx, { ...STAGING, port: 70000 })).rejects.toThrow("The port must be a whole number");
    await expect(addConnection(ctx, { host: "db.example" })).rejects.toThrow("Choose a database dialect");
    await expect(addConnection(ctx, { url: "postgres://app@db.example/shop", host: "db.example" })).rejects.toThrow("Pass either url or host, not both");
    await expect(addConnection(ctx, { dialect: "libsql", host: "my-db.turso.io" })).rejects.toThrow("Pass url for LibSQL / Turso");

    expect(published).toHaveLength(0);
    expect(await addConnection(ctx, { url: "libsql://my-db.turso.io" })).toContain("types the auth token on it");
  });

  test("keeps a TLS mode only for the databases whose drivers take one", async () => {
    const { ctx, published } = openConversation("ws-card-tls");

    await addConnection(ctx, { dialect: "clickhouse", host: "db.example", tls: "require" });

    expect(published[0]!.data.kind === "connection" && published[0]!.data.draft.tls).toBeFalsy();
  });

  test("Save on the card saves the database in the workspace, marks the card saved and tells the agent its id once its turn ends", async () => {
    const { tab, ctx, published, prompts } = openConversation("ws-card-save");
    await addConnection(ctx, { ...STAGING, name: "Staging", tls: "require" });
    const promptedAfterTurn: boolean[] = [];
    ctx.prompt = async (text, options) => {
      prompts.push(text);
      promptedAfterTurn.push(options?.afterTurn === true);
    };

    const saved = (await cardAction(published[0]!, ctx, { type: "add-connection", ...STAGING, name: "Staging", password: "hunter22", tls: "require" })) as SavedConnection;

    expect((await tabState(tab)).connections.map((connection) => connection.id)).toContain(saved.connection.id);
    expect(savedSecrets(tab).find((secret) => secret.id === saved.connection.id)).toMatchObject({ password: "hunter22", tls: "require" });
    expect(published[0]!.data).toMatchObject({ kind: "connection", saved: { id: saved.connection.id, name: "Staging" } });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(`connection="${saved.connection.id}"`);
    expect(promptedAfterTurn).toEqual([true]);
    expect(JSON.stringify(published)).not.toContain("hunter22");
    expect(prompts[0]).not.toContain("hunter22");

    const listed = await host.tools.db_connections!.run({}, ctx);
    expect(listed).toContain(saved.connection.id);

    await expect(cardAction(published[0]!, ctx, { type: "add-connection", ...STAGING, password: "hunter22" })).rejects.toThrow("Staging is saved already.");
    expect(prompts).toHaveLength(1);
  });

  test("Test on the card tests the database without saving it", async () => {
    const { tab, ctx, published } = openConversation("ws-card-test");
    await addConnection(ctx, { dialect: "sqlite", filePath: "notes.sqlite" });
    const before = (await tabState(tab)).connections.length;

    const result = (await cardAction(published[0]!, ctx, { type: "test-new-connection", dialect: "sqlite", filePath: "notes.sqlite" })) as { version?: string };

    expect(result.version).toStartWith("SQLite");
    expect((await tabState(tab)).connections).toHaveLength(before);
  });

  test("Test and Save act only on an Add database card", async () => {
    const { ctx, published } = openConversation("ws-card-other");
    await host.tools.db_query!.run({ connection: "notes.sqlite", sql: "SELECT 1 AS one" }, ctx);

    await expect(cardAction(published[0]!, ctx, { type: "add-connection", dialect: "sqlite", filePath: "notes.sqlite" })).rejects.toThrow("Not an Add database card.");
    await expect(cardAction(published[0]!, ctx, { type: "test-new-connection", dialect: "sqlite", filePath: "notes.sqlite" })).rejects.toThrow("Not an Add database card.");
  });

  test("with no database in the workspace, db_connections points the agent at db_add_connection", async () => {
    const workspace: PluginWorkspace = { id: "ws-card-empty", name: "Empty", folder: mkdtempSync(join(tmpdir(), "sequel-add-card-empty-")) };
    openWorkspaceTab(workspace);
    const { ctx } = fakeConversation(memoryStorage(), workspace, "conversation-empty");

    expect(await host.tools.db_connections!.run({}, ctx)).toContain("Call db_add_connection");
    rmSync(workspace.folder, { recursive: true, force: true });
  });
});
