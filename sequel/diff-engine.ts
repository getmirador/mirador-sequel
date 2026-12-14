import { normalizeCellValue, type RowDiffEntry } from "./model.ts";

export interface TableDiffSummary {
  insertedCount: number;
  updatedCount: number;
  deletedCount: number;
  diffs: RowDiffEntry[];
  truncated: boolean;
}

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = normalizeCellValue(v);
  }
  return out;
}

function stableKeyOf(row: Record<string, unknown>, pkCols: string[]): string | null {
  if (pkCols.length === 0) return null;
  const parts: string[] = [];
  for (const col of pkCols) {
    if (!(col in row)) return null;
    parts.push(`${col}=${JSON.stringify(row[col])}`);
  }
  return parts.join("|");
}

function rowsEqual(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const changed: string[] = [];
  for (const k of keys) {
    if (JSON.stringify(a[k] ?? null) !== JSON.stringify(b[k] ?? null)) {
      changed.push(k);
    }
  }
  return changed;
}

/** Computes exact inserted, updated (with changedColumns), and deleted row diffs between before/after table snapshots. */
export function computeTableRowDiffs(
  table: string,
  beforeRaw: Record<string, unknown>[],
  afterRaw: Record<string, unknown>[],
  pkCols: string[],
  maxDiffRows = 100,
): TableDiffSummary {
  const before = beforeRaw.map(normalizeRow);
  const after = afterRaw.map(normalizeRow);

  let insertedCount = 0;
  let updatedCount = 0;
  let deletedCount = 0;
  const diffs: RowDiffEntry[] = [];
  let truncated = false;

  const pushDiff = (entry: RowDiffEntry) => {
    if (diffs.length < maxDiffRows) diffs.push(entry);
    else truncated = true;
  };

  // Try PK-keyed matching first
  const canUsePk =
    pkCols.length > 0 &&
    before.every((r) => stableKeyOf(r, pkCols) !== null) &&
    after.every((r) => stableKeyOf(r, pkCols) !== null);

  if (canUsePk) {
    const beforeMap = new Map<string, Record<string, unknown>>();
    for (const r of before) beforeMap.set(stableKeyOf(r, pkCols)!, r);
    const afterMap = new Map<string, Record<string, unknown>>();
    for (const r of after) afterMap.set(stableKeyOf(r, pkCols)!, r);

    for (const [key, bRow] of beforeMap) {
      const aRow = afterMap.get(key);
      if (!aRow) {
        deletedCount++;
        pushDiff({ kind: "delete", table, key, keyColumns: pkCols, before: bRow });
      } else {
        const changed = rowsEqual(bRow, aRow);
        if (changed.length > 0) {
          updatedCount++;
          pushDiff({ kind: "update", table, key, keyColumns: pkCols, before: bRow, after: aRow, changedColumns: changed });
        }
      }
    }
    for (const [key, aRow] of afterMap) {
      if (!beforeMap.has(key)) {
        insertedCount++;
        pushDiff({ kind: "insert", table, key, keyColumns: pkCols, after: aRow });
      }
    }
    return { insertedCount, updatedCount, deletedCount, diffs, truncated };
  }

  // Fallback for tables without PK: multiset comparison by canonical JSON
  const beforeCounts = new Map<string, { row: Record<string, unknown>; count: number }>();
  for (const r of before) {
    const sig = JSON.stringify(r);
    const cur = beforeCounts.get(sig);
    if (cur) cur.count++;
    else beforeCounts.set(sig, { row: r, count: 1 });
  }

  const remainingAfter: Record<string, unknown>[] = [];
  for (const r of after) {
    const sig = JSON.stringify(r);
    const cur = beforeCounts.get(sig);
    if (cur && cur.count > 0) {
      cur.count--;
    } else {
      remainingAfter.push(r);
    }
  }

  const remainingBefore: Record<string, unknown>[] = [];
  for (const { row, count } of beforeCounts.values()) {
    for (let i = 0; i < count; i++) remainingBefore.push(row);
  }

  // If equal number of changed rows, pair them as updates; otherwise emit deletes & inserts
  if (remainingBefore.length > 0 && remainingBefore.length === remainingAfter.length) {
    for (let i = 0; i < remainingBefore.length; i++) {
      const bRow = remainingBefore[i]!;
      const aRow = remainingAfter[i]!;
      const changed = rowsEqual(bRow, aRow);
      updatedCount++;
      pushDiff({ kind: "update", table, before: bRow, after: aRow, changedColumns: changed });
    }
  } else {
    for (const bRow of remainingBefore) {
      deletedCount++;
      pushDiff({ kind: "delete", table, before: bRow });
    }
    for (const aRow of remainingAfter) {
      insertedCount++;
      pushDiff({ kind: "insert", table, after: aRow });
    }
  }

  return { insertedCount, updatedCount, deletedCount, diffs, truncated };
}
