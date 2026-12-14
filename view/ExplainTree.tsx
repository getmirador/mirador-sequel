import { useState } from "react";
import { DIALECT_META, type ExplainNode, type ExplainPlan } from "../sequel/model.ts";
import { COMPOSER_HINT } from "./composer-hint.ts";

interface ExplainTreeProps {
  plan: ExplainPlan;
  sql?: string;
  onAskAgent?(promptText: string): void;
  asksInComposer?: boolean;
}

function ExplainBranch({ node, maxCost, depth }: { node: ExplainNode; maxCost: number; depth: number }) {
  const costPct = typeof node.cost === "number" && maxCost > 0 ? Math.min(100, Math.max(4, Math.round((node.cost / maxCost) * 100))) : 0;
  const isScanWarn = Boolean(node.warning);
  const isIndexGood = /index/i.test(node.operation) && !isScanWarn;

  return (
    <div className="exp-branch" style={{ marginLeft: depth > 0 ? 18 : 0 }}>
      <div className={`exp-node ${isScanWarn ? "warn" : isIndexGood ? "good" : ""}`}>
        <div className="exp-node-top">
          <span className="exp-op">{node.operation}</span>
          {node.relation && <span className="exp-rel mono">{node.relation}</span>}
          {node.alias && <span className="exp-alias mono">as {node.alias}</span>}
          {node.index && <span className="exp-idx mono">via {node.index}</span>}
          <span className="exp-metrics mono">
            {typeof node.actualTimeMs === "number" && <span>{node.actualTimeMs.toFixed(2)}ms</span>}
            {typeof node.actualRows === "number" ? (
              <span>actual {node.actualRows.toLocaleString()} rows</span>
            ) : typeof node.estimatedRows === "number" ? (
              <span>est {node.estimatedRows.toLocaleString()} rows</span>
            ) : null}
            {typeof node.cost === "number" && <span>cost {node.cost.toFixed(1)}</span>}
          </span>
        </div>

        {costPct > 0 && (
          <div className="exp-cost-track" title={`Relative cost ${costPct}%`}>
            <div className={`exp-cost-fill ${isScanWarn ? "warn" : ""}`} style={{ width: `${costPct}%` }} />
          </div>
        )}

        {node.detail && <div className="exp-detail mono">{node.detail}</div>}
        {node.warning && <div className="exp-warn-line">⚠ {node.warning}</div>}
        {node.note && <div className="exp-note-line">{node.note}</div>}
      </div>

      {node.children.length > 0 && (
        <div className="exp-children">
          {node.children.map((child) => (
            <ExplainBranch key={child.id} node={child} maxCost={maxCost} depth={depth + 1} />
          ))}
        </div>
      )}
    </div>
  );
}

/** Visual EXPLAIN / EXPLAIN ANALYZE plan tree with cost bars and scan bottleneck callouts. */
export function ExplainTree({ plan, sql, onAskAgent, asksInComposer = false }: ExplainTreeProps) {
  const [showRaw, setShowRaw] = useState(false);

  const maxCost = Math.max(
    plan.totalCost ?? 0,
    ...plan.root.map((n) => n.cost ?? 0),
  );

  const handleOptimize = () => {
    if (!onAskAgent) return;
    const parts = [
      `Help optimize this ${DIALECT_META[plan.dialect].label} query based on its EXPLAIN plan:`,
      sql ? `\`\`\`sql\n${sql}\n\`\`\`` : "",
      plan.warnings.length > 0 ? `Plan warnings:\n${plan.warnings.map((w) => `- ${w}`).join("\n")}` : "",
      `Raw EXPLAIN plan:\n\`\`\`\n${plan.rawText.slice(0, 4000)}\n\`\`\``,
    ].filter(Boolean);
    onAskAgent(parts.join("\n\n"));
  };

  return (
    <div className="explain-panel">
      <div className="explain-header">
        <div className="explain-badges">
          <span className="pill pill-accent">
            {DIALECT_META[plan.dialect].label} EXPLAIN{plan.analyzed ? " ANALYZE" : ""}
          </span>
          {typeof plan.totalCost === "number" && <span className="pill pill-neutral">Total cost: {plan.totalCost.toFixed(1)}</span>}
          {typeof plan.executionTimeMs === "number" && <span className="pill pill-neutral">{plan.executionTimeMs.toFixed(2)}ms</span>}
          {plan.warnings.length > 0 ? (
            <span className="pill pill-warn">{plan.warnings.length} bottleneck {plan.warnings.length === 1 ? "warning" : "warnings"}</span>
          ) : (
            <span className="pill pill-ok">No scan warnings</span>
          )}
        </div>
        <div className="explain-actions">
          <button type="button" className="btn-ghost btn-xs" onClick={() => setShowRaw((v) => !v)}>
            {showRaw ? "Hide raw" : "Raw plan"}
          </button>
          {onAskAgent && (
            <button
              type="button"
              className="btn-secondary btn-xs"
              onClick={handleOptimize}
              title={asksInComposer ? COMPOSER_HINT : undefined}
            >
              {asksInComposer ? "Ask agent to optimize…" : "Ask agent to optimize"}
            </button>
          )}
        </div>
      </div>

      <div className="explain-body">
        {plan.root.length === 0 ? (
          <div className="empty-card">No execution nodes parsed. Toggle Raw plan to view output.</div>
        ) : (
          plan.root.map((node) => <ExplainBranch key={node.id} node={node} maxCost={maxCost} depth={0} />)
        )}

        {showRaw && <pre className="raw-plan-pre mono">{plan.rawText}</pre>}
      </div>
    </div>
  );
}
