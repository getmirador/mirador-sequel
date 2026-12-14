import type { RowDiffEntry } from "../sequel/model.ts";

export interface DiffTableLayout {
  table: string;
  rows: RowDiffEntry[];
  keyColumns: string[];
  changedColumns: string[];
  unchangedColumns: string[];
}

function columnsOf(row: RowDiffEntry): string[] {
  return [...new Set([...Object.keys(row.before ?? {}), ...Object.keys(row.after ?? {})])];
}

function changedColumnsOf(row: RowDiffEntry): string[] {
  return row.kind === "update" ? (row.changedColumns ?? []) : columnsOf(row);
}

function identifyingColumns(rows: RowDiffEntry[], allColumns: string[]): string[] {
  const primaryKey = [...new Set(rows.flatMap((row) => row.keyColumns ?? []))].filter((column) => allColumns.includes(column));
  return primaryKey.length > 0 ? primaryKey : allColumns.slice(0, 1);
}

function layoutTable(table: string, rows: RowDiffEntry[]): DiffTableLayout {
  const allColumns = [...new Set(rows.flatMap(columnsOf))];
  const keyColumns = identifyingColumns(rows, allColumns);
  const updated = new Set(rows.flatMap((row) => (row.kind === "update" ? (row.changedColumns ?? []) : [])));
  const changed = new Set(rows.flatMap(changedColumnsOf));
  const otherColumns = allColumns.filter((column) => !keyColumns.includes(column));
  return {
    table,
    rows,
    keyColumns,
    changedColumns: [
      ...otherColumns.filter((column) => updated.has(column)),
      ...otherColumns.filter((column) => changed.has(column) && !updated.has(column)),
    ],
    unchangedColumns: otherColumns.filter((column) => !changed.has(column)),
  };
}

/** One layout per affected table: its key columns, then the columns updates changed, then the rest of inserted or deleted rows, then the unchanged rest. */
export function layoutDiffTables(diffs: RowDiffEntry[]): DiffTableLayout[] {
  const tables = [...new Set(diffs.map((row) => row.table))];
  return tables.map((table) => layoutTable(table, diffs.filter((row) => row.table === table)));
}
