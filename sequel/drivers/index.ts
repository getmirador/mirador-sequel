import type { DbDialect } from "../model.ts";
import { BunSqlAdapter } from "./bun-sql.ts";
import { ClickHouseAdapter } from "./clickhouse.ts";
import { DuckDbAdapter } from "./duckdb.ts";
import { ImpalaAdapter } from "./impala.ts";
import { LibSqlAdapter } from "./libsql.ts";
import { MssqlAdapter } from "./mssql.ts";
import { SqliteAdapter } from "./sqlite.ts";
import type { DbAdapter } from "./types.ts";

/** Registry of all multi-database adapters supported by Sequel. */
export class AdapterRegistry {
  private readonly adapters: Record<DbDialect, DbAdapter> = {
    postgres: new BunSqlAdapter("postgres"),
    mysql: new BunSqlAdapter("mysql"),
    mariadb: new BunSqlAdapter("mariadb"),
    sqlite: new SqliteAdapter(),
    clickhouse: new ClickHouseAdapter(),
    duckdb: new DuckDbAdapter(),
    libsql: new LibSqlAdapter(),
    mssql: new MssqlAdapter(),
    impala: new ImpalaAdapter(),
  };

  get(dialect: DbDialect): DbAdapter {
    return this.adapters[dialect];
  }

  async closeAll(): Promise<void> {
    for (const adapter of Object.values(this.adapters)) {
      await adapter.close?.().catch(() => {});
    }
  }
}
