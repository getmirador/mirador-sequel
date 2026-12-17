# Sequel Architecture

## Goal

Bring visual multi-database exploration, strictly read-only SQL querying, EXPLAIN plan analysis, and transactional dry-run mutation approvals to Mirador with zero native driver compilation.

## Architecture

```
Workspace Databases (SQLite / DuckDB / PostgreSQL / MySQL / MariaDB / ClickHouse / LibSQL / MSSQL / Impala)
        │
        ▼
  Discovery & Credential Isolation (sequel/discovery.ts, sequel/model.ts)
  - Magic-header verified local .sqlite/.db and .duckdb files
  - .env DATABASE_URL, TURSO_DATABASE_URL + token, PG*, MYSQL_* variables
  - docker-compose.yml service parsing via Bun.YAML.parse
  - Host-only secrets: passwords & tokens redacted from UI state, canvas cards, tool output & errors
  - Automatic read-only lock on ~/.mirador/state.sqlite
        │
        ▼
  Multi-DB Adapter Layer (sequel/drivers/)
  - BunSqlAdapter (Bun.SQL): PostgreSQL (+ CockroachDB/Supabase/Neon), MySQL (+ TiDB/PlanetScale), MariaDB
  - SqliteAdapter (bun:sqlite): readonly reads, temp-copy dry-run diffs
  - ClickHouseAdapter (fetch HTTP JSON): readonly=1 reads, system.tables introspection, EXPLAIN PLAN
  - LibSqlAdapter (fetch Hrana v2): Bearer-authenticated Turso/LibSQL queries & schema
  - DuckDbAdapter (duckdb CLI): -readonly JSON queries & temp-copy dry-run diffs
  - MssqlAdapter (lazy pure-JS tedious): SQL Server / Azure SQL + BEGIN TRAN...ROLLBACK TRAN dry-run
  - ImpalaAdapter (isolated Bun child process + pure-JS hive-driver + pinned MIT krb5 bundle): read-only binary HS2 (V6) over TLS/Kerberos, single-DB GetTables/GetColumns, Impala EXPLAIN tree parser
  - SqlGuard (sequel/sql-guard.ts): lexer-aware comment/quote/dollar-quote parser blocking writes in db_query
  - DiffEngine & ExplainParser: PK-aware before/after row diffs + Postgres/MySQL/SQLite/text plan trees
        │
        ▼
  Sequel Controller & Host Wiring (sequel/controller.ts, sequel/transfer.ts, host.ts)
  - workspaceTab: connection bar, schema & saved-queries sidebar, SQL editor + Save query bar, Data Grid, ER Graph, EXPLAIN Tree, Proposals
  - workspaceTransfer (Plugin API 39): portable export/import of manual connections (secret-free by default, optional secrets), read-only overrides, and workspace saved queries through Mirador Settings transfer
  - 5 canvas item types: query, schema, explain, proposal (Apply / Reject live actions), connection (an agent's Add database draft; the user types the password and saves)
  - 6 on-demand MCP tools: db_connections, db_add_connection, db_schema, db_query, db_explain, db_propose + guide.md
        │
        ▼
  React 19 Canvas View (view/)
  - Works in both workspaceTab (place="tab") and canvas items (place="canvas")
  - Sortable/filterable DataGrid with JSON Cell Inspector + CSV/JSON/Markdown export
  - Interactive SVG ErGraph with FK bezier connectors & multi-select schema handoff
  - Visual ExplainTree with cost bars & scan bottleneck callouts
  - ProposalCard with color-coded Before/After row diffs & Apply / Reject approval
```
