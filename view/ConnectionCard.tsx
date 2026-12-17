import { secretTypedOnCard, type SequelCanvasItemData } from "../sequel/model.ts";
import { AddDatabaseForm } from "./AddDatabaseForm.tsx";

type ConnectionCardData = Extract<SequelCanvasItemData, { kind: "connection" }>;

function whatToDo(draft: ConnectionCardData["draft"]): string {
  const secret = secretTypedOnCard(draft);
  const steps = secret ? `Type the ${secret} if it needs one, then test and save it.` : "Check it, then test and save it.";
  return `${steps} The agent hears once it's saved; what you type here never reaches the chat.`;
}

/** An agent's Add database card: the form filled in with what the agent knows, until the user saves it. */
export function ConnectionCard({ data }: { data: ConnectionCardData }) {
  return (
    <div className="canvas-item-body pad-md" style={{ gap: 10 }}>
      {data.reason && <div className="proposal-reason">{data.reason}</div>}
      {data.saved ? (
        <div className="add-conn-panel">
          <span className="add-conn-status ok" role="status">
            Saved {data.saved.name}: <span className="mono">{data.saved.redactedTarget}</span>
            {data.saved.readOnly ? ", read-only" : ""}. The agent can use it now.
          </span>
        </div>
      ) : (
        <>
          <div className="muted-text">{whatToDo(data.draft)}</div>
          <AddDatabaseForm initial={data.draft} />
        </>
      )}
    </div>
  );
}
