import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDbAdapter } from "../sequel/drivers/duckdb.ts";
import type { ConnectionSecret } from "../sequel/model.ts";
import { tryProposal } from "./docker.ts";

const RUN_DUCKDB = process.env.SEQUEL_DOCKER_TESTS === "1" || process.env.SEQUEL_DOCKER_DUCKDB === "1";

describe.skipIf(!RUN_DUCKDB)("Sequel with the DuckDB CLI from its Docker image", () => {
  const adapter = new DuckDbAdapter();
  let dir: string;
  let conn: ConnectionSecret;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "sequel-duckdb-"));
    const cli = join(dir, "duckdb");
    writeFileSync(cli, `#!/bin/sh\nexec docker run --rm --network none -v "${tmpdir()}:${tmpdir()}" --entrypoint /duckdb duckdb/duckdb:latest "$@"\n`);
    chmodSync(cli, 0o755);
    spyOn(Bun, "which").mockReturnValue(cli);
    conn = { id: "duck", name: "Duck", dialect: "duckdb", source: "manual", filePath: join(dir, "metrics.duckdb") };
    await adapter.applyMutation(conn, "CREATE TABLE t (a INT); INSERT INTO t VALUES (1)");
  }, 60_000);

  afterAll(() => {
    spyOn(Bun, "which").mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  test("a query reads files but can't have DuckDB write one", async () => {
    writeFileSync(join(dir, "in.csv"), "a\n5\n");
    expect((await adapter.runReadOnlyQuery(conn, `SELECT a FROM read_csv('${join(dir, "in.csv")}')`)).rows).toEqual([{ a: 5 }]);
    const log = join(dir, "log");
    await expect(adapter.runReadOnlyQuery(conn, `SELECT * FROM enable_logging(storage = 'file', storage_config = {'path': '${log}'})`)).rejects.toThrow(/locked/);
    expect(existsSync(log)).toBe(false);
  }, 30_000);

  test("a proposal is tried on a copy, and not at all when it writes a file", async () => {
    expect(await tryProposal(conn, "UPDATE t SET a = 2")).toMatchObject({ dryRunMode: "temp-copy" });
    const profile = join(dir, "profile.json");
    expect((await tryProposal(conn, `SET enable_profiling = 'json'; SET profiling_output = '${profile}'; UPDATE t SET a = 2`)).dryRunMode).toBe("preview-only");
    expect(existsSync(profile)).toBe(false);
    expect((await adapter.runReadOnlyQuery(conn, "SELECT a FROM t")).rows).toEqual([{ a: 1 }]);
  }, 30_000);
});
