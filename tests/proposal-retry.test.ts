import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import host from "../host.ts";
import type { MutationProposal, SequelCanvasItemData } from "../sequel/model.ts";
import { fakeConversation, memoryStorage, openWorkspaceTab } from "./fakes.ts";

function proposalOf(data: SequelCanvasItemData): MutationProposal {
  if (data.kind !== "proposal") throw new Error(`Expected a proposal, got ${data.kind}.`);
  return data.proposal;
}

const NOTES_TABLE = "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)";

describe("a proposal whose Apply failed", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sequel-retry-"));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** A workspace of its own with a notes database, and an agent's proposal to add a note there. */
  const proposeNote = async (workspaceId: string, body: string) => {
    const folder = join(dir, workspaceId);
    mkdirSync(folder);
    const dbPath = join(folder, "notes.sqlite");
    const onLiveFile = (sql: string) => {
      const db = new Database(dbPath);
      db.exec(sql);
      db.close();
    };
    const notes = () => {
      const db = new Database(dbPath, { readonly: true });
      const rows = db.query("SELECT body FROM notes ORDER BY id").all();
      db.close();
      return rows;
    };
    onLiveFile(NOTES_TABLE);
    const workspace = { id: workspaceId, name: "Notes", folder };
    const tab = openWorkspaceTab(workspace);
    const conversation = fakeConversation(memoryStorage(), workspace, "conv-agent");
    await host.tools.db_propose!.run({ sql: `INSERT INTO notes (body) VALUES ('${body}')`, reason: `Add ${body}` }, conversation.ctx);
    return { tab, onLiveFile, notes, ...conversation };
  };

  test("can be applied again from its card, and its agent hears the failure and then the success", async () => {
    const { ctx, published, prompts, onLiveFile, notes } = await proposeNote("ws-retry", "first");
    onLiveFile("DROP TABLE notes");

    await host.action!(published[0]!, { type: "apply-proposal" }, ctx);
    expect(proposalOf(published[0]!.data).status).toBe("failed");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("failed");

    onLiveFile(NOTES_TABLE);
    await host.action!(published[0]!, { type: "apply-proposal" }, ctx);

    expect(proposalOf(published[0]!.data).status).toBe("applied");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Applied SQL proposal");
    expect(notes()).toEqual([{ body: "first" }]);
  });

  test("failing again shows the new error on its card without telling the agent twice", async () => {
    const { ctx, published, prompts, onLiveFile } = await proposeNote("ws-retry-again", "second");
    onLiveFile("DROP TABLE notes");
    await host.action!(published[0]!, { type: "apply-proposal" }, ctx);
    const firstError = proposalOf(published[0]!.data).applyError;

    onLiveFile("CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)");
    await host.action!(published[0]!, { type: "apply-proposal" }, ctx);

    const retried = proposalOf(published[0]!.data);
    expect(retried.status).toBe("failed");
    expect(retried.applyError).not.toBe(firstError);
    expect(retried.applyError).toContain("body");
    expect(prompts).toHaveLength(1);
  });

  test("can still be rejected, and its agent hears the rejection", async () => {
    const { ctx, published, prompts, onLiveFile } = await proposeNote("ws-retry-reject", "third");
    onLiveFile("DROP TABLE notes");
    await host.action!(published[0]!, { type: "apply-proposal" }, ctx);

    await host.action!(published[0]!, { type: "reject-proposal", note: "Not needed after all" }, ctx);

    const rejected = proposalOf(published[0]!.data);
    expect(rejected.status).toBe("rejected");
    expect(rejected.applyError).toBeUndefined();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Rejected SQL proposal");
  });

  test("can be tried again from the Sequel tab", async () => {
    const { tab, ctx, published, onLiveFile, notes } = await proposeNote("ws-retry-tab", "fourth");
    const proposalId = proposalOf(published[0]!.data).id;
    onLiveFile("DROP TABLE notes");
    await host.action!(published[0]!, { type: "apply-proposal" }, ctx);

    onLiveFile(NOTES_TABLE);
    const { proposal } = (await host.workspaceTab!.action!({ type: "apply-proposal", proposalId }, tab)) as { proposal: MutationProposal };

    expect(proposal.status).toBe("applied");
    expect(notes()).toEqual([{ body: "fourth" }]);
  });

  test("failing again from the Sequel tab shows the new error on its card once the chat lists it", async () => {
    const { tab, ctx, published, onLiveFile } = await proposeNote("ws-retry-tab-again", "fifth");
    const proposalId = proposalOf(published[0]!.data).id;
    onLiveFile("DROP TABLE notes");
    await host.action!(published[0]!, { type: "apply-proposal" }, ctx);

    onLiveFile("CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)");
    await expect(host.workspaceTab!.action!({ type: "apply-proposal", proposalId }, tab)).rejects.toThrow("body");

    const listed = proposalOf(host.items!.proposal!.listed!(published[0]!));
    expect(listed.applyError).toContain("body");
  });

  test("a retry that can't start tells its card why instead of doing nothing", async () => {
    const { tab, ctx, published, onLiveFile } = await proposeNote("ws-retry-locked", "sixth");
    const { connectionId } = proposalOf(published[0]!.data);
    onLiveFile("DROP TABLE notes");
    await host.action!(published[0]!, { type: "apply-proposal" }, ctx);

    await host.workspaceTab!.action!({ type: "set-readonly", connectionId, readOnly: true }, tab);

    await expect(host.action!(published[0]!, { type: "apply-proposal" }, ctx)).rejects.toThrow("locked as read-only");
  });
});
