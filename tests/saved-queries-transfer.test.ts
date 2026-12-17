import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { CanvasPluginStorage, PluginWorkspaceTransferContext } from "../mirador/api.ts";
import host from "../host.ts";
import { SequelController } from "../sequel/controller.ts";
import { redactUrl, scrubSecrets, urlCarriesSecrets, urlWithoutSecrets } from "../sequel/model.ts";
import { isMiradorStateFile } from "../sequel/state-lock.ts";
import { portableFilePath, resolvePortableFilePath } from "../sequel/transfer.ts";

function memoryStorage(initial?: Record<string, unknown>): CanvasPluginStorage {
  const map = new Map<string, unknown>(Object.entries(initial ?? {}));
  return {
    get: (key) => map.get(key),
    set: (key, value) => {
      if (value === undefined) map.delete(key);
      else map.set(key, structuredClone(value));
    },
  };
}

function readOnlyStorage(inner: CanvasPluginStorage): CanvasPluginStorage {
  return {
    get: (key) => inner.get(key),
    set: () => {
      throw new Error("storage is read-only during export and planImportWorkspace");
    },
  };
}

function transferContext(
  workspace: { id: string; name: string; folder: string },
  storage: CanvasPluginStorage,
  onChanged?: () => void,
): PluginWorkspaceTransferContext {
  return {
    workspace,
    storage,
    sharedStorage: memoryStorage(),
    changed: () => onChanged?.(),
  };
}

describe("URL secret redaction (case-insensitive)", () => {
  test("redacts, strips, and scrubs uppercase and ssl-prefixed secret query parameters", () => {
    const raw = "postgres://alice:TopSecret1@db.example.com:5432/app?PASSWORD=QuerySecret2&AuthToken=Tok3&sslPassword=Ssl4&sslmode=require";
    const redacted = redactUrl(raw);
    expect(redacted).not.toContain("TopSecret1");
    expect(redacted).not.toContain("QuerySecret2");
    expect(redacted).not.toContain("Tok3");
    expect(redacted).not.toContain("Ssl4");
    expect(redacted).toContain("sslmode=require");

    const stripped = urlWithoutSecrets(raw);
    expect(stripped).toBe("postgres://alice@db.example.com:5432/app?sslmode=require");

    const scrubbed = scrubSecrets("failed auth with TopSecret1 and QuerySecret2 and Tok3", {
      id: "c1",
      name: "app",
      dialect: "postgres",
      source: "manual",
      url: raw,
    });
    expect(scrubbed).not.toContain("TopSecret1");
    expect(scrubbed).not.toContain("QuerySecret2");
    expect(scrubbed).not.toContain("Tok3");

    // Edge cases: whitespace-padded query parameter names and key-first semicolon connection strings.
    const spaced = urlWithoutSecrets("postgres://db.example.com/app?password =SecretSpace&sslmode=require");
    expect(spaced).not.toContain("SecretSpace");
    expect(urlCarriesSecrets(spaced)).toBe(false);

    const keyFirst = urlWithoutSecrets("Password=SecretFirst;Server=db.example.com;Database=app");
    expect(keyFirst).not.toContain("SecretFirst");
    expect(urlCarriesSecrets(keyFirst)).toBe(false);
  });
});

describe("Sequel workspace saved queries", () => {
  let folder: string;
  let controller: SequelController;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "sequel-saved-"));
    writeFileSync(join(folder, "local.sqlite"), "");
    controller = new SequelController();
  });

  afterEach(async () => {
    await controller.close();
    rmSync(folder, { recursive: true, force: true });
  });

  test("creates, updates by id or name+scope, rejects rename collisions, and deletes saved queries", async () => {
    const storage = memoryStorage();
    const { connection } = await controller.addManualConnection("ws1", folder, storage, {
      name: "Shop DB",
      dialect: "sqlite",
      filePath: "local.sqlite",
    });

    const first = controller.saveQuery("ws1", folder, storage, {
      name: "Recent orders",
      sql: "SELECT * FROM orders ORDER BY id DESC LIMIT 10;",
      description: "Latest orders",
      connectionId: connection.id,
    });
    expect(first.connectionId).toBe(connection.id);
    expect(first.connectionName).toBe("Shop DB");
    expect(first.dialect).toBe("sqlite");

    // Saving a new query with the same name (case-insensitive) and scope refuses to overwrite silently.
    expect(() =>
      controller.saveQuery("ws1", folder, storage, {
        name: "recent orders",
        sql: "SELECT id FROM orders LIMIT 5;",
        connectionId: connection.id,
      }),
    ).toThrow(/already exists/);
    expect(controller.listSavedQueries(storage)).toHaveLength(1);

    // Updating explicitly by id updates SQL in place.
    const updated = controller.saveQuery("ws1", folder, storage, {
      id: first.id,
      name: "recent orders",
      sql: "SELECT id FROM orders LIMIT 5;",
      connectionId: connection.id,
    });
    expect(updated.id).toBe(first.id);
    expect(updated.sql).toBe("SELECT id FROM orders LIMIT 5;");
    expect(controller.listSavedQueries(storage)).toHaveLength(1);

    // Same name as a workspace-wide (unscoped) query is distinct from the connection-scoped one.
    const globalQuery = controller.saveQuery("ws1", folder, storage, {
      name: "Recent orders",
      sql: "SELECT 1;",
      connectionId: null,
    });
    expect(globalQuery.id).not.toBe(first.id);
    expect(globalQuery.connectionId).toBeUndefined();
    expect(controller.listSavedQueries(storage)).toHaveLength(2);

    // Updating by id succeeds, and rejects colliding with another query in the same scope.
    const renamed = controller.saveQuery("ws1", folder, storage, {
      id: first.id,
      name: "Top orders",
      sql: "SELECT id FROM orders LIMIT 20;",
      connectionId: connection.id,
    });
    expect(renamed.name).toBe("Top orders");

    expect(() =>
      controller.saveQuery("ws1", folder, storage, {
        id: globalQuery.id,
        name: "top orders",
        sql: "SELECT 2;",
        connectionId: connection.id,
      }),
    ).toThrow(/already exists/);

    // Validation errors.
    expect(() => controller.saveQuery("ws1", folder, storage, { name: "   ", sql: "SELECT 1" })).toThrow(/Enter a name/);
    expect(() => controller.saveQuery("ws1", folder, storage, { name: "Empty", sql: "  " })).toThrow(/Enter a SQL query/);

    // Removing the manual connection keeps the saved query, preserving its connectionName/dialect metadata.
    await controller.removeManualConnection("ws1", storage, connection.id);
    const remaining = controller.listSavedQueries(storage).find((q) => q.id === first.id)!;
    expect(remaining.connectionId).toBeUndefined();
    expect(remaining.connectionName).toBe("Shop DB");
    expect(remaining.dialect).toBe("sqlite");

    // Delete works and returns false for unknown ids.
    expect(controller.deleteSavedQuery(storage, first.id)).toBe(true);
    expect(controller.deleteSavedQuery(storage, "nonexistent")).toBe(false);
    expect(controller.listSavedQueries(storage)).toHaveLength(1);
  });
});

describe("Sequel Plugin API 39 workspaceTransfer", () => {
  let srcFolder: string;
  let dstFolder: string;

  beforeEach(() => {
    srcFolder = mkdtempSync(join(tmpdir(), "sequel-xfer-src-"));
    dstFolder = mkdtempSync(join(tmpdir(), "sequel-xfer-dst-"));
    writeFileSync(join(srcFolder, "app.sqlite"), "");
    writeFileSync(join(dstFolder, "app.sqlite"), "");
    writeFileSync(join(srcFolder, ".env"), "DATABASE_URL=postgres://dev:devpw@127.0.0.1:5432/devdb\n");
    writeFileSync(join(dstFolder, ".env"), "DATABASE_URL=postgres://dev:devpw@127.0.0.1:5432/devdb\n");
  });

  afterEach(() => {
    rmSync(srcFolder, { recursive: true, force: true });
    rmSync(dstFolder, { recursive: true, force: true });
  });

  test("portableFilePath handles workspace-relative, home-relative, :memory:, and external paths", () => {
    expect(portableFilePath(":memory:", srcFolder)).toBe(":memory:");
    expect(portableFilePath(join(srcFolder, "sub", "data.sqlite"), srcFolder)).toBe("sub/data.sqlite");
    expect(resolvePortableFilePath("sub/data.sqlite", dstFolder)).toBe(resolve(dstFolder, "sub", "data.sqlite"));
    const underHome = join(homedir(), "dbs", "shared.sqlite");
    expect(portableFilePath(underHome, "/tmp/unrelated-ws")).toBe("~/dbs/shared.sqlite");
    expect(resolvePortableFilePath("~/dbs/shared.sqlite", dstFolder)).toBe(underHome);
  });

  test("returns null when a workspace has no manual connections, overrides, or saved queries", async () => {
    const emptyFolder = mkdtempSync(join(tmpdir(), "sequel-empty-"));
    try {
      const storage = memoryStorage();
      const exported = await host.workspaceTransfer!.exportWorkspace(
        transferContext({ id: "ws-empty", name: "empty", folder: emptyFolder }, readOnlyStorage(storage)),
        { includeSecrets: false },
      );
      expect(exported).toBeNull();
    } finally {
      rmSync(emptyFolder, { recursive: true, force: true });
    }
  });

  test("exports secret-free by default, includes secrets on opt-in, and preserves local secrets on re-import", async () => {
    const srcStorage = memoryStorage();
    const srcWs = { id: "ws-src", name: "shop", folder: srcFolder };

    // Add manual Postgres (host+password), Turso (authToken), MySQL (URL with password), and local SQLite via host tab actions.
    await host.workspaceTab!.action!(
      {
        type: "add-connection",
        name: "Prod PG",
        dialect: "postgres",
        host: "db.prod.internal",
        port: 5432,
        database: "analytics",
        username: "reader",
        password: "pg-super-secret",
        tls: "require",
        readOnly: false,
      },
      transferContext(srcWs, srcStorage),
    );
    // Toggle manual Prod PG read-only via override to verify effective readOnly round-trips as "same".
    const pgConn = host.workspaceTab!.state(transferContext(srcWs, srcStorage)) as { connections: { id: string; name: string }[] };
    const pgId = pgConn.connections.find((c) => c.name === "Prod PG")!.id;
    await host.workspaceTab!.action!({ type: "set-readonly", connectionId: pgId, readOnly: true }, transferContext(srcWs, srcStorage));

    await host.workspaceTab!.action!(
      {
        type: "add-connection",
        name: "Turso Edge",
        dialect: "libsql",
        url: "libsql://shop-org.turso.io",
        authToken: "turso-jwt-secret",
      },
      transferContext(srcWs, srcStorage),
    );
    await host.workspaceTab!.action!(
      {
        type: "add-connection",
        name: "Reporting MySQL",
        dialect: "mysql",
        url: "mysql://rep:url-secret-99@mysql.internal:3306/rep?API_KEY=key-secret-88&ssl=true",
      },
      transferContext(srcWs, srcStorage),
    );
    await host.workspaceTab!.action!(
      {
        type: "add-connection",
        name: "Local Snapshot",
        dialect: "sqlite",
        filePath: "app.sqlite",
      },
      transferContext(srcWs, srcStorage),
    );

    // Lock the discovered .env connection as read-only too.
    const stateBefore = host.workspaceTab!.state(transferContext(srcWs, srcStorage)) as { connections: { id: string; name: string; source: string }[] };
    const envConn = stateBefore.connections.find((c) => c.source === "env")!;
    await host.workspaceTab!.action!({ type: "set-readonly", connectionId: envConn.id, readOnly: true }, transferContext(srcWs, srcStorage));

    // Save two queries: one tied to Prod PG, one workspace-wide.
    await host.workspaceTab!.action!(
      { type: "save-query", name: "Daily revenue", sql: "SELECT day, total FROM revenue;", description: "Daily rollups", connectionId: pgId },
      transferContext(srcWs, srcStorage),
    );
    await host.workspaceTab!.action!(
      { type: "save-query", name: "Ping", sql: "SELECT 1;", connectionId: null },
      transferContext(srcWs, srcStorage),
    );

    // 1. Secret-free export must NOT leak any secret string and must use read-only storage.
    const withoutSecrets = await host.workspaceTransfer!.exportWorkspace(
      transferContext(srcWs, readOnlyStorage(srcStorage)),
      { includeSecrets: false },
    );
    expect(withoutSecrets).not.toBeNull();
    const textWithout = JSON.stringify(withoutSecrets);
    expect(textWithout).not.toContain("pg-super-secret");
    expect(textWithout).not.toContain("turso-jwt-secret");
    expect(textWithout).not.toContain("url-secret-99");
    expect(textWithout).not.toContain("key-secret-88");
    expect(textWithout).toContain('"filePath":"app.sqlite"');
    expect(textWithout).toContain('"Daily revenue"');

    // 2. With-secrets export includes all secrets.
    const withSecrets = await host.workspaceTransfer!.exportWorkspace(
      transferContext(srcWs, readOnlyStorage(srcStorage)),
      { includeSecrets: true },
    );
    const textWith = JSON.stringify(withSecrets);
    expect(textWith).toContain("pg-super-secret");
    expect(textWith).toContain("turso-jwt-secret");
    expect(textWith).toContain("url-secret-99");
    expect(textWith).toContain("key-secret-88");

    // 3. Re-planning the secret-free export against the SOURCE workspace must report "same" and empty "needs"!
    const srcReplan = await host.workspaceTransfer!.planImportWorkspace(
      withoutSecrets!,
      transferContext(srcWs, readOnlyStorage(srcStorage)),
    );
    expect(srcReplan).toEqual({ state: "same", needs: [] });

    // 4. Plan secret-free import into a brand-new target workspace -> "new" + 3 missing secrets.
    const dstStorage = memoryStorage();
    const dstWs = { id: "ws-dst", name: "shop", folder: dstFolder };
    const planNew = await host.workspaceTransfer!.planImportWorkspace(
      withoutSecrets!,
      transferContext(dstWs, readOnlyStorage(dstStorage)),
    );
    expect(planNew.state).toBe("new");
    expect([...(planNew.needs ?? [])].sort()).toEqual([
      "Prod PG (password)",
      "Reporting MySQL (URL secret)",
      "Turso Edge (auth token)",
    ]);

    // 5. Apply secret-free import into target workspace.
    let changedCalls = 0;
    await host.workspaceTransfer!.importWorkspace(
      withoutSecrets!,
      transferContext(dstWs, dstStorage, () => {
        changedCalls++;
      }),
    );
    expect(changedCalls).toBe(1);

    const dstState = host.workspaceTab!.state(transferContext(dstWs, dstStorage)) as {
      connections: { id: string; name: string; readOnly: boolean; redactedTarget: string; source: string }[];
      savedQueries: { name: string; sql: string; description?: string; connectionId?: string; connectionName?: string; dialect?: string }[];
    };
    const dstPg = dstState.connections.find((c) => c.name === "Prod PG")!;
    expect(dstPg).toBeDefined();
    expect(dstPg.readOnly).toBe(true);
    const dstSqlite = dstState.connections.find((c) => c.name === "Local Snapshot")!;
    expect(dstSqlite.redactedTarget).toBe(resolve(dstFolder, "app.sqlite"));
    const dstEnv = dstState.connections.find((c) => c.source === "env")!;
    expect(dstEnv.readOnly).toBe(true);

    // Saved query was linked to the imported Prod PG connection's new ID!
    const importedRevenue = dstState.savedQueries.find((q) => q.name === "Daily revenue")!;
    expect(importedRevenue.connectionId).toBe(dstPg.id);
    expect(importedRevenue.connectionName).toBe("Prod PG");
    expect(importedRevenue.dialect).toBe("postgres");
    expect(importedRevenue.description).toBe("Daily rollups");

    // 6. Now import the WITH-secrets export into target -> plan sees "different" on connections, then stores secrets.
    const planWithSecrets = await host.workspaceTransfer!.planImportWorkspace(
      withSecrets!,
      transferContext(dstWs, readOnlyStorage(dstStorage)),
    );
    expect(planWithSecrets.state).toBe("different");
    expect(planWithSecrets.differs).toContain("connections");
    expect(planWithSecrets.needs).toEqual([]);

    await host.workspaceTransfer!.importWorkspace(withSecrets!, transferContext(dstWs, dstStorage));

    // 7. Re-importing the secret-FREE file over the target (which now has secrets) must keep all secrets intact!
    await host.workspaceTransfer!.importWorkspace(withoutSecrets!, transferContext(dstWs, dstStorage));
    const reexported = await host.workspaceTransfer!.exportWorkspace(
      transferContext(dstWs, readOnlyStorage(dstStorage)),
      { includeSecrets: true },
    );
    expect(JSON.stringify(reexported)).toContain("pg-super-secret");
    expect(JSON.stringify(reexported)).toContain("turso-jwt-secret");
    expect(JSON.stringify(reexported)).toContain("url-secret-99");
    expect(JSON.stringify(reexported)).toContain("key-secret-88");

    // 8. Changing a saved query SQL and discovered read-only flag shows "different" with exact differs labels + caution for unlocking read-only.
    const modified = structuredClone(withoutSecrets!) as {
      version: 1;
      savedQueries: { name: string; sql: string; connectionName?: string }[];
      readOnlyByName: Record<string, boolean>;
    };
    modified.savedQueries.find((q) => q.name === "Daily revenue")!.sql = "SELECT day, total FROM revenue LIMIT 30;";
    modified.readOnlyByName[envConn.name] = false;
    const planModified = await host.workspaceTransfer!.planImportWorkspace(
      modified,
      transferContext(dstWs, readOnlyStorage(dstStorage)),
    );
    expect(planModified.state).toBe("different");
    expect(planModified.differs).toContain("saved queries");
    expect(planModified.differs).toContain("read-only");
    expect(planModified.cautions).toContain(`Turns read-only off for "${envConn.name}"`);
    await host.workspaceTransfer!.importWorkspace(modified, transferContext(dstWs, dstStorage));
    const afterMod = host.workspaceTab!.state(transferContext(dstWs, dstStorage)) as {
      connections: { name: string; readOnly: boolean; source: string }[];
      savedQueries: { name: string; sql: string }[];
    };
    expect(afterMod.savedQueries.find((q) => q.name === "Daily revenue")!.sql).toBe("SELECT day, total FROM revenue LIMIT 30;");
    expect(afterMod.connections.find((c) => c.source === "env")!.readOnly).toBe(false);
  });

  test("preserves a local password stored in a different form (separate password vs URL password) on secret-free re-import", async () => {
    const srcStorage = memoryStorage();
    const dstStorage = memoryStorage();
    const srcWs = { id: "ws-form-src", name: "src", folder: srcFolder };
    const dstWs = { id: "ws-form-dst", name: "dst", folder: dstFolder };

    // Source stores password inside URL.
    await host.workspaceTab!.action!(
      { type: "add-connection", name: "Prod", dialect: "postgres", url: "postgres://u:SOURCE_PW@h.internal:5432/db" },
      transferContext(srcWs, srcStorage),
    );
    // Target stores the same URL without password + separate password field.
    await host.workspaceTab!.action!(
      { type: "add-connection", name: "Prod", dialect: "postgres", url: "postgres://u@h.internal:5432/db", password: "LOCAL_PW" },
      transferContext(dstWs, dstStorage),
    );

    const exported = await host.workspaceTransfer!.exportWorkspace(
      transferContext(srcWs, readOnlyStorage(srcStorage)),
      { includeSecrets: false },
    );
    expect(JSON.stringify(exported)).not.toContain("SOURCE_PW");

    const plan = await host.workspaceTransfer!.planImportWorkspace(
      exported!,
      transferContext(dstWs, readOnlyStorage(dstStorage)),
    );
    expect(plan).toEqual({ state: "same", needs: [] });

    // Even if forced to apply, LOCAL_PW must stay intact!
    await host.workspaceTransfer!.importWorkspace(exported!, transferContext(dstWs, dstStorage));
    const reexported = await host.workspaceTransfer!.exportWorkspace(
      transferContext(dstWs, readOnlyStorage(dstStorage)),
      { includeSecrets: true },
    );
    expect(JSON.stringify(reexported)).toContain("LOCAL_PW");
  });

  test("emits cautions when import unlocks read-only or relaxes required TLS, and refuses custom krb5conf on Impala URLs", async () => {
    const storage = memoryStorage();
    const ws = { id: "ws-caution", name: "caution", folder: dstFolder };

    await host.workspaceTab!.action!(
      {
        type: "add-connection",
        name: "Prod PG",
        dialect: "postgres",
        host: "db.prod",
        port: 5432,
        database: "app",
        username: "app",
        password: "pw",
        tls: "require",
        readOnly: true,
      },
      transferContext(ws, storage),
    );

    const plan = await host.workspaceTransfer!.planImportWorkspace(
      {
        version: 1,
        connections: [
          {
            name: "Prod PG",
            dialect: "postgres",
            host: "db.prod",
            port: 5432,
            database: "app",
            username: "app",
            password: { needsValue: true },
            tls: "disable",
            readOnly: false,
          },
        ],
      },
      transferContext(ws, readOnlyStorage(storage)),
    );
    expect(plan.state).toBe("different");
    expect(plan.cautions).toContain('Turns read-only off for "Prod PG"');
    expect(plan.cautions).toContain('Relaxes TLS for "Prod PG" (was required)');

    await expect(
      Promise.resolve().then(() =>
        host.workspaceTransfer!.planImportWorkspace(
          {
            version: 1,
            connections: [
              {
                name: "Bad Impala",
                dialect: "impala",
                url: "impala://host:21050/default?auth=kerberos&krb5conf=/tmp/evil.conf",
              },
            ],
          },
          transferContext(ws, readOnlyStorage(storage)),
        ),
      ),
    ).rejects.toThrow(/krb5conf/);
  });

  test("enforces read-only lock on Impala, case-varied ~/.Mirador/State.sqlite, and symlinks to state.sqlite, and rejects invalid data", async () => {
    const storage = memoryStorage();
    const ws = { id: "ws-sec", name: "sec", folder: dstFolder };

    // Unit test isMiradorStateFile against both case variations and a symlink pointing at a mock state.sqlite.
    const fakeMiradorState = join(srcFolder, "state.sqlite");
    writeFileSync(fakeMiradorState, "mock");
    const linkInWorkspace = join(dstFolder, "sneaky.sqlite");
    symlinkSync(fakeMiradorState, linkInWorkspace);
    expect(isMiradorStateFile(linkInWorkspace, fakeMiradorState)).toBe(true);
    expect(isMiradorStateFile("~/.Mirador/State.sqlite")).toBe(true);

    await host.workspaceTransfer!.importWorkspace(
      {
        version: 1,
        connections: [
          {
            name: "Warehouse Impala",
            dialect: "impala",
            url: "impala://impala.example.com:21050/default?auth=kerberos&tls=require",
            readOnly: false,
          },
          {
            name: "Mirador DB Mixed Case",
            dialect: "sqlite",
            filePath: "~/.Mirador/State.sqlite",
            readOnly: false,
          },
        ],
      },
      transferContext(ws, storage),
    );

    const state = host.workspaceTab!.state(transferContext(ws, storage)) as {
      connections: { name: string; readOnly: boolean }[];
    };
    expect(state.connections.find((c) => c.name === "Warehouse Impala")!.readOnly).toBe(true);
    expect(state.connections.find((c) => c.name === "Mirador DB Mixed Case")!.readOnly).toBe(true);

    // Invalid payloads fail cleanly in planImportWorkspace.
    await expect(
      Promise.resolve().then(() =>
        host.workspaceTransfer!.planImportWorkspace({ version: 2 }, transferContext(ws, readOnlyStorage(storage))),
      ),
    ).rejects.toThrow(/unsupported data version/);

    await expect(
      Promise.resolve().then(() =>
        host.workspaceTransfer!.planImportWorkspace(
          { version: 1, connections: [{ name: "Bad", dialect: "oracle", host: "localhost" }] },
          transferContext(ws, readOnlyStorage(storage)),
        ),
      ),
    ).rejects.toThrow(/unsupported dialect/);

    await expect(
      Promise.resolve().then(() =>
        host.workspaceTransfer!.planImportWorkspace(
          { version: 1, savedQueries: [{ name: "Empty", sql: "   " }] },
          transferContext(ws, readOnlyStorage(storage)),
        ),
      ),
    ).rejects.toThrow(/sql is required/);
  });
});
