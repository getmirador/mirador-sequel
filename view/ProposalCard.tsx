import { useState } from "react";
import { DIALECT_META, proposalIsOpen, type MutationProposal, type RowDiffEntry } from "../sequel/model.ts";
import { layoutDiffTables, type DiffTableLayout } from "./diff-columns.ts";

interface ProposalCardProps {
  proposal: MutationProposal;
  busy?: boolean;
  onApply?(proposalId: string): Promise<void>;
  onReject?(proposalId: string, note?: string): Promise<void>;
}

function fmtVal(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "object") return JSON.stringify(val);
  const s = String(val);
  return s.length > 80 ? `${s.slice(0, 80)}…` : s;
}

function UnchangedColumnsToggle({ count, shown, onToggle }: { count: number; shown: boolean; onToggle(): void }) {
  if (count === 0) return null;
  return (
    <button type="button" className="btn-ghost btn-xs" onClick={onToggle}>
      {shown ? "Hide unchanged columns" : `${count} unchanged ${count === 1 ? "column" : "columns"} hidden · Show all`}
    </button>
  );
}

function DiffTable({ layout }: { layout: DiffTableLayout }) {
  const [showUnchanged, setShowUnchanged] = useState(false);
  const cols = [...layout.keyColumns, ...layout.changedColumns, ...(showUnchanged ? layout.unchangedColumns : [])];
  const rowCount = layout.rows.length;

  return (
    <div className="diff-table-block">
      <div className="diff-table-head">
        <span className="mono diff-table-name">{layout.table}</span>
        <span className="muted-text">
          {rowCount} {rowCount === 1 ? "row" : "rows"}
        </span>
        <UnchangedColumnsToggle
          count={layout.unchangedColumns.length}
          shown={showUnchanged}
          onToggle={() => setShowUnchanged((shown) => !shown)}
        />
      </div>
      <div className="diff-table-scroll">
        <table className="data-table diff-table">
          <thead>
            <tr>
              <th>Op</th>
              {cols.map((c) => (
                <th key={c} className="mono">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {layout.rows.map((d, idx) => {
              const changedSet = new Set(d.changedColumns ?? []);
              return (
                <tr key={idx} className={`diff-row-${d.kind}`}>
                  <td>
                    <span className={`diff-op-badge op-${d.kind}`}>
                      {d.kind === "insert" ? "+ INS" : d.kind === "delete" ? "− DEL" : "~ UPD"}
                    </span>
                  </td>
                  {cols.map((col) => {
                    if (d.kind === "insert") {
                      return (
                        <td key={col} className="mono cell-ins">
                          {fmtVal(d.after?.[col])}
                        </td>
                      );
                    }
                    if (d.kind === "delete") {
                      return (
                        <td key={col} className="mono cell-del">
                          {fmtVal(d.before?.[col])}
                        </td>
                      );
                    }
                    const changed = changedSet.has(col);
                    return (
                      <td key={col} className={`mono ${changed ? "cell-upd" : ""}`}>
                        {changed ? (
                          <span>
                            <span className="val-old">{fmtVal(d.before?.[col])}</span>
                            <span className="val-arrow"> → </span>
                            <span className="val-new">{fmtVal(d.after?.[col])}</span>
                          </span>
                        ) : (
                          fmtVal(d.after?.[col] ?? d.before?.[col])
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function DiffTables({ diffs }: { diffs: RowDiffEntry[] }) {
  return (
    <>
      {layoutDiffTables(diffs).map((layout) => (
        <DiffTable key={layout.table} layout={layout} />
      ))}
    </>
  );
}

/** Interactive transactional dry-run mutation approval card with before/after row diffs and Apply / Reject buttons. */
export function ProposalCard({ proposal, busy = false, onApply, onReject }: ProposalCardProps) {
  const [rejectNote, setRejectNote] = useState("");
  const [acting, setActing] = useState(false);

  const isOpen = proposalIsOpen(proposal);
  const disabled = busy || acting;

  const modeLabel =
    proposal.dryRunMode === "transaction-rollback"
      ? "Dry-run: BEGIN…ROLLBACK"
      : proposal.dryRunMode === "temp-copy"
        ? "Dry-run: Isolated temp copy"
        : "Preview only (not executed)";

  const runApply = async () => {
    if (!onApply) return;
    setActing(true);
    try {
      await onApply(proposal.id);
    } finally {
      setActing(false);
    }
  };

  const runReject = async () => {
    if (!onReject) return;
    setActing(true);
    try {
      await onReject(proposal.id, rejectNote.trim() || undefined);
    } finally {
      setActing(false);
    }
  };

  return (
    <div className={`proposal-card status-${proposal.status}`}>
      <div className="proposal-head">
        <div className="proposal-title-row">
          <span className={`pill ${proposal.status === "applied" ? "pill-ok" : proposal.status === "rejected" ? "pill-neutral" : proposal.status === "failed" ? "pill-err" : "pill-warn"}`}>
            {proposal.status === "pending"
              ? "Pending approval"
              : proposal.status === "applied"
                ? "Applied"
                : proposal.status === "rejected"
                  ? "Rejected"
                  : "Apply failed"}
          </span>
          <span className="pill pill-accent">
            {DIALECT_META[proposal.dialect].badge} · {proposal.connectionName}
          </span>
          <span className="pill pill-neutral">{modeLabel}</span>
          {proposal.isDdl && <span className="pill pill-warn">DDL</span>}
        </div>
        {proposal.reason && <p className="proposal-reason">{proposal.reason}</p>}
      </div>

      <pre className="proposal-sql mono">{proposal.sql}</pre>

      {proposal.caveats.length > 0 && (
        <div className="proposal-caveats">
          {proposal.caveats.map((c, idx) => (
            <div key={idx} className="caveat-line">
              ℹ {c}
            </div>
          ))}
        </div>
      )}

      {proposal.applyError && <div className="error-banner">{proposal.applyError}</div>}

      <div className="proposal-stats">
        <span className="stat-ins">+{proposal.insertedCount} inserted</span>
        <span className="stat-upd">~{proposal.updatedCount} updated</span>
        <span className="stat-del">−{proposal.deletedCount} deleted</span>
        {proposal.affectedTables.length > 0 && (
          <span className="muted-text mono">Tables: {proposal.affectedTables.join(", ")}</span>
        )}
        {proposal.truncated && <span className="pill pill-warn">Diff preview truncated</span>}
      </div>

      {proposal.rowDiffs.length > 0 ? (
        <DiffTables diffs={proposal.rowDiffs} />
      ) : (
        <div className="muted-text proposal-no-rows">
          {proposal.dryRunMode === "preview-only"
            ? "Row-level dry-run diff unavailable for this dialect/DDL statement. Inspect SQL above before applying."
            : "0 row-level changes detected in dry-run."}
        </div>
      )}

      {isOpen && (onApply || onReject) && (
        <div className="proposal-actions">
          {onApply && (
            <button type="button" className="btn-primary" disabled={disabled} onClick={() => void runApply()}>
              {acting ? "Applying…" : proposal.status === "failed" ? "Try again" : "Apply to database"}
            </button>
          )}
          {onReject && (
            <>
              <input
                type="text"
                className="inline-input"
                placeholder="Optional note if rejecting…"
                value={rejectNote}
                onChange={(e) => setRejectNote(e.target.value)}
              />
              <button type="button" className="btn-secondary" disabled={disabled} onClick={() => void runReject()}>
                Reject
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
