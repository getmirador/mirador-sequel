import { SequelController } from "../sequel/controller.ts";
import type { ConnectionSecret, MutationProposal } from "../sequel/model.ts";
import { memoryStorage } from "./fakes.ts";

export async function waitUntilReady(fn: () => Promise<unknown>, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      await fn();
      return;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 700));
    }
  }
  throw lastErr ?? new Error("Timed out waiting for container database.");
}

export async function runDocker(args: string[]): Promise<string> {
  const proc = Bun.spawn(["docker", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`docker ${args.join(" ")} failed: ${err.trim()}`);
  return out.trim();
}

/** Proposes a write as db_propose does, on a connection that isn't saved. */
export async function tryProposal(conn: ConnectionSecret, sql: string): Promise<MutationProposal> {
  const controller = new SequelController();
  controller.resolveConnection = () => conn;
  try {
    const { proposal } = await controller.proposeMutation("ws", "/tmp", memoryStorage(), { sql, reason: "test" });
    return proposal;
  } finally {
    await controller.close();
  }
}
