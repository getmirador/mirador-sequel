# Sequel for Mirador

A [Mirador](https://github.com/getmirador/mirador) plugin bringing a **multi-database SQL workbench**, **interactive ER schema graph**, **visual EXPLAIN tree**, and **transactional dry-run row-diff approvals** right beside your coding agent.

## Supported Databases

| Engine | Discovery / URL Schemes | Driver |
| --- | --- | --- |
| **PostgreSQL** (+ CockroachDB, Supabase, Neon) | `postgres://`, `postgresql://`, `cockroachdb://`, `.env` `PG*`, `docker-compose.yml` | Native `Bun.SQL` |
| **MySQL** (+ TiDB, PlanetScale) | `mysql://`, `mysql2://`, `.env` `MYSQL_*`, `docker-compose.yml` | Native `Bun.SQL` |
| **MariaDB** | `mariadb://`, `docker-compose.yml` | Native `Bun.SQL` |
| **SQLite** | `sqlite://`, `.sqlite`, `.sqlite3`, `.db` (magic-header verified) | Native `bun:sqlite` |
| **ClickHouse** | `clickhouse://`, `clickhouses://`, `docker-compose.yml` | Native HTTP JSON API |
| **DuckDB** | `duckdb://`, `.duckdb`, `.ddb` | Local `duckdb` CLI |
| **LibSQL / Turso** | `libsql://` + `TURSO_AUTH_TOKEN` | Native Hrana v2 HTTP API |
| **SQL Server / Azure SQL** | `mssql://`, `sqlserver://`, `docker-compose.yml` | Pure-JS `tedious` (lazy) |
| **Apache Impala** (read-only) | `impala://`, `impalas://`, `.env` `IMPALA_URL` | Isolated Bun worker (`hive-driver` + pinned MIT krb5 bundle) |

## Features

- **Zero-config discovery & host-only credentials:** Scans your workspace for SQLite/DuckDB files, `.env` URLs/variables, and `docker-compose.yml` services. Passwords and auth tokens stay strictly on the host and are redacted from UI state, canvas cards, MCP outputs, and error messages.
- **TLS when the server offers it:** MySQL, MariaDB and SQL Server connections that set no TLS mode, on the connection or in its URL (`ssl-mode=DISABLED`, `sslmode=require`, `encrypt=false`, …), use TLS when the server offers it, without checking its certificate, and go on without TLS when the server's TLS handshake fails. That stops eavesdropping but not an active man in the middle. Add `ssl-mode=VERIFY_IDENTITY` to a MySQL URL to check the certificate, or `encrypt=true` to a SQL Server URL to give up when the handshake fails rather than go on without TLS. The **TLS** choice in Add database (off, if offered, required) overrides the URL's mode for PostgreSQL, MySQL, MariaDB and SQL Server. PostgreSQL uses no TLS unless asked, so choose **required** for a server that refuses connections without it, such as AWS RDS.
- **SQL Workbench tab:** Schema Explorer & workspace Saved Queries sidebar, SQL editor with highlighting and table and column completion (`⌘↵` to run, `⌘⇧↵` to EXPLAIN; Run, Explain, Dry-run and Save take just the selected part when there is one), sortable/filterable Data Grid with JSON Cell Inspector and CSV/JSON/Markdown copy, interactive SVG ER diagram with foreign-key connectors, visual EXPLAIN tree with full-scan warnings, and pending Proposals queue.
- **Workspace saved queries & Mirador Settings transfer:** Save named SQL queries per workspace (optionally tied to a specific connection, with notes, filtering, one-click load/run, edit, and delete). Manual connections, read-only overrides, and saved queries export and import through Mirador's **Settings › Export and import** (and `mirador export-settings` / `import-settings`) — secret-free by default (preserving existing local passwords/tokens on re-import), or with saved secrets when **Include secrets** is checked.
- **Apache Impala (read-only):** Connects over binary HiveServer2 (port 21050, protocol V6) in a separate Bun child process, keeping native Kerberos libraries and `KRB5_CONFIG` out of Mirador's host process. URL format: `impala://host:21050/database?auth=kerberos&tls=require&ca=/path/to/ca.pem` (also supports `impalas://`, `service=impala`, `fqdn=...`, `principal=...`, `krb5conf=...`, `auth=plain`, `auth=none`, `insecure=1`). On macOS, Kerberos uses a relocatable MIT krb5 + `kerberos.node` bundle (reading your normal `kinit` ticket) built by `scripts/build-krb5-bundle.sh` or downloaded on first Kerberos connection with SHA-256 verification. Introspects one database at a time and parses Impala's text `EXPLAIN` trees; write proposals are disabled.
- **Strictly read-only agent tools (`plugin_load`):**
  - `db_connections`, `db_schema`, `db_query` (also `/sequel:db_query`), and `db_explain` run strictly read-only with lexer-level SQL guards and DB-level read-only transactions. On PostgreSQL the guard also refuses the server's own functions that act outside the transaction, such as `lo_export`, `dblink` and `pg_reload_conf`. SQL Server has no read-only transaction, so there each query runs in one that is rolled back; reading a linked server in it needs MSDTC.
- **Agent-drafted connections (`db_add_connection`):** the agent publishes an **Add database** card filled in with the host, port, database, user, TLS mode and read-only choice it found. You type the password, test the connection and save it, and the agent hears the new connection's id. Passwords and tokens never pass through the chat: the tool refuses them.
- **Safe transactional write approvals (`db_propose`):**
  - Dry-runs proposed `INSERT`/`UPDATE`/`DELETE`/`DDL` statements inside `BEGIN…ROLLBACK` (PostgreSQL, MySQL/MariaDB DML, SQL Server) or on an isolated temp copy (SQLite, DuckDB), capturing exact before/after row diffs and publishing an **Apply / Reject** approval card on the canvas.
  - Shows a proposal without a dry run, saying why, when a rollback or a temp copy couldn't take back what it does, such as a `COMMIT`, a `COPY` to a file, or a write to a MyISAM table, including one it only reaches through a view, a trigger or a function. MySQL hides triggers from an account without the `TRIGGER` privilege, so Sequel can't follow those.

## Developing

```bash
bun install
bun run typecheck
bun run test
SEQUEL_DOCKER_TESTS=1 bun test docker   # optional live Docker PostgreSQL, MySQL, MariaDB, SQL Server and DuckDB tests
bun run build
```
