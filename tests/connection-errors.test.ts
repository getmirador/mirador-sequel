import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkspaceTabContext } from "../mirador/api.ts";
import host from "../host.ts";
import { describeError } from "../sequel/connection-errors.ts";
import type { ConnectionSecret, SequelTabState } from "../sequel/model.ts";
import { openWorkspaceTab } from "./fakes.ts";

const fromEnv: ConnectionSecret = {
  id: "env-1",
  name: "DATABASE_URL (.env)",
  dialect: "postgres",
  source: "env",
  sourceDetail: ".env · DATABASE_URL",
  url: "postgres://app:hunter2@db.internal:5432/shop",
};

const fromCompose: ConnectionSecret = {
  id: "compose-1",
  name: "analytics (docker-compose.yml)",
  dialect: "mysql",
  source: "docker-compose",
  sourceDetail: "docker-compose.yml · analytics",
  composeService: "analytics",
  host: "127.0.0.1",
  port: 33306,
  database: "analytics",
  username: "root",
  password: "rootpw",
};

function codedError(message: string, code: string) {
  return Object.assign(new Error(message), { code });
}

describe("connection errors", () => {
  test("say where an unreachable database points and where its address comes from, without its password", () => {
    const text = describeError(codedError("Failed to connect", "ERR_POSTGRES_CONNECTION_REFUSED"), fromEnv);
    expect(text).toBe(
      "Couldn't connect to postgres://app:••••@db.internal:5432/shop (ERR_POSTGRES_CONNECTION_REFUSED). Is the server running, and is its host right? Its address comes from .env · DATABASE_URL.",
    );
    expect(text).not.toContain("hunter2");
  });

  test("tell how to start a docker compose service, keeping what the driver said", () => {
    const text = describeError(codedError("getaddrinfo ENOTFOUND analytics", "ENOTFOUND"), fromCompose);
    expect(text).toContain("getaddrinfo ENOTFOUND analytics (ENOTFOUND)");
    expect(text).toContain("`docker compose up -d analytics`");
    expect(text).not.toContain("rootpw");
  });

  test("leave errors that aren't about reaching the server as the database said them", () => {
    expect(describeError(codedError('relation "nope" does not exist', "42P01"), fromEnv)).toBe('relation "nope" does not exist');
    expect(describeError(new Error("syntax error at or near hunter2"), fromEnv)).not.toContain("hunter2");
  });

  describe("from a real Postgres client", () => {
    let dir: string;
    let tab: WorkspaceTabContext;

    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), "sequel-conn-errors-"));
      writeFileSync(join(dir, ".env"), "DATABASE_URL=postgres://app:hunter2@127.0.0.1:1/shop\n");
      tab = openWorkspaceTab({ id: "ws-unreachable", name: "Shop", folder: dir });
    });

    afterAll(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    test("an unreachable database's schema load leaves the described error on its connection", async () => {
      await expect(Promise.resolve(host.workspaceTab!.action!({ type: "load-schema" }, tab))).rejects.toThrow(/Couldn't connect to postgres:\/\/app:••••@127\.0\.0\.1:1\/shop/);
      const { connections } = (await host.workspaceTab!.state(tab)) as SequelTabState;
      const connection = connections.find(({ dialect }) => dialect === "postgres")!;
      expect(connection.lastError).toContain("Its address comes from .env · DATABASE_URL.");
      expect(JSON.stringify(connections)).not.toContain("hunter2");
    });

    test("an unreachable ClickHouse, reached over HTTP, is described too", async () => {
      await host.workspaceTab!.action!({ type: "add-connection", url: "clickhouse://default:chpw@127.0.0.1:1/events" }, tab);
      await expect(Promise.resolve(host.workspaceTab!.action!({ type: "test-connection" }, tab))).rejects.toThrow(
        /^Couldn't connect to clickhouse:\/\/default:••••@127\.0\.0\.1:1\/events.*\(ECONNREFUSED\)\. Is the server running, and are its host and port right\?$/,
      );
    });
  });
});
