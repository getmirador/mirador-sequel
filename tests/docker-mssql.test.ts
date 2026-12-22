import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MssqlAdapter } from "../sequel/drivers/mssql.ts";
import type { ConnectionSecret, ExplainNode } from "../sequel/model.ts";
import { SQL_LEXING } from "../sequel/sql-guard.ts";
import { runDocker, tryProposal, waitUntilReady } from "./docker.ts";

const RUN_MSSQL = process.env.SEQUEL_DOCKER_TESTS === "1" || process.env.SEQUEL_DOCKER_MSSQL === "1";
const PASSWORD = "Sequel-test-1234";
const IMAGE = process.env.SEQUEL_MSSQL_IMAGE || "mcr.microsoft.com/mssql/server:2022-latest";
const SESSION_ENCRYPTION_SQL = "SELECT encrypt_option FROM sys.dm_exec_connections WHERE session_id = @@SPID";

function urlConnection(port: number, query = ""): ConnectionSecret {
  return {
    id: `docker-mssql-${port}${query}`,
    name: "Docker SQL Server",
    dialect: "mssql",
    source: "manual",
    url: `mssql://sa:${PASSWORD}@127.0.0.1:${port}/master${query}`,
  };
}

/** Runs a SQL Server whose mssql.conf holds the given settings, and waits until `ready` can sign in. */
function useSqlServer(port: number, mssqlConf: string, ready: ConnectionSecret, adapter: MssqlAdapter) {
  const name = `sequel-test-mssql-${port}-${Date.now()}`;
  let configDir = "";

  beforeAll(async () => {
    configDir = mkdtempSync(join(tmpdir(), "sequel-mssql-"));
    writeFileSync(join(configDir, "mssql.conf"), mssqlConf);
    await runDocker([
      "run",
      "-d",
      "--rm",
      "--platform",
      "linux/amd64",
      "--name",
      name,
      "-e",
      "ACCEPT_EULA=Y",
      "-e",
      `MSSQL_SA_PASSWORD=${PASSWORD}`,
      "-v",
      `${join(configDir, "mssql.conf")}:/var/opt/mssql/mssql.conf`,
      "-p",
      `127.0.0.1:${port}:1433`,
      IMAGE,
    ]);
    await waitUntilReady(() => adapter.testConnection(ready), 150_000);
  }, 180_000);

  afterAll(async () => {
    await runDocker(["rm", "-f", name]).catch(() => {});
    if (configDir) rmSync(configDir, { recursive: true, force: true });
  });
}

function nodesOf(nodes: ExplainNode[]): ExplainNode[] {
  return nodes.flatMap((node) => [node, ...nodesOf(node.children)]);
}

describe.skipIf(!RUN_MSSQL)("Sequel live Docker SQL Server that forces encryption, as Azure SQL does", () => {
  const port = 21433;
  const adapter = new MssqlAdapter();
  const urlConn = urlConnection(port);
  const fieldsConn: ConnectionSecret = {
    id: "docker-mssql-fields",
    name: "Docker SQL Server fields",
    dialect: "mssql",
    source: "manual",
    host: "127.0.0.1",
    port,
    username: "sa",
    password: PASSWORD,
  };

  useSqlServer(port, "[network]\nforceencryption = 1\n", urlConnection(port, "?encrypt=true"), adapter);

  test(
    "SQL Server: a plain URL and host and port fields both sign in, encrypted",
    async () => {
      for (const conn of [urlConn, fieldsConn]) {
        const { rows } = await adapter.runReadOnlyQuery(conn, SESSION_ENCRYPTION_SQL);
        expect(rows[0]?.encrypt_option).toBe("TRUE");
      }
    },
    30_000,
  );

  test(
    "SQL Server: db_query changes nothing, whether the guard refuses the write or only the rollback undoes it",
    async () => {
      const bareSql = "SELECT 1 AS n DELETE FROM kept";
      await adapter.applyMutation(urlConn, "CREATE TABLE kept (id INT PRIMARY KEY); INSERT INTO kept VALUES (1), (2)");
      const rowsKept = async () => (await adapter.runReadOnlyQuery(urlConn, "SELECT id FROM kept")).rowCount;

      for (const sql of [bareSql, "SELECT 1 AS [it's] DELETE FROM kept --'", "SELECT 1 EXEC('DELETE FROM kept')"]) {
        await expect(adapter.runReadOnlyQuery(urlConn, sql)).rejects.toThrow(/statement of its own/);
      }
      expect(await rowsKept()).toBe(2);

      const { semicolonsOptional } = SQL_LEXING.mssql;
      SQL_LEXING.mssql.semicolonsOptional = false;
      try {
        await adapter.runReadOnlyQuery(urlConn, bareSql);
      } finally {
        SQL_LEXING.mssql.semicolonsOptional = semicolonsOptional;
      }
      expect(await rowsKept()).toBe(2);
    },
    30_000,
  );

  test(
    "SQL Server: nothing of a proposal is written before it is approved",
    async () => {
      await adapter.applyMutation(urlConn, "CREATE TABLE proposed (id INT); INSERT INTO proposed VALUES (1)");
      for (const sql of ["UPDATE proposed SET id = 2 COMMIT DELETE FROM proposed", "UPDATE proposed SET id = 2; COMMIT; DELETE FROM proposed", "EXEC('COMMIT; DELETE FROM proposed')"]) {
        expect([sql, (await tryProposal(urlConn, sql)).dryRunMode]).toEqual([sql, "preview-only"]);
        expect((await adapter.runReadOnlyQuery(urlConn, "SELECT id FROM proposed")).rows).toEqual([{ id: 1 }]);
      }
      expect((await tryProposal(urlConn, "UPDATE proposed SET id = 3")).dryRunMode).toBe("transaction-rollback");
    },
    30_000,
  );

  test(
    "SQL Server: schema + FKs, read-only queries, SHOWPLAN, and BEGIN TRANSACTION...ROLLBACK dry-run diff + apply",
    async () => {
      await adapter.applyMutation(
        urlConn,
        `CREATE TABLE teams (id INT IDENTITY PRIMARY KEY, name NVARCHAR(64) NOT NULL, seats INT NOT NULL);
         CREATE TABLE members (id INT IDENTITY PRIMARY KEY, team_id INT NOT NULL REFERENCES teams(id), handle NVARCHAR(64) NOT NULL);
         INSERT INTO teams (name, seats) VALUES ('core', 5), ('growth', 10);
         INSERT INTO members (team_id, handle) VALUES (1, 'alice');`,
      );

      const schema = await adapter.introspectSchema(urlConn);
      const members = schema.tables.find((t) => t.name === "members")!;
      expect(members.foreignKeys.some((fk) => fk.column === "team_id" && fk.refTable === "teams")).toBe(true);
      expect(members.columns.find((c) => c.name === "id")?.primaryKey).toBe(true);

      const qr = await adapter.runReadOnlyQuery(urlConn, "SELECT name, seats FROM teams ORDER BY id");
      expect(qr.rowCount).toBe(2);
      await expect(adapter.runReadOnlyQuery(urlConn, "DELETE FROM teams")).rejects.toThrow();

      const plan = await adapter.explainQuery(urlConn, "SELECT * FROM members WHERE team_id = 1");
      const scan = nodesOf(plan.root).find((node) => node.operation === "Clustered Index Scan");
      expect(scan).toMatchObject({
        operation: "Clustered Index Scan",
        relation: "members",
        warning: "Full table scan on members",
      });
      expect(scan?.index).toBeTruthy();
      expect(plan.warnings).toContain("Full table scan on members");

      const seekPlan = await adapter.explainQuery(urlConn, "SELECT * FROM members WHERE id = 1");
      const seek = nodesOf(seekPlan.root).find((node) => node.operation === "Clustered Index Seek");
      expect(seek).toMatchObject({ operation: "Clustered Index Seek", relation: "members" });
      expect(seek?.index).toBeTruthy();
      expect(seekPlan.warnings).toEqual([]);

      const joinPlan = await adapter.explainQuery(
        urlConn,
        "SELECT t.name, m.handle FROM teams t JOIN members m ON m.team_id = t.id WHERE m.handle = 'alice'",
      );
      expect(joinPlan.root).toHaveLength(1);
      expect(joinPlan.root[0]!.operation).not.toContain("|--");
      expect(nodesOf(joinPlan.root).some((node) => node.relation === "teams")).toBe(true);
      expect(nodesOf(joinPlan.root).some((node) => node.relation === "members")).toBe(true);

      const dry = await adapter.dryRunMutation(urlConn, "UPDATE teams SET seats = 25 WHERE name = 'core'");
      expect(dry.dryRunMode).toBe("transaction-rollback");
      expect(dry.updatedCount).toBe(1);
      expect(dry.rowDiffs[0]?.changedColumns).toEqual(["seats"]);
      const stillFive = await adapter.runReadOnlyQuery(urlConn, "SELECT seats FROM teams WHERE name = 'core'");
      expect(Number(stillFive.rows[0]?.seats)).toBe(5);

      await adapter.applyMutation(urlConn, "UPDATE teams SET seats = 25 WHERE name = 'core'");
      const nowTwentyFive = await adapter.runReadOnlyQuery(urlConn, "SELECT seats FROM teams WHERE name = 'core'");
      expect(Number(nowTwentyFive.rows[0]?.seats)).toBe(25);
    },
    60_000,
  );
});

describe.skipIf(!RUN_MSSQL)("Sequel live Docker SQL Server whose TLS handshake fails", () => {
  const port = 21434;
  const encryptAttempts: boolean[] = [];
  const adapter = new MssqlAdapter(async () => {
    const tedious = await import("tedious");
    class SpyConnection extends tedious.Connection {
      constructor(config: ConstructorParameters<typeof tedious.Connection>[0]) {
        encryptAttempts.push(Boolean(config.options?.encrypt));
        super(config);
      }
    }
    return { ...tedious, Connection: SpyConnection } as typeof tedious;
  });

  // Bun's TLS starts at version 1.2, so its handshake with this server fails.
  useSqlServer(port, "[network]\ntlsprotocols = 1.0\n", urlConnection(port, "?encrypt=false"), adapter);

  test(
    "SQL Server: a server whose TLS handshake fails signs in unencrypted, skips the failed handshake on later operations until released, and still fails when encrypt=true",
    async () => {
      const plainConn = urlConnection(port);

      encryptAttempts.length = 0;
      const first = await adapter.runReadOnlyQuery(plainConn, SESSION_ENCRYPTION_SQL);
      expect(first.rows[0]?.encrypt_option).toBe("FALSE");
      expect(encryptAttempts).toEqual([true, false]);

      encryptAttempts.length = 0;
      const second = await adapter.runReadOnlyQuery(plainConn, SESSION_ENCRYPTION_SQL);
      expect(second.rows[0]?.encrypt_option).toBe("FALSE");
      expect(encryptAttempts).toEqual([false]);

      await adapter.release(plainConn);
      encryptAttempts.length = 0;
      const afterRelease = await adapter.runReadOnlyQuery(plainConn, SESSION_ENCRYPTION_SQL);
      expect(afterRelease.rows[0]?.encrypt_option).toBe("FALSE");
      expect(encryptAttempts).toEqual([true, false]);

      encryptAttempts.length = 0;
      await expect(adapter.testConnection(urlConnection(port, "?encrypt=true"))).rejects.toThrow("socket hang up");
      expect(encryptAttempts).toEqual([true]);
    },
    30_000,
  );
});
