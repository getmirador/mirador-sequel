import { describe, expect, test } from "bun:test";
import { tlsModeFor } from "../sequel/drivers/bun-sql.ts";
import { connectPreferringTls, MssqlAdapter, resolveMssql } from "../sequel/drivers/mssql.ts";
import type { ConnectionSecret } from "../sequel/model.ts";

const connection = (fields: Partial<ConnectionSecret>): ConnectionSecret => ({ id: "c", name: "c", dialect: "mysql", source: "manual", ...fields });

describe("the TLS mode Sequel asks Bun.SQL for", () => {
  test("MySQL and MariaDB prefer TLS when neither the connection nor its URL names a mode", () => {
    expect(tlsModeFor("mysql", connection({ url: "mysql://u:p@db.example:3306/shop" }))).toBe("prefer");
    expect(tlsModeFor("mysql", connection({ host: "127.0.0.1", port: 3306, username: "u" }))).toBe("prefer");
    expect(tlsModeFor("mariadb", connection({ dialect: "mariadb", url: "mariadb://u:p@db.example/shop?charset=utf8mb4" }))).toBe("prefer");
  });

  test("the connection's own mode wins, even over its URL's", () => {
    expect(tlsModeFor("mysql", connection({ url: "mysql://u:p@db.example/shop?ssl-mode=REQUIRED", tls: "disable" }))).toBe("disable");
    expect(tlsModeFor("mysql", connection({ host: "db.example", tls: "require" }))).toBe("require");
    expect(tlsModeFor("postgres", connection({ dialect: "postgres", host: "db.example", tls: "prefer" }))).toBe("prefer");
  });

  test.each(["sslmode=require", "ssl-mode=DISABLED", "SSL_MODE=VERIFY_IDENTITY", "ssl=true", "TLS=false"])(
    "a URL with %s keeps its own mode",
    (param) => {
      expect(tlsModeFor("mysql", connection({ url: `mysql://u:p@db.example/shop?${param}` }))).toBeUndefined();
    },
  );

  test("a URL parameter Bun doesn't read for TLS, such as PlanetScale's sslaccept, leaves TLS preferred", () => {
    expect(tlsModeFor("mysql", connection({ url: "mysql://u:p@aws.connect.psdb.cloud/shop?sslaccept=strict" }))).toBe("prefer");
  });

  test("PostgreSQL keeps Bun's default unless the connection names a mode", () => {
    expect(tlsModeFor("postgres", connection({ dialect: "postgres", url: "postgres://u:p@db.example/shop" }))).toBeUndefined();
    expect(tlsModeFor("postgres", connection({ dialect: "postgres", host: "db.example" }))).toBeUndefined();
  });

  test("a URL that can't be parsed gets no mode, as before", () => {
    expect(tlsModeFor("mysql", connection({ url: "not a url" }))).toBeUndefined();
  });
});

describe("how Sequel encrypts a SQL Server connection", () => {
  const sqlServer = (fields: Partial<ConnectionSecret>) => connection({ dialect: "mssql", ...fields });
  const encryptionOf = (fields: Partial<ConnectionSecret>) => resolveMssql(sqlServer(fields)).encryption;

  test("it prefers encryption unless told otherwise, since Azure SQL refuses a client that doesn't encrypt", () => {
    expect(encryptionOf({ url: "mssql://sa:pw@shop.database.windows.net/shop" })).toBe("prefer");
    expect(encryptionOf({ url: "sqlserver://sa:pw@db.example/shop?trustServerCertificate=true" })).toBe("prefer");
    expect(encryptionOf({ host: "127.0.0.1", port: 1433, username: "sa" })).toBe("prefer");
  });

  test.each(["encrypt=false", "encrypt=0", "Encrypt=False"])("a URL with %s turns it off", (param) => {
    expect(encryptionOf({ url: `mssql://sa:pw@db.example/shop?${param}` })).toBe("disable");
  });

  test.each(["encrypt=true", "encrypt=1", "ENCRYPT=TRUE"])("a URL with %s requires it, so a failed handshake isn't retried without", (param) => {
    expect(encryptionOf({ url: `mssql://sa:pw@db.example/shop?${param}` })).toBe("require");
  });

  test("the connection's own mode wins, even over its URL's", () => {
    expect(encryptionOf({ url: "mssql://sa:pw@db.example/shop?encrypt=true", tls: "disable" })).toBe("disable");
    expect(encryptionOf({ url: "mssql://sa:pw@db.example/shop?encrypt=false", tls: "prefer" })).toBe("prefer");
    expect(encryptionOf({ host: "db.example", tls: "require" })).toBe("require");
  });
});

describe("when Sequel signs in to SQL Server again without TLS", () => {
  const socketError = (message: string) =>
    Object.assign(new Error(message), { code: "ESOCKET", cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
  const handshakeBrokenOff = socketError("Failed to connect to db.example:1433 - socket hang up");
  const lostAfterHandshake = socketError("Connection lost - socket hang up");
  const encryptionRequired = Object.assign(new Error("Server requires encryption, set 'encrypt' config option to true."), { code: "EENCRYPT" });

  /** Signs in through a stand-in for tedious whose attempts fail with the given errors in turn, then succeed. */
  async function signInFailingWith(errors: Error[], url = "mssql://sa:pw@db.example/shop") {
    const encryptedAttempts: boolean[] = [];
    class Connection {
      constructor(config: { options: { encrypt: boolean } }) {
        encryptedAttempts.push(config.options.encrypt);
      }
      connect(callback: (err?: Error) => void) {
        callback(errors.shift());
      }
    }
    const tedious = { Connection } as unknown as Parameters<typeof connectPreferringTls>[0];
    const outcome = await connectPreferringTls(tedious, resolveMssql(connection({ dialect: "mssql", url })), 1_000).then(
      () => "signed in",
      (err: unknown) => err,
    );
    return { outcome, encryptedAttempts };
  }

  test("a server that broke off the TLS handshake gets a second attempt without TLS", async () => {
    expect(await signInFailingWith([handshakeBrokenOff])).toEqual({ outcome: "signed in", encryptedAttempts: [true, false] });
  });

  test("a connection lost after the handshake gets none", async () => {
    expect(await signInFailingWith([lostAfterHandshake])).toEqual({ outcome: lostAfterHandshake, encryptedAttempts: [true] });
  });

  test("a URL that asks for encryption gets none", async () => {
    const asked = await signInFailingWith([handshakeBrokenOff], "mssql://sa:pw@db.example/shop?encrypt=true");
    expect(asked).toEqual({ outcome: handshakeBrokenOff, encryptedAttempts: [true] });
  });

  test("a server that requires TLS reports the failed handshake, not that encryption should be turned on", async () => {
    const refused = await signInFailingWith([handshakeBrokenOff, encryptionRequired]);
    expect(refused).toEqual({ outcome: handshakeBrokenOff, encryptedAttempts: [true, false] });
  });

  /** Builds an MssqlAdapter over a stand-in tedious driver that decides per attempt whether to fail and records every encrypt flag. */
  function adapterWithFakeServer(onConnect: (config: { server: string; options: { port: number; encrypt: boolean } }) => Error | undefined) {
    const attempts: { server: string; port: number; encrypt: boolean }[] = [];
    class Request {
      constructor(
        readonly sql: string,
        readonly callback: (err?: Error | null, rowCount?: number) => void,
      ) {}
      on() {}
    }
    class Connection {
      constructor(private readonly config: { server: string; options: { port: number; encrypt: boolean } }) {
        attempts.push({ server: config.server, port: config.options.port, encrypt: config.options.encrypt });
      }
      on() {}
      connect(callback: (err?: Error) => void) {
        callback(onConnect(this.config));
      }
      execSqlBatch(req: Request) {
        req.callback(null, 0);
      }
      close() {}
    }
    const tedious = { Connection, Request } as unknown as Parameters<typeof connectPreferringTls>[0];
    return { adapter: new MssqlAdapter(async () => tedious), attempts };
  }

  test("remembers a failed TLS handshake per connection so later operations connect straight over plain TCP, including inside dryRunMutation", async () => {
    const { adapter, attempts } = adapterWithFakeServer(({ options }) => (options.encrypt ? handshakeBrokenOff : undefined));
    const conn = connection({ id: "old-sql", dialect: "mssql", url: "mssql://sa:pw@old.example:1433/shop" });

    await adapter.testConnection(conn);
    expect(attempts.map((a) => a.encrypt)).toEqual([true, false]);

    attempts.length = 0;
    await adapter.runReadOnlyQuery(conn, "SELECT 1");
    expect(attempts.map((a) => a.encrypt)).toEqual([false]);

    attempts.length = 0;
    await adapter.dryRunMutation(conn, "UPDATE items SET stock = 1");
    expect(attempts.map((a) => a.encrypt)).toEqual([false, false]);
  });

  test("does not reuse the plain-TCP shortcut across another connection id, another host or port, or a URL that requires encryption", async () => {
    const { adapter, attempts } = adapterWithFakeServer(({ options }) => (options.encrypt ? handshakeBrokenOff : undefined));
    const conn = connection({ id: "old-sql", dialect: "mssql", url: "mssql://sa:pw@old.example:1433/shop" });
    await adapter.testConnection(conn);

    attempts.length = 0;
    await adapter.testConnection({ ...conn, id: "other-id" });
    expect(attempts.map((a) => a.encrypt)).toEqual([true, false]);

    attempts.length = 0;
    await adapter.testConnection({ ...conn, url: "mssql://sa:pw@new.example:1433/shop" });
    expect(attempts.map((a) => a.encrypt)).toEqual([true, false]);

    attempts.length = 0;
    await expect(adapter.testConnection({ ...conn, url: "mssql://sa:pw@old.example:1433/shop?encrypt=true" })).rejects.toThrow("socket hang up");
    expect(attempts.map((a) => a.encrypt)).toEqual([true]);
  });

  test("release and close forget the remembered fallback, and a failed plain retry is never remembered", async () => {
    const loginFailed = Object.assign(new Error("Login failed for user 'sa'."), { code: "ELOGIN" });
    let failPlain = true;
    const { adapter, attempts } = adapterWithFakeServer(({ options }) => {
      if (options.encrypt) return handshakeBrokenOff;
      return failPlain ? loginFailed : undefined;
    });
    const conn = connection({ id: "old-sql", dialect: "mssql", url: "mssql://sa:pw@old.example:1433/shop" });

    await expect(adapter.testConnection(conn)).rejects.toThrow("Login failed");
    expect(attempts.map((a) => a.encrypt)).toEqual([true, false]);

    failPlain = false;
    attempts.length = 0;
    await adapter.testConnection(conn);
    expect(attempts.map((a) => a.encrypt)).toEqual([true, false]);

    await adapter.release(conn);
    attempts.length = 0;
    await adapter.testConnection(conn);
    expect(attempts.map((a) => a.encrypt)).toEqual([true, false]);

    await adapter.close();
    attempts.length = 0;
    await adapter.testConnection(conn);
    expect(attempts.map((a) => a.encrypt)).toEqual([true, false]);
  });

  test("if a remembered plain-TCP server later requires encryption, Sequel drops the shortcut and connects over TLS again", async () => {
    let serverRequiresTls = false;
    const { adapter, attempts } = adapterWithFakeServer(({ options }) => {
      if (serverRequiresTls) return options.encrypt ? undefined : encryptionRequired;
      return options.encrypt ? handshakeBrokenOff : undefined;
    });
    const conn = connection({ id: "upgraded-sql", dialect: "mssql", url: "mssql://sa:pw@old.example:1433/shop" });

    await adapter.testConnection(conn);
    expect(attempts.map((a) => a.encrypt)).toEqual([true, false]);

    serverRequiresTls = true;
    attempts.length = 0;
    await adapter.testConnection(conn);
    expect(attempts.map((a) => a.encrypt)).toEqual([false, true]);

    attempts.length = 0;
    await adapter.testConnection(conn);
    expect(attempts.map((a) => a.encrypt)).toEqual([true]);
  });
});
