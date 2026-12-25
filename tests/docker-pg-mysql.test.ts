import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { BunSqlAdapter } from "../sequel/drivers/bun-sql.ts";
import type { ConnectionSecret } from "../sequel/model.ts";
import { runDocker, tryProposal, waitUntilReady } from "./docker.ts";

const RUN_PG = process.env.SEQUEL_DOCKER_TESTS === "1" || process.env.SEQUEL_DOCKER_PG === "1";
const RUN_MYSQL = process.env.SEQUEL_DOCKER_TESTS === "1" || process.env.SEQUEL_DOCKER_MYSQL === "1";

/** Closing a pool ends its server sessions asynchronously, so the count may lag the close by a moment. */
async function untilNoSessions(sessions: () => Promise<number>): Promise<void> {
  await waitUntilReady(async () => {
    const open = await sessions();
    if (open > 0) throw new Error(`${open} sessions of the released pool are still open.`);
  }, 5_000);
}

async function sessionCipherOf(adapter: BunSqlAdapter, conn: ConnectionSecret): Promise<string> {
  const { rows } = await adapter.runReadOnlyQuery(conn, "SHOW SESSION STATUS LIKE 'Ssl_cipher'");
  return String(rows[0]?.Value ?? "");
}

/** Tables without transactions that a proposal only reaches through what the server has stored. */
async function expectHiddenWritesUntried(root: ConnectionSecret & { url: string }): Promise<void> {
  const server = new SQL(root.url.replace(/^mariadb:/, "mysql:"), { max: 1, tls: root.dialect === "mysql" ? { rejectUnauthorized: false } : false });
  const lines = async () => (await server.unsafe("SELECT note FROM journal.`lines`")).length;
  try {
    for (const statement of [
      "SET GLOBAL log_bin_trust_function_creators = 1",
      "CREATE DATABASE journal",
      "CREATE TABLE journal.`lines` (note VARCHAR(20)) ENGINE = MyISAM",
      "CREATE TABLE journal.entries (note VARCHAR(20))",
      "CREATE TRIGGER journal.entry_added AFTER INSERT ON journal.entries FOR EACH ROW INSERT INTO `lines` VALUES (NEW.note)",
      "CREATE VIEW journal_lines AS SELECT note FROM journal.`lines`",
      "CREATE VIEW lines_again AS SELECT note FROM journal_lines",
      "CREATE TABLE orders (id INT, state VARCHAR(20))",
      "CREATE TABLE stock (id INT, state VARCHAR(20))",
      "CREATE TABLE plain (id INT, state VARCHAR(20))",
      "CREATE VIEW plain_view AS SELECT id, state FROM plain",
      "CREATE FUNCTION noted(what VARCHAR(20)) RETURNS VARCHAR(20) MODIFIES SQL DATA BEGIN INSERT INTO journal.`lines` VALUES (what); RETURN what; END",
      "CREATE TRIGGER stock_changed AFTER UPDATE ON stock FOR EACH ROW INSERT INTO journal.`lines` VALUES (NEW.state)",
      "CREATE TRIGGER order_changed AFTER UPDATE ON orders FOR EACH ROW UPDATE stock SET state = NEW.state",
      "CREATE TABLE parcels (id INT)",
      "CREATE PROCEDURE note_parcel() INSERT INTO journal.`lines` VALUES ('parcel')",
      "CREATE TRIGGER parcel_added AFTER INSERT ON parcels FOR EACH ROW CALL note_parcel()",
      "INSERT INTO orders VALUES (1, 'new')",
      "INSERT INTO stock VALUES (1, 'new')",
      "INSERT INTO plain VALUES (1, 'new')",
      "CREATE USER clerk IDENTIFIED BY 'clerkpw'",
      "GRANT SELECT, INSERT, UPDATE, EXECUTE ON sequeldb.* TO clerk",
      "CREATE USER manager IDENTIFIED BY 'managerpw'",
      "GRANT ALL ON sequeldb.* TO manager",
    ])
      await server.unsafe(statement);
    for (const [sql, through] of [
      ["INSERT INTO journal_lines VALUES ('by a view')", 'the view "journal_lines"'],
      ["INSERT INTO lines_again VALUES ('by two views')", 'the view "journal_lines"'],
      ["UPDATE stock SET state = 'by a trigger'", 'the trigger "stock_changed"'],
      ["UPDATE orders SET state = 'by two triggers'", 'the trigger "stock_changed"'],
      ["UPDATE plain SET state = noted('by a function')", 'the function "noted"'],
      ["INSERT INTO parcels VALUES (1)", 'the procedure "note_parcel"'],
      ["INSERT INTO journal.entries VALUES ('in another db')", 'the trigger "entry_added"'],
    ] as const) {
      const { dryRunMode, caveats } = await tryProposal(root, sql);
      expect([sql, dryRunMode, caveats[0], await lines()]).toEqual([
        sql,
        "preview-only",
        `The storage engine of "lines", which ${through} uses, has no transactions, so a write there can't be rolled back.`,
        0,
      ]);
    }
    expect(await tryProposal(root, "UPDATE plain_view SET state = 'tried'")).toMatchObject({ dryRunMode: "transaction-rollback", affectedRows: 1 });

    const signedInAs = (user: string): ConnectionSecret => ({ ...root, id: `${root.id}-${user}`, url: root.url.replace("root:rootpw", `${user}:${user}pw`) });
    const unknown = "so whether a rollback would take back all it writes isn't known.";
    for (const [user, sql, why] of [
      ["clerk", "INSERT INTO journal_lines VALUES ('by a view')", 'This account may not read the definition of the view "journal_lines"'],
      ["clerk", "UPDATE plain SET state = noted('by a function')", 'This account may not read the definition of the function "noted"'],
      ["manager", "INSERT INTO journal_lines VALUES ('by a view')", 'The view "journal_lines" runs as another account, which may write to tables this one can\'t see'],
      ["manager", "UPDATE stock SET state = 'by a trigger'", 'The trigger "stock_changed" runs as another account, which may write to tables this one can\'t see'],
    ] as const) {
      const { dryRunMode, caveats } = await tryProposal(signedInAs(user), sql);
      expect([user, sql, dryRunMode, caveats[0], await lines()]).toEqual([user, sql, "preview-only", `${why}, ${unknown}`, 0]);
    }
    for (const user of ["clerk", "manager"]) expect((await tryProposal(signedInAs(user), "UPDATE plain SET state = 'tried'")).dryRunMode).toBe("transaction-rollback");

    const manager = new SQL(signedInAs("manager").url!.replace(/^mariadb:/, "mysql:"), { max: 1, tls: root.dialect === "mysql" ? { rejectUnauthorized: false } : false });
    try {
      await manager.unsafe("CREATE TRIGGER plain_changed AFTER UPDATE ON plain FOR EACH ROW INSERT INTO parcels_seen VALUES (NEW.id)");
      await manager.unsafe("CREATE TABLE parcels_seen (id INT)");
      expect((await tryProposal(signedInAs("manager"), "UPDATE plain SET state = 'by their own trigger'")).dryRunMode).toBe("transaction-rollback");
    } finally {
      await manager.close();
    }
  } finally {
    await server.close();
  }
}

describe.skipIf(!RUN_PG)("Sequel live Docker PostgreSQL integration", () => {
  const pgName = `sequel-test-pg-${Date.now()}`;
  const pgPort = 25432;
  const pgAdapter = new BunSqlAdapter("postgres");
  const pgImage = process.env.SEQUEL_PG_IMAGE || "postgres:16-alpine";

  const pgConn: ConnectionSecret = {
    id: "docker-pg",
    name: "Docker Postgres",
    dialect: "postgres",
    source: "manual",
    url: `postgres://sequel:sequelpw@127.0.0.1:${pgPort}/sequeldb`,
  };

  beforeAll(async () => {
    await runDocker([
      "run",
      "-d",
      "--rm",
      "--name",
      pgName,
      "-e",
      "POSTGRES_USER=sequel",
      "-e",
      "POSTGRES_PASSWORD=sequelpw",
      "-e",
      "POSTGRES_DB=sequeldb",
      "-p",
      `127.0.0.1:${pgPort}:5432`,
      pgImage,
    ]);
    await waitUntilReady(() => pgAdapter.testConnection(pgConn), 45_000);
  }, 60_000);

  afterAll(async () => {
    await pgAdapter.close();
    await runDocker(["rm", "-f", pgName]).catch(() => {});
  });

  test(
    "PostgreSQL: schema + FKs, read-only enforcement, EXPLAIN ANALYZE JSON, and BEGIN...ROLLBACK dry-run diff + apply",
    async () => {
      await pgAdapter.applyMutation(
        pgConn,
        `CREATE TABLE accounts (id SERIAL PRIMARY KEY, email TEXT NOT NULL UNIQUE, tier TEXT NOT NULL);
         CREATE TABLE invoices (id SERIAL PRIMARY KEY, account_id INT NOT NULL REFERENCES accounts(id), amount INT NOT NULL);
         INSERT INTO accounts (email, tier) VALUES ('a@test.io', 'free'), ('b@test.io', 'pro');
         INSERT INTO invoices (account_id, amount) VALUES (1, 1500), (2, 4900);`,
      );

      const schema = await pgAdapter.introspectSchema(pgConn);
      const invoices = schema.tables.find((t) => t.name === "invoices")!;
      expect(invoices.foreignKeys.some((fk) => fk.column === "account_id" && fk.refTable === "accounts")).toBe(true);
      expect(invoices.columns.find((c) => c.name === "id")?.primaryKey).toBe(true);

      // Read-only query works and blocks writes
      const qr = await pgAdapter.runReadOnlyQuery(pgConn, "SELECT email, tier FROM accounts ORDER BY id");
      expect(qr.rowCount).toBe(2);
      await expect(pgAdapter.runReadOnlyQuery(pgConn, "DELETE FROM accounts")).rejects.toThrow();
      await expect(pgAdapter.runReadOnlyQuery(pgConn, "SELECT '\\'; COMMIT; DELETE FROM invoices; --'")).rejects.toThrow(/not a read-only query/);
      expect((await pgAdapter.runReadOnlyQuery(pgConn, "SELECT E'it\\'s; fine' AS note, id FROM invoices")).rowCount).toBe(2);

      // A superuser's functions that write files or reload the server do so in a read-only transaction and in one that is rolled back.
      await expect(pgAdapter.runReadOnlyQuery(pgConn, "SELECT pg_reload_conf()")).rejects.toThrow(/pg_reload_conf\(\) does lasts/);
      expect((await pgAdapter.dryRunMutation(pgConn, "INSERT INTO invoices (account_id, amount) SELECT 1, lo_export(lo_from_bytea(4242, 'x'), '/tmp/leak')")).caveats[0]).toContain("lo_export");
      expect((await pgAdapter.runReadOnlyQuery(pgConn, "SELECT pg_stat_file('/tmp/leak', true) AS file")).rows[0]).toMatchObject({ file: null });

      // EXPLAIN ANALYZE JSON parses cleanly
      const plan = await pgAdapter.explainQuery(pgConn, "SELECT * FROM invoices WHERE account_id = 1", { analyze: true });
      expect(plan.analyzed).toBe(true);
      expect(plan.root.length).toBe(1);
      expect(typeof plan.executionTimeMs).toBe("number");

      // Dry-run BEGIN...ROLLBACK captures exact diff WITHOUT mutating live Postgres!
      const dry = await pgAdapter.dryRunMutation(pgConn, "UPDATE accounts SET tier = 'enterprise' WHERE email = 'a@test.io'");
      expect(dry.dryRunMode).toBe("transaction-rollback");
      expect(dry.updatedCount).toBe(1);
      expect(dry.rowDiffs[0]?.changedColumns).toEqual(["tier"]);

      const stillFree = await pgAdapter.runReadOnlyQuery(pgConn, "SELECT tier FROM accounts WHERE email = 'a@test.io'");
      expect(stillFree.rows[0]?.tier).toBe("free");

      // Real Apply commits cleanly
      await pgAdapter.applyMutation(pgConn, "UPDATE accounts SET tier = 'enterprise' WHERE email = 'a@test.io'");
      const nowEnterprise = await pgAdapter.runReadOnlyQuery(pgConn, "SELECT tier FROM accounts WHERE email = 'a@test.io'");
      expect(nowEnterprise.rows[0]?.tier).toBe("enterprise");
    },
    30_000,
  );

  test("PostgreSQL: db_query can't write where the server takes a backslash as an escape", async () => {
    await pgAdapter.applyMutation(pgConn, "CREATE TABLE kept (id INT); INSERT INTO kept VALUES (1); ALTER ROLE sequel SET standard_conforming_strings = off");
    const oldRules = new BunSqlAdapter("postgres");
    try {
      const hiddenWrite = "SELECT '\\' || '; COMMIT; DELETE FROM kept; --'";
      await oldRules.runReadOnlyQuery(pgConn, hiddenWrite);
      await oldRules.explainQuery(pgConn, hiddenWrite);
      await expect(oldRules.explainQuery(pgConn, "EXPLAIN DELETE FROM kept", { analyze: true })).rejects.toThrow(/not a read-only query/);
      expect((await oldRules.runReadOnlyQuery(pgConn, "SELECT id FROM kept")).rowCount).toBe(1);
    } finally {
      await oldRules.close();
      await pgAdapter.applyMutation(pgConn, "ALTER ROLE sequel RESET standard_conforming_strings");
    }
  });

  test("PostgreSQL: a proposal writes what its dry run showed where the server takes a backslash as an escape", async () => {
    await pgAdapter.applyMutation(pgConn, "CREATE TABLE shown (id INT); INSERT INTO shown VALUES (1); ALTER ROLE sequel SET standard_conforming_strings = off");
    const oldRules = new BunSqlAdapter("postgres");
    try {
      const update = "UPDATE shown SET id = 2 WHERE '\\' <> '; DELETE FROM shown; --'";
      expect(await oldRules.dryRunMutation(pgConn, update)).toMatchObject({ updatedCount: 1, deletedCount: 0 });
      await oldRules.applyMutation(pgConn, update);
      expect((await oldRules.runReadOnlyQuery(pgConn, "SELECT id FROM shown")).rows).toEqual([{ id: 2 }]);
    } finally {
      await oldRules.close();
      await pgAdapter.applyMutation(pgConn, "ALTER ROLE sequel RESET standard_conforming_strings");
    }
  });

  test("PostgreSQL: a new table and its first rows can be tried", async () => {
    const dry = await pgAdapter.dryRunMutation(pgConn, "CREATE TABLE fresh (id INT PRIMARY KEY); INSERT INTO fresh VALUES (1)");
    expect(dry).toMatchObject({ dryRunMode: "transaction-rollback", insertedCount: 1 });
    expect(await pgAdapter.dryRunMutation(pgConn, "DROP TABLE kept; UPDATE shown SET id = 3")).toMatchObject({ updatedCount: 1 });
  });

  test("PostgreSQL: nothing of a proposal is written before it is approved", async () => {
    await pgAdapter.applyMutation(pgConn, "CREATE TABLE proposed (id INT); INSERT INTO proposed VALUES (1)");
    for (const sql of [
      "UPDATE proposed SET id = 2; COMMIT; DELETE FROM proposed",
      "UPDATE proposed SET id = 2; ROLLBACK; DELETE FROM proposed",
      "UPDATE proposed SET id = 2; END; DELETE FROM proposed",
      "COPY proposed TO '/tmp/proposed.csv'",
      "DO $$ BEGIN COPY proposed TO '/tmp/proposed.csv'; END $$",
      "CREATE FUNCTION leak() RETURNS void LANGUAGE plpgsql AS $$ BEGIN COPY proposed TO '/tmp/proposed.csv'; END $$; SELECT leak()",
    ]) {
      expect([sql, (await tryProposal(pgConn, sql)).dryRunMode]).toEqual([sql, "preview-only"]);
      expect((await pgAdapter.runReadOnlyQuery(pgConn, "SELECT id FROM proposed")).rows).toEqual([{ id: 1 }]);
    }
    expect((await tryProposal(pgConn, "UPDATE proposed SET id = 3; ALTER TABLE proposed ADD COLUMN note TEXT; GRANT SELECT ON proposed TO PUBLIC")).dryRunMode).toBe("transaction-rollback");
    expect((await pgAdapter.runReadOnlyQuery(pgConn, "SELECT * FROM proposed")).rows).toEqual([{ id: 1 }]);
  });

  test(
    "PostgreSQL: releasing a connection ends its sessions on the server",
    async () => {
      await pgAdapter.applyMutation(pgConn, "CREATE ROLE watcher LOGIN PASSWORD 'watcherpw' IN ROLE pg_read_all_stats");
      const watcher: ConnectionSecret = { ...pgConn, id: "docker-pg-watcher", url: `postgres://watcher:watcherpw@127.0.0.1:${pgPort}/sequeldb` };
      // The server's own background workers, such as the logical replication launcher, run as the bootstrap user sequel.
      const sessionsOfSequel = async () => {
        const { rows } = await pgAdapter.runReadOnlyQuery(
          watcher,
          "SELECT count(*)::int AS sessions FROM pg_stat_activity WHERE usename = 'sequel' AND backend_type = 'client backend'",
        );
        return Number(rows[0]?.sessions);
      };
      await pgAdapter.runReadOnlyQuery(pgConn, "SELECT 1");
      expect(await sessionsOfSequel()).toBeGreaterThan(0);

      await pgAdapter.release(pgConn);

      await untilNoSessions(sessionsOfSequel);
    },
    30_000,
  );
});

describe.skipIf(!RUN_MYSQL)("Sequel live Docker MySQL integration", () => {
  const myName = `sequel-test-my-${Date.now()}`;
  const myPort = 23306;
  const myAdapter = new BunSqlAdapter("mysql");
  const myImage = process.env.SEQUEL_MYSQL_IMAGE || "mysql:8.4";

  const myConn: ConnectionSecret = {
    id: "docker-my",
    name: "Docker MySQL",
    dialect: "mysql",
    source: "manual",
    url: `mysql://sequel:sequelpw@127.0.0.1:${myPort}/sequeldb`,
  };

  beforeAll(async () => {
    await runDocker([
      "run",
      "-d",
      "--rm",
      "--name",
      myName,
      "-e",
      "MYSQL_ROOT_PASSWORD=rootpw",
      "-e",
      "MYSQL_USER=sequel",
      "-e",
      "MYSQL_PASSWORD=sequelpw",
      "-e",
      "MYSQL_DATABASE=sequeldb",
      "-p",
      `127.0.0.1:${myPort}:3306`,
      myImage,
    ]);
    await waitUntilReady(() => myAdapter.testConnection(myConn), 90_000);
  }, 120_000);

  afterAll(async () => {
    await myAdapter.close();
    await runDocker(["rm", "-f", myName]).catch(() => {});
  });

  test(
    "MySQL: schema + FKs, read-only queries, EXPLAIN JSON, DML BEGIN...ROLLBACK dry-run, and DDL auto-commit safeguard",
    async () => {
      await myAdapter.applyMutation(
        myConn,
        `CREATE TABLE teams (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(64) NOT NULL, seats INT NOT NULL);
         CREATE TABLE members (id INT AUTO_INCREMENT PRIMARY KEY, team_id INT NOT NULL, handle VARCHAR(64) NOT NULL, FOREIGN KEY (team_id) REFERENCES teams(id));
         INSERT INTO teams (name, seats) VALUES ('core', 5), ('growth', 10);
         INSERT INTO members (team_id, handle) VALUES (1, 'alice');`,
      );

      const schema = await myAdapter.introspectSchema(myConn);
      const members = schema.tables.find((t) => t.name === "members")!;
      expect(members.foreignKeys.some((fk) => fk.column === "team_id" && fk.refTable === "teams")).toBe(true);
      expect(members.columns.find((c) => c.name === "id")?.primaryKey).toBe(true);

      const qr = await myAdapter.runReadOnlyQuery(myConn, "SELECT name, seats FROM teams ORDER BY id");
      expect(qr.rowCount).toBe(2);

      await expect(myAdapter.runReadOnlyQuery(myConn, "SELECT 1 --1; COMMIT; DELETE FROM members")).rejects.toThrow(/not a read-only query/);
      await expect(myAdapter.runReadOnlyQuery(myConn, "SELECT 1 /*! INTO OUTFILE '/tmp/x' */")).rejects.toThrow(/leave the comments out/);
      expect((await myAdapter.runReadOnlyQuery(myConn, "SELECT 'it\\'s; fine' AS note, 3 --1 AS n FROM members # one row")).rows[0]).toMatchObject({ note: "it's; fine" });

      const plan = await myAdapter.explainQuery(myConn, "SELECT * FROM members WHERE team_id = 1");
      expect(plan.root.length).toBeGreaterThan(0);

      // DML dry-run rolls back cleanly without changing live MySQL!
      const dryDml = await myAdapter.dryRunMutation(myConn, "UPDATE teams SET seats = 25 WHERE name = 'core'");
      expect(dryDml.dryRunMode).toBe("transaction-rollback");
      expect(dryDml.updatedCount).toBe(1);
      expect(dryDml.rowDiffs[0]?.changedColumns).toEqual(["seats"]);

      const stillFive = await myAdapter.runReadOnlyQuery(myConn, "SELECT seats FROM teams WHERE name = 'core'");
      expect(Number(stillFive.rows[0]?.seats)).toBe(5);

      // DDL dry-run refuses to execute against MySQL (auto-commit safety!)
      const dryDdl = await myAdapter.dryRunMutation(myConn, "ALTER TABLE teams ADD COLUMN region VARCHAR(32)");
      expect(dryDdl.dryRunMode).toBe("preview-only");
      expect(dryDdl.caveats.some((c) => c.includes("can't always take back what ALTER does"))).toBe(true);
    },
    30_000,
  );

  test("MySQL: db_query can't write where the server takes a backslash as any other character", async () => {
    const root: ConnectionSecret = { ...myConn, id: "docker-my-root", url: `mysql://root:rootpw@127.0.0.1:${myPort}/sequeldb` };
    await myAdapter.applyMutation(root, "CREATE TABLE kept (id INT)");
    await myAdapter.applyMutation(root, "INSERT INTO kept VALUES (1)");
    const sqlMode = String((await myAdapter.runReadOnlyQuery(root, "SELECT @@GLOBAL.sql_mode AS mode")).rows[0]?.mode);
    await myAdapter.applyMutation(root, "SET GLOBAL sql_mode = 'NO_BACKSLASH_ESCAPES'");
    const otherRules = new BunSqlAdapter("mysql");
    try {
      for (const read of [otherRules.runReadOnlyQuery.bind(otherRules), otherRules.explainQuery.bind(otherRules)]) {
        await expect(read(myConn, "SELECT '\\'; COMMIT; DELETE FROM kept; -- '")).rejects.toThrow(/not a read-only query/);
        await expect(read(root, "SELECT '\\' INTO OUTFILE '/var/lib/mysql-files/leak' #'")).rejects.toThrow(/creates a table or a file/);
      }
      expect((await otherRules.runReadOnlyQuery(myConn, "SELECT id FROM kept")).rowCount).toBe(1);
    } finally {
      await otherRules.close();
      await myAdapter.applyMutation(root, `SET GLOBAL sql_mode = '${sqlMode}'`);
    }
  });

  test("MySQL: nothing of a proposal is written before it is approved", async () => {
    const root: ConnectionSecret = { ...myConn, id: "docker-my-root", url: `mysql://root:rootpw@127.0.0.1:${myPort}/sequeldb` };
    for (const ddl of ["CREATE TABLE proposed (id INT)", "CREATE TABLE no_rollback (id INT) ENGINE = MyISAM"]) await myAdapter.applyMutation(root, ddl);
    await myAdapter.applyMutation(root, "INSERT INTO proposed VALUES (1); INSERT INTO no_rollback VALUES (1)");
    const hasLeaked = async () => Object.values((await myAdapter.runReadOnlyQuery(root, "SELECT LOAD_FILE('/var/lib/mysql-files/proposed') IS NOT NULL AS leaked")).rows[0]!)[0];
    for (const sql of [
      "UPDATE proposed SET id = 2; COMMIT; DELETE FROM proposed",
      "UPDATE proposed SET id = 2; GRANT SELECT ON sequeldb.* TO sequel",
      "/*!50000 DROP TABLE proposed */; UPDATE proposed SET id = 2",
      "UPDATE proposed SET id = 2; SET autocommit = 1",
      "DELETE FROM no_rollback",
      "WITH x AS (SELECT id FROM proposed FOR UPDATE) SELECT id FROM x INTO OUTFILE '/var/lib/mysql-files/proposed'",
      "UPDATE performance_schema.setup_consumers SET ENABLED = 'NO' WHERE NAME = 'events_waits_history'",
    ]) {
      expect([sql, (await tryProposal(root, sql)).dryRunMode]).toEqual([sql, "preview-only"]);
      expect((await myAdapter.runReadOnlyQuery(root, "SELECT id FROM proposed")).rows).toEqual([{ id: 1 }]);
      expect((await myAdapter.runReadOnlyQuery(root, "SELECT id FROM no_rollback")).rows).toEqual([{ id: 1 }]);
    }
    expect(await hasLeaked()).toBe(0);
    expect((await tryProposal(root, "UPDATE proposed SET id = 3 WHERE 'no_rollbacks' <> ''")).dryRunMode).toBe("transaction-rollback");
  });

  test("MySQL: a proposal that reaches a table without transactions through a view, a trigger or a function isn't tried", async () => {
    await expectHiddenWritesUntried({ ...myConn, id: "docker-my-hidden", url: `mysql://root:rootpw@127.0.0.1:${myPort}/sequeldb` });
  }, 30_000);

  test("MySQL: a proposal is tried and applied by the quotes of the session's own sql_mode", async () => {
    const root: ConnectionSecret = { ...myConn, id: "docker-my-root", url: `mysql://root:rootpw@127.0.0.1:${myPort}/sequeldb` };
    await myAdapter.applyMutation(root, "CREATE TABLE paths (dir VARCHAR(20))");
    await myAdapter.applyMutation(root, "INSERT INTO paths VALUES ('/')");
    const sqlMode = String((await myAdapter.runReadOnlyQuery(root, "SELECT @@GLOBAL.sql_mode AS mode")).rows[0]?.mode);
    await myAdapter.applyMutation(root, "SET GLOBAL sql_mode = 'NO_BACKSLASH_ESCAPES'");
    const otherRules = new BunSqlAdapter("mysql");
    try {
      const hiddenFile = "UPDATE paths SET dir = 'b'; SELECT '\\' INTO OUTFILE '/var/lib/mysql-files/paths' #'";
      expect((await otherRules.dryRunMutation(root, hiddenFile)).dryRunMode).toBe("preview-only");
      const twoUpdates = "UPDATE paths SET dir = 'C:\\'; UPDATE paths SET dir = CONCAT(dir, 'a')";
      expect(await otherRules.dryRunMutation(root, twoUpdates)).toMatchObject({ dryRunMode: "transaction-rollback", affectedRows: 2 });
      await otherRules.applyMutation(root, twoUpdates);
      expect((await otherRules.runReadOnlyQuery(root, "SELECT dir FROM paths")).rows).toEqual([{ dir: "C:\\a" }]);
    } finally {
      await otherRules.close();
      await myAdapter.applyMutation(root, `SET GLOBAL sql_mode = '${sqlMode}'`);
    }
  });

  test("MySQL: db_query runs the statements that describe the server", async () => {
    for (const sql of [
      "SHOW WARNINGS",
      "SHOW ENGINE INNODB STATUS",
      "SHOW FULL PROCESSLIST",
      "SHOW TABLE STATUS",
      "SHOW INDEX FROM teams",
      "SHOW GRANTS",
      "DESCRIBE teams",
      "EXPLAIN ANALYZE SELECT * FROM teams",
      "EXPLAIN FORMAT=TREE SELECT * FROM teams",
      "TABLE teams",
      "VALUES ROW(1, 2)",
    ]) {
      const root: ConnectionSecret = { ...myConn, id: "docker-my-root", url: `mysql://root:rootpw@127.0.0.1:${myPort}/sequeldb` };
      expect([sql, await myAdapter.runReadOnlyQuery(root, sql).then(() => "ran", (error) => error.message)]).toEqual([sql, "ran"]);
    }
  });

  test(
    "MySQL: releasing a connection ends its sessions on the server",
    async () => {
      const watcher: ConnectionSecret = { ...myConn, id: "docker-my-watcher", url: `mysql://root:rootpw@127.0.0.1:${myPort}/sequeldb` };
      const sessionsOfSequel = async () => {
        const { rows } = await myAdapter.runReadOnlyQuery(watcher, "SELECT COUNT(*) AS sessions FROM information_schema.PROCESSLIST WHERE USER = 'sequel'");
        return Number(rows[0]?.sessions);
      };
      await myAdapter.runReadOnlyQuery(myConn, "SELECT 1");
      expect(await sessionsOfSequel()).toBeGreaterThan(0);

      await myAdapter.release(myConn);

      await untilNoSessions(sessionsOfSequel);
    },
    30_000,
  );

  test("MySQL: a connection with no TLS setting, as a URL or as host and port fields, signs in over TLS when the server offers it", async () => {
    const fields: ConnectionSecret = {
      id: "docker-my-fields",
      name: "Docker MySQL fields",
      dialect: "mysql",
      source: "manual",
      host: "127.0.0.1",
      port: myPort,
      database: "sequeldb",
      username: "sequel",
      password: "sequelpw",
    };
    expect(await sessionCipherOf(myAdapter, myConn)).not.toBe("");
    expect(await sessionCipherOf(myAdapter, fields)).not.toBe("");
  });
});

describe.skipIf(!RUN_MYSQL)("Sequel live Docker MariaDB without TLS", () => {
  const mariaName = `sequel-test-maria-${Date.now()}`;
  const mariaPort = 23307;
  const mariaAdapter = new BunSqlAdapter("mariadb");
  const mariaImage = process.env.SEQUEL_MARIADB_IMAGE || "mariadb:10.11";

  const mariaConn: ConnectionSecret = {
    id: "docker-maria",
    name: "Docker MariaDB",
    dialect: "mariadb",
    source: "manual",
    url: `mariadb://sequel:sequelpw@127.0.0.1:${mariaPort}/sequeldb`,
  };

  beforeAll(async () => {
    await runDocker([
      "run",
      "-d",
      "--rm",
      "--name",
      mariaName,
      "-e",
      "MARIADB_ROOT_PASSWORD=rootpw",
      "-e",
      "MARIADB_USER=sequel",
      "-e",
      "MARIADB_PASSWORD=sequelpw",
      "-e",
      "MARIADB_DATABASE=sequeldb",
      "-p",
      `127.0.0.1:${mariaPort}:3306`,
      mariaImage,
    ]);
    await waitUntilReady(() => mariaAdapter.testConnection(mariaConn), 90_000);
  }, 120_000);

  afterAll(async () => {
    await mariaAdapter.close();
    await runDocker(["rm", "-f", mariaName]).catch(() => {});
  });

  test("MariaDB: a server without TLS still signs Sequel in, over plain TCP", async () => {
    const { rows } = await mariaAdapter.runReadOnlyQuery(mariaConn, "SHOW VARIABLES LIKE 'have_ssl'");
    expect(rows[0]?.Value).toBe("DISABLED");
    expect(await sessionCipherOf(mariaAdapter, mariaConn)).toBe("");
  });

  test("MariaDB: a proposal that reaches a table without transactions through a view, a trigger or a function isn't tried", async () => {
    const root = { ...mariaConn, id: "docker-maria-hidden", url: `mariadb://root:rootpw@127.0.0.1:${mariaPort}/sequeldb` };
    await expectHiddenWritesUntried(root);
    await mariaAdapter.applyMutation(root, "CREATE TABLE versioned (id INT) ENGINE = MyISAM WITH SYSTEM VERSIONING");
    expect((await tryProposal(root, "INSERT INTO versioned VALUES (1)")).dryRunMode).toBe("preview-only");
    await mariaAdapter.applyMutation(root, "CREATE SEQUENCE numbered");
    expect((await tryProposal(root, "SELECT SETVAL(numbered, 500)")).dryRunMode).toBe("preview-only");
    await expect(mariaAdapter.runReadOnlyQuery(root, "SELECT SETVAL(numbered, 500)")).rejects.toThrow("What setval() does lasts");
    expect((await tryProposal(root, "INSERT INTO parcels_seen SELECT NEXT VALUE FOR numbered")).rowDiffs).toMatchObject([{ after: { id: 1 } }]);
  }, 30_000);
});

describe.skipIf(!RUN_MYSQL)("Sequel live Docker MySQL whose TLS handshake fails", () => {
  const name = `sequel-test-my-hs-${Date.now()}`;
  const port = 23308;
  const adapter = new BunSqlAdapter("mysql");
  // The server's OpenSSL speaks this TLS 1.3 suite and Bun's BoringSSL doesn't, so only Bun's handshake fails.
  const onlyCipher = "TLS_AES_128_CCM_SHA256";

  const conn: ConnectionSecret = {
    id: "docker-my-hs",
    name: "Docker MySQL with a TLS suite Bun lacks",
    dialect: "mysql",
    source: "manual",
    url: `mysql://sequel:sequelpw@127.0.0.1:${port}/sequeldb`,
  };

  beforeAll(async () => {
    await runDocker([
      "run",
      "-d",
      "--rm",
      "--name",
      name,
      "-e",
      "MYSQL_ROOT_PASSWORD=rootpw",
      "-e",
      "MYSQL_USER=sequel",
      "-e",
      "MYSQL_PASSWORD=sequelpw",
      "-e",
      "MYSQL_DATABASE=sequeldb",
      "-p",
      `127.0.0.1:${port}:3306`,
      process.env.SEQUEL_MYSQL_IMAGE || "mysql:8.4",
      "--tls-version=TLSv1.3",
      `--tls-ciphersuites=${onlyCipher}`,
    ]);
    // Its own client signing in over TLS caches sequel's password, so a plain TCP sign-in needs no RSA key, as with an old server's native passwords.
    const signInOverTls = ["exec", name, "mysql", "-usequel", "-psequelpw", "-h127.0.0.1", "--ssl-mode=REQUIRED", `--tls-ciphersuites=${onlyCipher}`, "-e", "SELECT 1"];
    await waitUntilReady(() => runDocker(signInOverTls), 90_000);
  }, 120_000);

  afterAll(async () => {
    await adapter.close();
    await runDocker(["rm", "-f", name]).catch(() => {});
  });

  test("MySQL: a server whose TLS handshake fails still signs Sequel in, over plain TCP", async () => {
    expect(await sessionCipherOf(adapter, conn)).toBe("");
  });
});
