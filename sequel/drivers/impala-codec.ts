import { normalizeCellValue, type QueryColumn } from "../model.ts";

const SASL_HEADER_BYTES = 5;
const MAX_SASL_FRAME_BYTES = 16 * 1024 * 1024;
/** Valid Thrift TSaslTransport status codes: START=1, OK=2, BAD=3, ERROR=4, COMPLETE=5. */
const MIN_SASL_STATUS = 1;
const MAX_SASL_STATUS = 5;

/**
 * Wraps a SASL `onData` listener so it always receives one complete Thrift SASL frame
 * (`status: u8, length: u32be, payload: byte[length]`) per call, regardless of how TCP or TLS
 * splits or coalesces chunks. Non-SASL traffic (invalid status byte or implausible length) is
 * passed straight through so the caller rejects immediately rather than hanging.
 */
export function wholeSaslFrames(listener: (frame: Buffer) => void): (chunk: Buffer) => void {
  let pending = Buffer.alloc(0);
  return (chunk: Buffer) => {
    pending = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk]);
    while (pending.length >= SASL_HEADER_BYTES) {
      const status = pending[0]!;
      const payloadLen = pending.readUInt32BE(1);
      if (status < MIN_SASL_STATUS || status > MAX_SASL_STATUS || payloadLen > MAX_SASL_FRAME_BYTES) {
        const unexpected = pending;
        pending = Buffer.alloc(0);
        listener(unexpected);
        return;
      }
      const frameBytes = SASL_HEADER_BYTES + payloadLen;
      if (pending.length < frameBytes) return;
      const frame = pending.subarray(0, frameBytes);
      pending = pending.subarray(frameBytes);
      listener(frame);
    }
  };
}

/** Matches Thrift's TCLIService `TTypeId` numeric enum values. */
const HIVE_TYPE_NAMES: Record<number, string> = {
  0: "BOOLEAN",
  1: "TINYINT",
  2: "SMALLINT",
  3: "INT",
  4: "BIGINT",
  5: "FLOAT",
  6: "DOUBLE",
  7: "STRING",
  8: "TIMESTAMP",
  9: "BINARY",
  10: "ARRAY",
  11: "MAP",
  12: "STRUCT",
  13: "UNION",
  14: "USER_DEFINED",
  15: "DECIMAL",
  16: "NULL",
  17: "DATE",
  18: "VARCHAR",
  19: "CHAR",
  20: "INTERVAL_YEAR_MONTH",
  21: "INTERVAL_DAY_TIME",
};

const TTYPE_BIGINT = 4;
const TTYPE_ARRAY = 10;
const TTYPE_MAP = 11;
const TTYPE_STRUCT = 12;
const TTYPE_DECIMAL = 15;
const TTYPE_VARCHAR = 18;
const TTYPE_CHAR = 19;

export interface HiveTypeDescriptorLike {
  types?: Array<{
    primitiveEntry?: {
      type?: number;
      typeQualifiers?: {
        qualifiers?: Record<string, { i32Value?: number | null; stringValue?: string | null }>;
      } | null;
    } | null;
  }>;
}

export interface HiveColumnDescLike {
  columnName?: string;
  position: number;
  typeDesc?: HiveTypeDescriptorLike | null;
}

export interface HiveTableSchemaLike {
  columns?: HiveColumnDescLike[];
}

export interface HiveTypedColumnLike {
  values?: unknown[];
  nulls?: Buffer | Uint8Array | { type?: string; data?: number[] } | null;
}

export interface HiveColumnLike {
  boolVal?: HiveTypedColumnLike | null;
  byteVal?: HiveTypedColumnLike | null;
  i16Val?: HiveTypedColumnLike | null;
  i32Val?: HiveTypedColumnLike | null;
  i64Val?: HiveTypedColumnLike | null;
  doubleVal?: HiveTypedColumnLike | null;
  stringVal?: HiveTypedColumnLike | null;
  binaryVal?: HiveTypedColumnLike | null;
}

export interface HiveRowSetLike {
  columns?: HiveColumnLike[];
}

export function formatHiveType(typeDesc: HiveTypeDescriptorLike | null | undefined): string | undefined {
  const entry = typeDesc?.types?.[0]?.primitiveEntry;
  if (!entry || typeof entry.type !== "number") return undefined;
  const base = HIVE_TYPE_NAMES[entry.type];
  if (!base) return undefined;
  const qualifiers = entry.typeQualifiers?.qualifiers;
  if (entry.type === TTYPE_DECIMAL && qualifiers) {
    const p = qualifiers.precision?.i32Value;
    const s = qualifiers.scale?.i32Value;
    if (typeof p === "number" && typeof s === "number") return `DECIMAL(${p},${s})`;
    if (typeof p === "number") return `DECIMAL(${p})`;
  }
  if ((entry.type === TTYPE_VARCHAR || entry.type === TTYPE_CHAR) && qualifiers) {
    const len = qualifiers.characterMaximumLength?.i32Value;
    if (typeof len === "number") return `${base}(${len})`;
  }
  return base;
}

/** Decodes a Thrift `node-int64` / BigInt / number losslessly into a safe JS number or decimal string. */
export function decodeHiveInt64(raw: unknown): number | string {
  if (typeof raw === "number") return raw;
  if (typeof raw === "bigint") {
    const n = Number(raw);
    return Number.isSafeInteger(n) ? n : raw.toString();
  }
  if (raw && typeof raw === "object") {
    const obj = raw as { buffer?: Buffer | Uint8Array | { data?: number[] }; offset?: number; toNumber?: () => number };
    const rawBuf = obj.buffer;
    if (rawBuf) {
      const buf = Buffer.isBuffer(rawBuf)
        ? rawBuf
        : rawBuf instanceof Uint8Array
          ? Buffer.from(rawBuf)
          : Array.isArray(rawBuf.data)
            ? Buffer.from(rawBuf.data)
            : null;
      const offset = typeof obj.offset === "number" ? obj.offset : 0;
      if (buf && buf.length >= offset + 8) {
        const big = buf.readBigInt64BE(offset);
        const n = Number(big);
        return Number.isSafeInteger(n) ? n : big.toString();
      }
    }
    if (typeof obj.toNumber === "function") {
      const n = obj.toNumber();
      if (Number.isFinite(n)) return n;
    }
  }
  return String(raw);
}

function asNullBuffer(nulls: HiveTypedColumnLike["nulls"]): Uint8Array | null {
  if (!nulls) return null;
  if (nulls instanceof Uint8Array) return nulls;
  if (typeof nulls === "object" && Array.isArray(nulls.data)) return Uint8Array.from(nulls.data);
  return null;
}

function isNullAt(nulls: Uint8Array | null, index: number): boolean {
  if (!nulls) return false;
  const byteIndex = index >> 3;
  if (byteIndex >= nulls.length) return false;
  return (nulls[byteIndex]! & (1 << (index & 7))) !== 0;
}

function extractTypedColumn(col: HiveColumnLike | undefined): HiveTypedColumnLike | null {
  if (!col) return null;
  return (
    col.boolVal ??
    col.byteVal ??
    col.i16Val ??
    col.i32Val ??
    col.i64Val ??
    col.doubleVal ??
    col.stringVal ??
    col.binaryVal ??
    null
  );
}

/** Strips a leading `table.` prefix only when the name is a plain dotted identifier, preserving expressions like `count(t.id)`. */
function cleanColumnName(raw: string | undefined, index: number, used: Set<string>): string {
  const trimmed = (raw ?? "").trim();
  const base = trimmed
    ? trimmed.includes("(")
      ? trimmed
      : trimmed.split(".").pop() || trimmed
    : `col_${index + 1}`;
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let suffix = 2;
  while (used.has(`${base}_${suffix}`)) suffix++;
  const candidate = `${base}_${suffix}`;
  used.add(candidate);
  return candidate;
}

function convertHiveCell(typeId: number | undefined, raw: unknown): unknown {
  if (raw === null || raw === undefined) return null;
  if (typeId === TTYPE_BIGINT) return decodeHiveInt64(raw);
  if (typeId === TTYPE_DECIMAL) return String(raw);
  if (typeId === TTYPE_ARRAY || typeId === TTYPE_MAP || typeId === TTYPE_STRUCT) {
    if (typeof raw === "string") {
      try {
        return normalizeCellValue(JSON.parse(raw));
      } catch {
        return raw;
      }
    }
  }
  return normalizeCellValue(raw);
}

export interface DecodedHiveResult {
  columns: QueryColumn[];
  rows: Record<string, unknown>[];
  truncated: boolean;
}

/**
 * Decodes HS2 columnar `TRowSet[]` batches using the operation's `TTableSchema`.
 * Stops after `maxRows` rows and reports `truncated: true` if more rows exist in the batches.
 */
export function decodeHiveResult(
  schema: HiveTableSchemaLike | null | undefined,
  rowSets: HiveRowSetLike[],
  maxRows: number,
): DecodedHiveResult {
  const descriptors = [...(schema?.columns ?? [])].sort((a, b) => a.position - b.position);
  const usedNames = new Set<string>();
  const colMeta = descriptors.map((desc, idx) => ({
    name: cleanColumnName(desc.columnName, idx, usedNames),
    type: formatHiveType(desc.typeDesc),
    typeId: desc.typeDesc?.types?.[0]?.primitiveEntry?.type,
    position: desc.position,
  }));
  const columns: QueryColumn[] = colMeta.map(({ name, type }) => (type ? { name, type } : { name }));

  if (descriptors.length === 0) {
    return { columns: [], rows: [], truncated: false };
  }

  const startPos = Math.max(Math.min(...descriptors.map((d) => d.position)), 0);
  const rows: Record<string, unknown>[] = [];
  let truncated = false;

  for (const rowSet of rowSets) {
    const colVecs = rowSet.columns ?? [];
    if (colVecs.length === 0) continue;

    const extracted = colMeta.map((meta) => {
      const typed = extractTypedColumn(colVecs[meta.position - startPos]);
      return {
        meta,
        values: typed?.values ?? [],
        nulls: asNullBuffer(typed?.nulls),
      };
    });
    const batchCount = extracted.reduce((max, c) => Math.max(max, c.values.length), 0);
    if (batchCount === 0) continue;

    for (let r = 0; r < batchCount; r++) {
      if (rows.length >= maxRows) {
        truncated = true;
        return { columns, rows, truncated };
      }
      const row: Record<string, unknown> = {};
      for (const { meta, values, nulls } of extracted) {
        row[meta.name] = isNullAt(nulls, r) ? null : convertHiveCell(meta.typeId, values[r]);
      }
      rows.push(row);
    }
  }

  return { columns, rows, truncated };
}

/** Extracts the active Kerberos principal from `klist` output on macOS Heimdal/Apple or MIT krb5. */
export function parseKlistPrincipal(stdout: string): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(?:Default\s+)?Principal:\s*(\S+)/i.exec(line);
    if (match?.[1]) return match[1].trim();
  }
  return null;
}

/**
 * Unwraps 4-byte big-endian length-prefixed Thrift TSaslTransport chunks into a continuous payload stream.
 * Impala chunks SASL responses larger than 128 KiB (131,072 bytes) across multiple 4-byte-framed chunks;
 * unlike `TFramedTransport` (which assumes one frame = one complete RPC), feeding each unwrapped chunk
 * into `TBufferedTransport` lets RPC messages span arbitrarily many SASL chunks without truncation.
 */
export function createSaslChunkUnwrapper(onPayload: (payload: Buffer) => void): (chunk: Buffer) => void {
  let residual = Buffer.alloc(0);
  return (chunk: Buffer) => {
    residual = residual.length === 0 ? Buffer.from(chunk) : Buffer.concat([residual, Buffer.from(chunk)]);
    while (residual.length >= 4) {
      const frameSize = residual.readInt32BE(0);
      if (frameSize < 0) {
        residual = Buffer.alloc(0);
        throw new Error(`Invalid SASL frame length: ${frameSize}`);
      }
      if (residual.length < 4 + frameSize) return;
      const payload = residual.subarray(4, 4 + frameSize);
      residual = residual.subarray(4 + frameSize);
      if (payload.length > 0) onPayload(payload);
    }
  };
}
