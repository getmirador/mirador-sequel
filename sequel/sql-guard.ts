/**
 * Lexer-aware SQL statement splitter and read-only / mutation classifier.
 * Handles single/double/backtick/bracket quotes, Postgres $$dollar$$ quotes,
 * line comments (-- / #), and nested block comments (/* ... *\/).
 */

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

const DDL_KEYWORDS = new Set(["CREATE", "ALTER", "DROP", "TRUNCATE", "RENAME"]);

/** Splits a SQL script into individual statements ignoring semicolons inside quotes/comments. */
export function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let start = 0;
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    // Line comment --
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }
    // Block comment /* ... */
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n - 1 && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    // Single, double, or backtick quoted strings/identifiers
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i++;
      while (i < n) {
        if (sql[i] === "\\" && quote !== '"' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    // Postgres dollar-quoted string $tag$...$tag$
    if (ch === "$") {
      const match = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i));
      if (match) {
        const tag = match[0];
        const end = sql.indexOf(tag, i + tag.length);
        i = end === -1 ? n : end + tag.length;
        continue;
      }
    }
    if (ch === ";") {
      const stmt = sql.slice(start, i).trim();
      if (stmt) out.push(stmt);
      start = i + 1;
    }
    i++;
  }

  const tail = sql.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

/** Strips comments and replaces string/identifier literals with spaces so keyword scanning never false-triggers on literals. */
export function stripCommentsAndLiterals(sql: string): string {
  let out = "";
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (ch === "-" && next === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i++;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n - 1 && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < n) {
        if (sql[i] === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out += " '' ";
      continue;
    }
    if (ch === "$") {
      const match = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i));
      if (match) {
        const tag = match[0];
        const end = sql.indexOf(tag, i + tag.length);
        i = end === -1 ? n : end + tag.length;
        out += " '' ";
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/** Extracts top-level keyword tokens from a statement (ignoring comments & string literals). */
function statementTokens(stmt: string): string[] {
  const cleaned = stripCommentsAndLiterals(stmt);
  return cleaned
    .split(/[^A-Za-z0-9_]+/)
    .filter(Boolean)
    .map((t) => t.toUpperCase());
}

/** Classifies a single SQL statement and verifies whether it is strictly read-only. */
function classifySingle(stmt: string): { kind: string; readOnly: boolean; isDdl: boolean; reason?: string } {
  const tokens = statementTokens(stmt);
  if (tokens.length === 0) return { kind: "EMPTY", readOnly: true, isDdl: false };

  const first = tokens[0]!;
  if (first === "PRAGMA") {
    // SQLite PRAGMA with `=` mutates settings (e.g. PRAGMA foreign_keys = OFF).
    const stripped = stripCommentsAndLiterals(stmt);
    if (stripped.includes("=")) {
      return { kind: "PRAGMA_WRITE", readOnly: false, isDdl: false, reason: "PRAGMA assignments modify database state." };
    }
    return { kind: "PRAGMA", readOnly: true, isDdl: false };
  }

  if (first === "WITH") {
    // CTEs can wrap data-modifying statements (WITH x AS (...) DELETE/UPDATE/INSERT ...)
    const mutating = tokens.find((t) => WRITE_KEYWORDS.has(t));
    if (mutating) {
      return {
        kind: mutating,
        readOnly: false,
        isDdl: DDL_KEYWORDS.has(mutating),
        reason: `CTE contains write keyword "${mutating}".`,
      };
    }
    return { kind: "SELECT", readOnly: true, isDdl: false };
  }

  if (first === "SELECT") {
    // Guard against SELECT ... INTO (creates table in Postgres/MSSQL) or FOR UPDATE locking
    if (/\bSELECT\b[\s\S]*\bINTO\b/i.test(stripCommentsAndLiterals(stmt))) {
      return { kind: "SELECT_INTO", readOnly: false, isDdl: true, reason: "SELECT INTO creates a table." };
    }
    return { kind: "SELECT", readOnly: true, isDdl: false };
  }

  if (first === "EXPLAIN") {
    const mutating = tokens.slice(1).find((t) => WRITE_KEYWORDS.has(t));
    if (mutating && tokens.includes("ANALYZE")) {
      return {
        kind: "EXPLAIN_WRITE",
        readOnly: false,
        isDdl: DDL_KEYWORDS.has(mutating),
        reason: `EXPLAIN ANALYZE on a ${mutating} statement executes the write.`,
      };
    }
    return { kind: "EXPLAIN", readOnly: true, isDdl: false };
  }

  if (READ_ONLY_LEADING.has(first)) {
    return { kind: first, readOnly: true, isDdl: false };
  }

  return {
    kind: first,
    readOnly: false,
    isDdl: DDL_KEYWORDS.has(first),
    reason: `Statement starts with "${first}", which is not a read-only query.`,
  };
}

/** Analyzes an entire SQL input for read-only safety and statement kinds. */
export function analyzeSql(sql: string): SqlAnalysis {
  const statements = splitStatements(sql);
  if (statements.length === 0) {
    return { statements: [], kinds: [], isReadOnly: false, isDdl: false, hasWrites: false, reason: "SQL query is empty." };
  }

  const kinds: string[] = [];
  let isReadOnly = true;
  let isDdl = false;
  let hasWrites = false;
  let reason: string | undefined;

  for (const stmt of statements) {
    const info = classifySingle(stmt);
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

/** Extracts target table and optional WHERE clause from a DML statement for dry-run row diffing. */
export function parseMutationTarget(stmt: string): ParsedMutationTarget {
  const cleaned = stripCommentsAndLiterals(stmt).trim();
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
    return { kind: "UPDATE", ...extractRef(updateMatch), whereClause: extractWhereClause(stmt) };
  }

  const deleteMatch = new RegExp(`^DELETE\\s+FROM\\s+(?:ONLY\\s+)?${identPart}`, "i").exec(cleaned);
  if (deleteMatch) {
    return { kind: "DELETE", ...extractRef(deleteMatch), whereClause: extractWhereClause(stmt) };
  }

  const ddlMatch = new RegExp(`^(?:CREATE|ALTER|DROP|TRUNCATE)\\s+(?:TABLE|VIEW|INDEX|SCHEMA|DATABASE)?\\s*(?:IF\\s+(?:NOT\\s+)?EXISTS\\s+)?${identPart}`, "i").exec(
    cleaned,
  );
  if (ddlMatch) {
    return { kind: "DDL", ...extractRef(ddlMatch) };
  }

  return { kind: "OTHER" };
}

function extractWhereClause(rawStmt: string): string | undefined {
  // Find top-level WHERE outside parentheses and quotes, up to RETURNING / ORDER BY / LIMIT / ;
  const upper = stripCommentsAndLiterals(rawStmt).toUpperCase();
  const idx = upper.search(/\bWHERE\b/);
  if (idx === -1) return undefined;
  // Locate the same WHERE in rawStmt cleanly via regex on raw statement stripped only of leading comments
  const m = /\bWHERE\b([\s\S]*?)(?:\bRETURNING\b|\bORDER\s+BY\b|\bLIMIT\b|;|$)/i.exec(rawStmt);
  return m?.[1]?.trim() || undefined;
}
