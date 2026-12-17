# Sequel plugin guide

Sequel gives you visual multi-database inspection, strictly read-only querying, EXPLAIN plan analysis, and transactional dry-run row diffs right beside the user's chat across **PostgreSQL**, **MySQL**, **MariaDB**, **SQLite**, **ClickHouse**, **DuckDB**, **LibSQL / Turso**, **SQL Server (MSSQL)**, and **Impala** (read-only).

## Tools

- **`db_connections`**: List all auto-discovered and manually saved connections in this workspace (IDs, names, dialects, redacted target — credentials stay strictly host-only and are never returned).
- **`db_add_connection`**: When the database the user means isn't listed, publish an **Add database** card filled in with what you know: dialect, host, port, database, username, `tls` (`"require"` for a server that refuses connections without TLS, such as AWS RDS) and `readOnly` — or `url` for LibSQL/Turso or Impala (`impala://host:21050/database?auth=kerberos&tls=require&ca=/path/to/ca.pem`). The user types the password on the card (if needed), tests the connection and saves it, and you then hear the new connection's id. Never pass a password or token, or a URL with one in it: the tool refuses both. Don't ask for them in chat either. For a server that needs a password, pass host, port, database and username rather than `url`, so the card has a Password field.
- **`db_schema`**: Introspect schemas, tables, views, columns, primary keys, foreign keys, indexes, and row estimates, and publish an interactive ER diagram on the canvas. Pass `tables: [...]` to focus on specific tables.
- **`db_query`** (also `/sequel:db_query`): Execute a single strictly read-only SQL query (`SELECT`, `WITH ... SELECT`, `SHOW`, `DESCRIBE`, `PRAGMA`) inside a read-only transaction with row caps (default 200, max 1000). Publishes an interactive sortable/filterable result table on the canvas — never dump wide ASCII tables into chat.
- **`db_explain`**: Run `EXPLAIN` (or `EXPLAIN ANALYZE` inside a read-only transaction on PostgreSQL) and publish a visual execution plan tree highlighting sequential/full table scans, temp sorts, and cost hotspots.
- **`db_propose`**: Propose any data mutation or schema migration (`INSERT`, `UPDATE`, `DELETE`, `CREATE`, `ALTER`, `DROP`). Sequel dry-runs the SQL inside `BEGIN…ROLLBACK` (PostgreSQL, MySQL/MariaDB DML, SQL Server) or on an isolated temporary file copy (SQLite, DuckDB), computes exact before/after row diffs, and publishes an **Apply / Reject** approval card on the canvas. Nothing is ever committed until the user clicks **Apply**.

## Safety rules

1. Always inspect the schema (`db_schema`) before writing SQL so table/column names and dialect syntax (quoting, placeholders, functions) are exact.
2. Never attempt writes through `db_query` — it enforces both lexer-level read-only guards and database-level read-only transactions.
3. Always use `db_propose` with a clear `reason` for writes/DDL, and wait for the user to click **Apply** or **Reject** on the canvas card.
4. Keep chat replies concise after publishing a query grid, ER diagram, EXPLAIN tree, or proposal card — point the user at the canvas card rather than repeating rows in markdown.
