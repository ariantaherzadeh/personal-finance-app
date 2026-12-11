import { getSqlite } from "@/db/client";
import { ACCOUNT_TYPES, LIABILITY_TYPES, METALS, METAL_UNITS, type AccountType, type Currency, type Metal, type MetalUnit } from "@/db/schema";
import { atomic, recordAudit, type Actor, type Guard, type UndoOp } from "@/lib/audit";
import { convertMinor } from "@/lib/fx";

export type AccountRow = {
  id: number;
  name: string;
  institution: string | null;
  type: AccountType;
  currency: Currency;
  country: "CA" | "US";
  mask: string | null;
  owner_person_id: number | null;
  property_id: number | null;
  archived: number;
  notes: string | null;
  price_symbol: Metal | null;
  price_unit: MetalUnit | null;
  purity: number | null;
  created_at: string;
};

export type AccountWithBalance = AccountRow & {
  owner_name: string | null;
  cards: CardRow[];
  balance_minor: number;
  /** The balance in the display currency; null when there's no exchange rate for the date. */
  balance_converted_minor: number | null;
  is_liability: boolean;
  last_transaction: string | null;
  transaction_count: number;
};

export function today(): string {
  return new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD in local time
}

export function daysAgo(n: number): string {
  return new Date(Date.now() - n * 864e5).toLocaleDateString("en-CA");
}

/**
 * Balance of an account at the end of `date`:
 * latest snapshot on or before `date`, plus every transaction after that snapshot up to `date`.
 * A market-priced asset (gold, ...) is instead worth quantity held x price (see lib/metals.ts).
 */
export const BALANCE_SQL = `
  CASE WHEN a.price_symbol IS NOT NULL THEN COALESCE(asset_value(a.id, :date), 0) ELSE
  COALESCE((SELECT s.balance_minor FROM balance_snapshots s
            WHERE s.account_id = a.id AND s.date <= :date ORDER BY s.date DESC LIMIT 1), 0)
  + COALESCE((SELECT sum(t.amount_minor) FROM transactions t
              WHERE t.account_id = a.id AND t.date <= :date
                AND t.date > COALESCE((SELECT s.date FROM balance_snapshots s
                                       WHERE s.account_id = a.id AND s.date <= :date
                                       ORDER BY s.date DESC LIMIT 1), '0000-00-00')), 0)
  END`;

export function listAccounts(opts: { date?: string; displayCurrency?: Currency; includeArchived?: boolean } = {}): AccountWithBalance[] {
  const date = opts.date ?? today();
  const ccy = opts.displayCurrency ?? "USD";
  const rows = getSqlite()
    .prepare(
      `SELECT a.*, (${BALANCE_SQL}) AS balance_minor,
              (SELECT name FROM people p WHERE p.id = a.owner_person_id) AS owner_name,
              (SELECT max(date) FROM transactions t WHERE t.account_id = a.id) AS last_transaction,
              (SELECT count(*) FROM transactions t WHERE t.account_id = a.id) AS transaction_count
       FROM accounts a
       ${opts.includeArchived ? "" : "WHERE a.archived = 0"}
       ORDER BY a.country, a.type, a.name`,
    )
    .all({ date }) as (AccountRow & {
      balance_minor: number;
      owner_name: string | null;
      last_transaction: string | null;
      transaction_count: number;
    })[];
  const cards = listCards();
  return rows.map((r) => ({
    ...r,
    cards: cards.filter((c) => c.account_id === r.id),
    is_liability: LIABILITY_TYPES.includes(r.type),
    balance_converted_minor: tryConvert(r.balance_minor, r.currency, ccy, date),
  }));
}

function tryConvert(amountMinor: number, from: Currency, to: Currency, date: string): number | null {
  try {
    return convertMinor(amountMinor, from, to, date);
  } catch {
    return null;
  }
}

export function checkPurity(purity: number | null | undefined) {
  if (purity != null && !(purity > 0 && purity <= 1)) throw new Error("Purity must be more than 0 and at most 1 (e.g. 0.75 for 18k)");
}

export function getAccount(id: number): AccountRow {
  const row = getSqlite().prepare(`SELECT * FROM accounts WHERE id = ?`).get(id) as AccountRow | undefined;
  if (!row) throw new Error(`No account with id ${id}`);
  return row;
}

export function createAccount(
  input: {
    name: string;
    institution?: string | null;
    type: AccountType;
    currency: Currency;
    country: "CA" | "US";
    mask?: string | null;
    /** Whose account; null = joint. */
    ownerPersonId?: number | null;
    propertyId?: number | null;
    notes?: string | null;
    /** Optional known balance (owner's sign convention, debt negative) on `startingDate`. */
    startingBalanceMinor?: number | null;
    startingDate?: string | null;
    /** Market-priced asset (gold, ...): valued as quantity held x price instead of by balances. */
    metal?: { symbol: Metal; unit: MetalUnit; purity?: number | null } | null;
    /**
     * For a market-priced asset: what's held when you add it, recorded on today's date. Tracking
     * starts today: its value before today isn't known, and later purchases and sales are dated
     * from today on. amountMinor: what it cost (for gain/loss), if known.
     */
    firstHolding?: { quantity: number; amountMinor: number | null; notes?: string | null } | null;
  },
  actor: Actor,
): AccountRow {
  if (!ACCOUNT_TYPES.includes(input.type)) throw new Error(`Unknown account type ${input.type}`);
  if (input.metal) {
    if (!METALS.includes(input.metal.symbol)) throw new Error(`Unknown metal ${input.metal.symbol}`);
    if (!METAL_UNITS.includes(input.metal.unit)) throw new Error(`Unknown unit ${input.metal.unit}`);
    if (LIABILITY_TYPES.includes(input.type)) throw new Error("A metal holding must be an asset account");
    checkPurity(input.metal.purity);
    if (input.startingBalanceMinor != null) throw new Error("A metal holding is valued from what you hold; record a purchase instead of a starting balance");
  } else if (input.firstHolding) {
    throw new Error("Purchases can only be recorded on a market-priced asset");
  }
  if (input.firstHolding && !(input.firstHolding.quantity > 0)) throw new Error("The first purchase needs a positive quantity");
  const sqlite = getSqlite();
  const id = atomic(() => {
    const res = sqlite
      .prepare(
        `INSERT INTO accounts (name, institution, type, currency, country, mask, owner_person_id, property_id, notes,
                               price_symbol, price_unit, purity, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.name.trim(),
        input.institution?.trim() || null,
        input.type,
        input.currency,
        input.country,
        input.mask?.trim() || null,
        input.ownerPersonId ?? null,
        input.propertyId ?? null,
        input.notes ?? null,
        input.metal?.symbol ?? null,
        input.metal?.unit ?? null,
        input.metal?.purity ?? null,
        new Date().toISOString(),
      );
    const accountId = Number(res.lastInsertRowid);
    if (input.firstHolding) {
      const h = input.firstHolding;
      sqlite
        .prepare(`INSERT INTO asset_holdings (account_id, date, quantity, amount_minor, notes) VALUES (?, ?, ?, ?, ?)`)
        .run(accountId, today(), h.quantity, h.amountMinor, h.notes?.trim() || null);
    }
    if (input.startingBalanceMinor != null) {
      sqlite
        .prepare(`INSERT INTO balance_snapshots (account_id, date, balance_minor, source) VALUES (?, ?, ?, 'opening')`)
        .run(accountId, input.startingDate || today(), input.startingBalanceMinor);
    }
    recordAudit({
      actor,
      action: "create_account",
      summary: `Created account "${input.name}" (${input.type}, ${input.currency})`,
      details: input,
      // Runs last to first: holdings and balances, then the account.
      undo: [
        { sql: `DELETE FROM accounts WHERE id = ?`, params: [accountId] },
        { sql: `DELETE FROM balance_snapshots WHERE account_id = ?`, params: [accountId] },
        { sql: `DELETE FROM asset_holdings WHERE account_id = ?`, params: [accountId] },
      ],
      // Only while nothing else uses the account.
      guards: [
        {
          label: `account "${input.name.trim()}" (it has been used or edited since)`,
          sql: `SELECT (SELECT json_array(name, institution, mask, owner_person_id, archived) FROM accounts WHERE id = ?) AS account,
                       (SELECT json_group_array(json_array(date, balance_minor)) FROM balance_snapshots WHERE account_id = ?) AS balances,
                       (SELECT count(*) FROM transactions WHERE account_id = ?) AS transactions,
                       (SELECT count(*) FROM cards WHERE account_id = ?) AS cards,
                       (SELECT count(*) FROM imports WHERE account_id = ?) AS imports,
                       (SELECT count(*) FROM rules WHERE account_id = ?) AS rules,
                       (SELECT json_group_array(json_array(date, quantity, amount_minor)) FROM asset_holdings WHERE account_id = ?) AS holdings`,
          params: Array(7).fill(accountId),
        },
      ],
    });
    return accountId;
  });
  return getAccount(id);
}

export type AccountPatch = {
  name?: string;
  institution?: string | null;
  mask?: string | null;
  ownerPersonId?: number | null;
};

const ACCOUNT_PATCH_COLUMNS: Record<keyof AccountPatch, keyof AccountRow> = {
  name: "name",
  institution: "institution",
  mask: "mask",
  ownerPersonId: "owner_person_id",
};

/** Edits an account's details, with an undoable audit entry. */
export function updateAccount(id: number, patch: AccountPatch, actor: Actor): AccountRow {
  const before = getAccount(id);
  const keys = (Object.keys(patch) as (keyof AccountPatch)[]).filter((k) => patch[k] !== undefined);
  if (!keys.length) return before;
  const cols = keys.map((k) => ACCOUNT_PATCH_COLUMNS[k]);
  const values = keys.map((k) => {
    const v = patch[k];
    return typeof v === "string" ? v.trim() || null : (v ?? null);
  });
  if (keys.includes("name") && !values[keys.indexOf("name")]) throw new Error("Name can't be empty");
  const set = cols.map((c) => `${c} = ?`).join(", ");
  atomic(() => {
    getSqlite().prepare(`UPDATE accounts SET ${set} WHERE id = ?`).run(...values, id);
    recordAudit({
      actor,
      action: "update_account",
      summary: `Updated ${cols.join(", ")} on account "${before.name}"`,
      details: { id, patch },
      undo: [{ sql: `UPDATE accounts SET ${set} WHERE id = ?`, params: [...cols.map((c) => before[c] as string | number | null), id] }],
      guards: [{ label: `account "${before.name}"`, sql: `SELECT ${cols.join(", ")} FROM accounts WHERE id = ?`, params: [id] }],
    });
  });
  return getAccount(id);
}

// ---------- Cards ----------

export type CardRow = { id: number; account_id: number; last4: string; person_id: number | null; person_name: string | null };

/** Physical cards on accounts, e.g. both cardholders' cards on one credit card statement. */
export function listCards(accountId?: number): CardRow[] {
  return getSqlite()
    .prepare(
      `SELECT c.id, c.account_id, c.last4, c.person_id, p.name AS person_name
       FROM cards c LEFT JOIN people p ON p.id = c.person_id
       WHERE (:accountId IS NULL OR c.account_id = :accountId) ORDER BY c.account_id, c.id`,
    )
    .all({ accountId: accountId ?? null }) as CardRow[];
}

export function normalizeLast4(value: string | null | undefined): string | null {
  const digits = (value ?? "").replace(/\D/g, "");
  return digits.length >= 2 ? digits.slice(-4) : null;
}

/** Adds a card (last 4 digits) to an account, or changes its cardholder if it's already there. */
export function addCard(accountId: number, last4: string, personId: number | null, actor: Actor): CardRow {
  const account = getAccount(accountId);
  const digits = normalizeLast4(last4);
  if (!digits) throw new Error("Give the card's last 4 digits");
  const sqlite = getSqlite();
  return atomic(() => {
    const prev = sqlite.prepare(`SELECT id, person_id FROM cards WHERE account_id = ? AND last4 = ?`).get(accountId, digits) as
      | { id: number; person_id: number | null }
      | undefined;
    if (prev) {
      sqlite.prepare(`UPDATE cards SET person_id = ? WHERE id = ?`).run(personId, prev.id);
    } else {
      sqlite.prepare(`INSERT INTO cards (account_id, last4, person_id) VALUES (?, ?, ?)`).run(accountId, digits, personId);
    }
    const card = listCards(accountId).find((c) => c.last4 === digits)!;
    recordAudit({
      actor,
      action: prev ? "update_card" : "add_card",
      summary: `${prev ? "Updated" : "Added"} card ···${digits} on "${account.name}" (${card.person_name ?? "no cardholder"})`,
      undo: prev
        ? [{ sql: `UPDATE cards SET person_id = ? WHERE id = ?`, params: [prev.person_id, prev.id] }]
        : [{ sql: `DELETE FROM cards WHERE id = ?`, params: [card.id] }],
      guards: [{ label: `card ···${digits}`, sql: `SELECT id, person_id FROM cards WHERE id = ?`, params: [card.id] }],
    });
    return card;
  });
}

export function removeCard(cardId: number, actor: Actor) {
  const sqlite = getSqlite();
  atomic(() => {
    const card = sqlite.prepare(`SELECT * FROM cards WHERE id = ?`).get(cardId) as
      | { id: number; account_id: number; last4: string; person_id: number | null; created_at: string }
      | undefined;
    if (!card) throw new Error(`No card ${cardId}`);
    sqlite.prepare(`DELETE FROM cards WHERE id = ?`).run(cardId);
    recordAudit({
      actor,
      action: "remove_card",
      summary: `Removed card ···${card.last4} from account #${card.account_id}`,
      undo: [
        {
          sql: `INSERT INTO cards (id, account_id, last4, person_id, created_at) VALUES (?, ?, ?, ?, ?)`,
          params: [card.id, card.account_id, card.last4, card.person_id, card.created_at],
        },
      ],
      // Not if the same card was added back since.
      guards: [
        {
          label: `card ···${card.last4}`,
          sql: `SELECT count(*) AS n FROM cards WHERE id = ? OR (account_id = ? AND last4 = ?)`,
          params: [card.id, card.account_id, card.last4],
        },
      ],
    });
  });
}

export function setAccountArchived(id: number, archived: boolean, actor: Actor) {
  const before = getAccount(id);
  atomic(() => {
    getSqlite().prepare(`UPDATE accounts SET archived = ? WHERE id = ?`).run(archived ? 1 : 0, id);
    recordAudit({
      actor,
      action: "archive_account",
      summary: `${archived ? "Archived" : "Unarchived"} account "${before.name}"`,
      undo: [{ sql: `UPDATE accounts SET archived = ? WHERE id = ?`, params: [before.archived, id] }],
      guards: [{ label: `account "${before.name}"`, sql: `SELECT archived FROM accounts WHERE id = ?`, params: [id] }],
    });
  });
}

/** Records a known balance, e.g. from a statement or a home valuation. Replaces one on the same date. */
export function setBalanceSnapshot(
  accountId: number,
  date: string,
  balanceMinor: number,
  source: "statement" | "manual" | "opening",
  actor: Actor,
  importId: number | null = null,
) {
  if (getAccount(accountId).price_symbol) {
    throw new Error("This asset is valued at the market price of what you hold: record a purchase or sale instead of a balance");
  }
  atomic(() => {
    const { undo, guards } = writeBalanceSnapshot(accountId, date, balanceMinor, source, importId);
    recordAudit({
      actor,
      action: "set_balance",
      summary: `Set balance of account #${accountId} on ${date} to ${(balanceMinor / 100).toFixed(2)}`,
      undo,
      guards,
    });
  });
}

/**
 * Writes a balance snapshot without an audit entry and returns what undoes it. For callers that
 * record one audit entry for a larger change (a statement import). Call inside atomic().
 */
export function writeBalanceSnapshot(
  accountId: number,
  date: string,
  balanceMinor: number,
  source: "statement" | "manual" | "opening",
  importId: number | null = null,
): { undo: UndoOp[]; guards: Guard[] } {
  const sqlite = getSqlite();
  const prev = sqlite
    .prepare(`SELECT balance_minor, source, import_id FROM balance_snapshots WHERE account_id = ? AND date = ?`)
    .get(accountId, date) as { balance_minor: number; source: string; import_id: number | null } | undefined;
  sqlite
    .prepare(
      `INSERT INTO balance_snapshots (account_id, date, balance_minor, source, import_id) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (account_id, date) DO UPDATE SET balance_minor = excluded.balance_minor, source = excluded.source, import_id = excluded.import_id`,
    )
    .run(accountId, date, balanceMinor, source, importId);
  return {
    undo: prev
      ? [
          {
            sql: `UPDATE balance_snapshots SET balance_minor = ?, source = ?, import_id = ? WHERE account_id = ? AND date = ?`,
            params: [prev.balance_minor, prev.source, prev.import_id, accountId, date],
          },
        ]
      : [{ sql: `DELETE FROM balance_snapshots WHERE account_id = ? AND date = ?`, params: [accountId, date] }],
    guards: [
      {
        label: `the balance on ${date}`,
        sql: `SELECT balance_minor, source, import_id FROM balance_snapshots WHERE account_id = ? AND date = ?`,
        params: [accountId, date],
      },
    ],
  };
}

export function listSnapshots(accountId: number) {
  return getSqlite()
    .prepare(`SELECT * FROM balance_snapshots WHERE account_id = ? ORDER BY date DESC`)
    .all(accountId) as { id: number; date: string; balance_minor: number; source: string; import_id: number | null }[];
}
