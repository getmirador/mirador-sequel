import { useRef, useState } from "react";
import { flushSync } from "react-dom";

interface RejectAllOpenProps {
  count: number;
  busy: boolean;
  onConfirm(): void;
}

/** Rejects every proposal left waiting, confirmed in place, since the tab's sandbox has no confirm dialog. */
export function RejectAllOpen({ count, busy, onConfirm }: RejectAllOpenProps) {
  const [confirming, setConfirming] = useState(false);
  const offer = useRef<HTMLButtonElement>(null);

  const cancel = () => {
    flushSync(() => setConfirming(false));
    offer.current?.focus();
  };

  return (
    <div
      className="reject-all-open"
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !confirming) return;
        e.stopPropagation();
        cancel();
      }}
    >
      {confirming ? (
        <>
          <span>Reject all {count} open proposals?</span>
          <button
            type="button"
            className="btn-primary btn-xs"
            autoFocus
            disabled={busy}
            onClick={() => {
              setConfirming(false);
              onConfirm();
            }}
          >
            Reject all
          </button>
          <button type="button" className="btn-ghost btn-xs" onClick={cancel}>
            Cancel
          </button>
        </>
      ) : (
        <button ref={offer} type="button" className="btn-secondary btn-xs" disabled={busy} onClick={() => setConfirming(true)}>
          Reject all open ({count})
        </button>
      )}
    </div>
  );
}
