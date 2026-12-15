import type { ServerWebSocket } from "bun";
import { join } from "node:path";
import type { WorkspaceTabContext } from "../mirador/api.ts";
import host from "../host.ts";
import { makeFixtureWorkspace } from "./fixtures.ts";

const VIEW_JS = join(import.meta.dir, "..", "dist", "view.js");
const PAGE_HTML = join(import.meta.dir, "page.html");

export interface HarnessWorkspace {
  id: string;
  name: string;
  folder: string;
}

interface HarnessItem {
  id: string;
  type: string;
  title: string;
  data: any;
  createdAt: number;
  dismissed: boolean;
  agentEditedAt: number | null;
}

export interface Harness {
  origin: string;
  workspace: HarnessWorkspace;
  /** What Sequel told the agent, oldest first. */
  prompts: string[];
  /** What the view put in the chat composer, oldest first. */
  composed: string[];
  /** Every action the view sent, from the tab and from cards, oldest first. */
  actions: Record<string, unknown>[];
  /** Runs one of Sequel's agent tools as conversation-1 would, returning its text and the ids of the items it published. */
  callTool(name: string, input: Record<string, unknown>): Promise<{ text: string; published: string[] }>;
  stop(): void;
}

function memoryStorage() {
  const values = new Map<string, unknown>();
  return {
    get: (key: string) => structuredClone(values.get(key)),
    set: (key: string, value: unknown) => void values.set(key, structuredClone(value)),
  };
}

const runningWorkspaces = new Map<string, WorkspaceTabContext>();
let backgroundStarted = false;

function startBackgroundOnce() {
  if (backgroundStarted) return;
  backgroundStarted = true;
  void host.background?.({
    workspaces: () => [...runningWorkspaces.values()].map(({ workspace }) => workspace),
    inWorkspace: (workspaceId) => runningWorkspaces.get(workspaceId)!,
    storage: memoryStorage(),
  });
}

/** Serves Sequel's view against its real host code, with an in-memory stand-in for Mirador: one workspace tab, cards by item id, and the agent's tools. */
export function startHarness(workspace: HarnessWorkspace, port = 0): Harness {
  const storage = memoryStorage();
  const sockets = new Set<ServerWebSocket<unknown>>();
  const items: HarnessItem[] = [];
  const prompts: string[] = [];
  const composed: string[] = [];
  const actions: Record<string, unknown>[] = [];

  const send = (message: unknown) => {
    const text = JSON.stringify(message);
    for (const socket of sockets) socket.send(text);
  };
  const stateMessage = async () => JSON.stringify({ type: "state", state: await host.workspaceTab!.state(tabContext) });
  const tabContext = {
    workspace,
    storage,
    sharedStorage: memoryStorage(),
    changed: () => void stateMessage().then((message) => sockets.forEach((socket) => socket.send(message))),
  } as unknown as WorkspaceTabContext;
  runningWorkspaces.set(workspace.id, tabContext);
  startBackgroundOnce();

  const itemContext = () => ({
    conversationId: "conversation-1",
    workspace,
    storage,
    items: () => items,
    change(itemId: string, change: { title?: string; data?: unknown }) {
      const item = items.find((candidate) => candidate.id === itemId)!;
      Object.assign(item, change);
      send({ type: "item", item });
      return item;
    },
    prompt: async (text: string) => void prompts.push(text),
    openInEditor() {},
  });
  const toolContext = () => ({
    ...itemContext(),
    caller: "agent" as const,
    publish(item: { type: string; title: string; data: unknown }) {
      const published: HarnessItem = { id: `item-${items.length + 1}`, createdAt: Date.now(), dismissed: false, agentEditedAt: null, ...item };
      items.push(published);
      return published;
    },
  });

  const callTool = async (name: string, input: Record<string, unknown>) => {
    const before = items.length;
    const text = await host.tools[name]!.run(input, toolContext() as never);
    return { text: String(text), published: items.slice(before).map((item) => item.id) };
  };

  const reply = (body: unknown) => Response.json(body);
  const page = Bun.file(PAGE_HTML)
    .text()
    .then((html) => html.replace("__WORKSPACE_ID__", workspace.id));

  const server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    async fetch(request, server) {
      const { pathname } = new URL(request.url);
      if (pathname === "/ws") return server.upgrade(request) ? undefined : new Response("Expected a WebSocket", { status: 400 });
      if (pathname === "/") return new Response(await page, { headers: { "content-type": "text/html" } });
      if (pathname === "/view.js") return new Response(Bun.file(VIEW_JS), { headers: { "content-type": "text/javascript" } });
      if (request.method !== "POST") return new Response("not found", { status: 404 });
      const body = (await request.json()) as Record<string, any>;
      try {
        switch (pathname) {
          case "/composer":
            composed.push(String(body.text));
            return reply({ reply: null });
          case "/prompt":
            prompts.push(String(body.text));
            return reply({ reply: null });
          case "/action":
            actions.push(body.action);
            return reply({ reply: (await host.workspaceTab!.action!(body.action, tabContext)) ?? null });
          case "/item-action": {
            const item = items.find((candidate) => candidate.id === body.itemId);
            if (!item) throw new Error(`No item ${body.itemId}`);
            actions.push(body.action);
            return reply({ reply: (await host.action!(item as never, body.action, itemContext() as never)) ?? null });
          }
          case "/tool":
            return reply(await callTool(body.name, body.input));
        }
      } catch (error) {
        return reply({ error: error instanceof Error ? error.message : String(error) });
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      async open(socket) {
        sockets.add(socket);
      },
      async message(socket, raw) {
        const hello = JSON.parse(String(raw)) as { item?: string };
        socket.send(await stateMessage());
        const item = items.find((candidate) => candidate.id === hello.item);
        if (item) socket.send(JSON.stringify({ type: "item", item }));
      },
      close(socket) {
        sockets.delete(socket);
      },
    },
  });

  return {
    origin: `http://127.0.0.1:${server.port}`,
    workspace,
    prompts,
    composed,
    actions,
    callTool,
    stop() {
      runningWorkspaces.delete(workspace.id);
      server.stop(true);
    },
  };
}

if (import.meta.main) {
  const fixtures = makeFixtureWorkspace();
  const harness = startHarness({ id: "ws-harness", name: "harness", folder: fixtures.folder }, Number(process.env.PORT ?? 47811));
  console.log(`Sequel harness on ${harness.origin} (tab), ${harness.origin}/?place=canvas&item=item-1 (cards), workspace ${fixtures.folder}`);
  process.on("SIGINT", () => {
    harness.stop();
    fixtures.remove();
    process.exit(0);
  });
}
