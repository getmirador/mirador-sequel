import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** Default path of Mirador's own live SQLite database. */
export function defaultMiradorStatePath(): string {
  return resolve(join(homedir(), ".mirador", "state.sqlite"));
}

function expandLeadingHome(filePath: string): string {
  return filePath.replace(/^~(?=$|\/)/, homedir());
}

/**
 * Returns true if `filePath` points to Mirador's own `~/.mirador/state.sqlite` — directly,
 * with different casing on case-insensitive filesystems, or through a symlink/hardlink.
 */
export function isMiradorStateFile(filePath: string | undefined, statePath = defaultMiradorStatePath()): boolean {
  if (!filePath || filePath === ":memory:") return false;
  const abs = resolve(expandLeadingHome(filePath));
  const target = resolve(statePath);
  if (abs === target || abs.toLowerCase() === target.toLowerCase()) return true;

  // Compare filesystem identity (dev + ino) when both exist — catches symlinks, hardlinks, and case-insensitive aliases.
  try {
    const a = statSync(abs);
    const b = statSync(target);
    if (a.dev === b.dev && a.ino === b.ino) return true;
  } catch {
    // One or both files may not exist yet; fall through to symlink target inspection.
  }

  // Realpath check catches symlinks even when one side resolves through /private/var vs /var.
  try {
    const realAbs = realpathSync(abs);
    const realTarget = realpathSync(target);
    if (realAbs === realTarget || realAbs.toLowerCase() === realTarget.toLowerCase()) return true;
  } catch {
    // Ignore when target does not exist.
  }

  // Dangling symlink pointing at state.sqlite (e.g. before Mirador created it).
  try {
    if (lstatSync(abs).isSymbolicLink()) {
      const linkTarget = resolve(dirname(abs), readlinkSync(abs));
      if (linkTarget === target || linkTarget.toLowerCase() === target.toLowerCase()) return true;
    }
  } catch {
    // Not a symlink or inaccessible.
  }

  return false;
}
