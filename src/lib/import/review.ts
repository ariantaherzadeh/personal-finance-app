/**
 * Reviewing a staged import before it's saved. Each row's values come from, in order of who wins:
 *   1. you, in review (edited_fields): never overwritten;
 *   2. a rule: what you've decided always applies (see rules.ts);
 *   3. Claude's suggestion, with its reason and confidence;
 * except whose transaction it is, which the card or cardholder printed on the statement decides
 * when there is one (a fact, not a guess). Commit saves exactly what is on the rows.
 *
 * Staged rows are a draft: editing them isn't in the audit log. Committing them is.
 */
import { getSqlite } from "@/db/client";
import { getAccount, listCards, type CardRow } from "@/lib/services/accounts";
import { listCategories } from "@/lib/services/catalog";
import { listPeople, type Person } from "@/lib/services/people";
import { ruleFields, type RuleField } from "@/lib/services/rules";
import { getImport, statementPerson, type StagedRow } from "./pipeline";

export type ReviewField = RuleField | "link";

export function editedFields(row: Pick<StagedRow, "edited_fields">): ReviewField[] {
  return row.edited_fields ? (JSON.parse(row.edited_fields) as ReviewField[]) : [];
}

export type LockedBy = "you" | "rule" | "card";

/** The account's cards and the people, for working out whose transaction the statement says it is. */
export type StatementFacts = { cards: CardRow[]; people: Person[] };

export function statementFacts(importId: number): StatementFacts {
  const { import: imp } = getImport(importId);
  return { cards: listCards(imp.account_id), people: listPeople() };
}

/**
 * Fields of a row Claude may not change: ones you edited, ones its rule sets, and whose it is
 * when the card or cardholder printed on the statement says so.
 */
export function lockedFields(row: StagedRow, facts: StatementFacts): Map<ReviewField, LockedBy> {
  const locked = new Map<ReviewField, LockedBy>();
  if (row.rule_id != null) {
    const rule = getSqlite().prepare(`SELECT * FROM rules WHERE id = ?`).get(row.rule_id) as Parameters<typeof ruleFields>[0] | undefined;
    if (rule) for (const f of ruleFields(rule)) locked.set(f, "rule");
  }
  if (statementPerson(row, facts.cards, facts.people) !== undefined) locked.set("person", "card");
  for (const f of editedFields(row)) locked.set(f, "you");
  return locked;
}

function stagedRow(importId: number, stagedId: number) {
  const { import: imp, rows } = getImport(importId);
  if (imp.status !== "staged") throw new Error(`Import ${importId} is ${imp.status}; only staged imports can be reviewed`);
  const row = rows.find((r) => r.id === stagedId);
  if (!row) throw new Error(`Row ${stagedId} isn't in import ${importId}`);
  return { imp, row, rows };
}

/** Checks that `targetId` can be the other side of a staged row; throws with the reason if not. */
export function checkLinkTarget(importId: number, row: StagedRow, targetId: number, accountId: number) {
  const sqlite = getSqlite();
  const t = sqlite.prepare(`SELECT id, account_id, amount_minor, currency, transfer_id FROM transactions WHERE id = ?`).get(targetId) as
    | { id: number; account_id: number; amount_minor: number; currency: string; transfer_id: string | null }
    | undefined;
  if (!t) throw new Error(`No transaction #${targetId} to link to`);
  if (t.account_id === accountId) throw new Error(`#${targetId} is in the same account; a transfer is between two accounts`);
  if (Math.sign(t.amount_minor) === Math.sign(row.amount_minor)) {
    throw new Error(`#${targetId} goes the same direction as this row; one side must be money out and the other money in`);
  }
  if (t.transfer_id) throw new Error(`#${targetId} is already linked to another transaction`);
  if (sqlite.prepare(`SELECT 1 FROM transaction_parts WHERE transaction_id = ?`).get(targetId)) {
    throw new Error(`#${targetId} is split; link it from the split instead, after committing`);
  }
  const rowCcy = (sqlite.prepare(`SELECT currency FROM accounts WHERE id = ?`).get(accountId) as { currency: string } | undefined)?.currency;
  if (rowCcy === t.currency && t.amount_minor !== -row.amount_minor) {
    throw new Error(
      `#${targetId} is a different amount in the same currency. If only part of it was moved, commit without the link, ` +
        `then split the bigger one and link the part that was moved`,
    );
  }
  const other = sqlite
    .prepare(`SELECT id FROM staged_transactions WHERE import_id = ? AND link_transaction_id = ? AND id != ? AND include = 1`)
    .get(importId, targetId, row.id) as { id: number } | undefined;
  if (other) throw new Error(`#${targetId} is already the other side of another row in this import`);
}

export type StagedPatch = {
  include?: boolean;
  categoryId?: number | null;
  merchant?: string | null;
  personId?: number | null;
  propertyId?: number | null;
  notes?: string | null;
  linkTransactionId?: number | null;
};

const COLUMN: Record<Exclude<keyof StagedPatch, "include">, { col: string; field: ReviewField }> = {
  categoryId: { col: "suggested_category_id", field: "category" },
  merchant: { col: "merchant", field: "merchant" },
  personId: { col: "person_id", field: "person" },
  propertyId: { col: "property_id", field: "property" },
  notes: { col: "notes", field: "notes" },
  linkTransactionId: { col: "link_transaction_id", field: "link" },
};

function clean(patch: StagedPatch): StagedPatch {
  const text = (v: string | null | undefined) => (v === undefined ? undefined : v?.replace(/\r\n?/g, "\n").trim() || null);
  return { ...patch, merchant: text(patch.merchant), notes: text(patch.notes) };
}

/** Your edits to a row in review. Fields you change are yours: rules and Claude leave them alone. */
export function updateStagedRow(importId: number, stagedId: number, rawPatch: StagedPatch) {
  const { imp, row } = stagedRow(importId, stagedId);
  const patch = clean(rawPatch);
  if (patch.linkTransactionId) checkLinkTarget(importId, row, patch.linkTransactionId, imp.account_id);
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  const edited = new Set(editedFields(row));
  for (const [key, { col, field }] of Object.entries(COLUMN) as [keyof typeof COLUMN, (typeof COLUMN)[keyof typeof COLUMN]][]) {
    const v = patch[key];
    if (v === undefined || v === row[col as keyof StagedRow]) continue;
    sets.push(`${col} = ?`);
    params.push(v);
    edited.add(field);
  }
  if (patch.include !== undefined && Number(patch.include) !== row.include) {
    sets.push(`include = ?`);
    params.push(patch.include ? 1 : 0);
  }
  if (!sets.length) return { changed: false };
  // Once you've answered it, it no longer needs your input.
  sets.push(`edited_fields = ?`, `needs_input = 0`);
  params.push(JSON.stringify([...edited]));
  getSqlite().prepare(`UPDATE staged_transactions SET ${sets.join(", ")} WHERE id = ?`).run(...params, stagedId);
  return { changed: true };
}

export type Suggestion = {
  stagedId: number;
  categoryId?: number | null;
  merchant?: string | null;
  personId?: number | null;
  propertyId?: number | null;
  notes?: string | null;
  linkTransactionId?: number | null;
  confidence: "high" | "medium" | "low";
  reason: string;
  needsInput?: boolean;
};

/**
 * Claude's suggestions for staged rows. Fields a rule sets or you edited are skipped and
 * reported back, so a suggestion never overrides a decision.
 */
export function suggestStagedRows(importId: number, suggestions: Suggestion[]) {
  const { import: imp, rows } = getImport(importId);
  if (imp.status !== "staged") throw new Error(`Import ${importId} is ${imp.status}, not staged`);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const categories = new Set(listCategories().map((c) => c.id));
  const facts = statementFacts(importId);
  const skipped: { staged_id: number; field: string; reason: string }[] = [];
  const sqlite = getSqlite();
  let updated = 0;
  sqlite.transaction(() => {
    for (const s of suggestions) {
      const row = byId.get(s.stagedId);
      if (!row) {
        skipped.push({ staged_id: s.stagedId, field: "row", reason: `not in import ${importId}` });
        continue;
      }
      const locked = lockedFields(row, facts);
      const sets = [`suggestion_reason = ?`, `suggestion_confidence = ?`, `needs_input = ?`];
      const params: (string | number | null)[] = [s.reason.trim(), s.confidence, s.needsInput ? 1 : 0];
      for (const [key, { col, field }] of Object.entries(COLUMN) as [keyof typeof COLUMN, (typeof COLUMN)[keyof typeof COLUMN]][]) {
        const v = clean(s)[key];
        if (v === undefined) continue;
        const by = locked.get(field);
        if (by) {
          if (v !== row[col as keyof StagedRow]) {
            const reason = by === "you" ? "you set it in review" : by === "rule" ? "a rule sets it" : "the card or cardholder on the statement says whose it is";
            skipped.push({ staged_id: row.id, field, reason });
          }
          continue;
        }
        if (key === "categoryId" && v != null && !categories.has(v as number)) {
          skipped.push({ staged_id: row.id, field, reason: `no category ${v}` });
          continue;
        }
        if (key === "linkTransactionId" && v != null) {
          try {
            checkLinkTarget(importId, row, v as number, imp.account_id);
          } catch (e) {
            skipped.push({ staged_id: row.id, field, reason: (e as Error).message });
            continue;
          }
        }
        sets.push(`${col} = ?`);
        params.push(v as string | number | null);
      }
      sqlite.prepare(`UPDATE staged_transactions SET ${sets.join(", ")} WHERE id = ?`).run(...params, row.id);
      updated++;
    }
  })();
  return { updated, skipped };
}

export type TransferCandidate = {
  staged_id: number;
  id: number;
  date: string;
  amount_minor: number;
  currency: string;
  account_name: string;
  description: string;
  category: string | null;
  /** Already marked as a transfer with no other side yet (e.g. a card payment from chequing). */
  one_sided: number;
};

/**
 * Saved, unlinked transactions in other accounts that could be the other side of each staged row:
 * opposite direction, within `days`, the same amount (or within 3% across currencies).
 */
export function transferCandidates(importId: number, days = 7): Map<number, TransferCandidate[]> {
  const { import: imp } = getImport(importId);
  const account = getAccount(imp.account_id);
  const rows = getSqlite()
    .prepare(
      `SELECT s.id AS staged_id, t.id, t.date, t.amount_minor, t.currency, a.name AS account_name,
              COALESCE(t.merchant, t.description_raw) AS description, c.name AS category,
              COALESCE(c.kind = 'transfer', 0) AS one_sided
       FROM staged_transactions s
       JOIN transactions t ON t.date BETWEEN date(s.date, :before) AND date(s.date, :after)
         AND t.account_id != :account AND t.transfer_id IS NULL AND (t.amount_minor > 0) != (s.amount_minor > 0)
         AND ((t.currency = :ccy AND t.amount_minor = -s.amount_minor)
           OR (t.currency != :ccy AND abs(try_to_ccy(-s.amount_minor, :ccy, t.currency, s.date) - t.amount_minor) <= 0.03 * abs(t.amount_minor)))
       JOIN accounts a ON a.id = t.account_id
       LEFT JOIN categories c ON c.id = t.category_id
       WHERE s.import_id = :import
       ORDER BY s.id, one_sided DESC, abs(julianday(t.date) - julianday(s.date))`,
    )
    .all({ before: `-${days} days`, after: `+${days} days`, account: account.id, ccy: account.currency, import: importId }) as TransferCandidate[];
  const map = new Map<number, TransferCandidate[]>();
  for (const r of rows) map.set(r.staged_id, [...(map.get(r.staged_id) ?? []), r]);
  return map;
}

/** Description words without numbers or punctuation: "UBER *EATS 4471" → "UBER EATS". */
export function descriptionKey(description: string) {
  return description.toUpperCase().replace(/[^A-Z ]+/g, " ").split(/\s+/).filter((w) => w.length > 1).join(" ");
}

type HistoryRow = { key: string; category: string | null; merchant: string | null; person: string | null; property: string | null; date: string };

/** How you've handled similar transactions before, most common first. */
function historyLookup() {
  const all = getSqlite()
    .prepare(
      `SELECT t.description_raw, c.full_name AS category, t.merchant, p.name AS person, pr.name AS property, t.date
       FROM transactions t
       LEFT JOIN (SELECT c.id, COALESCE(pc.name || ' › ', '') || c.name AS full_name FROM categories c LEFT JOIN categories pc ON pc.id = c.parent_id) c ON c.id = t.category_id
       LEFT JOIN people p ON p.id = t.person_id
       LEFT JOIN properties pr ON pr.id = t.property_id
       WHERE t.category_id IS NOT NULL OR t.merchant IS NOT NULL OR t.property_id IS NOT NULL`,
    )
    .all() as (Omit<HistoryRow, "key"> & { description_raw: string })[];
  const byKey = new Map<string, HistoryRow[]>();
  const byPrefix = new Map<string, HistoryRow[]>();
  for (const r of all) {
    const key = descriptionKey(r.description_raw);
    const row = { ...r, key };
    byKey.set(key, [...(byKey.get(key) ?? []), row]);
    const prefix = key.split(" ").slice(0, 2).join(" ");
    byPrefix.set(prefix, [...(byPrefix.get(prefix) ?? []), row]);
  }
  return (description: string) => {
    const key = descriptionKey(description);
    const exact = byKey.get(key);
    const matches = exact ?? byPrefix.get(key.split(" ").slice(0, 2).join(" ")) ?? [];
    const groups = new Map<string, { category: string | null; merchant: string | null; person: string | null; property: string | null; times: number; last: string }>();
    for (const m of matches) {
      const g = JSON.stringify([m.category, m.merchant, m.person, m.property]);
      const cur = groups.get(g) ?? { category: m.category, merchant: m.merchant, person: m.person, property: m.property, times: 0, last: m.date };
      cur.times++;
      if (m.date > cur.last) cur.last = m.date;
      groups.set(g, cur);
    }
    return {
      match: exact ? "same description" : matches.length ? "similar description" : "none",
      past: [...groups.values()].sort((a, b) => b.times - a.times).slice(0, 5),
    };
  };
}

/** Everything Claude needs to suggest values for each row it may still change. */
export function importContext(importId: number) {
  const { import: imp, rows } = getImport(importId);
  const account = getAccount(imp.account_id);
  const people = new Map(listPeople().map((p) => [p.id, p.name]));
  const categories = new Map(listCategories().map((c) => [c.id, c.full_name]));
  const candidates = transferCandidates(importId);
  const history = historyLookup();
  const facts = statementFacts(importId);
  return {
    import_id: importId,
    account: { id: account.id, name: account.name, type: account.type, currency: account.currency, owner: account.owner_person_id ? people.get(account.owner_person_id) : "joint" },
    rows: rows
      .filter((r) => r.include)
      .map((r) => {
        const locked = lockedFields(r, facts);
        return {
          staged_id: r.id,
          date: r.date,
          amount_minor: r.amount_minor,
          description: r.description,
          card: r.card_last4,
          cardholder: r.cardholder,
          current: {
            category: r.suggested_category_id ? categories.get(r.suggested_category_id) : null,
            merchant: r.merchant,
            person: r.person_id ? people.get(r.person_id) : "joint",
            property_id: r.property_id,
            notes: r.notes,
            link_transaction_id: r.link_transaction_id,
          },
          fixed: Object.fromEntries(locked),
          history: history(r.description),
          transfer_candidates: (candidates.get(r.id) ?? []).map((c) => ({
            id: c.id,
            date: c.date,
            amount_minor: c.amount_minor,
            currency: c.currency,
            account: c.account_name,
            description: c.description,
            category: c.category,
            one_sided: !!c.one_sided,
          })),
        };
      }),
  };
}
