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
    const db = new Database(join(folder, "notes.sqlite"));
    db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
    db.close();
    const workspace = { id: workspaceId, name: "Notes", folder };
    const tab = openWorkspaceTab(workspace);
    const { ctx, published } = fakeConversation(memoryStorage(), workspace, "conv-agent");
    const propose = async (body: string): Promise<number> => {
      await host.tools.db_propose!.run({ sql: `INSERT INTO notes (body) VALUES ('${body}')`, reason: `Add ${body}` }, ctx);
      return published.length - 1;
    };
    const cardAction = (card: number, action: Record<string, unknown>) => host.action!(published[card]!, action, ctx);
    const proposalOnCard = (card: number) => proposalOf(published[card]!.data);
    const stored = async () => ((await host.workspaceTab!.state(tab)) as SequelTabState).proposals;
    return { propose, cardAction, proposalOnCard, stored };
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
});
