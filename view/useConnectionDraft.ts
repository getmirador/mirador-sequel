import { useEffect, useRef, useState } from "react";
import { sendAction } from "./bridge.ts";

const DRAFT_SAVE_DELAY_MS = 400;

/** SQL put in the editor from outside it, such as a history pick; a new object each time, even for the same SQL. */
export interface OutsideEdit {
  sql: string;
}

interface ShownDraft {
  /** The connection the SQL belongs to, which trails the active one until its draft is shown. */
  connectionId: string | null;
  sql: string;
  outsideEdit: OutsideEdit | null;
}

/**
 * The editor's SQL for the active connection: its draft when the connection comes up, saved as it's edited. Saving
 * doesn't refresh the tab's state, so a save never overwrites what is typed meanwhile.
 */
export function useConnectionDraft(connectionId: string | null, savedDrafts: Record<string, string> | undefined) {
  const [shown, setShown] = useState<ShownDraft>({ connectionId: null, sql: "", outsideEdit: null });
  const typedDrafts = useRef<Record<string, string>>({});
  const shownFor = useRef<string | null>(null);
  const saveTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  useEffect(() => {
    if (!connectionId || !savedDrafts || shownFor.current === connectionId) return;
    shownFor.current = connectionId;
    setShown({ connectionId, sql: typedDrafts.current[connectionId] ?? savedDrafts[connectionId] ?? "", outsideEdit: null });
  }, [connectionId, savedDrafts]);

  const saveDraftFor = (draftOf: string, next: string) => {
    typedDrafts.current[draftOf] = next;
    clearTimeout(saveTimers.current.get(draftOf));
    const save = () => {
      saveTimers.current.delete(draftOf);
      sendAction({ type: "save-draft", connectionId: draftOf, sql: next }).catch(() => {});
    };
    saveTimers.current.set(draftOf, setTimeout(save, DRAFT_SAVE_DELAY_MS));
  };

  /** What was typed in the editor, which already shows it. */
  const editSql = (next: string) => {
    setShown((current) => ({ ...current, sql: next }));
    if (shown.connectionId) saveDraftFor(shown.connectionId, next);
  };

  /** SQL from outside the editor, which it then shows. */
  const replaceSql = (next: string) => {
    setShown((current) => ({ ...current, sql: next, outsideEdit: { sql: next } }));
    if (shown.connectionId) saveDraftFor(shown.connectionId, next);
  };

  /** Sets a connection's SQL from outside the editor, updating immediately if active or when that connection becomes active. */
  const replaceSqlFor = (targetConnectionId: string, next: string) => {
    saveDraftFor(targetConnectionId, next);
    if (shownFor.current === targetConnectionId) {
      setShown((current) => ({ ...current, sql: next, outsideEdit: { sql: next } }));
    }
  };

  return { sql: shown.sql, sqlConnectionId: shown.connectionId, outsideEdit: shown.outsideEdit, editSql, replaceSql, replaceSqlFor };
}
