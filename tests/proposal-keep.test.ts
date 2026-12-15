import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import host from "../host.ts";
import type { MutationProposal, SequelCanvasItemData, SequelTabState } from "../sequel/model.ts";
import { fakeConversation, memoryStorage, openWorkspaceTab } from "./fakes.ts";

function proposalOf(data: SequelCanvasItemData): MutationProposal {
  if (data.kind !== "proposal") throw new Error(`Expected a proposal, got ${data.kind}.`);
  return data.proposal;
}

const numbered = (count: number) => Array.from({ length: count }, (_, n) => n + 1);

describe("the proposals Sequel keeps", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sequel-keep-"));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** A workspace of its own with a notes database, whose agent proposes notes one by one and whose cards act like the chat's. */
  const notesWorkspace = (workspaceId: string) => {
    const folder = join(dir, workspaceId);
    mkdirSync(folder);
    const dbPath = join(folder, "notes.sqlite");
    const onLiveFile = (sql: string) => {
      const db = new Database(dbPath);
      db.exec(sql);
      db.close();
    };
    onLiveFile("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
    const workspace = { id: workspaceId, name: "Notes", folder };
    const tab = openWorkspaceTab(workspace);
    const { ctx, published, prompts } = fakeConversation(memoryStorage(), workspace, "conv-agent");
    const propose = async (body: string): Promise<number> => {
      await host.tools.db_propose!.run({ sql: `INSERT INTO notes (body) VALUES ('${body}')`, reason: `Add ${body}` }, ctx);
      return published.length - 1;
    };
    const cardAction = (card: number, action: Record<string, unknown>) => host.action!(published[card]!, action, ctx);
    const tabAction = (action: Record<string, unknown>) => host.workspaceTab!.action!(action, tab);
    const proposalOnCard = (card: number) => proposalOf(published[card]!.data);
    const stored = async () => ((await host.workspaceTab!.state(tab)) as SequelTabState).proposals;
    return { propose, cardAction, tabAction, proposalOnCard, stored, prompts, onLiveFile };
  };

  test("an open proposal outlasts any number of newer resolved ones, of which the 25 resolved last stay", async () => {
    const { propose, cardAction, proposalOnCard, stored } = notesWorkspace("ws-keep-resolved");
    const oldest = await propose("oldest");
    for (const n of numbered(30)) await cardAction(await propose(`rejected ${n}`), { type: "reject-proposal" });

    const kept = await stored();
    expect(kept.map((proposal) => proposal.reason)).toEqual([...numbered(30).slice(-25).reverse().map((n) => `Add rejected ${n}`), "Add oldest"]);

    await cardAction(oldest, { type: "apply-proposal" });
    expect(proposalOnCard(oldest).status).toBe("applied");
    expect((await stored()).filter((proposal) => proposal.status === "rejected")).toHaveLength(24);
  });

  test("more open proposals than fit are all kept, so every card still applies", async () => {
    const { propose, cardAction, proposalOnCard, stored } = notesWorkspace("ws-keep-open");
    const cards = [];
    for (const n of numbered(30)) cards.push(await propose(`open ${n}`));

    expect(await stored()).toHaveLength(30);
    await cardAction(cards[0]!, { type: "apply-proposal" });
    expect(proposalOnCard(cards[0]!).status).toBe("applied");
    expect(await stored()).toHaveLength(30);
  });

  test("rejecting open proposals in bulk drops storage back to the 25 kept resolved ones and leaves newer arrivals open", async () => {
    const { propose, cardAction, tabAction, proposalOnCard, stored, prompts } = notesWorkspace("ws-bulk-reject-cap");
    const seenCards = [];
    for (const n of numbered(30)) seenCards.push(await propose(`open ${n}`));
    const seenIds = seenCards.map((card) => proposalOnCard(card).id);
    const arrivedLater = await propose("arrived later");

    const { rejected } = (await tabAction({ type: "reject-open-proposals", proposalIds: seenIds })) as { rejected: MutationProposal[] };
    expect(rejected).toHaveLength(30);
    expect(rejected.every((proposal) => proposal.status === "rejected")).toBe(true);

    const kept = await stored();
    expect(kept.map((proposal) => proposal.reason)).toEqual([
      "Add arrived later",
      ...numbered(30).slice(-25).reverse().map((n) => `Add open ${n}`),
    ]);
    expect(kept[0]!.status).toBe("pending");
    expect(kept.slice(1).every((proposal) => proposal.status === "rejected")).toBe(true);

    const newestRejected = seenCards.at(-1)!;
    await cardAction(newestRejected, { type: "sync-proposal" });
    expect(proposalOnCard(newestRejected).status).toBe("rejected");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Rejected SQL proposal");
    await cardAction(newestRejected, { type: "sync-proposal" });
    expect(prompts).toHaveLength(1);
    expect(proposalOnCard(arrivedLater).status).toBe("pending");
  });

  test("bulk rejection clears pending and failed proposals, leaving resolved and applying ones alone", async () => {
    const { propose, cardAction, tabAction, proposalOnCard, stored, prompts, onLiveFile } = notesWorkspace("ws-bulk-reject-mix");
    const applied = await propose("applied");
    const alreadyRejected = await propose("already rejected");
    const failed = await propose("failed");
    const pending = await propose("pending");
    const applying = await propose("applying");

    await cardAction(applied, { type: "apply-proposal" });
    await cardAction(alreadyRejected, { type: "reject-proposal", note: "Already declined" });
    onLiveFile("DROP TABLE notes");
    await cardAction(failed, { type: "apply-proposal" });
    onLiveFile("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
    const promptsBeforeBulk = prompts.length;

    const allIds = [applied, alreadyRejected, failed, pending, applying].map((card) => proposalOnCard(card).id);
    const applyingDone = tabAction({ type: "apply-proposal", proposalId: proposalOnCard(applying).id });
    const { rejected } = (await tabAction({ type: "reject-open-proposals", proposalIds: allIds })) as { rejected: MutationProposal[] };
    await applyingDone;

    expect(rejected.map((proposal) => proposal.reason).sort()).toEqual(["Add failed", "Add pending"]);

    const byReason = new Map((await stored()).map((proposal) => [proposal.reason, proposal]));
    expect(byReason.get("Add applied")?.status).toBe("applied");
    expect(byReason.get("Add already rejected")?.status).toBe("rejected");
    expect(byReason.get("Add already rejected")?.rejectNote).toBe("Already declined");
    expect(byReason.get("Add applying")?.status).toBe("applied");
    expect(byReason.get("Add pending")?.status).toBe("rejected");
    expect(byReason.get("Add failed")?.status).toBe("rejected");
    expect(byReason.get("Add failed")?.applyError).toBeUndefined();

    await cardAction(failed, { type: "sync-proposal" });
    expect(proposalOnCard(failed).status).toBe("rejected");
    expect(proposalOnCard(failed).applyError).toBeUndefined();
    expect(prompts).toHaveLength(promptsBeforeBulk + 1);
    expect(prompts.at(-1)).toContain("Rejected SQL proposal");
  });
});
