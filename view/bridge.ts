import type { PluginViewBridge } from "../mirador/api.ts";
import type { SequelCanvasItemData, SequelTabState } from "../sequel/model.ts";

declare global {
  interface Window {
    mirador: PluginViewBridge<SequelCanvasItemData, SequelTabState>;
  }
}

export function bridge(): PluginViewBridge<SequelCanvasItemData, SequelTabState> {
  return window.mirador;
}

export async function sendAction<T = unknown>(action: Record<string, unknown>): Promise<T> {
  return (await bridge().send(action)) as T;
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
