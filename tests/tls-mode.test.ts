import { describe, expect, test } from "bun:test";
import { tlsModeFor } from "../sequel/drivers/bun-sql.ts";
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
