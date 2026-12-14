import type {
  CanvasActionContext,
  CanvasPluginStorage,
  CanvasToolContext,
  PluginItem,
  PluginWorkspace,
  WorkspaceTabContext,
} from "../mirador/api.ts";
import host from "../host.ts";
import type { SequelCanvasItemData } from "../sequel/model.ts";

export function memoryStorage(): CanvasPluginStorage {
  const map = new Map<string, unknown>();
  return {
    get: (k) => map.get(k),
    set: (k, v) => {
      if (v === undefined) map.delete(k);
      else map.set(k, v);
    },
  };
}

export function fakeConversation(storage: CanvasPluginStorage, workspace: PluginWorkspace, conversationId: string) {
  const published: PluginItem<SequelCanvasItemData>[] = [];
  const prompts: string[] = [];
  const ctx: CanvasToolContext<SequelCanvasItemData> & CanvasActionContext<SequelCanvasItemData> = {
    conversationId,
    workspace,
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
  };
  return { ctx, published, prompts };
}

export function openWorkspaceTab(workspace: PluginWorkspace): WorkspaceTabContext {
  const tab: WorkspaceTabContext = { workspace, storage: memoryStorage(), sharedStorage: memoryStorage(), changed: () => {} };
  host.background!({
    workspaces: () => [workspace],
    inWorkspace: (workspaceId) => {
      if (workspaceId !== workspace.id) throw new Error(`Workspace ${workspaceId} is not open.`);
      return tab;
    },
    storage: memoryStorage(),
  });
  return tab;
}
