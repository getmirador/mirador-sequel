import type { TableInfo } from "../sequel/model.ts";

type TableName = Pick<TableInfo, "schema" | "name">;

export function tableKeyOf(table: TableName): string {
  return table.schema && table.schema !== "main" ? `${table.schema}.${table.name}` : table.name;
}

function namesOf(table: TableName): string[] {
  return table.schema ? [table.name, `${table.schema}.${table.name}`] : [table.name];
}

/**
 * The keys of the tables `names` mean, matched as the agent's own schema summary matches them: a name with its schema
 * means that table, and a bare name that table in every schema that has it. Names of no table drop out.
 */
export function keysOfTablesNamed(tables: TableName[], names: string[]): string[] {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  return tables.filter((table) => namesOf(table).some((name) => wanted.has(name.toLowerCase()))).map(tableKeyOf);
}
