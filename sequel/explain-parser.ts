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

/** Parses generic indented text EXPLAIN output (ClickHouse, DuckDB, MSSQL SHOWPLAN). */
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
