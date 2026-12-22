import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { SequelController, draftConnection } from "../sequel/controller.ts";
import { discoverWorkspaceConnections } from "../sequel/discovery.ts";
import { ImpalaAdapter } from "../sequel/drivers/impala.ts";
import {
  createSaslChunkUnwrapper,
  decodeHiveInt64,
  decodeHiveResult,
  formatHiveType,
  parseKlistPrincipal,
  wholeSaslFrames,
  type HiveTableSchemaLike,
} from "../sequel/drivers/impala-codec.ts";
import { impalaWorkerKey, prepareImpalaExplainSql, resolveImpala, validateKrb5ConfigFile } from "../sequel/drivers/impala-config.ts";
import { ensureKerberosAddonDir, validateTarEntryPaths } from "../sequel/drivers/impala-krb5.ts";
import { parseImpalaExplain } from "../sequel/explain-parser.ts";
import {
  DIALECT_META,
  inferDialectFromTarget,
  isAlwaysReadOnly,
  qualifiedTableName,
  secretTypedOnCard,
  type ConnectionSecret,
  type SchemaInfo,
} from "../sequel/model.ts";
import { analyzeSql, parseMutationTarget, SQL_LEXING } from "../sequel/sql-guard.ts";
import { completionSchemaOf } from "../view/sql-completion.ts";
import { memoryStorage } from "./fakes.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function saslFrame(status: number, payload: Buffer | string): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const header = Buffer.alloc(5);
  header[0] = status;
  header.writeUInt32BE(body.length, 1);
  return Buffer.concat([header, body]);
}

function framedChunk(payload: Buffer | string): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const header = Buffer.alloc(4);
  header.writeInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

function impalaConn(overrides: Partial<ConnectionSecret> = {}): ConnectionSecret {
  return {
    id: "impala-1",
    name: "Warehouse Impala",
    dialect: "impala",
    source: "manual",
    url: "impala://impala.example.com:21050/analytics?auth=kerberos&tls=require&ca=/etc/ssl/impala-ca.pem",
    readOnly: true,
    ...overrides,
  };
}

describe("Impala URL resolution and dialect metadata", () => {
  test("infers impala from impala:// and impalas:// and quotes identifiers with backticks", () => {
    expect(inferDialectFromTarget("impala://host:21050/db")).toBe("impala");
    expect(inferDialectFromTarget("IMPALAS://host/db")).toBe("impala");
    expect(isAlwaysReadOnly("impala")).toBe(true);
    expect(isAlwaysReadOnly("postgres")).toBe(false);
    expect(DIALECT_META.impala.quoteId("my`table")).toBe("`my``table`");
    expect(qualifiedTableName("impala", { schema: "analytics_metrics", name: "events" })).toBe("`analytics_metrics`.`events`");
  });

  test("resolves Kerberos + TLS + CA + custom service/fqdn/principal/protocol from URL", () => {
    const cfg = resolveImpala(
      impalaConn({
        url: "impala://lb.example.com:21051/analytics_metrics?auth=kerberos&tls=require&ca=~/ca/warehouse.pem&service=impalad&fqdn=coord01.example.com&principal=alice@CORP.LOCAL&krb5conf=~/krb5.conf&protocol=v6",
      }),
    );
    expect(cfg).toEqual({
      host: "lb.example.com",
      port: 21051,
      database: "analytics_metrics",
      auth: "kerberos",
      tls: true,
      caPath: join(homedir(), "ca/warehouse.pem"),
      insecure: false,
      service: "impalad",
      fqdn: "coord01.example.com",
      principal: "alice@CORP.LOCAL",
      krb5Config: join(homedir(), "krb5.conf"),
      protocol: "HIVE_CLI_SERVICE_PROTOCOL_V6",
    });
  });

  test("impalas:// and ca= imply TLS, while tls=disable turns it off", () => {
    expect(resolveImpala(impalaConn({ url: "impalas://host/db" })).tls).toBe(true);
    expect(resolveImpala(impalaConn({ url: "impala://host/db?ca=/tmp/ca.pem" })).tls).toBe(true);
    expect(resolveImpala(impalaConn({ url: "impalas://host/db?tls=disable" })).tls).toBe(false);
    expect(resolveImpala(impalaConn({ url: "impala://host/db?auth=none" })).tls).toBe(false);
    expect(resolveImpala(impalaConn({ url: "impala://host/db?insecure=true" }))).toMatchObject({ tls: true, insecure: true });
    expect(resolveImpala(impalaConn({ url: "impala://host/db?rejectUnauthorized=false" }))).toMatchObject({ tls: true, insecure: true });
  });

  test("defaults auth to plain when password is present, kerberos otherwise, and validates inputs", () => {
    expect(resolveImpala(impalaConn({ url: "impala://alice:pw@host:21050/db" }))).toMatchObject({
      auth: "plain",
      username: "alice",
      password: "pw",
    });
    expect(resolveImpala(impalaConn({ url: "impala://host:21050/db" })).auth).toBe("kerberos");
    expect(resolveImpala(impalaConn({ url: "impala://host:21050/db?auth=nosasl" })).auth).toBe("none");

    expect(() => resolveImpala(impalaConn({ url: "impala://host/db?ca=/tmp/truststore.jks" }))).toThrow(/keytool -exportcert -rfc/);
    expect(() => resolveImpala(impalaConn({ url: "impala://host/db?auth=spnego" }))).toThrow(/Unsupported Impala auth mode/);
    expect(() => resolveImpala(impalaConn({ url: "impala://host/db?protocol=v99" }))).toThrow(/Unsupported Impala HS2 protocol/);
    expect(() =>
      resolveImpala(impalaConn({ source: "env", url: "impala://host/db?auth=kerberos&krb5conf=/tmp/evil.conf" })),
    ).toThrow(/only allowed on manually added/);
    expect(impalaWorkerKey(resolveImpala(impalaConn()))).not.toBe(
      impalaWorkerKey(resolveImpala(impalaConn({ url: "impala://other.example.com:21050/analytics" }))),
    );
  });

  test("validates custom krb5.conf files and rejects plugin/include directives", () => {
    const dir = makeTempDir("sequel-krb5-conf-");
    const safeConf = join(dir, "safe.conf");
    writeFileSync(safeConf, "# comment\n[libdefaults]\n  default_realm = EXAMPLE.COM\n[realms]\n  EXAMPLE.COM = { kdc = kdc.example.com }\n");
    expect(() => validateKrb5ConfigFile(safeConf)).not.toThrow();

    const pluginConf = join(dir, "plugin.conf");
    writeFileSync(pluginConf, "[libdefaults]\n[plugins]\n  hostrealm = { module = pwn:/tmp/evil.dylib }\n");
    expect(() => validateKrb5ConfigFile(pluginConf)).toThrow(/\[plugins\]/);

    const includeConf = join(dir, "include.conf");
    writeFileSync(includeConf, "include /tmp/other.conf\n");
    expect(() => validateKrb5ConfigFile(includeConf)).toThrow(/include\/includedir/);

    const moduleConf = join(dir, "module.conf");
    writeFileSync(moduleConf, "module = pwn:/tmp/evil.dylib\n");
    expect(() => validateKrb5ConfigFile(moduleConf)).toThrow(/plugin\/module directive/);

    const inlineModuleConf = join(dir, "inline-module.conf");
    writeFileSync(inlineModuleConf, "hostrealm = { module = pwn:/tmp/evil.dylib }\n");
    expect(() => validateKrb5ConfigFile(inlineModuleConf)).toThrow(/plugin\/module directive/);

    const baseDirConf = join(dir, "basedir.conf");
    writeFileSync(baseDirConf, "[libdefaults]\n  plugin_base_dir = /tmp/evil\n");
    expect(() => validateKrb5ConfigFile(baseDirConf)).toThrow(/plugin\/module directive/);

    expect(() => validateKrb5ConfigFile("/tmp/a:/tmp/b.conf")).toThrow(/must not contain ':'/);
    expect(() => validateKrb5ConfigFile(join(dir, "missing.conf"))).toThrow(/not found/);
  });

  test("blocks double-quote, bracket-subscript, and CR-comment SQL guard bypasses while allowing Impala literals/identifiers", () => {
    const opts = { doubleQuoteBackslashEscape: true };
    expect(
      analyzeSql('WITH t AS (SELECT "--" FROM x) INSERT OVERWRITE TABLE prod SELECT * FROM t', opts).isReadOnly,
    ).toBe(false);
    expect(
      analyzeSql('WITH t AS (SELECT "/*" FROM x) UPSERT INTO kudu_tbl SELECT "*/", 1 FROM t', opts).isReadOnly,
    ).toBe(false);
    expect(
      analyzeSql('WITH t AS (SELECT "a\\"--" FROM x) INSERT INTO y SELECT * FROM t', opts).isReadOnly,
    ).toBe(false);
    expect(analyzeSql('SELECT "a\\"b"; DROP TABLE prod', opts).isReadOnly).toBe(false);
    // Map/array subscripting with ]-- inside quotes must not hide a write.
    expect(
      analyzeSql('WITH t AS (SELECT mp["]--"] FROM x) INSERT OVERWRITE TABLE prod SELECT * FROM t', opts).isReadOnly,
    ).toBe(false);
    // Bare \r terminates -- comments in Impala.
    expect(
      analyzeSql("WITH t AS (SELECT 1) -- comment\rINSERT OVERWRITE TABLE prod SELECT * FROM t", opts).isReadOnly,
    ).toBe(false);
    expect(analyzeSql("SELECT mp['a]b;c'] FROM x", opts).statements).toHaveLength(1);

    // Valid read-only queries with write words inside double-quoted strings or backtick identifiers must pass.
    expect(analyzeSql('WITH x AS (SELECT * FROM t WHERE op = "DELETE") SELECT * FROM x', opts).isReadOnly).toBe(true);
    expect(analyzeSql("WITH x AS (SELECT `update` FROM t) SELECT * FROM x", opts).isReadOnly).toBe(true);

    // Quoted identifiers still resolve in parseMutationTarget.
    expect(parseMutationTarget('UPDATE "public"."orders" SET note = \'--\' WHERE id = 1', SQL_LEXING.impala)).toMatchObject({
      kind: "UPDATE",
      schema: "public",
      table: "orders",
    });
  });

  test("prepareImpalaExplainSql preserves EXPLAIN SELECT/WITH and blocks EXPLAIN of writes", () => {
    expect(prepareImpalaExplainSql("SELECT * FROM events", analyzeSql)).toBe("EXPLAIN SELECT * FROM events");
    expect(prepareImpalaExplainSql("EXPLAIN SELECT * FROM events", analyzeSql)).toBe("EXPLAIN SELECT * FROM events");
    expect(prepareImpalaExplainSql("EXPLAIN WITH c AS (SELECT 1) SELECT * FROM c", analyzeSql)).toBe(
      "EXPLAIN WITH c AS (SELECT 1) SELECT * FROM c",
    );
    expect(prepareImpalaExplainSql("-- header\nEXPLAIN SELECT 1", analyzeSql)).toBe("-- header\nEXPLAIN SELECT 1");
    expect(() => prepareImpalaExplainSql("EXPLAIN INSERT INTO t VALUES (1)", analyzeSql)).toThrow(/single read-only query/);
    expect(() => prepareImpalaExplainSql("-- comment\rEXPLAIN INSERT INTO t VALUES (1)", analyzeSql)).toThrow(/single read-only query/);
    expect(() => prepareImpalaExplainSql("DROP TABLE events", analyzeSql)).toThrow(/single read-only query/);
  });
});

describe("Impala wire framing and lossless result codec", () => {
  test("wholeSaslFrames reassembles split frames and separates coalesced frames", () => {
    const received: Buffer[] = [];
    const feed = wholeSaslFrames((frame) => received.push(Buffer.from(frame)));
    const f1 = saslFrame(2, "token-one");
    const f2 = saslFrame(5, "complete-two");
    const combined = Buffer.concat([f1, f2]);

    // Drip 1 byte at a time across headers and bodies.
    for (let i = 0; i < combined.length; i++) {
      feed(combined.subarray(i, i + 1));
    }
    expect(received).toHaveLength(2);
    expect(received[0]!.equals(f1)).toBe(true);
    expect(received[1]!.equals(f2)).toBe(true);

    // Coalesced in a single chunk.
    received.length = 0;
    feed(combined);
    expect(received).toHaveLength(2);
    expect(received[0]!.equals(f1)).toBe(true);
    expect(received[1]!.equals(f2)).toBe(true);
  });

  test("wholeSaslFrames passes non-SASL traffic straight through instead of hanging", () => {
    const received: Buffer[] = [];
    const feed = wholeSaslFrames((frame) => received.push(Buffer.from(frame)));
    const httpReply = Buffer.from("HTTP/1.1 400 Bad Request\r\n");
    feed(httpReply);
    expect(received).toHaveLength(1);
    expect(received[0]!.equals(httpReply)).toBe(true);
  });

  test("createSaslChunkUnwrapper strips 4-byte chunk headers across >128 KiB multi-chunk RPCs", () => {
    const parts: Buffer[] = [];
    const feed = createSaslChunkUnwrapper((payload) => parts.push(Buffer.from(payload)));
    const first = Buffer.alloc(131_072, 0x41);
    const second = Buffer.alloc(44_084, 0x42);
    const wire = Buffer.concat([framedChunk(first), framedChunk(second)]);

    // Split mid-header and mid-body like TLS records do.
    feed(wire.subarray(0, 2));
    feed(wire.subarray(2, 50_000));
    feed(wire.subarray(50_000, 131_080));
    feed(wire.subarray(131_080));

    const joined = Buffer.concat(parts);
    expect(joined.length).toBe(131_072 + 44_084);
    expect(joined.subarray(0, 131_072).equals(first)).toBe(true);
    expect(joined.subarray(131_072).equals(second)).toBe(true);
  });

  test("decodeHiveResult preserves 64-bit ints > 2^53, decimals, null bitmasks across bytes, duplicate names, and row caps", () => {
    const bigBuf = Buffer.alloc(8);
    bigBuf.writeBigInt64BE(9007199254740993n, 0);
    const negBigBuf = Buffer.alloc(8);
    negBigBuf.writeBigInt64BE(-9223372036854775807n, 0);
    const smallBuf = Buffer.alloc(8);
    smallBuf.writeBigInt64BE(42n, 0);

    expect(decodeHiveInt64({ buffer: bigBuf, offset: 0 })).toBe("9007199254740993");
    expect(decodeHiveInt64({ buffer: negBigBuf, offset: 0 })).toBe("-9223372036854775807");
    expect(decodeHiveInt64({ buffer: smallBuf, offset: 0 })).toBe(42);

    const schema: HiveTableSchemaLike = {
      columns: [
        { columnName: "t.id", position: 0, typeDesc: { types: [{ primitiveEntry: { type: 4 } }] } },
        { columnName: "u.id", position: 1, typeDesc: { types: [{ primitiveEntry: { type: 7 } }] } },
        {
          columnName: "amount",
          position: 2,
          typeDesc: {
            types: [
              {
                primitiveEntry: {
                  type: 15,
                  typeQualifiers: { qualifiers: { precision: { i32Value: 10 }, scale: { i32Value: 2 } } },
                },
              },
            ],
          },
        },
        { columnName: "count(t.id)", position: 3, typeDesc: { types: [{ primitiveEntry: { type: 3 } }] } },
      ],
    };

    expect(formatHiveType(schema.columns![2]!.typeDesc)).toBe("DECIMAL(10,2)");

    // 10 rows spanning two null-bitmap bytes; rows 1 and 9 are NULL in u.id (bit 1 in byte 0, bit 1 in byte 1).
    const nullsTwoBytes = Buffer.from([0b0000_0010, 0b0000_0010]);
    const i64Vals = Array.from({ length: 10 }, (_, i) => (i === 0 ? { buffer: bigBuf, offset: 0 } : { buffer: smallBuf, offset: 0 }));
    const decoded = decodeHiveResult(
      schema,
      [
        {
          columns: [
            { i64Val: { values: i64Vals, nulls: Buffer.from([0, 0]) } },
            { stringVal: { values: Array.from({ length: 10 }, (_, i) => `row-${i}`), nulls: nullsTwoBytes } },
            { stringVal: { values: Array.from({ length: 10 }, () => "12.30"), nulls: Buffer.from([0, 0]) } },
            { i32Val: { values: Array.from({ length: 10 }, (_, i) => i), nulls: Buffer.from([0, 0]) } },
          ],
        },
      ],
      10,
    );

    expect(decoded.truncated).toBe(false);
    expect(decoded.columns).toEqual([
      { name: "id", type: "BIGINT" },
      { name: "id_2", type: "STRING" },
      { name: "amount", type: "DECIMAL(10,2)" },
      { name: "count(t.id)", type: "INT" },
    ]);
    expect(decoded.rows[0]).toEqual({ id: "9007199254740993", id_2: "row-0", amount: "12.30", "count(t.id)": 0 });
    expect(decoded.rows[1]!.id_2).toBeNull();
    expect(decoded.rows[8]!.id_2).toBe("row-8");
    expect(decoded.rows[9]!.id_2).toBeNull();

    // Truncation stops cleanly at maxRows.
    const capped = decodeHiveResult(
      schema,
      [
        {
          columns: [
            { i64Val: { values: i64Vals, nulls: Buffer.from([0, 0]) } },
            { stringVal: { values: Array.from({ length: 10 }, (_, i) => `row-${i}`), nulls: nullsTwoBytes } },
            { stringVal: { values: Array.from({ length: 10 }, () => "12.30"), nulls: Buffer.from([0, 0]) } },
            { i32Val: { values: Array.from({ length: 10 }, (_, i) => i), nulls: Buffer.from([0, 0]) } },
          ],
        },
      ],
      3,
    );
    expect(capped.truncated).toBe(true);
    expect(capped.rows).toHaveLength(3);

    // Disambiguation must not collide when an explicit `id_2` column follows duplicate `id` columns.
    const dupDecoded = decodeHiveResult(
      {
        columns: [
          { columnName: "t.id", position: 0 },
          { columnName: "u.id", position: 1 },
          { columnName: "u.id_2", position: 2 },
        ],
      },
      [
        {
          columns: [
            { i32Val: { values: [1] } },
            { i32Val: { values: [2] } },
            { i32Val: { values: [3] } },
          ],
        },
      ],
      10,
    );
    expect(dupDecoded.columns.map((c) => c.name)).toEqual(["id", "id_2", "id_2_2"]);
    expect(dupDecoded.rows[0]).toEqual({ id: 1, id_2: 2, id_2_2: 3 });
  });

  test("parseKlistPrincipal handles macOS Heimdal and MIT/Linux output", () => {
    expect(
      parseKlistPrincipal("Credentials cache: API:1234\n        Principal: alice@CORP.LOCAL\n\n  Issued"),
    ).toBe("alice@CORP.LOCAL");
    expect(
      parseKlistPrincipal("Ticket cache: FILE:/tmp/krb5cc_1000\nDefault principal: bob@EXAMPLE.COM\n"),
    ).toBe("bob@EXAMPLE.COM");
    expect(parseKlistPrincipal("klist: No credentials cache found")).toBeNull();
  });
});

describe("Impala EXPLAIN parser", () => {
  test("parses a multi-way UNION plan with missing-stats warning, resource notes, and cardinalities", () => {
    const lines = [
      "Max Per-Host Resource Reservation: Memory=0B Threads=3",
      "Per-Host Resource Estimates: Memory=10MB",
      "Dedicated Coordinator Resource Estimate: Memory=100MB",
      "WARNING: The following tables are missing relevant table and/or column statistics.",
      "warehouse.events_ap_iceberg, warehouse.events_eu_iceberg, warehouse.events_us_iceberg",
      "",
      "PLAN-ROOT SINK",
      "|",
      "07:AGGREGATE [FINALIZE]",
      "|  output: count:merge(*)",
      "|  row-size=8B cardinality=1",
      "|",
      "06:EXCHANGE [UNPARTITIONED]",
      "|",
      "05:AGGREGATE",
      "|  output: count(*)",
      "|  row-size=8B cardinality=1",
      "|",
      "00:UNION",
      "|  pass-through-operands: all",
      "|  row-size=0B cardinality=1.96K",
      "|",
      "|--04:SCAN KUDU [warehouse.events_kudu_live]",
      "|     kudu predicates: warehouse.events_kudu_live.event_type = 'orderStatusChanged'",
      "|     row-size=0B cardinality=1.96K",
      "|",
      "|--03:SCAN HDFS [warehouse.events_ap_iceberg]",
      "|     HDFS partitions=1/1 files=0 size=0B",
      "|     skipped Iceberg predicates: warehouse.events_ap_iceberg.event_type = 'orderStatusChanged'",
      "|     row-size=0B cardinality=0",
      "|",
      "01:SCAN HDFS [warehouse.events_us_iceberg]",
      "   HDFS partitions=1/1 files=0 size=0B",
      "   skipped Iceberg predicates: warehouse.events_us_iceberg.event_type = 'orderStatusChanged'",
      "   row-size=0B cardinality=0",
    ];

    const plan = parseImpalaExplain(lines);
    expect(plan.dialect).toBe("impala");
    expect(plan.warnings).toEqual([
      "The following tables are missing relevant table and/or column statistics. warehouse.events_ap_iceberg, warehouse.events_eu_iceberg, warehouse.events_us_iceberg",
    ]);
    expect(plan.root).toHaveLength(1);
    const root = plan.root[0]!;
    expect(root.operation).toBe("PLAN-ROOT SINK");
    expect(root.note).toContain("Per-Host Resource Estimates: Memory=10MB");

    const aggFinal = root.children[0]!;
    expect(aggFinal.operation).toBe("07:AGGREGATE [FINALIZE]");
    expect(aggFinal.estimatedRows).toBe(1);

    const union = aggFinal.children[0]!.children[0]!.children[0]!;
    expect(union.operation).toBe("00:UNION");
    expect(union.estimatedRows).toBe(1960);
    expect(union.children).toHaveLength(3);
    expect(union.children.map((c) => c.relation)).toEqual([
      "warehouse.events_kudu_live",
      "warehouse.events_ap_iceberg",
      "warehouse.events_us_iceberg",
    ]);
    expect(union.children[0]!.operation).toBe("04:SCAN KUDU");
    expect(union.children[0]!.warning).toBeUndefined();
  });

  test("parses nested HASH JOIN branches, aliases, unpredicated full-scan warnings, and NESTED LOOP JOIN warnings", () => {
    const plan = parseImpalaExplain([
      "PLAN-ROOT SINK",
      "|",
      "04:NESTED LOOP JOIN [CROSS JOIN, BROADCAST]",
      "|  row-size=64B cardinality=1.20M",
      "|",
      "|--03:EXCHANGE [BROADCAST]",
      "|  |",
      "|  01:SCAN HDFS [db.small_dim s, RANDOM]",
      "|     HDFS partitions=1/1 files=2 size=4MB",
      "|     predicates: s.active = TRUE",
      "|     row-size=32B cardinality=50.00K",
      "|",
      "00:SCAN HDFS [db.big_facts f]",
      "   HDFS partitions=365/365 files=1400 size=42GB",
      "   row-size=32B cardinality=1.20M",
    ]);

    const join = plan.root[0]!.children[0]!;
    expect(join.operation).toBe("04:NESTED LOOP JOIN [CROSS JOIN, BROADCAST]");
    expect(join.estimatedRows).toBe(1_200_000);
    expect(join.warning).toMatch(/Nested loop join/i);
    expect(join.children).toHaveLength(2);

    const buildScan = join.children[0]!.children[0]!;
    expect(buildScan.relation).toBe("db.small_dim");
    expect(buildScan.alias).toBe("s");
    expect(buildScan.estimatedRows).toBe(50_000);
    expect(buildScan.warning).toBeUndefined();

    const probeScan = join.children[1]!;
    expect(probeScan.relation).toBe("db.big_facts");
    expect(probeScan.alias).toBe("f");
    expect(probeScan.warning).toBe("Full scan without predicates on db.big_facts");
    expect(plan.warnings).toContain("Full scan without predicates on db.big_facts");
  });

  test("parses distributed PLAN FRAGMENT trees and handles cardinality=unavailable", () => {
    const plan = parseImpalaExplain([
      "F01:PLAN FRAGMENT [UNPARTITIONED]",
      "  PLAN-ROOT SINK",
      "  |",
      "  02:EXCHANGE [UNPARTITIONED]",
      "     row-size=8B cardinality=unavailable",
      "",
      "F00:PLAN FRAGMENT [RANDOM]",
      "  DATASTREAM SINK [fragment=F01, exchange=02, UNPARTITIONED]",
      "  |",
      "  00:SCAN HDFS [db.metrics]",
      "     predicates: db.metrics.day = '2026-12-17'",
      "     row-size=8B cardinality=unavailable",
    ]);

    expect(plan.root).toHaveLength(2);
    expect(plan.root[0]!.operation).toBe("F01:PLAN FRAGMENT [UNPARTITIONED]");
    expect(plan.root[0]!.children[0]!.children[0]!.estimatedRows).toBeUndefined();
    expect(plan.root[1]!.operation).toBe("F00:PLAN FRAGMENT [RANDOM]");
    expect(plan.root[1]!.children[0]!.children[0]!.relation).toBe("db.metrics");
  });

  test("does not flag partition-pruned HDFS scans as unpredicated full scans", () => {
    const plan = parseImpalaExplain([
      "PLAN-ROOT SINK",
      "|",
      "00:SCAN HDFS [db.events]",
      "   HDFS partitions=1/365 files=3 size=12MB",
      "   row-size=32B cardinality=10.00K",
    ]);
    expect(plan.warnings).toEqual([]);
    expect(plan.root[0]!.children[0]!.warning).toBeUndefined();
  });
});

describe("Kerberos bundle download, SHA-256 verification, and tar safety", () => {
  test("downloads a bundle, checks pinned SHA-256, installs atomically, and serves subsequent calls from cache", async () => {
    const work = makeTempDir("sequel-krb5-test-");
    const srcDir = join(work, "src");
    const cacheDir = join(work, "cache");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, "kerberos.node"), "fake-addon-binary");
    writeFileSync(join(srcDir, "NOTICE"), "MIT Kerberos notice");

    const archive = join(work, "bundle.tar.gz");
    const tar = Bun.spawnSync(["tar", "-czf", archive, "-C", srcDir, "."]);
    expect(tar.exitCode).toBe(0);
    const bytes = await Bun.file(archive).bytes();
    const sha = createHash("sha256").update(bytes).digest("hex");

    let hits = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        hits++;
        return new Response(bytes, { headers: { "content-type": "application/gzip" } });
      },
    });
    try {
      const url = `http://127.0.0.1:${server.port}/bundle.tar.gz`;

      // Refuses missing SHA-256.
      await expect(
        ensureKerberosAddonDir({ cacheDir, bundleUrl: url, bundleSha256: "", platform: "darwin", arch: "arm64" }),
      ).rejects.toThrow(/without a valid pinned SHA-256/);

      // Refuses wrong SHA-256 without installing anything.
      await expect(
        ensureKerberosAddonDir({ cacheDir, bundleUrl: url, bundleSha256: "0".repeat(64), platform: "darwin", arch: "arm64" }),
      ).rejects.toThrow(/SHA-256 mismatch/);
      expect(hits).toBe(1);

      // Succeeds with exact SHA-256 and caches.
      const installed = await ensureKerberosAddonDir({ cacheDir, bundleUrl: url, bundleSha256: sha, platform: "darwin", arch: "arm64" });
      expect(existsSync(join(installed, "kerberos.node"))).toBe(true);
      expect(hits).toBe(2);

      // Second call uses cache without hitting network.
      const cached = await ensureKerberosAddonDir({ cacheDir, bundleUrl: url, bundleSha256: sha, platform: "darwin", arch: "arm64" });
      expect(cached).toBe(installed);
      expect(hits).toBe(2);
    } finally {
      server.stop(true);
    }
  });

  test("rejects tar path traversal entries and escaping symlinks", async () => {
    expect(() => validateTarEntryPaths(["./kerberos.node", "../outside"])).toThrow(/parent traversal/);
    expect(() => validateTarEntryPaths(["/etc/passwd"])).toThrow(/absolute path/);

    const work = makeTempDir("sequel-krb5-sym-");
    const srcDir = join(work, "src");
    const cacheDir = join(work, "cache");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, "kerberos.node"), "fake");
    symlinkSync("/etc/passwd", join(srcDir, "escape"));
    const archive = join(work, "sym.tar.gz");
    expect(Bun.spawnSync(["tar", "-czf", archive, "-C", srcDir, "."]).exitCode).toBe(0);
    const bytes = await Bun.file(archive).bytes();
    const sha = createHash("sha256").update(bytes).digest("hex");

    const server = Bun.serve({ port: 0, fetch: () => new Response(bytes) });
    try {
      await expect(
        ensureKerberosAddonDir({
          cacheDir,
          bundleUrl: `http://127.0.0.1:${server.port}/sym.tar.gz`,
          bundleSha256: sha,
          platform: "darwin",
          arch: "arm64",
        }),
      ).rejects.toThrow(/symlink escaping/);
    } finally {
      server.stop(true);
    }
  });
});

describe("ImpalaAdapter child-process isolation, session reuse, crash recovery, and read-only safety", () => {
  test("reuses one child process, isolates KRB5_CONFIG to the child, recovers after a crash, and enforces read-only", async () => {
    const work = makeTempDir("sequel-impala-mock-");
    const mockWorker = join(work, "mock-worker.ts");
    writeFileSync(
      mockWorker,
      `
let buf = "";
let connected = false;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (true) {
    const nl = buf.indexOf("\\n");
    if (nl === -1) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.op === "connect") {
      connected = true;
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { connected: true } }) + "\\n");
    } else if (req.op === "test") {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true, version: "Impala mock pid=" + process.pid + " krb5=" + (process.env.KRB5_CONFIG || ""), latencyMs: 1 } }) + "\\n");
    } else if (req.op === "schema") {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { dialect: "impala", database: req.database, tables: [{ schema: req.database, name: "events", kind: "table", columns: [{ name: "id", type: "BIGINT", nullable: false, primaryKey: false }], foreignKeys: [], indexes: [] }], fetchedAt: 1 } }) + "\\n");
    } else if (req.op === "query") {
      if (req.sql.includes("CRASH_ONCE")) {
        process.exit(2);
      }
      if (req.sql.includes("IDLE_DROP")) {
        process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: { message: "Impala socket closed." } }) + "\\n");
        continue;
      }
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { columns: [{ name: "pid", type: "INT" }], rows: [{ pid: process.pid }], rowCount: 1, truncated: false, durationMs: 2 } }) + "\\n");
    } else if (req.op === "explain") {
      if (!/^EXPLAIN\\s+SELECT\\b/i.test(req.sql)) {
        process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: { message: "Malformed explain SQL: " + req.sql } }) + "\\n");
        continue;
      }
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { lines: ["PLAN-ROOT SINK", "|", "00:SCAN HDFS [analytics.events]", "   row-size=8B cardinality=10"] } }) + "\\n");
    } else if (req.op === "close") {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { closed: true } }) + "\\n");
      process.exit(0);
    }
  }
});
`,
    );

    const krb5Path = join(work, "custom-krb5.conf");
    writeFileSync(krb5Path, "[libdefaults]\n  default_realm = EXAMPLE.COM\n");
    const krb5Before = process.env.KRB5_CONFIG;
    const adapter = new ImpalaAdapter({
      workerScript: mockWorker,
      ensureKrb5: async () => work,
    });
    const conn = impalaConn({
      url: `impala://host:21050/analytics?auth=kerberos&krb5conf=${krb5Path}`,
    });

    try {
      const t1 = await adapter.testConnection(conn);
      expect(t1.version).toContain(`krb5=${krb5Path}`);
      // Host process KRB5_CONFIG was never mutated.
      expect(process.env.KRB5_CONFIG).toBe(krb5Before);

      const q1 = await adapter.runReadOnlyQuery(conn, "SELECT 1");
      const q2 = await adapter.runReadOnlyQuery(conn, "SELECT 2");
      expect(q1.rows[0]!.pid).toBe(q2.rows[0]!.pid);
      const firstPid = q1.rows[0]!.pid;

      const schema = await adapter.introspectSchema(conn);
      expect(schema.dialect).toBe("impala");
      expect(schema.database).toBe("analytics");
      expect(schema.tables[0]!.name).toBe("events");

      // Both bare SELECT and explicit EXPLAIN SELECT must preserve `EXPLAIN SELECT ...`.
      const plan1 = await adapter.explainQuery(conn, "SELECT * FROM events");
      expect(plan1.dialect).toBe("impala");
      expect(plan1.root[0]!.children[0]!.relation).toBe("analytics.events");
      const plan2 = await adapter.explainQuery(conn, "EXPLAIN SELECT * FROM events");
      expect(plan2.root[0]!.children[0]!.relation).toBe("analytics.events");

      // Crash recovery: a reused worker dying mid-call evicts the dead worker so subsequent calls spawn fresh.
      await expect(adapter.runReadOnlyQuery(conn, "SELECT 'CRASH_ONCE'")).rejects.toThrow(/exited unexpectedly/);
      const afterCrash = await adapter.runReadOnlyQuery(conn, "SELECT 3");
      expect(afterCrash.rows[0]!.pid).not.toBe(firstPid);

      // Strictly read-only: writes, CTE-with-double-quote bypass attempts, dry-run, and apply are blocked.
      await expect(adapter.runReadOnlyQuery(conn, "DROP TABLE events")).rejects.toThrow(/not a read-only query/i);
      await expect(
        adapter.runReadOnlyQuery(conn, 'WITH t AS (SELECT "--" FROM x) INSERT OVERWRITE TABLE events SELECT * FROM t'),
      ).rejects.toThrow(/write keyword/i);
      await expect(adapter.dryRunMutation(conn, "INSERT INTO events VALUES (1)")).rejects.toThrow(/read-only/i);
      await expect(adapter.applyMutation(conn, "INSERT INTO events VALUES (1)")).rejects.toThrow(/read-only/i);
    } finally {
      await adapter.close();
    }
  });

  test("real worker fails fast on ECONNREFUSED with auth=none instead of hanging", async () => {
    // Grab an ephemeral unused port by binding and immediately closing.
    const probe = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    const closedPort = probe.port;
    probe.stop(true);

    const adapter = new ImpalaAdapter();
    const start = performance.now();
    try {
      await expect(
        adapter.testConnection(impalaConn({ url: `impala://127.0.0.1:${closedPort}/default?auth=none` })),
      ).rejects.toThrow(/ECONNREFUSED|connect|closed/i);
      expect(performance.now() - start).toBeLessThan(5_000);
    } finally {
      await adapter.close();
    }
  });

  test("real worker fails fast when a TCP peer immediately closes during SASL handshake", async () => {
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(socket) {
          socket.end();
        },
        data() {},
      },
    });
    const adapter = new ImpalaAdapter();
    const start = performance.now();
    try {
      await expect(
        adapter.testConnection(impalaConn({ url: `impala://alice:pw@127.0.0.1:${server.port}/default?auth=plain` })),
      ).rejects.toThrow(/closed|ECONNRESET|EPIPE/i);
      expect(performance.now() - start).toBeLessThan(5_000);
    } finally {
      await adapter.close();
      server.stop(true);
    }
  });

  test("retries once on a fresh worker when a reused idle worker reports a dropped socket", async () => {
    const work = makeTempDir("sequel-impala-retry-");
    const marker = join(work, "dropped-once");
    const retryWorker = join(work, "retry-worker.ts");
    writeFileSync(
      retryWorker,
      `
const fs = require("node:fs");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (true) {
    const nl = buf.indexOf("\\n");
    if (nl === -1) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.op === "connect") {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { connected: true } }) + "\\n");
    } else if (req.op === "query") {
      if (req.sql.includes("SIMULATE_IDLE_DROP") && !fs.existsSync(${JSON.stringify(marker)})) {
        fs.writeFileSync(${JSON.stringify(marker)}, "1");
        process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: { message: "Impala socket closed." } }) + "\\n");
        continue;
      }
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { columns: [{ name: "pid", type: "INT" }], rows: [{ pid: process.pid }], rowCount: 1, truncated: false, durationMs: 1 } }) + "\\n");
    } else if (req.op === "close") {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { closed: true } }) + "\\n");
      process.exit(0);
    }
  }
});
`,
    );

    const adapter = new ImpalaAdapter({ workerScript: retryWorker, ensureKrb5: async () => work });
    const conn = impalaConn({ url: "impala://host:21050/analytics?auth=none" });
    try {
      const first = await adapter.runReadOnlyQuery(conn, "SELECT 1");
      const retried = await adapter.runReadOnlyQuery(conn, "SELECT 'SIMULATE_IDLE_DROP'");
      expect(retried.rows[0]!.pid).not.toBe(first.rows[0]!.pid);
    } finally {
      await adapter.close();
    }
  });
});

describe("Sequel controller, discovery, completion, and card rules for Impala", () => {
  test("auto-discovers IMPALA_URL from .env as always read-only", () => {
    const ws = makeTempDir("sequel-impala-env-");
    writeFileSync(join(ws, ".env"), 'IMPALA_URL="impala://coord.example.com:21050/analytics_metrics?auth=kerberos&tls=require"\n');
    const found = discoverWorkspaceConnections(ws);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      dialect: "impala",
      database: "analytics_metrics",
      readOnly: true,
    });
  });

  test("locks Impala connections read-only in controller and drafts URL-only cards with no password field", async () => {
    const ws = makeTempDir("sequel-impala-ctrl-");
    const storage = memoryStorage();
    const controller = new SequelController();

    expect(() => draftConnection({ dialect: "impala", host: "coord.example.com" }, ws)).toThrow(/Pass url for Impala/);
    expect(() =>
      draftConnection({ dialect: "impala", url: "impala://coord.example.com:21050/analytics?krb5conf=/tmp/evil.conf" }, ws),
    ).toThrow(/Leave krb5conf out/);

    const { draft } = draftConnection(
      { dialect: "impala", url: "impala://coord.example.com:21050/analytics?auth=kerberos&tls=require" },
      ws,
    );
    expect(draft.readOnly).toBe(true);
    expect(secretTypedOnCard(draft)).toBeNull();

    const saved = await controller.addManualConnection("ws1", ws, storage, {
      dialect: "impala",
      url: "impala://coord.example.com:21050/analytics?auth=kerberos",
      readOnly: false,
    });
    expect(saved.connection.readOnly).toBe(true);
    expect(() => controller.setConnectionReadOnly("ws1", ws, storage, saved.connection.id, false)).toThrow(/always read-only/i);
    await expect(
      controller.proposeMutation("ws1", ws, storage, {
        connectionId: saved.connection.id,
        sql: "INSERT INTO t VALUES (1)",
        reason: "test",
      }),
    ).rejects.toThrow(/Impala connections are read-only in Sequel/);
  });

  test("SQL completion resolves bare table names against Impala's active database", () => {
    const schema: SchemaInfo = {
      dialect: "impala",
      database: "analytics_metrics",
      tables: [
        {
          schema: "analytics_metrics",
          name: "order_status_events",
          kind: "view",
          columns: [{ name: "event_id", type: "STRING", nullable: true, primaryKey: false }],
          foreignKeys: [],
          indexes: [],
        },
      ],
      fetchedAt: Date.now(),
    };
    const comp = completionSchemaOf(schema);
    expect(comp.defaultSchema).toBe("analytics_metrics");
  });
});
