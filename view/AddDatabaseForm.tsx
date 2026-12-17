import { useState, type KeyboardEvent } from "react";
import {
  DIALECT_META,
  inferDialectFromTarget,
  isAlwaysReadOnly,
  takesTlsMode,
  type ConnectionDraft,
  type DbDialect,
  type SavedConnection,
  type TlsMode,
} from "../sequel/model.ts";
import { errorText, sendAction } from "./bridge.ts";
import { TextWithCode } from "./TextWithCode.tsx";

const ALL_DIALECTS: DbDialect[] = ["postgres", "mysql", "mariadb", "sqlite", "clickhouse", "duckdb", "libsql", "mssql", "impala"];

type TargetMode = "url" | "host";

const TLS_CHOICES: { value: TlsMode | ""; label: string }[] = [
  { value: "", label: "TLS: default" },
  { value: "disable", label: "TLS: off" },
  { value: "prefer", label: "TLS: if offered" },
  { value: "require", label: "TLS: required" },
];

interface FormStatus {
  tone: "busy" | "ok" | "error";
  text: string;
}

interface AddDatabaseFormProps {
  /** What the form starts filled in with, such as an agent's draft on its card. */
  initial?: ConnectionDraft;
  onSaved?(saved: SavedConnection): void;
  /** Without it the form offers no Cancel, as on a card. */
  onClose?(): void;
}

function isFileDialect(dialect: DbDialect): boolean {
  return dialect === "sqlite" || dialect === "duckdb";
}

function reachableByHost(dialect: DbDialect): boolean {
  return !isFileDialect(dialect) && dialect !== "libsql" && dialect !== "impala";
}

function wireProtocolOf(dialect: DbDialect): DbDialect {
  return dialect === "mariadb" ? "mysql" : dialect;
}

function defaultPortOf(dialect: DbDialect): string {
  const port = DIALECT_META[dialect].defaultPort;
  return port ? String(port) : "";
}

export function AddDatabaseForm({ initial, onSaved, onClose }: AddDatabaseFormProps) {
  const [dialect, setDialect] = useState<DbDialect>(initial?.dialect ?? "postgres");
  const [mode, setMode] = useState<TargetMode>(initial?.host ? "host" : "url");
  const [name, setName] = useState(initial?.name ?? "");
  const [url, setUrl] = useState(initial?.url ?? "");
  const [filePath, setFilePath] = useState(initial?.filePath ?? "");
  const [host, setHost] = useState(initial?.host ?? "localhost");
  const [port, setPort] = useState(initial?.port ? String(initial.port) : defaultPortOf(initial?.dialect ?? "postgres"));
  const [database, setDatabase] = useState(initial?.database ?? "");
  const [user, setUser] = useState(initial?.username ?? "");
  const [password, setPassword] = useState("");
  const [token, setToken] = useState("");
  const [tls, setTls] = useState<TlsMode | "">(initial?.tls ?? "");
  const [readOnly, setReadOnly] = useState(initial?.readOnly ?? false);
  const [status, setStatus] = useState<FormStatus | null>(null);
  const focusesFirstField = !initial;

  const usesHost = reachableByHost(dialect) && mode === "host";
  const lockedReadOnly = isAlwaysReadOnly(dialect);
  const effectiveReadOnly = lockedReadOnly || readOnly;
  const busy = status?.tone === "busy";

  const edit = <T,>(set: (value: T) => void, value: T) => {
    set(value);
    setStatus(null);
  };

  const chooseDialect = (next: DbDialect) => {
    edit(setDialect, next);
    setPort(defaultPortOf(next));
  };

  const editUrl = (next: string) => {
    const implied = inferDialectFromTarget(next);
    if (implied && wireProtocolOf(implied) !== wireProtocolOf(dialect)) {
      chooseDialect(implied);
      if (isFileDialect(implied)) {
        setFilePath(next);
        return;
      }
    }
    edit(setUrl, next);
  };

  const connectionInput = () => ({
    name: name.trim() || undefined,
    dialect,
    ...(isFileDialect(dialect)
      ? { filePath: filePath.trim() }
      : usesHost
        ? {
            host: host.trim(),
            port: port.trim() || undefined,
            database: database.trim() || undefined,
            username: user.trim() || undefined,
            password: password || undefined,
          }
        : { url: url.trim() }),
    ...(dialect === "libsql" && token.trim() ? { authToken: token.trim() } : {}),
    ...(takesTlsMode(dialect) && tls ? { tls } : {}),
    readOnly: effectiveReadOnly,
  });

  const test = async () => {
    setStatus({ tone: "busy", text: "Testing…" });
    try {
      const result = await sendAction<{ version?: string; latencyMs: number }>({ type: "test-new-connection", ...connectionInput() });
      setStatus({ tone: "ok", text: `Connected to ${result.version ?? DIALECT_META[dialect].label} in ${result.latencyMs} ms.` });
    } catch (err) {
      setStatus({ tone: "error", text: errorText(err) });
    }
  };

  const save = async () => {
    setStatus({ tone: "busy", text: "Saving…" });
    try {
      const saved = await sendAction<SavedConnection>({ type: "add-connection", ...connectionInput() });
      setStatus({ tone: "ok", text: `Saved ${saved.connection.name}.` });
      onSaved?.(saved);
    } catch (err) {
      setStatus({ tone: "error", text: errorText(err) });
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && onClose) {
      event.preventDefault();
      onClose();
    } else if (event.key === "Enter" && event.target instanceof HTMLInputElement && event.target.type !== "checkbox" && !busy) {
      event.preventDefault();
      void save();
    }
  };

  return (
    <div className="add-conn-panel" onKeyDown={handleKeyDown}>
      <div className="add-conn-row">
        <select
          className="conn-select"
          value={dialect}
          onChange={(e) => chooseDialect(e.target.value as DbDialect)}
          aria-label="Database type"
        >
          {ALL_DIALECTS.map((d) => (
            <option key={d} value={d}>
              {DIALECT_META[d].label}
            </option>
          ))}
        </select>
        {reachableByHost(dialect) && (
          <div className="seg-group seg-xs" role="radiogroup" aria-label="How to reach it">
            <button type="button" role="radio" aria-checked={mode === "url"} className={mode === "url" ? "active" : ""} onClick={() => edit(setMode, "url")}>
              URL
            </button>
            <button type="button" role="radio" aria-checked={mode === "host"} className={mode === "host" ? "active" : ""} onClick={() => edit(setMode, "host")}>
              Host and port
            </button>
          </div>
        )}
        {takesTlsMode(dialect) && (
          <select className="conn-select" value={tls} onChange={(e) => edit(setTls, e.target.value as TlsMode | "")} aria-label="TLS">
            {TLS_CHOICES.map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </select>
        )}
        <input type="text" className="inline-input" placeholder="Name (optional)" value={name} onChange={(e) => setName(e.target.value)} />
        <label className="inline-check" title={lockedReadOnly ? `${DIALECT_META[dialect].label} connections are always read-only` : undefined}>
          <input type="checkbox" checked={effectiveReadOnly} disabled={lockedReadOnly} onChange={(e) => setReadOnly(e.target.checked)} />
          Read-only
        </label>
      </div>

      <div className="add-conn-row">
        {isFileDialect(dialect) ? (
          <input
            type="text"
            className="inline-input url-wide mono"
            placeholder="File path, absolute or relative to the workspace folder"
            value={filePath}
            onChange={(e) => edit(setFilePath, e.target.value)}
            aria-label="File path"
            autoFocus={focusesFirstField}
          />
        ) : usesHost ? (
          <>
            <input type="text" className="inline-input mono" placeholder="Host" value={host} onChange={(e) => edit(setHost, e.target.value)} aria-label="Host" autoFocus={focusesFirstField} />
            <input type="text" className="inline-input-sm mono" placeholder="Port" value={port} onChange={(e) => edit(setPort, e.target.value)} aria-label="Port" />
            <input type="text" className="inline-input mono" placeholder="Database" value={database} onChange={(e) => edit(setDatabase, e.target.value)} aria-label="Database" />
            <input type="text" className="inline-input mono" placeholder="User" value={user} onChange={(e) => edit(setUser, e.target.value)} aria-label="User" />
            <input type="password" className="inline-input mono" placeholder="Password" value={password} onChange={(e) => edit(setPassword, e.target.value)} aria-label="Password" />
          </>
        ) : (
          <input
            type="text"
            className="inline-input url-wide mono"
            placeholder={DIALECT_META[dialect].sampleUrl}
            value={url}
            onChange={(e) => editUrl(e.target.value)}
            aria-label="Connection URL"
            autoFocus={focusesFirstField}
          />
        )}
        {dialect === "libsql" && (
          <input type="password" className="inline-input mono" placeholder="Auth token" value={token} onChange={(e) => edit(setToken, e.target.value)} aria-label="Auth token" />
        )}
      </div>

      <div className="add-conn-row">
        <button type="button" className="btn-secondary btn-xs" disabled={busy} onClick={() => void test()}>
          Test
        </button>
        <button type="button" className="btn-primary btn-xs" disabled={busy} onClick={() => void save()}>
          Save
        </button>
        {onClose && (
          <button type="button" className="btn-ghost btn-xs" onClick={onClose}>
            Cancel
          </button>
        )}
        {status && (
          <span className={`add-conn-status ${status.tone}`} role="status">
            <TextWithCode text={status.text} />
          </span>
        )}
      </div>
    </div>
  );
}
