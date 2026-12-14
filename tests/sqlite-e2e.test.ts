import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CanvasActionContext, CanvasPluginStorage, CanvasToolContext, PluginItem } from "../mirador/api.ts";
import host from "../host.ts";
import type { SequelCanvasItemData } from "../sequel/model.ts";

function memoryStorage(): CanvasPluginStorage {
  const map = new Map<string, unknown>();
  return {
    get: (k) => map.get(k),
    set: (k, v) => {
      if (v === undefined) map.delete(k);
      else map.set(k, v);
    },
  };
}

describe("Sequel SQLite end-to-end tools and transactional dry-run diffs", () => {
  let dir: string;
  let dbPath: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sequel-sqlite-e2e-"));
    dbPath = join(dir, "shop.sqlite");
    const db = new Database(dbPath);
    db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        plan TEXT NOT NULL DEFAULT 'free'
      );
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        total_cents INTEGER NOT NULL,
        status TEXT NOT NULL
      );
      CREATE INDEX idx_orders_user ON orders(user_id);
      INSERT INTO users (id, email, plan) VALUES
        (1, 'alice@example.com', 'free'),
        (2, 'bob@example.com', 'pro'),
        (3, 'cara@example.com', 'free');
      INSERT INTO orders (id, user_id, total_cents, status) VALUES
        (10, 1, 2500, 'paid'),
        (11, 2, 9900, 'pending');
    `);
    db.close();
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("discovers DB, introspects schema with FKs, enforces read-only db_query, explains plan, and dry-runs + applies db_propose", async () => {
    const storage = memoryStorage();
    const published: PluginItem<SequelCanvasItemData>[] = [];
    const prompts: string[] = [];

    const makeCtx = (): CanvasToolContext<SequelCanvasItemData> & CanvasActionContext<SequelCanvasItemData> => ({
      conversationId: "conv-sql",
      workspace: { id: "ws-shop", name: "Shop", folder: dir },
      storage,
      caller: "agent",
      items: () => published,
      change: (id, change) => {
        const idx = published.findIndex((i) => i.id === id);
        const updated = { ...published[idx]!, ...(change.data ? { data: change.data } : {}), ...(change.title ? { title: change.title } : {}) };
        published[idx] = updated;
        return updated;
      },
      publish: ({ type, title, data }) => {
        const item: PluginItem<SequelCanvasItemData> = {
          id: `item-${published.length + 1}`,
          type,
          title,
          data,
          createdAt: Date.now(),
          dismissed: false,
          agentEditedAt: null,
        };
        published.push(item);
        return item;
      },
      prompt: async (text) => {
        prompts.push(text);
      },
      openInEditor: () => {},
    });

    const ctx = makeCtx();

    // 1. db_connections discovers shop.sqlite
    const connsOut = await host.tools.db_connections!.run({ refresh: true }, ctx);
    expect(connsOut).toContain("shop.sqlite");
    expect(connsOut).toContain("SQLite");

    // 2. db_schema introspects users & orders with foreign key and publishes ER schema card
    const schemaOut = await host.tools.db_schema!.run({}, ctx);
    expect(schemaOut).toContain("users");
    expect(schemaOut).toContain("orders");
    expect(schemaOut).toContain("FK user_id → users.id");
    expect(published[0]?.type).toBe("schema");

    // 3. db_query executes read-only SELECT and rejects writes!
    const queryOut = await host.tools.db_query!.run(
      { sql: "SELECT u.email, o.total_cents FROM users u JOIN orders o ON o.user_id = u.id ORDER BY o.id" },
      ctx,
    );
    expect(queryOut).toContain("alice@example.com");
    expect(queryOut).toContain("2500");
    expect(published[1]?.type).toBe("query");

    await expect(host.tools.db_query!.run({ sql: "DELETE FROM users WHERE id = 3" }, ctx)).rejects.toThrow(/not a read-only/i);

    // 4. db_explain returns parsed SQLite plan tree
    const explainOut = await host.tools.db_explain!.run({ sql: "SELECT * FROM orders WHERE user_id = 1" }, ctx);
    expect(explainOut).toContain("idx_orders_user");
    expect(published[2]?.type).toBe("explain");

    // 5. db_propose dry-runs UPDATE + DELETE + INSERT on temp copy WITHOUT touching real shop.sqlite!
    const proposeOut = await host.tools.db_propose!.run(
      {
        sql: `UPDATE users SET plan = 'pro' WHERE id = 1;
              DELETE FROM users WHERE id = 3;
              INSERT INTO users (id, email, plan) VALUES (4, 'dan@example.com', 'enterprise');`,
        reason: "Upgrade Alice, remove inactive Cara, add Dan",
      },
      ctx,
    );
    expect(proposeOut).toContain("+1 inserted, ~1 updated, -1 deleted");
    const propItem = published[3]!;
    expect(propItem.type).toBe("proposal");
    expect(propItem.data.kind).toBe("proposal");
    if (propItem.data.kind === "proposal") {
      expect(propItem.data.proposal.status).toBe("pending");
      expect(propItem.data.proposal.dryRunMode).toBe("temp-copy");
      expect(propItem.data.proposal.rowDiffs.length).toBe(3);
    }

    // Verify REAL database is STILL untouched before Apply!
    const verifyBefore = new Database(dbPath, { readonly: true });
    expect(verifyBefore.query<{ plan: string }, []>("SELECT plan FROM users WHERE id = 1").get()?.plan).toBe("free");
    expect(verifyBefore.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM users").get()?.c).toBe(3);
    verifyBefore.close();

    // 6. Click Apply on the canvas approval card -> commits to real DB and prompts chat!
    await host.action!(propItem, { type: "apply-proposal" }, ctx);
    expect(published[3]?.data.kind === "proposal" && published[3].data.proposal.status).toBe("applied");
    expect(prompts.some((p) => p.includes("Applied SQL proposal"))).toBe(true);

    // Verify REAL database now reflects all 3 changes!
    const verifyAfter = new Database(dbPath, { readonly: true });
    expect(verifyAfter.query<{ plan: string }, []>("SELECT plan FROM users WHERE id = 1").get()?.plan).toBe("pro");
    expect(verifyAfter.query<{ email: string }, []>("SELECT email FROM users WHERE id = 4").get()?.email).toBe("dan@example.com");
    expect(verifyAfter.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM users").get()?.c).toBe(3);
    verifyAfter.close();

    // 7. Rejecting a second proposal leaves DB unchanged
    await host.tools.db_propose!.run({ sql: "DELETE FROM orders WHERE id = 10", reason: "Cancel order" }, ctx);
    const secondProp = published[4]!;
    await host.action!(secondProp, { type: "reject-proposal", note: "Keep order" }, ctx);
    expect(published[4]?.data.kind === "proposal" && published[4].data.proposal.status).toBe("rejected");
    expect(prompts.some((p) => p.includes("Rejected SQL proposal"))).toBe(true);
  });
});
