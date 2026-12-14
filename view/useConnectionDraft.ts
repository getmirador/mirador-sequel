import { useEffect, useRef, useState } from "react";
import { sendAction } from "./bridge.ts";

const DRAFT_SAVE_DELAY_MS = 400;

/**
 * The editor's SQL for the active connection: its draft when the connection comes up, saved as it's edited. Saving
 * doesn't refresh the tab's state, so a save never overwrites what is typed meanwhile.
 */
export function useConnectionDraft(connectionId: string | null, savedDrafts: Record<string, string> | undefined) {
  const [sql, setSql] = useState("");
  const typedDrafts = useRef<Record<string, string>>({});
  const shownFor = useRef<string | null>(null);
  const saveTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  useEffect(() => {
    if (!connectionId || !savedDrafts || shownFor.current === connectionId) return;
    shownFor.current = connectionId;
    setSql(typedDrafts.current[connectionId] ?? savedDrafts[connectionId] ?? "");
  }, [connectionId, savedDrafts]);

  const editSql = (next: string) => {
    setSql(next);
    if (!connectionId) return;
    typedDrafts.current[connectionId] = next;
    clearTimeout(saveTimers.current.get(connectionId));
    const save = () => {
      saveTimers.current.delete(connectionId);
      sendAction({ type: "save-draft", connectionId, sql: next }).catch(() => {});
    };
    saveTimers.current.set(connectionId, setTimeout(save, DRAFT_SAVE_DELAY_MS));
  };

  return [sql, editSql] as const;
}
