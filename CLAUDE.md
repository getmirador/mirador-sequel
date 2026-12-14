# Sequel for Mirador

Multi-database SQL workbench, interactive ER schema graph, visual EXPLAIN tree, and transactional dry-run mutation diffs for Mirador (plugin API 36: workspace-scoped `workspaceTab`, canvas items, on-demand MCP tools, and `guide.md`).

- Bun and strict TypeScript everywhere; imports carry `.ts` / `.tsx` extensions. React 19 for `view/`, bundled into `dist/view.js` by `scripts/build-view.ts`.
- Uses Bun's native `Bun.SQL` (PostgreSQL, MySQL, MariaDB), native `bun:sqlite` (SQLite), native `fetch` (ClickHouse HTTP JSON, Turso/LibSQL Hrana HTTP), local `duckdb` CLI (DuckDB), and lazy pure-JS `tedious` (SQL Server / MSSQL). Zero native C++ addon builds.
- Credentials stay strictly on the host: redact passwords/tokens from every UI state object, canvas item, MCP tool output, and error message.
- Run `bun run typecheck`, `bun run test`, and `bun run build` before every commit.
- Mirador's sandboxed iframe has no `allow-forms`: never rely on `<form onSubmit>`; handle button clicks and `Enter`/`⌘Enter`/`Escape` explicitly.
- Commits: authored by the owner only, with no AI attribution or trailers. One plain sentence saying what the user gets.
