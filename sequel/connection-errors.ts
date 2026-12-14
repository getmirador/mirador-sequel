import { scrubSecrets, toPublicConnection, type ConnectionSecret } from "./model.ts";

/** Bun.SQL says ERR_*_CONNECTION_REFUSED for an unknown host too, so none of these is read as the server refusing. */
const CONNECTION_FAILURE_CODE =
  /^(?:ERR_(?:POSTGRES|MYSQL)_CONNECTION_\w+|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|ESOCKET|ETIMEOUT)$/;

function connectionFailureCode(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && CONNECTION_FAILURE_CODE.test(code) ? code : null;
}

function whatToTry(conn: ConnectionSecret): string {
  if (conn.composeService) {
    return `Is the ${conn.composeService} service running? Start it with \`docker compose up -d ${conn.composeService}\` in the workspace folder.`;
  }
  if (conn.source === "env" && conn.sourceDetail) {
    return `Is the server running, and is its host right? Its address comes from ${conn.sourceDetail}.`;
  }
  return "Is the server running, and are its host and port right?";
}

/** An error as the user and the agent read it: secrets scrubbed, and for a database out of reach, where it points and what to try. */
export function describeError(err: unknown, conn: ConnectionSecret): string {
  const message = scrubSecrets(err instanceof Error ? err.message : String(err), conn);
  const code = connectionFailureCode(err);
  if (!code) return message;
  const detail = /^failed to connect\.?$/i.test(message.trim()) ? "" : `: ${message}`;
  return `Couldn't connect to ${toPublicConnection(conn).redactedTarget}${detail} (${code}). ${whatToTry(conn)}`;
}
