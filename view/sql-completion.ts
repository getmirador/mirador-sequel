import type { Completion } from "@codemirror/autocomplete";
import type { SQLNamespace } from "@codemirror/lang-sql";
import type { ColumnInfo, SchemaInfo, TableInfo } from "../sequel/model.ts";

/** What completion offers for a schema, in the shape lang-sql's `sql()` takes it. */
export interface CompletionSchema {
  namespace: SQLNamespace;
  /** The schema whose tables complete by their bare names too. */
  defaultSchema?: string;
}

function inUnnamedSchema(table: TableInfo): boolean {
  return !table.schema || table.schema === "main";
}

/** The schema a bare table name resolves to, for dialects that put tables in named schemas. */
function schemaOfBareNames(schema: SchemaInfo): string | undefined {
  switch (schema.dialect) {
    case "postgres":
      return "public";
    case "mssql":
      return "dbo";
    case "mysql":
    case "mariadb":
    case "clickhouse":
    case "impala":
      return schema.database;
    default:
      return undefined;
  }
}

function columnsOf(columns: ColumnInfo[]): Completion[] {
  return columns.map((column) => ({ label: column.name, type: "property", detail: column.type }));
}

function tablesByName(tables: TableInfo[]): Record<string, SQLNamespace> {
  return Object.fromEntries(tables.map((table) => [table.name, columnsOf(table.columns)]));
}

/** SQLite's and DuckDB's main tables complete at the top; tables of named schemas under their schema, and those of the default one bare as well. */
export function completionSchemaOf(schema: SchemaInfo): CompletionSchema {
  const schemaNames = [...new Set(schema.tables.filter((table) => !inUnnamedSchema(table)).map((table) => table.schema!))];
  const namespace = {
    ...tablesByName(schema.tables.filter(inUnnamedSchema)),
    ...Object.fromEntries(schemaNames.map((name) => [name, tablesByName(schema.tables.filter((table) => table.schema === name))])),
  };
  const bareNamesSchema = schemaOfBareNames(schema);
  return { namespace, defaultSchema: bareNamesSchema && schemaNames.includes(bareNamesSchema) ? bareNamesSchema : undefined };
}
