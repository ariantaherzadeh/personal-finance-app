import { getSqlite } from "@/db/client";
import { atomic, recordAudit, type Actor } from "@/lib/audit";

export type Person = { id: number; name: string; aliases: string | null };

export function listPeople(): Person[] {
  return getSqlite().prepare(`SELECT id, name, aliases FROM people ORDER BY id`).all() as Person[];
}

export function createPerson(name: string, aliases: string | null, actor: Actor): Person {
  const sqlite = getSqlite();
  return atomic(() => {
    const id = Number(
      sqlite.prepare(`INSERT INTO people (name, aliases) VALUES (?, ?)`).run(name.trim(), cleanAliases(aliases)).lastInsertRowid,
    );
    recordAudit({
      actor,
      action: "create_person",
      summary: `Added person "${name.trim()}"`,
      undo: [{ sql: `DELETE FROM people WHERE id = ?`, params: [id] }],
      // Only while nothing is tagged to them.
      guards: [
        {
          label: `${name.trim()} (now used on accounts, cards or transactions)`,
          sql: `SELECT (SELECT count(*) FROM transactions WHERE person_id = ?) + (SELECT count(*) FROM accounts WHERE owner_person_id = ?)
                     + (SELECT count(*) FROM cards WHERE person_id = ?) + (SELECT count(*) FROM staged_transactions WHERE person_id = ?) AS uses`,
          params: [id, id, id, id],
        },
      ],
    });
    return sqlite.prepare(`SELECT id, name, aliases FROM people WHERE id = ?`).get(id) as Person;
  });
}

/** Sets the names a person appears under on statements (comma-separated), used to match cardholders. */
export function setPersonAliases(id: number, aliases: string | null, actor: Actor) {
  const sqlite = getSqlite();
  const before = sqlite.prepare(`SELECT name, aliases FROM people WHERE id = ?`).get(id) as { name: string; aliases: string | null } | undefined;
  if (!before) throw new Error(`No person ${id}`);
  atomic(() => {
    sqlite.prepare(`UPDATE people SET aliases = ? WHERE id = ?`).run(cleanAliases(aliases), id);
    recordAudit({
      actor,
      action: "update_person",
      summary: `Set statement names for ${before.name}`,
      undo: [{ sql: `UPDATE people SET aliases = ? WHERE id = ?`, params: [before.aliases, id] }],
      guards: [{ label: `${before.name}'s statement names`, sql: `SELECT aliases FROM people WHERE id = ?`, params: [id] }],
    });
  });
}

function cleanAliases(aliases: string | null | undefined) {
  const list = (aliases ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.length ? list.join(", ") : null;
}

/**
 * Resolves "Alex", a person id, or "joint"/null (→ null, meaning joint).
 * Throws on an unknown name so a typo doesn't silently become "joint".
 */
export function resolvePerson(ref: string | number | null | undefined): number | null {
  if (ref == null || ref === "" || (typeof ref === "string" && /^(joint|none|shared)$/i.test(ref.trim()))) return null;
  const people = listPeople();
  const found =
    typeof ref === "number" || /^\d+$/.test(String(ref))
      ? people.find((p) => p.id === Number(ref))
      : people.find((p) => p.name.toLowerCase() === String(ref).trim().toLowerCase());
  if (!found) throw new Error(`No person "${ref}". People: ${people.map((p) => p.name).join(", ")}, or "joint".`);
  return found.id;
}

const words = (s: string) => s.toUpperCase().replace(/[^A-Z0-9 ]/g, " ").split(/\s+/).filter(Boolean);

/**
 * Matches a cardholder name as printed ("ALEX M", "MS SAM R") to one person:
 * an alias contained in the name, or the person's first name as a whole word.
 * Returns null when nobody or more than one person matches.
 */
export function matchCardholder(cardholder: string | null | undefined, people: Person[]): Person | null {
  if (!cardholder?.trim()) return null;
  const printed = words(cardholder);
  const printedText = ` ${printed.join(" ")} `;
  const hits = people.filter((p) => {
    const aliases = (p.aliases ?? "").split(",").map((a) => words(a).join(" ")).filter(Boolean);
    if (aliases.some((a) => printedText.includes(` ${a} `))) return true;
    const first = words(p.name)[0];
    return !!first && printed.includes(first);
  });
  return hits.length === 1 ? hits[0] : null;
}
