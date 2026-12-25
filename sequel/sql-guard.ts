/**
 * Lexer-aware SQL statement splitter and read-only / mutation classifier.
 * Handles single/double/backtick/bracket quotes, Postgres $$dollar$$ quotes,
 * line comments (-- / #), and nested block comments (/* ... *\/), as each database reads them.
 */

import { DIALECT_META, type DbDialect } from "./model.ts";

export interface SqlAnalysis {
  statements: string[];
  kinds: string[];
  isReadOnly: boolean;
  isDdl: boolean;
  hasWrites: boolean;
  reason?: string;
}

export interface ParsedMutationTarget {
  kind: "INSERT" | "UPDATE" | "DELETE" | "DDL" | "OTHER";
  table?: string;
  schema?: string;
  whereClause?: string;
}

const READ_ONLY_LEADING = new Set([
  "SELECT",
  "VALUES",
  "SHOW",
  "DESCRIBE",
  "DESC",
  "EXPLAIN",
  "TABLE",
  "PRAGMA",
  "SUMMARIZE",
]);

const WRITE_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "REPLACE",
  "UPSERT",
  "CREATE",
  "ALTER",
  "DROP",
  "TRUNCATE",
  "RENAME",
  "GRANT",
  "REVOKE",
  "VACUUM",
  "REINDEX",
  "ATTACH",
  "DETACH",
  "COPY",
  "LOAD",
  "IMPORT",
  "CALL",
  "EXEC",
  "EXECUTE",
  "DO",
  "LOCK",
  "SET",
  "OPTIMIZE",
  "KILL",
]);

/** SQLite's pragmas that only read when given a value in parentheses, which for others is an assignment. */
const PRAGMAS_ABOUT_A_NAME = new Set([
  "TABLE_INFO",
  "TABLE_XINFO",
  "TABLE_LIST",
  "INDEX_LIST",
  "INDEX_INFO",
  "INDEX_XINFO",
  "FOREIGN_KEY_LIST",
  "FOREIGN_KEY_CHECK",
  "INTEGRITY_CHECK",
  "QUICK_CHECK",
  "STORAGE_INFO",
  "SHOW",
]);
const PRAGMAS_THAT_WRITE = new Set(["INCREMENTAL_VACUUM", "OPTIMIZE", "WAL_CHECKPOINT"]);

/** Reserved words that start a statement of their own in T-SQL, which needs no semicolon before them. */
const TSQL_STATEMENT_STARTS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "CREATE",
  "ALTER",
  "DROP",
  "TRUNCATE",
  "EXEC",
  "EXECUTE",
  "GRANT",
  "REVOKE",
  "DENY",
  "SET",
  "DECLARE",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "SAVE",
  "BACKUP",
  "RESTORE",
  "KILL",
  "SHUTDOWN",
  "RECONFIGURE",
  "DBCC",
  "USE",
  "IF",
  "WHILE",
  "WAITFOR",
  "WRITETEXT",
  "UPDATETEXT",
  "CHECKPOINT",
  "REVERT",
]);
const TSQL_STATEMENT_STARTS_OF_TWO_WORDS = new Set(["DISABLE TRIGGER", "ENABLE TRIGGER", "END CONVERSATION", "MOVE CONVERSATION", "SEND ON"]);
const TSQL_JOIN_HINTS = new Set(["MERGE JOIN", "MERGE UNION"]);
/** Query hints and a read of a file, which share a word with something that writes. */
const TSQL_READS_NAMED_LIKE_WRITES = /\bUSE\s+HINT\s*\(|\bUSE\s+PLAN\s+N?\s*''|\bOPENROWSET\s*\(\s*BULK\b/gi;
const TSQL_RUNS_ELSEWHERE = new Set(["OPENQUERY", "OPENROWSET", "OPENDATASOURCE"]);

const DDL_KEYWORDS = new Set(["CREATE", "ALTER", "DROP", "TRUNCATE", "RENAME"]);

export interface SqlGuardOptions {
  /** Treat `\\` as an escape inside `'...'`; on by default. */
  backslashEscapes?: boolean;
  /** Treat `\\` as an escape inside `E'...'`, where plain strings have none (PostgreSQL, DuckDB). */
  escapeStringPrefix?: boolean;
  /** Treat `\"` as an escaped double quote inside `"..."` strings (Apache Impala / MySQL ANSI_QUOTES=off). */
  doubleQuoteBackslashEscape?: boolean;
  /** Lex `` `name` `` as a quoted identifier; on by default. */
  backtickIdentifiers?: boolean;
  /** Treat `\\` as an escape inside `` `name` `` (ClickHouse). */
  backtickBackslashEscape?: boolean;
  /** Lex `[name]` as a quoted identifier (SQL Server, SQLite). Off by default so array/map subscripts like `mp["]--"]` stay parsed as expressions. */
  bracketIdentifiers?: boolean;
  /** Lex PostgreSQL `$tag$...$tag$` dollar-quoted strings (defaults to true unless `doubleQuoteBackslashEscape` is set). */
  dollarQuotes?: boolean;
  /** A block comment inside a block comment needs an end of its own. */
  nestedComments?: boolean;
  /** `#` starts a line comment. */
  hashComments?: boolean;
  /** `--` starts a comment only before whitespace, so `1 --1` is arithmetic (MySQL). */
  dashCommentNeedsSpace?: boolean;
  /** The server runs what is in a block comment that starts with `!` (MySQL, MariaDB). */
  executableComments?: boolean;
  /** Statements need no semicolon between them (SQL Server). */
  semicolonsOptional?: boolean;
  /** Functions, in lower case, whose call neither a read-only transaction nor a rollback holds back. */
  lastingFunctions?: ReadonlySet<string>;
}

/** PostgreSQL's and MariaDB's, whose sequences a rollback leaves where they were set. */
const SETS_A_SEQUENCE = "setval";
const MYSQL_LEXING: SqlGuardOptions = {
  doubleQuoteBackslashEscape: true,
  dollarQuotes: false,
  hashComments: true,
  dashCommentNeedsSpace: true,
  executableComments: true,
  lastingFunctions: new Set([SETS_A_SEQUENCE]),
};
/**
 * What PostgreSQL and its own extensions do outside the transaction: files, other sessions, the server's state and
 * replication, and SQL given as text, which this guard can't read. A function somebody wrote can still call any of them,
 * so this keeps an accident from happening, not a user from what their role allows.
 */
const POSTGRES_LASTING_FUNCTIONS: ReadonlySet<string> = new Set([
  ...["lo_import", "lo_export", "pg_file_write", "pg_file_rename", "pg_file_unlink", "pg_file_sync"],
  ...["dblink", "dblink_exec", "dblink_open", "dblink_send_query", "query_to_xml", "query_to_xmlschema", "query_to_xml_and_xmlschema"],
  ...["pg_terminate_backend", "pg_cancel_backend", "pg_reload_conf", "pg_rotate_logfile", "pg_promote"],
  ...["pg_switch_wal", "pg_create_restore_point", "pg_start_backup", "pg_stop_backup", "pg_backup_start", "pg_backup_stop", "pg_wal_replay_pause", "pg_wal_replay_resume"],
  ...["pg_create_physical_replication_slot", "pg_create_logical_replication_slot", "pg_copy_physical_replication_slot", "pg_copy_logical_replication_slot"],
  ...["pg_drop_replication_slot", "pg_replication_slot_advance", "pg_logical_slot_get_changes", "pg_logical_slot_get_binary_changes", "pg_logical_emit_message"],
  ...["pg_stat_reset", "pg_stat_reset_shared", "pg_stat_reset_single_table_counters", "pg_stat_reset_single_function_counters", "pg_stat_reset_slru", "pg_stat_reset_replication_slot"],
  ...["pg_stat_reset_subscription_stats", "pg_stat_statements_reset"],
  SETS_A_SEQUENCE,
]);
const POSTGRES_LEXING: SqlGuardOptions = { backslashEscapes: false, escapeStringPrefix: true, backtickIdentifiers: false, dollarQuotes: true, nestedComments: true };
const SQLITE_LEXING: SqlGuardOptions = { backslashEscapes: false, bracketIdentifiers: true, dollarQuotes: false };

/** Where each database ends a string, a comment and a statement: a guard that reads them differently can miss a write. */
export const SQL_LEXING: Record<DbDialect, SqlGuardOptions> = {
  postgres: { ...POSTGRES_LEXING, lastingFunctions: POSTGRES_LASTING_FUNCTIONS },
  duckdb: POSTGRES_LEXING,
  mysql: MYSQL_LEXING,
  mariadb: MYSQL_LEXING,
  sqlite: SQLITE_LEXING,
  libsql: SQLITE_LEXING,
  clickhouse: { doubleQuoteBackslashEscape: true, backtickBackslashEscape: true, dollarQuotes: true, hashComments: true, nestedComments: true },
  impala: { doubleQuoteBackslashEscape: true },
  mssql: { backslashEscapes: false, backtickIdentifiers: false, bracketIdentifiers: true, dollarQuotes: false, nestedComments: true, semicolonsOptional: true },
};

interface SqlPiece {
  /** `unclear` is a comment the server may run, or a comment or quote that has no end here or may end elsewhere on the server. */
  kind: "code" | "comment" | "string" | "identifier" | "unclear";
  start: number;
  end: number;
}

const IDENTIFIER_CHAR = /[A-Za-z0-9_$\u0080-\uFFFF]/;
/** Whitespace and line comments up to the next string. */
const NEXT_STRING = /(?:\s|--[^\r\n]*[\r\n])*'/y;
/** MySQL's own idea of what may follow `--` in a comment: a space or a control character, or nothing. */
const SPACE_TO_MYSQL = /^[\x00-\x20\x7f]?$/;
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/y;

function endOfQuoted(sql: string, from: number, quote: string, backslashEscapes: boolean): number | null {
  let i = from;
  while (i < sql.length) {
    if (backslashEscapes && sql[i] === "\\") i += 2;
    else if (sql[i] !== quote) i++;
    else if (sql[i + 1] === quote) i += 2;
    else return i + 1;
  }
  return null;
}

function endOfBlockComment(sql: string, start: number, nested: boolean): number | null {
  let depth = 1;
  let i = start + 2;
  while (i < sql.length) {
    if (sql.startsWith("*/", i)) {
      i += 2;
      if (--depth === 0) return i;
    } else if (nested && sql.startsWith("/*", i)) {
      depth++;
      i += 2;
    } else i++;
  }
  return null;
}

/** The piece up to its end, or, with no end, to the end of the SQL: the server may have found one. */
function pieceUpTo(sql: string, kind: SqlPiece["kind"], start: number, end: number | null): SqlPiece {
  return end === null ? { kind: "unclear", start, end: sql.length } : { kind, start, end };
}

/** Servers disagree on whether a carriage return alone ends a line comment, so one in it makes the comment unclear. */
function lineCommentAt(sql: string, start: number): SqlPiece {
  const newline = sql.indexOf("\n", start);
  const end = newline === -1 ? sql.length : newline;
  return { kind: /\r(?!$)/.test(sql.slice(start, end)) ? "unclear" : "comment", start, end };
}

function isEscapeString(sql: string, quoteAt: number): boolean {
  return /e/i.test(sql[quoteAt - 1] ?? "") && !IDENTIFIER_CHAR.test(sql[quoteAt - 2] ?? "");
}

/** PostgreSQL reads a string on the next line as more of the one before it, with the escapes of the first. */
function goesOnInNextLine(sql: string, end: number): boolean {
  NEXT_STRING.lastIndex = end;
  return /[\r\n]/.test(NEXT_STRING.exec(sql)?.[0] ?? "");
}

function singleQuotedAt(sql: string, start: number, options: SqlGuardOptions): SqlPiece {
  const isEscaped = Boolean(options.escapeStringPrefix && isEscapeString(sql, start));
  const string = pieceUpTo(sql, "string", start, endOfQuoted(sql, start + 1, "'", (options.backslashEscapes ?? true) || isEscaped));
  return isEscaped && goesOnInNextLine(sql, string.end) ? { ...string, kind: "unclear" } : string;
}

function dollarQuotedAt(sql: string, start: number): SqlPiece | null {
  if (IDENTIFIER_CHAR.test(sql[start - 1] ?? "")) return null;
  DOLLAR_TAG.lastIndex = start;
  const tag = DOLLAR_TAG.exec(sql)?.[0];
  if (!tag) return null;
  const close = sql.indexOf(tag, start + tag.length);
  return pieceUpTo(sql, "string", start, close === -1 ? null : close + tag.length);
}

/** The comment, string or quoted identifier that starts here, or null for plain SQL. */
function quotedPieceAt(sql: string, start: number, options: SqlGuardOptions): SqlPiece | null {
  switch (sql[start]) {
    case "-":
      if (sql[start + 1] !== "-" || (options.dashCommentNeedsSpace && !SPACE_TO_MYSQL.test(sql[start + 2] ?? ""))) return null;
      return lineCommentAt(sql, start);
    case "#":
      return options.hashComments ? lineCommentAt(sql, start) : null;
    case "/": {
      if (sql[start + 1] !== "*") return null;
      const runs = options.executableComments && /^M?!/.test(sql.slice(start + 2, start + 4));
      return pieceUpTo(sql, runs ? "unclear" : "comment", start, endOfBlockComment(sql, start, options.nestedComments ?? false));
    }
    case "'":
      return singleQuotedAt(sql, start, options);
    case '"':
      return pieceUpTo(sql, "identifier", start, endOfQuoted(sql, start + 1, '"', options.doubleQuoteBackslashEscape ?? false));
    case "`":
      return (options.backtickIdentifiers ?? true) ? pieceUpTo(sql, "identifier", start, endOfQuoted(sql, start + 1, "`", options.backtickBackslashEscape ?? false)) : null;
    case "[":
      return options.bracketIdentifiers ? pieceUpTo(sql, "identifier", start, endOfQuoted(sql, start + 1, "]", false)) : null;
    case "$":
      return (options.dollarQuotes ?? !options.doubleQuoteBackslashEscape) ? dollarQuotedAt(sql, start) : null;
    default:
      return null;
  }
}

function piecesOf(sql: string, options: SqlGuardOptions): SqlPiece[] {
  const pieces: SqlPiece[] = [];
  let codeStart = 0;
  let i = 0;
  while (i < sql.length) {
    const quoted = quotedPieceAt(sql, i, options);
    if (!quoted) {
      i++;
      continue;
    }
    if (quoted.start > codeStart) pieces.push({ kind: "code", start: codeStart, end: quoted.start });
    pieces.push(quoted);
    i = codeStart = quoted.end;
  }
  if (codeStart < sql.length) pieces.push({ kind: "code", start: codeStart, end: sql.length });
  return pieces;
}

/** Splits a SQL script into individual statements ignoring semicolons inside quotes/comments. */
export function splitStatements(sql: string, options: SqlGuardOptions = {}): string[] {
  const semicolons = piecesOf(sql, options)
    .filter(({ kind }) => kind === "code")
    .flatMap(({ start, end }) => [...sql.slice(start, end).matchAll(/;/g)].map(({ index }) => start + index));
  return [...semicolons, sql.length].map((end, nth) => sql.slice(nth === 0 ? 0 : semicolons[nth - 1]! + 1, end).trim()).filter(Boolean);
}

function stripSql(sql: string, options: SqlGuardOptions & { maskQuotedIdentifiers: boolean }): string {
  return piecesOf(sql, options)
    .map(({ kind, start, end }) => {
      if (kind === "string") return " '' ";
      if (kind === "code") return sql.slice(start, end);
      if (kind === "identifier") return options.maskQuotedIdentifiers ? " __id__ " : sql.slice(start, end);
      return " ";
    })
    .join("");
}

/** Strips comments and string literals while keeping quoted identifiers intact (e.g. for target-table extraction). */
export function stripCommentsAndLiterals(sql: string, options: SqlGuardOptions = {}): string {
  return stripSql(sql, { ...options, maskQuotedIdentifiers: false });
}

/** MySQL's and others' text and number functions that share their name with a statement. */
const FUNCTIONS_NAMED_LIKE_WRITES = /\b(?:REPLACE|INSERT|TRUNCATE)\s*\(/gi;

/** Extracts top-level keyword tokens from a statement, ignoring comments, string literals, and quoted identifiers. */
function statementTokens(stmt: string, options: SqlGuardOptions = {}): string[] {
  return wordsOf(stripSql(stmt, { ...options, maskQuotedIdentifiers: true }));
}

function wordsOf(stripped: string): string[] {
  return stripped
    .replace(FUNCTIONS_NAMED_LIKE_WRITES, "(")
    .split(/[^A-Za-z0-9_]+/)
    .filter(Boolean)
    .map((t) => t.toUpperCase());
}

const CALLED_FUNCTION = /(?<![\w$\u0080-\uFFFF])"?([A-Za-z_][\w$]*)"?\s*\(/g;

/** The first function a statement calls that would act for good whatever becomes of the transaction. */
function lastingFunctionIn(stmt: string, options: SqlGuardOptions): string | undefined {
  if (!options.lastingFunctions) return undefined;
  const called = [...stripCommentsAndLiterals(stmt, options).matchAll(CALLED_FUNCTION)].map(([, name]) => name!.toLowerCase());
  return called.find((name) => options.lastingFunctions!.has(name));
}

/** What in a T-SQL query would write or run a statement of its own, or null for a plain read. */
function tsqlSideEffect(stmt: string, options: SqlGuardOptions): { kind: string; reason: string } | null {
  const tokens = wordsOf(stripSql(stmt, { ...options, maskQuotedIdentifiers: true }).replace(TSQL_READS_NAMED_LIKE_WRITES, "("));
  for (const [nth, token] of tokens.entries()) {
    const withNext = `${token} ${tokens[nth + 1]}`;
    if ((TSQL_STATEMENT_STARTS.has(token) && !TSQL_JOIN_HINTS.has(withNext)) || TSQL_STATEMENT_STARTS_OF_TWO_WORDS.has(withNext)) {
      return { kind: token, reason: `SQL Server runs "${token}" as a statement of its own, even with no semicolon before it.` };
    }
    if (TSQL_RUNS_ELSEWHERE.has(token)) {
      return { kind: token, reason: `${token} runs SQL on another server, where it can write.` };
    }
  }
  return null;
}

const PRAGMA_NAME = /^\s*PRAGMA\s*(?:(?:"[^"]*"|`[^`]*`|\[[^\]]*\]|\w+)\s*\.\s*)?("[^"]*"|`[^`]*`|\[[^\]]*\]|\w+)/i;

/** The pragma's name in capitals, without its schema and quotes; null for one written in a way that isn't clear. */
function pragmaName(stmt: string, options: SqlGuardOptions): string | null {
  const name = PRAGMA_NAME.exec(stripSql(stmt, { ...options, maskQuotedIdentifiers: false }))?.[1];
  return name?.replace(/^\W|\W$/g, "").toUpperCase() ?? null;
}

function classifyPragma(stmt: string, options: SqlGuardOptions): { kind: string; readOnly: boolean; isDdl: boolean; reason?: string } {
  const stripped = stripSql(stmt, { ...options, maskQuotedIdentifiers: true });
  const name = pragmaName(stmt, options);
  const assigns = stripped.includes("=") || (stripped.includes("(") && !(name && PRAGMAS_ABOUT_A_NAME.has(name)));
  if (assigns || name === null || PRAGMAS_THAT_WRITE.has(name)) {
    return { kind: "PRAGMA_WRITE", readOnly: false, isDdl: false, reason: "This PRAGMA changes a setting or the database." };
  }
  return { kind: "PRAGMA", readOnly: true, isDdl: false };
}

/** Classifies a single SQL statement and verifies whether it is strictly read-only. */
function classifySingle(stmt: string, options: SqlGuardOptions = {}): { kind: string; readOnly: boolean; isDdl: boolean; reason?: string } {
  const tokens = statementTokens(stmt, options);
  if (tokens.length === 0) return { kind: "EMPTY", readOnly: true, isDdl: false };

  const first = tokens[0]!;
  if (options.semicolonsOptional && !TSQL_STATEMENT_STARTS.has(first)) {
    const sideEffect = tsqlSideEffect(stmt, options);
    if (sideEffect) return { ...sideEffect, readOnly: false, isDdl: DDL_KEYWORDS.has(sideEffect.kind) };
  }

  // A T-SQL batch can call a stored procedure by its name alone, whatever word that is.
  const leadsRead = options.semicolonsOptional ? first === "SELECT" : READ_ONLY_LEADING.has(first);

  if (first === "PRAGMA" && leadsRead) return classifyPragma(stmt, options);

  if (first === "WITH") {
    // CTEs can wrap data-modifying statements (WITH x AS (...) DELETE/UPDATE/INSERT/UPSERT ...)
    const mutating = tokens.find((t) => WRITE_KEYWORDS.has(t));
    if (mutating) {
      return {
        kind: mutating,
        readOnly: false,
        isDdl: DDL_KEYWORDS.has(mutating),
        reason: `CTE contains write keyword "${mutating}".`,
      };
    }
  }

  const explains = leadsRead && ["EXPLAIN", "DESCRIBE", "DESC"].includes(first);
  const runsIt = !explains || tokens.includes("ANALYZE") || tokens.includes("ANALYSE");
  if ((first === "WITH" || leadsRead) && runsIt && tokens.includes("INTO")) {
    return { kind: "SELECT_INTO", readOnly: false, isDdl: true, reason: "SELECT INTO creates a table or a file." };
  }
  const lastingFunction = (first === "WITH" || leadsRead) && runsIt ? lastingFunctionIn(stmt, options) : undefined;
  if (lastingFunction) {
    return { kind: lastingFunction.toUpperCase(), readOnly: false, isDdl: false, reason: `What ${lastingFunction}() does lasts even in a read-only transaction.` };
  }
  if (first === "WITH") return { kind: "SELECT", readOnly: true, isDdl: false };

  const explainedWrite = explains && runsIt && tokens.slice(1).find((t) => WRITE_KEYWORDS.has(t));
  if (explainedWrite) {
    return {
      kind: "EXPLAIN_WRITE",
      readOnly: false,
      isDdl: DDL_KEYWORDS.has(explainedWrite),
      reason: `EXPLAIN ANALYZE on a ${explainedWrite} statement executes the write.`,
    };
  }

  if (leadsRead) {
    return { kind: first, readOnly: true, isDdl: false };
  }

  return {
    kind: first,
    readOnly: false,
    isDdl: DDL_KEYWORDS.has(first),
    reason: `Statement starts with "${first}", which is not a read-only query.`,
  };
}

const UNCLEAR_PIECE = "A comment or quote in this SQL has no end, or may end or run differently on the server: close every quote and leave the comments out.";

const hasUnclearPiece = (sql: string, options: SqlGuardOptions) => piecesOf(sql, options).some(({ kind }) => kind === "unclear");

/** Analyzes an entire SQL input for read-only safety and statement kinds. */
export function analyzeSql(sql: string, options: SqlGuardOptions = {}): SqlAnalysis {
  const statements = splitStatements(sql, options);
  if (statements.length === 0) {
    return { statements: [], kinds: [], isReadOnly: false, isDdl: false, hasWrites: false, reason: "SQL query is empty." };
  }

  const kinds: string[] = [];
  let isReadOnly = true;
  let isDdl = false;
  let hasWrites = false;
  let reason: string | undefined;

  if (hasUnclearPiece(sql, options)) {
    isReadOnly = false;
    hasWrites = true;
    reason = UNCLEAR_PIECE;
  }

  for (const stmt of statements) {
    const info = classifySingle(stmt, options);
    kinds.push(info.kind);
    if (!info.readOnly) {
      isReadOnly = false;
      hasWrites = true;
      reason ??= info.reason;
    }
    if (info.isDdl) isDdl = true;
  }

  return { statements, kinds, isReadOnly, isDdl, hasWrites, reason };
}

const ROLLED_BACK_BY_MYSQL = new Set(["INSERT", "UPDATE", "DELETE", "REPLACE", "SELECT", "WITH"]);
/** The first words of what a dry run takes back. Anything else can end the transaction, write a file or bring code that does. */
const TAKEN_BACK: Partial<Record<DbDialect, Set<string>>> = {
  postgres: new Set([
    ...["INSERT", "UPDATE", "DELETE", "MERGE", "TRUNCATE", "SELECT", "WITH", "VALUES", "TABLE"],
    ...["CREATE", "ALTER", "DROP", "COMMENT", "GRANT", "REVOKE", "REFRESH", "REINDEX", "ANALYZE", "LOCK", "SET", "RESET"],
  ]),
  mysql: ROLLED_BACK_BY_MYSQL,
  mariadb: ROLLED_BACK_BY_MYSQL,
  duckdb: new Set(["INSERT", "UPDATE", "DELETE", "MERGE", "TRUNCATE", "SELECT", "WITH", "VALUES", "FROM", "CREATE", "ALTER", "DROP", "COMMENT"]),
};
const CHANGES_THE_SCHEMA = /^(?:CREATE|ALTER|DROP) /;
/** Leaves out what runs or loads code, as a function or an extension does, and DuckDB's secrets, which are files. */
const CHANGES_THE_SCHEMA_ALONE =
  /^\w+(?: OR REPLACE)?(?: (?:GLOBAL|LOCAL|TEMP|TEMPORARY|UNLOGGED|UNIQUE|RECURSIVE|MATERIALIZED|CONSTRAINT))* (?:TABLE|INDEX|VIEW|SEQUENCE|TYPE|DOMAIN|SCHEMA|TRIGGER|POLICY|RULE|ROLE|STATISTICS|PUBLICATION)\b/;
const WRITES_A_FILE_ON_MYSQL = new Set(["OUTFILE", "DUMPFILE"]);
/** The only statements of SQLite that reach files other than the copy a dry run works on. */
const REACHES_PAST_A_SQLITE_COPY = new Set(["ATTACH", "VACUUM"]);
const LASTING_ON_SQL_SERVER = new Set([
  "COMMIT",
  "ROLLBACK",
  "EXEC",
  "EXECUTE",
  "KILL",
  "SHUTDOWN",
  "RECONFIGURE",
  "BACKUP",
  "RESTORE",
  "DBCC",
  "CHECKPOINT",
  ...TSQL_RUNS_ELSEWHERE,
]);
function lastingWordOf(stmt: string, dialect: DbDialect, options: SqlGuardOptions): string | undefined {
  const words = statementTokens(stmt, options);
  const first = words[0];
  if (first === undefined) return undefined;
  if (dialect === "sqlite") return REACHES_PAST_A_SQLITE_COPY.has(first) ? first : undefined;
  if (dialect === "mssql") return TSQL_STATEMENT_STARTS.has(first) || first === "SELECT" || first === "WITH" ? words.find((word) => LASTING_ON_SQL_SERVER.has(word)) : first;
  if (!TAKEN_BACK[dialect]?.has(first)) return first;
  // DuckDB's UPDATE EXTENSIONS downloads files.
  if (first === "UPDATE" && !words.includes("SET")) return first;
  const text = words.join(" ");
  if (CHANGES_THE_SCHEMA.test(text) && !CHANGES_THE_SCHEMA_ALONE.test(text)) return words.slice(0, words[1] === "OR" ? 4 : 2).join(" ");
  const isMySql = dialect === "mysql" || dialect === "mariadb";
  const writesAFile = isMySql ? words.find((word) => WRITES_A_FILE_ON_MYSQL.has(word)) : undefined;
  if (writesAFile) return writesAFile;
  return lastingFunctionIn(stmt, options);
}

/** Why a dry run, which rolls back or works on a copy, could still change something for good; null when it can't. */
export function whyNotDryRun(sql: string, dialect: DbDialect, options: SqlGuardOptions = SQL_LEXING[dialect]): string | null {
  if (hasUnclearPiece(sql, options)) return UNCLEAR_PIECE;
  const word = splitStatements(sql, options)
    .map((stmt) => lastingWordOf(stmt, dialect, options))
    .find((lasting) => lasting !== undefined);
  return word === undefined ? null : `${DIALECT_META[dialect].label} can't always take back what ${word} does once it has run.`;
}

/** Extracts target table and optional WHERE clause from a DML statement for dry-run row diffing. */
export function parseMutationTarget(stmt: string, options: SqlGuardOptions): ParsedMutationTarget {
  const cleaned = stripCommentsAndLiterals(stmt, options).trim();
  const identPart = `(?:(?:"([^"]+)"|\`([^\`]+)\`|\\[([^\\]]+)\\]|([A-Za-z_][A-Za-z0-9_$]*))(?:\\s*\\.\\s*(?:"([^"]+)"|\`([^\`]+)\`|\\[([^\\]]+)\\]|([A-Za-z_][A-Za-z0-9_$]*)))?)`;

  const extractRef = (m: RegExpExecArray, offset = 1): { schema?: string; table?: string } => {
    const p1 = m[offset] || m[offset + 1] || m[offset + 2] || m[offset + 3];
    const p2 = m[offset + 4] || m[offset + 5] || m[offset + 6] || m[offset + 7];
    if (p2) return { schema: p1, table: p2 };
    return { table: p1 };
  };

  const insertMatch = new RegExp(`^INSERT\\s+(?:OR\\s+\\w+\\s+|IGNORE\\s+)?INTO\\s+${identPart}`, "i").exec(cleaned);
  if (insertMatch) {
    return { kind: "INSERT", ...extractRef(insertMatch) };
  }

  const updateMatch = new RegExp(`^UPDATE\\s+(?:OR\\s+\\w+\\s+|IGNORE\\s+|ONLY\\s+)?${identPart}`, "i").exec(cleaned);
  if (updateMatch) {
    return { kind: "UPDATE", ...extractRef(updateMatch), whereClause: extractWhereClause(stmt, options) };
  }

  const deleteMatch = new RegExp(`^DELETE\\s+FROM\\s+(?:ONLY\\s+)?${identPart}`, "i").exec(cleaned);
  if (deleteMatch) {
    return { kind: "DELETE", ...extractRef(deleteMatch), whereClause: extractWhereClause(stmt, options) };
  }

  const ddlMatch = new RegExp(`^(?:CREATE|ALTER|DROP|TRUNCATE)\\s+(?:TABLE|VIEW|INDEX|SCHEMA|DATABASE)?\\s*(?:IF\\s+(?:NOT\\s+)?EXISTS\\s+)?${identPart}`, "i").exec(
    cleaned,
  );
  if (ddlMatch) {
    return { kind: "DDL", ...extractRef(ddlMatch) };
  }

  return { kind: "OTHER" };
}

function extractWhereClause(rawStmt: string, options: SqlGuardOptions): string | undefined {
  // Find top-level WHERE outside parentheses and quotes, up to RETURNING / ORDER BY / LIMIT / ;
  const upper = stripCommentsAndLiterals(rawStmt, options).toUpperCase();
  const idx = upper.search(/\bWHERE\b/);
  if (idx === -1) return undefined;
  // Locate the same WHERE in rawStmt cleanly via regex on raw statement stripped only of leading comments
  const m = /\bWHERE\b([\s\S]*?)(?:\bRETURNING\b|\bORDER\s+BY\b|\bLIMIT\b|;|$)/i.exec(rawStmt);
  return m?.[1]?.trim() || undefined;
}
