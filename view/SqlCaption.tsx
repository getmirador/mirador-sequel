import { DIALECT_META, type DbDialect } from "../sequel/model.ts";

/** Says which connection and SQL a result or plan came from. */
export function SqlCaption({ dialect, connectionName, sql }: { dialect: DbDialect; connectionName: string; sql: string }) {
  return (
    <div className="item-sql-bar">
      <span className="pill pill-accent">
        {DIALECT_META[dialect].badge} · {connectionName}
      </span>
      <code className="item-sql-preview" title={sql}>
        {sql.replace(/\s+/g, " ")}
      </code>
    </div>
  );
}
