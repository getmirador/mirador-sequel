import type { DbDialect, ExplainNode, ExplainPlan } from "./model.ts";

/** Parses PostgreSQL `EXPLAIN (FORMAT JSON)` output into a unified visual plan tree. */
export function parsePostgresExplain(rawJson: unknown, analyzed: boolean): ExplainPlan {
  const warnings: string[] = [];
  let idSeq = 1;

  const list = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
  const top = Array.isArray(list) ? list[0] : list;
  const planObj = (top && typeof top === "object" ? (top as Record<string, unknown>).Plan : null) as Record<string, unknown> | null;
  const execTime = top && typeof top === "object" && typeof (top as Record<string, unknown>)["Execution Time"] === "number"
    ? Number((top as Record<string, unknown>)["Execution Time"])
    : null;

  const visit = (node: Record<string, unknown>): ExplainNode => {
    const op = String(node["Node Type"] ?? "Node");
    const relation = typeof node["Relation Name"] === "string" ? node["Relation Name"] : undefined;
    const index = typeof node["Index Name"] === "string" ? node["Index Name"] : undefined;
    const cost = typeof node["Total Cost"] === "number" ? node["Total Cost"] : null;
    const estRows = typeof node["Plan Rows"] === "number" ? node["Plan Rows"] : null;
    const actualRows = typeof node["Actual Rows"] === "number" ? node["Actual Rows"] : null;
    const actualTimeMs = typeof node["Actual Total Time"] === "number" ? node["Actual Total Time"] : null;

    const detailParts: string[] = [];
    if (typeof node["Join Type"] === "string") detailParts.push(`join=${node["Join Type"]}`);
    if (typeof node["Filter"] === "string") detailParts.push(`filter: ${node["Filter"]}`);
    if (typeof node["Index Cond"] === "string") detailParts.push(`cond: ${node["Index Cond"]}`);
    if (typeof node["Hash Cond"] === "string") detailParts.push(`hash: ${node["Hash Cond"]}`);
    if (Array.isArray(node["Sort Key"])) detailParts.push(`sort: ${(node["Sort Key"] as string[]).join(", ")}`);

    let warning: string | undefined;
    if (op === "Seq Scan" && ((estRows ?? 0) >= 500 || (actualRows ?? 0) >= 500)) {
      warning = `Sequential scan on ${relation ?? "table"} (${actualRows ?? estRows} rows)`;
      warnings.push(warning);
    } else if (op === "Seq Scan" && relation) {
      warning = `Sequential scan on ${relation}`;
    } else if (op === "Sort" && typeof node["Sort Space Type"] === "string" && node["Sort Space Type"] === "Disk") {
      warning = "Sort spilled to disk";
      warnings.push(warning);
    }

    const subPlans = Array.isArray(node.Plans) ? (node.Plans as Record<string, unknown>[]) : [];
    return {
      id: `pg-${idSeq++}`,
      operation: op,
      relation,
      index,
      detail: detailParts.join(" · ") || undefined,
      cost,
      estimatedRows: estRows,
      actualRows,
      actualTimeMs,
      warning,
      children: subPlans.map(visit),
    };
  };

  const root = planObj ? [visit(planObj)] : [];
  const totalCost = root[0]?.cost ?? null;
  return {
    dialect: "postgres",
    analyzed,
    totalCost,
    executionTimeMs: execTime,
    warnings,
    root,
    rawText: JSON.stringify(list, null, 2),
  };
}

/** Parses MySQL / MariaDB `EXPLAIN FORMAT=JSON` or tabular `EXPLAIN` rows into a unified visual plan tree. */
export function parseMySqlExplain(dialect: "mysql" | "mariadb", rows: Record<string, unknown>[], analyzed: boolean): ExplainPlan {
  const warnings: string[] = [];
  let idSeq = 1;

  // Check for JSON single-column EXPLAIN output
  const firstRow = rows[0];
  const jsonText = firstRow && typeof firstRow.EXPLAIN === "string" ? firstRow.EXPLAIN : null;
  if (jsonText && jsonText.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(jsonText) as Record<string, unknown>;
      const qb = (parsed.query_block ?? parsed) as Record<string, unknown>;
      const costInfo = qb.cost_info as { query_cost?: string | number } | undefined;
      const totalCost = costInfo?.query_cost !== undefined ? Number(costInfo.query_cost) : null;

      const extractNodes = (obj: Record<string, unknown>): ExplainNode[] => {
        const out: ExplainNode[] = [];
        if (obj.table && typeof obj.table === "object") {
          const t = obj.table as Record<string, unknown>;
          const access = String(t.access_type ?? "scan");
          const tableName = typeof t.table_name === "string" ? t.table_name : undefined;
          const key = typeof t.key === "string" ? t.key : undefined;
          const estRows = typeof t.rows_examined_per_scan === "number" ? t.rows_examined_per_scan : null;
          const tCost = (t.cost_info as { read_cost?: string | number } | undefined)?.read_cost;
          let warning: string | undefined;
          if (access === "ALL") {
            warning = `Full table scan (ALL) on ${tableName ?? "table"}`;
            warnings.push(warning);
          }
          const detailParts: string[] = [];
          if (t.attached_condition) detailParts.push(`where: ${String(t.attached_condition)}`);
          if (t.using_filesort) {
            detailParts.push("Using filesort");
            warnings.push(`Filesort on ${tableName ?? "query"}`);
          }
          if (t.using_temporary_table) {
            detailParts.push("Using temporary");
            warnings.push(`Temporary table on ${tableName ?? "query"}`);
          }
          out.push({
            id: `my-${idSeq++}`,
            operation: access === "ALL" ? "Full Table Scan" : `Index ${access}`,
            relation: tableName,
            index: key,
            detail: detailParts.join(" · ") || undefined,
            cost: tCost !== undefined ? Number(tCost) : null,
            estimatedRows: estRows,
            warning,
            children: [],
          });
        }
        if (Array.isArray(obj.nested_loop)) {
          const children = (obj.nested_loop as Record<string, unknown>[]).flatMap(extractNodes);
          out.push({ id: `my-${idSeq++}`, operation: "Nested Loop", children });
        }
        if (obj.ordering_operation && typeof obj.ordering_operation === "object") {
          const op = obj.ordering_operation as Record<string, unknown>;
          const warn = op.using_filesort ? "Using filesort" : undefined;
          if (warn) warnings.push(warn);
          out.push({
            id: `my-${idSeq++}`,
            operation: "Ordering / Sort",
            warning: warn,
            children: extractNodes(op),
          });
        }
        if (obj.grouping_operation && typeof obj.grouping_operation === "object") {
          const op = obj.grouping_operation as Record<string, unknown>;
          out.push({
            id: `my-${idSeq++}`,
            operation: "Grouping / Aggregate",
            children: extractNodes(op),
          });
        }
        return out;
      };

      const root = extractNodes(qb);
      return {
        dialect,
        analyzed,
        totalCost: Number.isFinite(totalCost) ? totalCost : null,
        warnings,
        root: root.length > 0 ? root : [{ id: "my-1", operation: "Query Plan", detail: "See raw JSON", children: [] }],
        rawText: jsonText,
      };
    } catch {
      // Fall through to tabular/text parser.
    }
  }

  // Tabular EXPLAIN rows
  const nodes: ExplainNode[] = rows.map((row) => {
    const access = String(row.type ?? row.select_type ?? "SCAN");
    const relation = row.table ? String(row.table) : undefined;
    const index = row.key ? String(row.key) : undefined;
    const estRows = row.rows !== undefined && row.rows !== null ? Number(row.rows) : null;
    const extra = row.Extra ? String(row.Extra) : undefined;
    let warning: string | undefined;
    if (access.toUpperCase() === "ALL") {
      warning = `Full table scan (ALL) on ${relation ?? "table"}`;
      warnings.push(warning);
    } else if (extra && /filesort|temporary/i.test(extra)) {
      warning = extra;
      warnings.push(`${relation ?? "Query"}: ${extra}`);
    }
    return {
      id: `my-${idSeq++}`,
      operation: `${String(row.select_type ?? "SIMPLE")} · ${access}`,
      relation,
      index,
      detail: extra,
      estimatedRows: Number.isFinite(estRows) ? estRows : null,
      warning,
      children: [],
    };
  });

  return {
    dialect,
    analyzed,
    warnings,
    root: nodes,
    rawText: JSON.stringify(rows, null, 2),
  };
}

const QUOTED_OR_BARE_NAME = String.raw`(?:[\w$]+|"[^"]+"|\x60[^\x60]+\x60|\[[^\]]+\])`;
const FROM_OR_JOIN_TABLE = new RegExp(
  String.raw`\b(?:FROM|JOIN)\s+(${QUOTED_OR_BARE_NAME}(?:\.${QUOTED_OR_BARE_NAME})?)(?=\s+(?:AS\s+)?(${QUOTED_OR_BARE_NAME}))`,
  "gi",
);
const WORDS_THAT_FOLLOW_A_TABLE = new Set([
  "AS", "CROSS", "EXCEPT", "FULL", "GROUP", "HAVING", "INDEXED", "INNER", "INTERSECT", "JOIN", "LEFT", "LIMIT",
  "NATURAL", "NOT", "OFFSET", "ON", "ORDER", "OUTER", "RETURNING", "RIGHT", "UNION", "USING", "WHERE", "WINDOW",
]);
const SQLITE_TABLE_STEP =
  /^(SCAN|SEARCH)\s+(?!CONSTANT ROW\b|\d+-ROW VALUES CLAUSE\b)(?:TABLE\s+)?(\S+)(?:\s+AS\s+(\S+))?(?:\s+USING\s+(COVERING\s+)?INDEX\s+([^\s(]+))?\s*(.*)$/i;
const SQLITE_TEMP_SORT = /USE TEMP B-TREE FOR (?:(?:RIGHT PART|LAST TERM) OF )?(ORDER BY|GROUP BY|DISTINCT)/i;

function unquoteName(name: string): string {
  return name.replace(/^["\x60[]|["\x60\]]$/g, "");
}

/** SQLite's plan names a table by its alias (`SCAN o`), so map each FROM or JOIN alias back to its table. */
function tableAliasesIn(sql: string): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const [, qualifiedTable = "", rawAlias = ""] of sql.matchAll(FROM_OR_JOIN_TABLE)) {
    if (WORDS_THAT_FOLLOW_A_TABLE.has(rawAlias.toUpperCase())) continue;
    aliases.set(unquoteName(rawAlias), unquoteName(qualifiedTable.split(".").pop() ?? qualifiedTable));
  }
  return aliases;
}

function sqliteStepNote(text: string): string | undefined {
  const sortedClause = SQLITE_TEMP_SORT.exec(text)?.[1]?.toUpperCase();
  if (sortedClause) {
    return `Sorted in a temporary B-tree, which is cheap for small results; an index on the ${sortedClause} columns avoids it.`;
  }
  if (/USING AUTOMATIC (?:PARTIAL )?(?:COVERING )?INDEX/i.test(text)) {
    return "SQLite builds a temporary index for this step on every run; a real index on these columns avoids it.";
  }
  return undefined;
}

type SqliteStep = Omit<ExplainNode, "id" | "children">;

function sqliteStep(text: string, aliases: Map<string, string>): SqliteStep {
  const tableStep = SQLITE_TABLE_STEP.exec(text);
  if (!tableStep) return { operation: text, note: sqliteStepNote(text) };
  const [, rawOperation = "", named = "", legacyAlias, covering, index, rest = ""] = tableStep;
  const operation = rawOperation.toUpperCase();
  const relation = legacyAlias ? named : (aliases.get(named) ?? named);
  const alias = legacyAlias ?? named;
  const isFullTableScan = operation === "SCAN" && !index && !/INTEGER PRIMARY KEY/i.test(rest);
  return {
    operation,
    relation,
    alias: alias !== relation ? alias : undefined,
    index,
    detail: [covering ? "covering index" : "", rest].filter(Boolean).join(" ") || undefined,
    warning: isFullTableScan ? `Full table scan on ${relation}` : undefined,
    note: sqliteStepNote(rest),
  };
}

/** Parses SQLite `EXPLAIN QUERY PLAN` rows (`id`, `parent`, `detail`) into a visual hierarchy; `sql` resolves table aliases. */
export function parseSqliteExplain(rows: Record<string, unknown>[], sql = ""): ExplainPlan {
  const aliases = tableAliasesIn(sql);
  const byId = new Map<number, ExplainNode>();
  const roots: ExplainNode[] = [];
  const nodes = rows.map((row, position) => {
    const id = Number(row.id ?? row.selectid ?? position + 1);
    const parentId = Number(row.parent ?? 0);
    const text = String(row.detail ?? Object.values(row).join(" "));
    const node: ExplainNode = { id: `sq-${id}-${position}`, ...sqliteStep(text, aliases), children: [] };
    const parent = parentId !== id ? byId.get(parentId) : undefined;
    (parent ? parent.children : roots).push(node);
    byId.set(id, node);
    return node;
  });

  return {
    dialect: "sqlite",
    analyzed: false,
    warnings: nodes.flatMap((node) => (node.warning ? [node.warning] : [])),
    root: roots,
    rawText: rows.map((r) => String(r.detail ?? JSON.stringify(r))).join("\n"),
  };
}

const MSSQL_TREE_LINE = /^([ |]*)\|--\s*(.+)$/;
const MSSQL_OBJECT_START = /\bOBJECT:\(/i;
const MSSQL_OBJECT_ALIAS = /\s+AS\s+(?:\[((?:[^\]]|\]\])+)\]|([^\s,)]+))$/i;
const MSSQL_OBJECT_PART = /\[((?:[^\]]|\]\])+)\]|([^.\s]+)/g;

function findClosingParen(text: string, openIndex: number): number {
  let depth = 0;
  let inBracket = false;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (inBracket) {
      if (ch === "]") {
        if (text[i + 1] === "]") i++;
        else inBracket = false;
      }
      continue;
    }
    if (ch === "[") inBracket = true;
    else if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function formatMssqlRelation(schema: string | undefined, table: string): string {
  return schema && schema.toLowerCase() !== "dbo" ? `${schema}.${table}` : table;
}

function extractMssqlObject(args: string): { relation?: string; alias?: string; index?: string; rest: string } {
  const match = MSSQL_OBJECT_START.exec(args);
  if (!match) return { rest: args };
  const openIndex = match.index + match[0].length - 1;
  const closeIndex = findClosingParen(args, openIndex);
  if (closeIndex === -1) return { rest: args };

  const inner = args.slice(openIndex + 1, closeIndex).trim();
  const aliasMatch = MSSQL_OBJECT_ALIAS.exec(inner);
  const rawAlias = aliasMatch ? (aliasMatch[1]?.replace(/\]\]/g, "]") ?? aliasMatch[2]) : undefined;
  const target = aliasMatch ? inner.slice(0, aliasMatch.index).trim() : inner;

  const parts: string[] = [];
  for (const partMatch of target.matchAll(MSSQL_OBJECT_PART)) {
    const part = partMatch[1] !== undefined ? partMatch[1].replace(/\]\]/g, "]") : partMatch[2]!;
    if (part) parts.push(part);
  }

  let relation: string | undefined;
  let table: string | undefined;
  let index: string | undefined;
  if (parts.length >= 4) {
    table = parts[parts.length - 2]!;
    relation = formatMssqlRelation(parts[parts.length - 3], table);
    index = parts[parts.length - 1];
  } else if (parts.length === 3) {
    table = parts[2]!;
    relation = formatMssqlRelation(parts[1], table);
  } else if (parts.length === 2) {
    table = parts[1]!;
    relation = formatMssqlRelation(parts[0], table);
  } else if (parts.length === 1) {
    table = parts[0]!;
    relation = table;
  }

  const alias = rawAlias && rawAlias !== table && rawAlias !== relation ? rawAlias : undefined;
  const before = args.slice(0, match.index).replace(/,\s*$/, "").trim();
  const after = args.slice(closeIndex + 1).replace(/^\s*,\s*/, "").trim();
  return { relation, alias, index, rest: [before, after].filter(Boolean).join(", ") };
}

/** Parses SQL Server `SET SHOWPLAN_TEXT ON` lines into a plan tree with tables, indexes and full-scan warnings. */
export function parseMssqlExplain(lines: string[]): ExplainPlan {
  const cleanLines = lines
    .flatMap((line) => line.split(/\r?\n/))
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.trim().length > 0);
  const treeLines = cleanLines.filter((line) => MSSQL_TREE_LINE.test(line));
  if (treeLines.length === 0) return parseTextExplain("mssql", cleanLines);

  const warnings: string[] = [];
  const stack: { indent: number; node: ExplainNode }[] = [];
  const roots: ExplainNode[] = [];

  for (let i = 0; i < treeLines.length; i++) {
    const [, prefix = "", rawBody = ""] = MSSQL_TREE_LINE.exec(treeLines[i]!)!;
    const indent = prefix.length;
    const body = rawBody.trim();
    const openParen = body.indexOf("(");
    const hasArgs = openParen !== -1 && body.endsWith(")");
    const operation = (hasArgs ? body.slice(0, openParen) : body).trim();
    const args = hasArgs ? body.slice(openParen + 1, -1).trim() : "";

    const { relation, alias, index, rest } = extractMssqlObject(args);
    const opLower = operation.toLowerCase();
    // In SQL Server, a clustered index holds the table's rows, so scanning it without a SEEK reads the whole table.
    const isFullScan = opLower === "table scan" || (opLower === "clustered index scan" && !/\bSEEK:/i.test(args));
    const warning = isFullScan ? `Full table scan on ${relation ?? "table"}` : undefined;
    if (warning) warnings.push(warning);

    const node: ExplainNode = {
      id: `mssql-${i + 1}`,
      operation,
      relation,
      alias,
      index,
      detail: rest || undefined,
      warning,
      children: [],
    };
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) {
      stack.pop();
    }
    if (stack.length > 0) {
      stack[stack.length - 1]!.node.children.push(node);
    } else {
      roots.push(node);
    }
    stack.push({ indent, node });
  }

  return {
    dialect: "mssql",
    analyzed: false,
    warnings,
    root: roots,
    rawText: cleanLines.join("\n"),
  };
}

const IMPALA_OP_LINE =
  /^([ |]*?)(\|--)?((?:F\d+:PLAN FRAGMENT|\d+:[A-Z][A-Z0-9 _-]*|(?:PLAN-ROOT|DATASTREAM|WRITE|MULTI DATA|JOIN BUILD)\s+SINK).*)$/;
const IMPALA_SCAN_BRACKET = /^(\d+:SCAN\s+[A-Z0-9_]+)\s+\[([^\]]+)\](.*)$/;
const IMPALA_CARDINALITY = /\bcardinality=([0-9]+(?:\.[0-9]+)?)\s*([KMBGT])?\b/i;
const IMPALA_HEADER_KEY = /^(?:Max Per-Host|Per-Host|Dedicated Coordinator|WARNING:|Estimated Per-Host|Memory=)/i;

function parseImpalaCardinality(text: string): number | undefined {
  const match = IMPALA_CARDINALITY.exec(text);
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return undefined;
  const unit = (match[2] ?? "").toUpperCase();
  const multiplier =
    unit === "K" ? 1e3 : unit === "M" ? 1e6 : unit === "B" || unit === "G" ? 1e9 : unit === "T" ? 1e12 : 1;
  return Math.round(value * multiplier);
}

function parseImpalaOperator(body: string): { operation: string; relation?: string; alias?: string; detail?: string } {
  const scan = IMPALA_SCAN_BRACKET.exec(body);
  if (!scan) return { operation: body };
  const operation = scan[1]!.trim();
  const bracket = scan[2]!.trim();
  const trailing = scan[3]?.trim() || undefined;
  const segments = bracket.split(",").map((s) => s.trim()).filter(Boolean);
  const targetTokens = (segments[0] ?? "").split(/\s+/).filter(Boolean);
  const relation = targetTokens[0];
  const rawAlias = targetTokens[1];
  const tableOnly = relation?.includes(".") ? relation.split(".").pop() : relation;
  const alias = rawAlias && rawAlias !== relation && rawAlias !== tableOnly ? rawAlias : undefined;
  const modifiers = [...segments.slice(1), ...(trailing ? [trailing] : [])].join(", ") || undefined;
  return { operation, relation, alias, detail: modifiers };
}

/** Parses Apache Impala `EXPLAIN` text trees (headers, missing-stats warnings, vertical & `|--` branches, scan relations, and cardinalities). */
export function parseImpalaExplain(lines: string[]): ExplainPlan {
  const rawLines = lines.flatMap((line) => line.split(/\r?\n/)).map((line) => line.replace(/\r$/, ""));
  const cleanLines = rawLines.filter((line) => line.trim().length > 0);
  if (cleanLines.length === 0) return parseTextExplain("impala", []);

  const warnings: string[] = [];
  const headerNotes: string[] = [];
  const roots: ExplainNode[] = [];
  const activeByCol = new Map<number, ExplainNode>();
  const detailLinesByNode = new Map<ExplainNode, string[]>();
  const allNodes: ExplainNode[] = [];

  let inTree = false;
  let lastNode: ExplainNode | null = null;
  let pendingWarningIdx: number | null = null;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    const trimmed = line.trim();
    if (!trimmed) {
      pendingWarningIdx = null;
      continue;
    }

    const opMatch = IMPALA_OP_LINE.exec(line);
    if (opMatch) {
      inTree = true;
      pendingWarningIdx = null;
      const prefix = opMatch[1] ?? "";
      const branch = opMatch[2] ?? "";
      const body = opMatch[3]!.trim();
      const pipeCol = prefix.length;
      const opCol = pipeCol + branch.length;

      const parsed = parseImpalaOperator(body);
      const isFragment = /^F\d+:PLAN FRAGMENT/i.test(body);
      const isNestedLoop = /NESTED LOOP JOIN/i.test(parsed.operation);
      const nodeWarning = isNestedLoop ? "Nested loop join (cross or inequality join)" : undefined;
      if (nodeWarning) warnings.push(nodeWarning);

      const node: ExplainNode = {
        id: `impala-${allNodes.length + 1}`,
        operation: parsed.operation,
        relation: parsed.relation,
        alias: parsed.alias,
        warning: nodeWarning,
        children: [],
      };
      allNodes.push(node);
      const details: string[] = [];
      if (parsed.detail) details.push(parsed.detail);
      detailLinesByNode.set(node, details);

      if (isFragment) {
        activeByCol.clear();
        roots.push(node);
        activeByCol.set(opCol, node);
      } else if (branch) {
        // Branch `|--` attaches to the operator at the pipe's column and starts a new sub-column at opCol.
        for (const col of [...activeByCol.keys()]) {
          if (col > pipeCol) activeByCol.delete(col);
        }
        const parent = activeByCol.get(pipeCol);
        if (parent) parent.children.push(node);
        else roots.push(node);
        activeByCol.set(opCol, node);
      } else {
        // Vertical continuation attaches to the active operator at the same column (or nearest outer column).
        for (const col of [...activeByCol.keys()]) {
          if (col > opCol) activeByCol.delete(col);
        }
        let parent = activeByCol.get(opCol);
        if (!parent) {
          const outerCols = [...activeByCol.keys()].filter((c) => c < opCol).sort((a, b) => b - a);
          if (outerCols.length > 0) parent = activeByCol.get(outerCols[0]!);
        }
        if (parent) parent.children.push(node);
        else roots.push(node);
        activeByCol.set(opCol, node);
      }

      lastNode = node;
      continue;
    }

    if (!inTree) {
      if (/^WARNING:/i.test(trimmed)) {
        const text = trimmed.replace(/^WARNING:\s*/i, "").trim();
        warnings.push(text);
        pendingWarningIdx = warnings.length - 1;
      } else if (pendingWarningIdx !== null && !IMPALA_HEADER_KEY.test(trimmed)) {
        warnings[pendingWarningIdx] = `${warnings[pendingWarningIdx]} ${trimmed}`;
        pendingWarningIdx = null;
      } else {
        pendingWarningIdx = null;
        if (IMPALA_HEADER_KEY.test(trimmed)) headerNotes.push(trimmed);
      }
      continue;
    }

    // Pure vertical connector line (`|`, `|  |`, etc.) carries no detail text.
    if (/^[|\s]+$/.test(line)) continue;

    if (lastNode) {
      const detail = line.replace(/^[|\s]+/, "").trim();
      if (detail) {
        detailLinesByNode.get(lastNode)?.push(detail);
        const est = parseImpalaCardinality(detail);
        if (est !== undefined) lastNode.estimatedRows = est;
      }
    }
  }

  if (roots.length === 0) return parseTextExplain("impala", cleanLines);

  if (headerNotes.length > 0 && roots[0]) {
    roots[0].note = headerNotes.join(" · ");
  }

  for (const node of allNodes) {
    const details = detailLinesByNode.get(node) ?? [];
    if (details.length > 0) node.detail = details.join(" · ");

    if (!node.warning && /^\d+:SCAN\s+/i.test(node.operation)) {
      const joined = details.join("\n");
      const partMatch = /\bpartitions=(\d+)\/(\d+)\b/i.exec(joined);
      const isPartitionPruned = Boolean(partMatch && Number(partMatch[1]) < Number(partMatch[2]));
      const hasPredicates = /\bpredicates:/i.test(joined) || /\bruntime filters:/i.test(joined) || isPartitionPruned;
      const isEmptyScan = /\bfiles=0\b/i.test(joined) || node.estimatedRows === 0;
      if (!hasPredicates && !isEmptyScan) {
        const warn = `Full scan without predicates on ${node.relation ?? "table"}`;
        node.warning = warn;
        warnings.push(warn);
      }
    }
  }

  return {
    dialect: "impala",
    analyzed: false,
    warnings,
    root: roots,
    rawText: cleanLines.join("\n"),
  };
}

/** Parses generic indented text EXPLAIN output (ClickHouse, DuckDB). */
export function parseTextExplain(dialect: DbDialect, lines: string[]): ExplainPlan {
  const warnings: string[] = [];
  const cleanLines = lines.map((l) => l.replace(/\r$/, "")).filter((l) => l.trim().length > 0);
  const stack: { indent: number; node: ExplainNode }[] = [];
  const roots: ExplainNode[] = [];

  for (let i = 0; i < cleanLines.length; i++) {
    const line = cleanLines[i]!;
    const indent = line.length - line.trimStart().length;
    const text = line.trim();
    let warning: string | undefined;
    if (/table scan|seq_scan|full scan|readfrommergetree.*all/i.test(text)) {
      warning = `Full scan: ${text.slice(0, 80)}`;
      warnings.push(warning);
    }
    const node: ExplainNode = {
      id: `${dialect}-${i + 1}`,
      operation: text.split(/\s{2,}|\(/)[0]?.trim() || text,
      detail: text,
      warning,
      children: [],
    };
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) {
      stack.pop();
    }
    if (stack.length > 0) {
      stack[stack.length - 1]!.node.children.push(node);
    } else {
      roots.push(node);
    }
    stack.push({ indent, node });
  }

  return {
    dialect,
    analyzed: false,
    warnings,
    root: roots,
    rawText: cleanLines.join("\n"),
  };
}
