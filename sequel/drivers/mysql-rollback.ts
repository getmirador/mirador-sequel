import type { TransactionSQL } from "bun";

interface NamedInDb {
  name: string;
  db: string;
}

/** A view, trigger or function: what the server runs for SQL that names it, or for a trigger, its table. */
export interface StoredCode extends NamedInDb {
  kind: string;
  runsFor: string;
  /** Empty when the account may not read it. */
  definition: string;
  /** Whether it runs as another account, which may write where this one sees no table. */
  reachesUnseen: boolean;
}

export interface StoredOnServer {
  tablesWithoutTransactions: NamedInDb[];
  code: StoredCode[];
}

interface ReachedText {
  text: string;
  db: string;
  code?: StoredCode;
}

/** The text as it is, and with each quote inside a quoted name, which is written twice, once. */
const spellingsOf = (sqlText: string) => `${sqlText}\n${sqlText.replace(/([`"])\1/g, "$1")}`;

/** Whether the name stands on its own somewhere in the text, whether quoted or not. */
function namesIt(text: string, name: string): boolean {
  const literalName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w$\u0080-\uFFFF])${literalName}(?![\\w$\u0080-\uFFFF])`, "i").test(text);
}

const reaches = (from: ReachedText, name: string, db: string) =>
  (db.toLowerCase() === from.db.toLowerCase() || namesIt(from.text, db)) && namesIt(from.text, name);

const OUTSIDE_THE_TRANSACTION = /\b(?:OUTFILE|DUMPFILE|SETVAL)\b/i;

/** Why a rollback might not take back all that the SQL writes, itself or through what the server has stored, if there is a reason. */
export function whyRollbackKeepsWrites(sqlText: string, currentDb: string, { tablesWithoutTransactions, code }: StoredOnServer): string | undefined {
  const reached: ReachedText[] = [{ text: spellingsOf(sqlText), db: currentDb }];
  const notReached = new Set(code);
  let notKnown: string | undefined;
  for (const from of reached) {
    const table = tablesWithoutTransactions.find(({ name, db }) => reaches(from, name, db));
    if (table) {
      const user = from.code ? `, which the ${from.code.kind} "${from.code.name}" uses,` : "";
      return `The storage engine of "${table.name}"${user} has no transactions, so a write there can't be rolled back.`;
    }
    const lasting = from.code && OUTSIDE_THE_TRANSACTION.exec(from.text)?.[0].toUpperCase();
    if (lasting) return `The ${from.code!.kind} "${from.code!.name}" uses ${lasting}, which a rollback doesn't take back.`;
    for (const each of [...notReached].filter(({ runsFor, db }) => reaches(from, runsFor, db))) {
      notReached.delete(each);
      reached.push({ text: spellingsOf(each.definition), db: each.db, code: each });
      notKnown ??= whyNotKnown(each);
    }
  }
  return notKnown;
}

function whyNotKnown({ kind, name, definition, reachesUnseen }: StoredCode): string | undefined {
  const why = !definition
    ? `This account may not read the definition of the ${kind} "${name}"`
    : reachesUnseen
      ? `The ${kind} "${name}" runs as another account, which may write to tables this one can't see`
      : undefined;
  return why && `${why}, so whether a rollback would take back all it writes isn't known.`;
}

const SYSTEM_DBS = "('mysql', 'sys', 'information_schema', 'performance_schema')";

/** With SELECT on every database, information_schema lists every table. */
const ACCOUNT = `
  SELECT DATABASE() AS db, EXISTS (
    SELECT 1 FROM information_schema.USER_PRIVILEGES
    WHERE PRIVILEGE_TYPE = 'SELECT' AND GRANTEE = CONCAT(QUOTE(SUBSTRING_INDEX(CURRENT_USER(), '@', 1)), '@', QUOTE(SUBSTRING_INDEX(CURRENT_USER(), '@', -1)))
  ) AS seesEveryTable`;

const TABLES_WITHOUT_TRANSACTIONS = `
  SELECT TABLE_NAME AS name, TABLE_SCHEMA AS db FROM information_schema.TABLES
  WHERE TABLE_TYPE IN ('BASE TABLE', 'SYSTEM VERSIONED') AND ENGINE NOT IN (SELECT ENGINE FROM information_schema.ENGINES WHERE TRANSACTIONS = 'YES')`;

const STORED_CODE = [
  `SELECT 'view' AS kind, TABLE_NAME AS name, TABLE_SCHEMA AS db, TABLE_NAME AS runsFor, VIEW_DEFINITION AS definition,
     SECURITY_TYPE = 'DEFINER' AND DEFINER <> CURRENT_USER() AS runsAsAnother
   FROM information_schema.VIEWS WHERE TABLE_SCHEMA NOT IN ${SYSTEM_DBS}`,
  `SELECT 'trigger' AS kind, TRIGGER_NAME AS name, TRIGGER_SCHEMA AS db, EVENT_OBJECT_TABLE AS runsFor, ACTION_STATEMENT AS definition,
     DEFINER <> CURRENT_USER() AS runsAsAnother
   FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA NOT IN ${SYSTEM_DBS}`,
  `SELECT LOWER(ROUTINE_TYPE) AS kind, ROUTINE_NAME AS name, ROUTINE_SCHEMA AS db, ROUTINE_NAME AS runsFor, ROUTINE_DEFINITION AS definition,
     SECURITY_TYPE = 'DEFINER' AND DEFINER <> CURRENT_USER() AS runsAsAnother
   FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA NOT IN ${SYSTEM_DBS}`,
];

type Row = Record<string, unknown>;

const textOf = (value: unknown) => (value == null ? "" : String(value));

export async function whyMySqlKeepsWrites(sql: TransactionSQL, sqlText: string): Promise<string | undefined> {
  const rowsOf = async (query: string): Promise<Row[]> => Array.from((await sql.unsafe(query)) as Iterable<Row>);
  const [account] = await rowsOf(ACCOUNT);
  const seesEveryTable = Number(account?.seesEveryTable) === 1;
  const tablesWithoutTransactions = (await rowsOf(TABLES_WITHOUT_TRANSACTIONS)).map(({ name, db }) => ({ name: textOf(name), db: textOf(db) }));
  const code: StoredCode[] = [];
  for (const query of STORED_CODE) {
    for (const { kind, name, db, runsFor, definition, runsAsAnother } of await rowsOf(query)) {
      const reachesUnseen = !seesEveryTable && Number(runsAsAnother) === 1;
      code.push({ kind: textOf(kind), name: textOf(name), db: textOf(db), runsFor: textOf(runsFor), definition: textOf(definition), reachesUnseen });
    }
  }
  return whyRollbackKeepsWrites(sqlText, textOf(account?.db), { tablesWithoutTransactions, code });
}
