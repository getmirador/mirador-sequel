import { useCallback, useRef, useState } from "react";
import type { PaneSizes } from "../sequel/model.ts";
import { sendAction } from "./bridge.ts";
import { resolvePaneSizes, type PaneSizeKey, type ResolvedPaneSizes } from "./pane-sizes.ts";

/**
 * Tracks the Sequel tab's resizable pane sizes: hydrates once from host state without flashing,
 * keeps local changes ahead of any concurrent state refreshes, and saves updates to shared host storage.
 */
export function usePaneSizes(saved: PaneSizes | undefined) {
  const [local, setLocal] = useState<Partial<ResolvedPaneSizes>>({});
  const initial = useRef<PaneSizes | null>(null);
  if (saved && initial.current === null) initial.current = saved;
  const sizes = resolvePaneSizes({ ...initial.current, ...local });

  const setPaneSize = useCallback((key: PaneSizeKey, value: number) => {
    const rounded = Math.round(value);
    setLocal((prev) => (prev[key] === rounded ? prev : { ...prev, [key]: rounded }));
    sendAction({ type: "save-pane-sizes", paneSizes: { [key]: rounded } }).catch(() => {});
  }, []);

  return { sizes, setPaneSize };
}
