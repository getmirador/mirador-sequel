import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, normalize, relative, resolve, sep } from "node:path";

export const KRB5_BUNDLE_VERSION = "krb5-1.22-kerberos-2.2.2";

const MAX_BUNDLE_BYTES = 25 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;

export interface PinnedKrb5Bundle {
  filename: string;
  /** Release asset URL; empty until the first `krb5-v*` GitHub release is published. */
  url: string;
  /** Lowercase hex SHA-256 of the tarball; required whenever `url` is downloaded. */
  sha256: string;
}

/**
 * Pinned Kerberos bundles per `${process.platform}-${process.arch}`.
 * Populated from `SHA256SUMS.txt` published by `.github/workflows/krb5-bundle.yml`.
 */
export const KRB5_BUNDLES: Record<string, PinnedKrb5Bundle> = {
  "darwin-arm64": {
    filename: `sequel-${KRB5_BUNDLE_VERSION}-darwin-arm64.tar.gz`,
    url: "",
    sha256: "",
  },
  "darwin-x64": {
    filename: `sequel-${KRB5_BUNDLE_VERSION}-darwin-x64.tar.gz`,
    url: "",
    sha256: "",
  },
  "linux-x64": {
    filename: `sequel-${KRB5_BUNDLE_VERSION}-linux-x64.tar.gz`,
    url: "",
    sha256: "",
  },
  "linux-arm64": {
    filename: `sequel-${KRB5_BUNDLE_VERSION}-linux-arm64.tar.gz`,
    url: "",
    sha256: "",
  },
};

export function defaultKrb5CacheDir(): string {
  return process.env.SEQUEL_KRB5_CACHE_DIR?.trim() || join(homedir(), ".mirador", "sequel", "krb5");
}

export function bundleDirName(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return `${KRB5_BUNDLE_VERSION}-${platform}-${arch}`;
}

export interface EnsureKrb5Options {
  platform?: NodeJS.Platform;
  arch?: string;
  cacheDir?: string;
  overrideDir?: string;
  bundleUrl?: string;
  bundleSha256?: string;
  fetchImpl?: typeof fetch;
}

/** Rejects tar archive entries that attempt path traversal or write outside the staging folder. */
export function validateTarEntryPaths(entries: string[]): void {
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry.startsWith("/") || entry.startsWith("\\")) {
      throw new Error(`Kerberos bundle contains an absolute path entry: ${entry}`);
    }
    const parts = entry.replace(/\\/g, "/").split("/");
    if (parts.includes("..")) {
      throw new Error(`Kerberos bundle contains a parent traversal entry: ${entry}`);
    }
  }
}

function assertExtractedSafe(rootDir: string): void {
  const realRoot = realpathSync(rootDir);
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        const target = resolve(dir, readlinkSync(full));
        const rel = relative(realRoot, target);
        if (rel.startsWith("..") || rel.includes(`${sep}..${sep}`)) {
          throw new Error(`Kerberos bundle contains a symlink escaping the bundle folder: ${name}`);
        }
      } else if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const realFile = realpathSync(full);
        const rel = relative(realRoot, realFile);
        if (rel.startsWith("..") || rel.includes(`${sep}..${sep}`)) {
          throw new Error(`Kerberos bundle file resolves outside the bundle folder: ${name}`);
        }
      } else {
        throw new Error(`Kerberos bundle contains unsupported special file entry: ${name}`);
      }
    }
  };
  walk(realRoot);
}

const inflightInstalls = new Map<string, Promise<string>>();

async function runTar(args: string[]): Promise<string> {
  const proc = Bun.spawn(["tar", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(`Extracting Kerberos bundle failed: ${stderr.trim() || `tar exit ${code}`}`);
  }
  return stdout;
}

/**
 * Ensures the relocatable Kerberos native addon folder is present locally (without modifying PATH or DYLD_*).
 * Resolution order:
 * 1. Explicit `overrideDir` / `SEQUEL_KRB5_DIR`
 * 2. Cached bundle in `~/.mirador/sequel/krb5/<version>-<platform>-<arch>`
 * 3. Download from pinned (or env-overridden) URL, verify exact SHA-256 before unpacking, extract safely, install atomically.
 */
export async function ensureKerberosAddonDir(options: EnsureKrb5Options = {}): Promise<string> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;

  const overrideDir = options.overrideDir ?? process.env.SEQUEL_KRB5_DIR?.trim();
  if (overrideDir) {
    const resolved = resolve(overrideDir);
    if (!existsSync(join(resolved, "kerberos.node"))) {
      throw new Error(`SEQUEL_KRB5_DIR (${resolved}) does not contain kerberos.node.`);
    }
    return resolved;
  }

  const cacheDir = resolve(options.cacheDir ?? defaultKrb5CacheDir());
  const targetDir = join(cacheDir, bundleDirName(platform, arch));
  if (existsSync(join(targetDir, "kerberos.node"))) {
    return targetDir;
  }

  const key = `${platform}-${arch}`;
  const pinned = KRB5_BUNDLES[key];
  const url = options.bundleUrl?.trim() || process.env.SEQUEL_KRB5_BUNDLE_URL?.trim() || pinned?.url || "";
  const expectedSha = (options.bundleSha256?.trim() || process.env.SEQUEL_KRB5_BUNDLE_SHA256?.trim() || pinned?.sha256 || "").toLowerCase();

  if (!url) {
    const hint =
      platform === "darwin"
        ? "Build and install it locally with `scripts/build-krb5-bundle.sh --krb5-prefix /opt/homebrew/opt/krb5 --install` (or from source with `scripts/build-krb5-bundle.sh --install`), or publish a release from `.github/workflows/krb5-bundle.yml` and pin its URL and SHA-256."
        : "Build and install it locally with `scripts/build-krb5-bundle.sh --install`, or publish a release from `.github/workflows/krb5-bundle.yml`.";
    throw new Error(`No Kerberos bundle is installed or published yet for ${key}. ${hint}`);
  }

  if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
    throw new Error(`Refusing to download Kerberos bundle for ${key} without a valid pinned SHA-256.`);
  }

  const existingInstall = inflightInstalls.get(targetDir);
  if (existingInstall) return existingInstall;

  const installWork = (async () => {
    const fetchFn = options.fetchImpl ?? fetch;
    const res = await fetchFn(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!res.ok) {
      throw new Error(`Failed to download Kerberos bundle (${res.status} ${res.statusText}).`);
    }

    const contentLength = Number(res.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_BUNDLE_BYTES) {
      throw new Error(`Kerberos bundle exceeds size limit (${contentLength} bytes).`);
    }

    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > MAX_BUNDLE_BYTES) {
      throw new Error(`Kerberos bundle exceeds size limit (${bytes.byteLength} bytes).`);
    }

    const actualSha = createHash("sha256").update(bytes).digest("hex");
    if (actualSha !== expectedSha) {
      throw new Error(`Kerberos bundle SHA-256 mismatch for ${key}: expected ${expectedSha}, got ${actualSha}.`);
    }

    mkdirSync(cacheDir, { recursive: true });
    const stageRoot = mkdtempSync(join(cacheDir, ".stage-"));
    const archivePath = join(stageRoot, "bundle.tar.gz");
    const extractDir = join(stageRoot, "extracted");
    mkdirSync(extractDir, { recursive: true });

    try {
      writeFileSync(archivePath, bytes);
      const listing = await runTar(["-tzf", archivePath]);
      validateTarEntryPaths(listing.split(/\r?\n/));
      await runTar(["-xzf", archivePath, "-C", extractDir]);
      assertExtractedSafe(extractDir);

      if (!existsSync(join(extractDir, "kerberos.node"))) {
        throw new Error(`Downloaded Kerberos bundle for ${key} did not contain kerberos.node.`);
      }

      try {
        renameSync(extractDir, targetDir);
      } catch (err) {
        // Another process may have completed installation concurrently.
        if (!existsSync(join(targetDir, "kerberos.node"))) throw err;
      }
      return targetDir;
    } finally {
      rmSync(stageRoot, { recursive: true, force: true });
    }
  })();

  inflightInstalls.set(targetDir, installWork);
  try {
    return await installWork;
  } finally {
    if (inflightInstalls.get(targetDir) === installWork) inflightInstalls.delete(targetDir);
  }
}

export interface KerberosClientLike {
  username?: string;
  response?: string;
  contextComplete?: boolean;
  step(challenge: string, cb: (err: Error | null, response?: string) => void): void;
  unwrap(challenge: string, cb: (err: Error | null, response?: string) => void): void;
  wrap(
    challenge: string,
    optionsOrCb: Record<string, unknown> | ((err: Error | null, response?: string) => void),
    cb?: (err: Error | null, response?: string) => void,
  ): void;
}

export interface KerberosModuleLike {
  GSS_C_DELEG_FLAG: number;
  GSS_C_MUTUAL_FLAG: number;
  GSS_C_REPLAY_FLAG: number;
  GSS_C_SEQUENCE_FLAG: number;
  GSS_C_CONF_FLAG: number;
  GSS_C_INTEG_FLAG: number;
  GSS_C_ANON_FLAG: number;
  GSS_C_PROT_READY_FLAG: number;
  GSS_C_TRANS_FLAG: number;
  GSS_C_NO_OID: number;
  GSS_MECH_OID_KRB5: number;
  GSS_MECH_OID_SPNEGO: number;
  initializeClient(
    service: string,
    optionsOrCb: Record<string, unknown> | ((err: Error | null, client?: KerberosClientLike) => void),
    cb?: (err: Error | null, client?: KerberosClientLike) => void,
  ): void;
}

interface RawKerberosBinding {
  KerberosClient: { prototype: KerberosClientLike };
  initializeClient(service: string, options: Record<string, unknown>, cb: (err: Error | null, client?: KerberosClientLike) => void): void;
}

/**
 * Loads `kerberos.node` directly from `addonDir` and exposes the exact API `hive-driver`'s
 * `MongoKerberosAuthProcess` and `KerberosStep` expect, with zero npm `kerberos` runtime dependency.
 */
export function loadKerberosModule(addonDir: string): KerberosModuleLike {
  const addonPath = normalize(join(addonDir, "kerberos.node"));
  const req = createRequire(import.meta.url);
  const raw = req(addonPath) as RawKerberosBinding;
  if (!raw || typeof raw.initializeClient !== "function" || !raw.KerberosClient) {
    throw new Error(`Invalid Kerberos native addon at ${addonPath}.`);
  }

  // Wrap KerberosClient.prototype.wrap once so callers may omit the options object, matching npm `kerberos`.
  const proto = raw.KerberosClient.prototype as KerberosClientLike & { __sequelWrapped?: boolean };
  if (!proto.__sequelWrapped) {
    const nativeWrap = proto.wrap;
    proto.wrap = function (challenge, optionsOrCb, cb) {
      if (typeof optionsOrCb === "function") {
        return nativeWrap.call(this, challenge, {}, optionsOrCb);
      }
      return nativeWrap.call(this, challenge, optionsOrCb ?? {}, cb);
    };
    proto.__sequelWrapped = true;
  }

  return {
    GSS_C_DELEG_FLAG: 1,
    GSS_C_MUTUAL_FLAG: 2,
    GSS_C_REPLAY_FLAG: 4,
    GSS_C_SEQUENCE_FLAG: 8,
    GSS_C_CONF_FLAG: 16,
    GSS_C_INTEG_FLAG: 32,
    GSS_C_ANON_FLAG: 64,
    GSS_C_PROT_READY_FLAG: 128,
    GSS_C_TRANS_FLAG: 256,
    GSS_C_NO_OID: 0,
    GSS_MECH_OID_KRB5: 9,
    GSS_MECH_OID_SPNEGO: 6,
    initializeClient(service, optionsOrCb, cb) {
      if (typeof optionsOrCb === "function") {
        raw.initializeClient(service, { mechOID: 0 }, optionsOrCb);
      } else {
        raw.initializeClient(service, { mechOID: 0, ...(optionsOrCb ?? {}) }, cb!);
      }
    },
  };
}
