import type {
  ConnectionSecret,
  DbDialect,
  DryRunMode,
  ExplainPlan,
  QueryResult,
  RowDiffEntry,
  SchemaInfo,
} from "../model.ts";

export interface QueryOptions {
  maxRows?: number;
  timeoutMs?: number;
}

export interface DryRunResult {
  dryRunMode: DryRunMode;
  caveats: string[];
  affectedTables: string[];
  insertedCount: number;
  updatedCount: number;
  deletedCount: number;
  affectedRows: number;
  rowDiffs: RowDiffEntry[];
  truncated: boolean;
}

/** What a proposal shows when it can't be tried without changing something for good. */
export function previewOnly(affectedTables: string[], whyNotTried: string): DryRunResult {
  return {
    dryRunMode: "preview-only",
    caveats: [whyNotTried, "The dry run was skipped, so nothing has run yet. Review the SQL carefully before clicking Apply."],
    affectedTables,
    insertedCount: 0,
    updatedCount: 0,
    deletedCount: 0,
    affectedRows: 0,
    rowDiffs: [],
    truncated: false,
  };
}

export interface ApplyResult {
  affectedRows: number;
  message: string;
}

/** Unified interface implemented by every database dialect driver in Sequel. */
export interface DbAdapter {
  readonly dialect: DbDialect;
  testConnection(conn: ConnectionSecret): Promise<{ ok: boolean; version?: string; latencyMs: number }>;
  introspectSchema(conn: ConnectionSecret): Promise<SchemaInfo>;
  runReadOnlyQuery(conn: ConnectionSecret, sql: string, options?: QueryOptions): Promise<QueryResult>;
  explainQuery(conn: ConnectionSecret, sql: string, options?: { analyze?: boolean }): Promise<ExplainPlan>;
  dryRunMutation(conn: ConnectionSecret, sql: string, options?: { maxDiffRows?: number }): Promise<DryRunResult>;
  applyMutation(conn: ConnectionSecret, sql: string): Promise<ApplyResult>;
  /** Closes what the adapter keeps open for this one connection. */
  release?(conn: ConnectionSecret): Promise<void>;
  close?(): Promise<void>;
}
