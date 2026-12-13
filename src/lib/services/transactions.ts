import crypto from "node:crypto";
import { getSqlite } from "@/db/client";
import { atomic, recordAudit, type Actor } from "@/lib/audit";
import { fingerprint } from "@/lib/money";
import { normalizeLast4 } from "./accounts";
import { isSplit } from "./splits";
import { createRule, loadRules, ruleMatches, rulePatch, type RuleInput } from "./rules";

export type TransactionRow = {
  id: number;
  account_id: number;
  account_name: string;
  date: string;
  amount_minor: number;
  currency: "CAD" | "USD";
  /** The statement text, as imported. Never changed after import. */
  description_raw: string;
  /** Display name shown instead of description_raw, when set. */
  merchant: string | null;
  category_id: number | null;
  category_name: string | null;
  category_kind: "income" | "expense" | "transfer" | null;
  property_id: number | null;
  property_name: string | null;
  card_last4: string | null;
  person_id: number | null;
  person_name: string | null;
  transfer_id: string | null;
  notes: string | null;
  /** How many parts it is split into (0 = not split). A split transaction counts as its parts in reports. */
  part_count: number;
  group_ids: string | null;
  group_names: string | null;
  import_id: number | null;
  updated_at: string;
};

/** Rules and bulk categorizing set a transaction's own category, which a split transaction doesn't use. */
const NOT_SPLIT = "NOT EXISTS (SELECT 1 FROM transaction_parts p WHERE p.transaction_id = transactions.id)";

export type TransactionFilter = {
  id?: number;
  accountId?: number;
  categoryId?: number | "none";
  groupId?: number;
  propertyId?: number;
  /** A person id, or "joint" for transactions that belong to no one in particular. */
  personId?: number | "joint";
  currency?: "CAD" | "USD";
  search?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
};

/**
 * WHERE clause for a filter. On transactions (`t`), category, property and person match a split
 * transaction by any of its parts; with `lines`, `t` is transaction_lines and they match each line.
 */
function buildWhere(f: TransactionFilter, lines = false) {
  const where: string[] = [];
  const params: Record<string, unknown> = {};
  const add = (clause: string, values: Record<string, unknown> = {}) => {
    where.push(clause);
    Object.assign(params, values);
  };
  if (f.id) add("t.id = :id", { id: f.id });
  if (f.accountId) add("t.account_id = :accountId", { accountId: f.accountId });
  // Category, property and person filters match a split transaction by any of its parts.
  const line = (cond: string, values: Record<string, unknown> = {}) =>
    lines ? add(cond.replace(/\bl\./g, "t."), values) : add(`t.id IN (SELECT l.id FROM transaction_lines l WHERE ${cond})`, values);
  if (f.categoryId === "none") line("l.category_id IS NULL AND l.transfer_id IS NULL");
  else if (f.categoryId)
    line("(l.category_id = :categoryId OR l.category_id IN (SELECT id FROM categories WHERE parent_id = :categoryId))", {
      categoryId: f.categoryId,
    });
  if (f.groupId) add("t.id IN (SELECT transaction_id FROM transaction_groups WHERE group_id = :groupId)", { groupId: f.groupId });
  if (f.propertyId) line("l.property_id = :propertyId", { propertyId: f.propertyId });
  if (f.personId === "joint") line("l.person_id IS NULL");
  else if (f.personId) line("l.person_id = :personId", { personId: f.personId });
  if (f.currency) add("t.currency = :currency", { currency: f.currency });
  if (f.search)
    add("(t.description_raw LIKE :search OR t.merchant LIKE :search OR t.notes LIKE :search)", { search: `%${f.search}%` });
  if (f.from) add("t.date >= :from", { from: f.from });
  if (f.to) add("t.date <= :to", { to: f.to });
  return { sql: where.length ? `WHERE ${where.join(" AND ")}` : "", params };
}

export function listTransactions(f: TransactionFilter = {}): { rows: TransactionRow[]; total: number } {
  const sqlite = getSqlite();
  const { sql, params } = buildWhere(f);
  const total = (
    sqlite.prepare(`SELECT count(*) AS n FROM transactions t JOIN accounts a ON a.id = t.account_id ${sql}`).get(params) as {
      n: number;
    }
  ).n;
  const rows = sqlite
    .prepare(
      `SELECT t.*, a.name AS account_name, c.name AS category_name, c.kind AS category_kind,
              (SELECT name FROM people p WHERE p.id = t.person_id) AS person_name,
              (SELECT name FROM properties pr WHERE pr.id = t.property_id) AS property_name,
              (SELECT count(*) FROM transaction_parts p WHERE p.transaction_id = t.id) AS part_count,
              (SELECT group_concat(g.id) FROM transaction_groups tg JOIN groups g ON g.id = tg.group_id WHERE tg.transaction_id = t.id) AS group_ids,
              (SELECT group_concat(g.name, ', ') FROM transaction_groups tg JOIN groups g ON g.id = tg.group_id WHERE tg.transaction_id = t.id) AS group_names
       FROM transactions t
       JOIN accounts a ON a.id = t.account_id
       LEFT JOIN categories c ON c.id = t.category_id
       ${sql}
       ORDER BY t.date DESC, t.id DESC
       LIMIT :limit OFFSET :offset`,
    )
    .all({ ...params, limit: f.limit ?? 200, offset: f.offset ?? 0 }) as TransactionRow[];
  return { rows, total };
}

/**
 * The amounts that count as money in or out among the transactions a filter matches: each whole
 * transaction, or each part of a split one, leaving out transfers. For totals over a filtered list.
 */
export function filteredFlowAmounts(f: TransactionFilter) {
  const { sql, params } = buildWhere({ ...f, limit: undefined, offset: undefined }, true);
  return getSqlite()
    .prepare(
      `SELECT t.amount_minor, t.currency, t.date
       FROM transaction_lines t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.category_id
       ${sql ? `${sql} AND` : "WHERE"} t.transfer_id IS NULL AND (c.kind IS NULL OR c.kind != 'transfer')`,
    )
    .all(params) as { amount_minor: number; currency: "CAD" | "USD"; date: string }[];
}

export type TransactionPatch = {
  categoryId?: number | null;
  /**
   * Display name, shown instead of the statement text. The statement text itself
   * (description_raw) is never changed. null or "" shows the statement text again.
   */
  merchant?: string | null;
  /** Free-form notes, any length. "" clears. */
  notes?: string | null;
  /** Rental property; null clears. Note which unit it was for in the notes. */
  propertyId?: number | null;
  /** null = joint */
  personId?: number | null;
};

const PATCH_COLUMNS: Record<keyof TransactionPatch, string> = {
  categoryId: "category_id",
  merchant: "merchant",
  notes: "notes",
  propertyId: "property_id",
  personId: "person_id",
};

/** One transaction, with the same fields as listTransactions, or undefined. */
export function getTransaction(id: number): TransactionRow | undefined {
  return listTransactions({ id, limit: 1 }).rows[0];
}

/** Updates fields on many transactions at once, logged with what each field was before. */
export function updateTransactions(ids: number[], rawPatch: TransactionPatch, actor: Actor, label?: string) {
  const blankToNull = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() ? v.trim() : null);
  const patch: TransactionPatch = { ...rawPatch };
  if ("merchant" in patch) patch.merchant = blankToNull(patch.merchant);
  if ("notes" in patch) patch.notes = blankToNull(patch.notes?.replace(/\r\n?/g, "\n"));
  const keys = (Object.keys(patch) as (keyof TransactionPatch)[]).filter((k) => patch[k] !== undefined);
  if (!ids.length || !keys.length) return { updated: 0 };
  const cols = keys.map((k) => PATCH_COLUMNS[k]);
  const sqlite = getSqlite();
  const before: Record<number, Record<string, string | number | null>> = {};
  return atomic(() => {
    const read = sqlite.prepare(`SELECT ${cols.join(", ")} FROM transactions WHERE id = ?`);
    const write = sqlite.prepare(
      `UPDATE transactions SET ${cols.map((c) => `${c} = ?`).join(", ")}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`,
    );
    for (const id of ids) {
      const row = read.get(id) as Record<string, string | number | null> | undefined;
      if (!row) continue;
      before[id] = row;
      write.run(...keys.map((k) => patch[k] ?? null), id);
    }
    const updated = Object.keys(before).length;
    recordAudit({
      actor,
      action: "update_transactions",
      summary: label ?? `Updated ${cols.join(", ")} on ${updated} transaction(s)`,
      details: { patch, before },
    });
    return { updated };
  });
}

/**
 * Finds transactions whose description matches a pattern, and (unless dryRun) sets their
 * category. Optionally saves the pattern as a rule so future imports get it too.
 */
export function bulkCategorize(
  opts: {
    pattern: string;
    matchType?: "contains" | "equals" | "regex";
    categoryId: number;
    accountId?: number;
    onlyUncategorized?: boolean;
    dryRun?: boolean;
    createRule?: boolean;
    setMerchant?: string | null;
  },
  actor: Actor,
) {
  const sqlite = getSqlite();
  const matchType = opts.matchType ?? "contains";
  const candidates = sqlite
    .prepare(
      `SELECT id, date, amount_minor, currency, description_raw, category_id FROM transactions
       WHERE (:accountId IS NULL OR account_id = :accountId) ${opts.onlyUncategorized ? "AND category_id IS NULL" : ""}
         AND ${NOT_SPLIT}`,
    )
    .all({ accountId: opts.accountId ?? null }) as {
    id: number;
    date: string;
    amount_minor: number;
    currency: string;
    description_raw: string;
    category_id: number | null;
  }[];
  const matches = candidates.filter((t) => ruleMatches({ match_type: matchType, pattern: opts.pattern }, t.description_raw, t.amount_minor));
  const category = sqlite.prepare(`SELECT name FROM categories WHERE id = ?`).get(opts.categoryId) as { name: string } | undefined;
  if (!category) throw new Error(`No category ${opts.categoryId}`);
  if (opts.dryRun) {
    return { dryRun: true, matched: matches.length, category: category.name, sample: matches.slice(0, 25) };
  }
  const patch: TransactionPatch = { categoryId: opts.categoryId };
  if (opts.setMerchant) patch.merchant = opts.setMerchant;
  return atomic(() => {
    const res = updateTransactions(
      matches.map((m) => m.id),
      patch,
      actor,
      `Categorized ${matches.length} transaction(s) matching "${opts.pattern}" as ${category.name}`,
    );
    const ruleId = opts.createRule
      ? createRule(
          { pattern: opts.pattern, matchType, accountId: opts.accountId, categoryId: opts.categoryId, setMerchant: opts.setMerchant },
          actor,
        )
      : null;
    return { dryRun: false, matched: matches.length, updated: res.updated, category: category.name, ruleId };
  });
}

/**
 * Applies a rule to transactions already in the ledger: everything it sets, on every match (or
 * only uncategorized matches). dryRun only counts them.
 */
export function applyRule(ruleId: number, opts: { onlyUncategorized?: boolean; dryRun?: boolean }, actor: Actor) {
  const rule = loadRules().find((r) => r.id === ruleId);
  if (!rule) throw new Error(`No rule ${ruleId}`);
  const rows = getSqlite()
    .prepare(
      `SELECT id, account_id, date, amount_minor, description_raw FROM transactions
       WHERE (? IS NULL OR account_id = ?) ${opts.onlyUncategorized ? "AND category_id IS NULL" : ""} AND ${NOT_SPLIT}`,
    )
    .all(rule.account_id, rule.account_id) as { id: number; account_id: number; date: string; amount_minor: number; description_raw: string }[];
  const matches = rows.filter((t) => ruleMatches(rule, t.description_raw, t.amount_minor));
  if (opts.dryRun || !matches.length) return { matched: matches.length, updated: 0, sample: matches.slice(0, 25) };
  const res = updateTransactions(
    matches.map((m) => m.id),
    rulePatch(rule),
    actor,
    `Applied rule "${rule.pattern}" to ${matches.length} transaction(s)`,
  );
  return { matched: matches.length, updated: res.updated, sample: [] };
}

/**
 * Saves a rule and applies it to existing matches: all of them, only uncategorized ones, or none
 * (future imports only). Both are saved together.
 */
export function createAndApplyRule(input: RuleInput, existing: "all" | "uncategorized" | "none", actor: Actor) {
  return atomic(() => {
    const ruleId = createRule(input, actor);
    const res = applyRule(ruleId, { onlyUncategorized: existing === "uncategorized", dryRun: existing === "none" }, actor);
    return { ruleId, matched: res.matched, applied: existing === "none" ? 0 : res.updated };
  });
}

/**
 * Marks two transactions (one out, one in) as a transfer between your own accounts. In the same
 * currency they must be the same amount: when they aren't (a payment that is partly interest, a fee
 * taken off), split the bigger one and link the part that was moved.
 */
export function linkTransfer(outId: number, inId: number, actor: Actor) {
  const sqlite = getSqlite();
  const get = sqlite.prepare(`SELECT id, account_id, amount_minor, currency, transfer_id FROM transactions WHERE id = ?`);
  const out = get.get(outId) as { id: number; account_id: number; amount_minor: number; currency: string; transfer_id: string | null } | undefined;
  const inn = get.get(inId) as typeof out;
  if (!out || !inn) throw new Error("Both transactions must exist");
  if (out.id === inn.id) throw new Error("Pick two different transactions");
  if (out.account_id === inn.account_id) throw new Error("A transfer is between two different accounts");
  if (!(out.amount_minor < 0 && inn.amount_minor > 0)) {
    throw new Error(`#${outId} must be money out (negative) and #${inId} money in (positive)`);
  }
  for (const t of [out, inn]) {
    if (isSplit(t.id)) throw new Error(`#${t.id} is split. Link one of its parts instead (edit the split).`);
  }
  if (out.currency === inn.currency && out.amount_minor !== -inn.amount_minor) {
    throw new Error(
      `#${outId} and #${inId} are different amounts in the same currency. If part of it was moved and the rest was ` +
        `interest or a fee, split #${-out.amount_minor > inn.amount_minor ? outId : inId} and link the part that was moved.`,
    );
  }
  // Re-linking would leave the old partner marked as a transfer with no other side.
  for (const t of [out, inn]) {
    if (t.transfer_id) {
      const partner = sqlite.prepare(`SELECT id FROM transactions WHERE transfer_id = ? AND id != ?`).get(t.transfer_id, t.id) as
        | { id: number }
        | undefined;
      throw new Error(`#${t.id} is already linked${partner ? ` to #${partner.id}` : ""}. Unlink it first.`);
    }
  }
  const tid = crypto.randomUUID();
  return atomic(() => {
    sqlite.prepare(`UPDATE transactions SET transfer_id = ? WHERE id IN (?, ?)`).run(tid, outId, inId);
    recordAudit({
      actor,
      action: "link_transfer",
      summary: `Linked transactions #${outId} and #${inId} as a transfer`,
      details: { transfer_id: tid, ids: [outId, inId] },
    });
    return tid;
  });
}

export function unlinkTransfer(transactionId: number, actor: Actor) {
  const sqlite = getSqlite();
  const row = sqlite.prepare(`SELECT transfer_id FROM transactions WHERE id = ?`).get(transactionId) as
    | { transfer_id: string | null }
    | undefined;
  if (!row?.transfer_id) return;
  const ids = sqlite.prepare(`SELECT id FROM transactions WHERE transfer_id = ?`).all(row.transfer_id) as { id: number }[];
  const parts = sqlite.prepare(`SELECT id, transaction_id FROM transaction_parts WHERE transfer_id = ?`).all(row.transfer_id) as {
    id: number;
    transaction_id: number;
  }[];
  atomic(() => {
    sqlite.prepare(`UPDATE transactions SET transfer_id = NULL WHERE transfer_id = ?`).run(row.transfer_id);
    // The other side may be a part of a split transaction: it stays a part, no longer a transfer.
    sqlite.prepare(`UPDATE transaction_parts SET transfer_id = NULL WHERE transfer_id = ?`).run(row.transfer_id);
    recordAudit({
      actor,
      action: "unlink_transfer",
      summary: `Unlinked transfer on #${transactionId}`,
      details: { transfer_id: row.transfer_id, ids: ids.map((r) => r.id), parts },
    });
  });
}

/**
 * Suggests transfer pairs: an outflow in one account and an inflow of the same size in another
 * account within `days` days. Cross-currency moves (CAD→USD) are matched approximately (±3%).
 */
export function findTransferCandidates(days = 4, limit = 100) {
  return getSqlite()
    .prepare(
      `SELECT o.id AS out_id, o.date AS out_date, o.amount_minor AS out_amount, o.currency AS out_currency, oa.name AS out_account, o.description_raw AS out_description,
              i.id AS in_id, i.date AS in_date, i.amount_minor AS in_amount, i.currency AS in_currency, ia.name AS in_account, i.description_raw AS in_description
       FROM transactions o
       -- A plain date range (not julianday) so the date index narrows the pairs to compare.
       JOIN transactions i ON i.date BETWEEN date(o.date, :before) AND date(o.date, :after)
         AND i.account_id != o.account_id AND i.amount_minor > 0 AND i.transfer_id IS NULL
         AND (
           (i.currency = o.currency AND i.amount_minor = -o.amount_minor)
           OR (i.currency != o.currency AND abs(try_to_ccy(-o.amount_minor, o.currency, i.currency, o.date) - i.amount_minor) <= 0.03 * i.amount_minor)
         )
       JOIN accounts oa ON oa.id = o.account_id
       JOIN accounts ia ON ia.id = i.account_id
       WHERE o.amount_minor < 0 AND o.transfer_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM transaction_parts p WHERE p.transaction_id IN (o.id, i.id))
       ORDER BY o.date DESC LIMIT :limit`,
    )
    .all({ before: `-${Math.trunc(days)} days`, after: `+${Math.trunc(days)} days`, limit });
}

export function addToGroup(groupId: number, transactionIds: number[], actor: Actor) {
  const sqlite = getSqlite();
  const group = sqlite.prepare(`SELECT name FROM groups WHERE id = ?`).get(groupId) as { name: string } | undefined;
  if (!group) throw new Error(`No group ${groupId}`);
  return atomic(() => {
    const ins = sqlite.prepare(`INSERT OR IGNORE INTO transaction_groups (transaction_id, group_id) VALUES (?, ?)`);
    const added = transactionIds.filter((id) => ins.run(id, groupId).changes > 0);
    recordAudit({
      actor,
      action: "add_to_group",
      summary: `Added ${added.length} transaction(s) to "${group.name}"`,
      details: { group_id: groupId, ids: added },
    });
    return { added: added.length };
  });
}

export function removeFromGroup(groupId: number, transactionIds: number[], actor: Actor) {
  const sqlite = getSqlite();
  const group = sqlite.prepare(`SELECT name FROM groups WHERE id = ?`).get(groupId) as { name: string } | undefined;
  if (!group) throw new Error(`No group ${groupId}`);
  return atomic(() => {
    const del = sqlite.prepare(`DELETE FROM transaction_groups WHERE transaction_id = ? AND group_id = ?`);
    const removed = transactionIds.filter((id) => del.run(id, groupId).changes > 0);
    recordAudit({
      actor,
      action: "remove_from_group",
      summary: `Removed ${removed.length} transaction(s) from "${group.name}"`,
      details: { group_id: groupId, ids: removed },
    });
    return { removed: removed.length };
  });
}

/** Adds a single transaction by hand (cash spending, a transaction missing from a statement). */
export function createManualTransaction(
  input: {
    accountId: number;
    date: string;
    amountMinor: number;
    description: string;
    categoryId?: number | null;
    notes?: string | null;
    /** Defaults to the card's holder, else the account's owner (joint if the account is joint). */
    personId?: number | null;
    /** Last 4 digits of the card used, for accounts with several cards. */
    cardLast4?: string | null;
  },
  actor: Actor,
) {
  const sqlite = getSqlite();
  const acc = sqlite.prepare(`SELECT currency, owner_person_id FROM accounts WHERE id = ?`).get(input.accountId) as
    | { currency: string; owner_person_id: number | null }
    | undefined;
  if (!acc) throw new Error(`No account ${input.accountId}`);
  const desc = input.description.replace(/\s+/g, " ").trim();
  const last4 = normalizeLast4(input.cardLast4);
  const cardHolder = last4
    ? (sqlite.prepare(`SELECT person_id FROM cards WHERE account_id = ? AND last4 = ?`).get(input.accountId, last4) as
        | { person_id: number | null }
        | undefined)
    : undefined;
  return atomic(() => {
    const id = Number(
      sqlite
        .prepare(
          `INSERT INTO transactions (account_id, date, amount_minor, currency, description_raw, category_id, notes, person_id, card_last4, fingerprint)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.accountId,
          input.date,
          input.amountMinor,
          acc.currency,
          desc,
          input.categoryId ?? null,
          input.notes ?? null,
          input.personId === undefined ? (cardHolder?.person_id ?? acc.owner_person_id) : input.personId,
          last4,
          fingerprint(input.accountId, input.date, input.amountMinor, desc),
        ).lastInsertRowid,
    );
    recordAudit({
      actor,
      action: "create_transaction",
      summary: `Added transaction "${desc}" ${(input.amountMinor / 100).toFixed(2)} on ${input.date}`,
      details: { id, ...input },
  });
  return id;
  });
}
