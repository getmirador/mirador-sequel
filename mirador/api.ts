/**
 * Mirador's canvas plugin API (v39) as Sequel uses it: workspaceTab, canvas items, on-demand tools,
 * background workspace updates, per-workspace settings transfer, and the view bridge.
 */

export type PluginItemPlacement = "page" | "tab";

export interface PluginItemType<Data = unknown> {
  icon: string;
  placement: PluginItemPlacement;
  count?(data: Data): string;
  outcome?(data: Data): string | undefined;
  opensWithRoom?: boolean | { setting: string };
  listed?(item: PluginItem<Data>): Data;
}

export interface PluginItem<Data = unknown> {
  id: string;
  type: string;
  title: string;
  data: Data;
  createdAt: number;
  dismissed: boolean;
  agentEditedAt: number | null;
}

export interface CanvasPluginStorage {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

export interface PluginWorkspace {
  id: string;
  name: string;
  folder: string;
}

export type ToolCaller = "agent" | "user";

export interface CanvasPluginContext<Data = unknown> {
  conversationId: string;
  workspace: PluginWorkspace;
  items(): PluginItem<Data>[];
  change(itemId: string, change: { title?: string; data?: Data }): PluginItem<Data>;
  storage: CanvasPluginStorage;
}

export interface CanvasActionContext<Data = unknown> extends CanvasPluginContext<Data> {
  prompt(text: string, options?: { afterTurn?: boolean }): Promise<void>;
  openInEditor(file: string, line: number): void;
}

export interface CanvasToolContext<Data = unknown> extends CanvasPluginContext<Data> {
  caller: ToolCaller;
  publish(item: { type: string; title: string; data: Data }): PluginItem<Data>;
  prompt(text: string, options?: { afterTurn?: boolean }): Promise<void>;
}

export interface CanvasTool<Data = unknown> {
  description: string;
  input: Record<string, unknown>;
  run(input: unknown, context: CanvasToolContext<Data>): string | Promise<string>;
  onDemand?: boolean;
  command?: { description: string };
}

export interface WorkspaceTabContext {
  workspace: PluginWorkspace;
  storage: CanvasPluginStorage;
  sharedStorage: CanvasPluginStorage;
  changed(): void;
}

export interface WorkspaceTab<State = unknown> {
  shows?(context: WorkspaceTabContext): boolean | Promise<boolean>;
  state(context: WorkspaceTabContext): State | Promise<State>;
  action?(action: unknown, context: WorkspaceTabContext): unknown;
}

export interface PluginBackgroundContext {
  workspaces(): PluginWorkspace[];
  inWorkspace(workspaceId: string): WorkspaceTabContext;
  storage: CanvasPluginStorage;
}

export interface PluginWorkspaceTransferContext {
  workspace: PluginWorkspace;
  storage: CanvasPluginStorage;
  sharedStorage: CanvasPluginStorage;
  changed(): void;
}

export interface PluginWorkspaceTransferPlan {
  state: "new" | "same" | "different";
  differs?: string[];
  needs?: string[];
  cautions?: string[];
}

export interface PluginWorkspaceTransfer {
  exportWorkspace(
    context: Pick<PluginWorkspaceTransferContext, "workspace" | "storage" | "sharedStorage">,
    options: { includeSecrets: boolean },
  ): Record<string, unknown> | null | undefined | Promise<Record<string, unknown> | null | undefined>;
  planImportWorkspace(
    data: Record<string, unknown>,
    context: Pick<PluginWorkspaceTransferContext, "workspace" | "storage" | "sharedStorage">,
  ): PluginWorkspaceTransferPlan | Promise<PluginWorkspaceTransferPlan>;
  importWorkspace(data: Record<string, unknown>, context: PluginWorkspaceTransferContext): void | Promise<void>;
}

export interface CanvasHost<Data = unknown> {
  items: Record<string, PluginItemType<Data>>;
  tools: Record<string, CanvasTool<Data>>;
  guidance?: {
    instructions?: string;
    often?: string;
    summary?: string;
  };
  action?(item: PluginItem<Data>, action: unknown, context: CanvasActionContext<Data>): unknown;
  workspaceTab?: WorkspaceTab;
  workspaceTransfer?: PluginWorkspaceTransfer;
  background?(context: PluginBackgroundContext): void | Promise<void>;
}

export interface PluginItemContext {
  conversationId: string;
  workspaceId: string;
}

export interface PluginViewBridge<Data = unknown, State = unknown> {
  place: "canvas" | "window" | "tab" | "room-tab";
  onItem(listener: (item: PluginItem<Data>, context: PluginItemContext) => void): () => void;
  onState(listener: (state: State) => void): () => void;
  send(action: unknown): Promise<unknown>;
  prompt(text: string): Promise<void>;
  startConversation(text: string): Promise<void>;
  addToComposer(text: string): Promise<void>;
  openLink(url: string): void;
  setFullscreen(on: boolean): void;
  openFile?(path: string): void;
}
