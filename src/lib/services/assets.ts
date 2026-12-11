import { getSqlite } from "@/db/client";
import { METALS, type Metal } from "@/db/schema";
import { atomic, recordAudit, type Actor } from "@/lib/audit";
import { METAL_NAMES, UNIT_NAMES, valueMetalAccount, type HoldingRow, type MetalAccount, type Valuation } from "@/lib/metals";
import { checkPurity, getAccount, today, type AccountRow } from "./accounts";

/** A market-priced account, or an error saying it isn't one. */
function metalAccount(accountId: number): AccountRow & MetalAccount {
  const account = getAccount(accountId);
  if (!account.price_symbol || !account.price_unit) throw new Error(`Account "${account.name}" isn't a market-priced asset`);
  return account as AccountRow & MetalAccount;
}

/** The day tracking started: the day the holding was added (local date). Nothing is recorded before it. */
export function trackingStart(account: Pick<AccountRow, "created_at">): string {
  return new Date(account.created_at).toLocaleDateString("en-CA");
}

export function listHoldings(accountId: number): HoldingRow[] {
  return getSqlite()
    .prepare(
      // Same day: purchases before sales, as positionOf counts them.
      `SELECT id, account_id, date, quantity, amount_minor, notes FROM asset_holdings WHERE account_id = ? ORDER BY date, quantity < 0, id`,
    )
    .all(accountId) as HoldingRow[];
}

export type AssetSummary = Valuation & {
  account_id: number;
  metal: string;
  unit: string;
  purity: number | null;
  currency: string;
  date: string;
  holdings: HoldingRow[];
};

/** What a metal holding is worth on `date` (default today), what it cost, and every purchase and sale. */
export function assetSummary(accountId: number, date = today()): AssetSummary {
  const account = metalAccount(accountId);
  return {
    account_id: account.id,
    metal: METAL_NAMES[account.price_symbol],
    unit: UNIT_NAMES[account.price_unit],
    purity: account.purity,
    currency: account.currency,
    date,
    ...valueMetalAccount(account, date),
    holdings: listHoldings(accountId),
  };
}

/**
 * Records a purchase (quantity > 0) or sale (quantity < 0) of a metal held in `accountId`, in the
 * account's unit. amountMinor: what was paid or received, positive, in the account's currency.
 * Refuses a sale of more than is held at that point (or one that later sales would overdraw).
 */
export function recordHolding(
  accountId: number,
  input: { date: string; quantity: number; amountMinor: number | null; notes?: string | null },
  actor: Actor,
): HoldingRow {
  const account = metalAccount(accountId);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new Error("Date must be YYYY-MM-DD");
  const start = trackingStart(account);
  if (input.date < start) throw new Error(`Tracking of "${account.name}" started on ${start}: record purchases and sales from that day on`);
  if (!Number.isFinite(input.quantity) || input.quantity === 0) throw new Error("Quantity must be a non-zero number");
  if (input.amountMinor != null && input.amountMinor < 0) throw new Error("Enter the amount paid or received as a positive number");
  const sqlite = getSqlite();
  const id = atomic(() => {
    const res = sqlite
      .prepare(`INSERT INTO asset_holdings (account_id, date, quantity, amount_minor, notes) VALUES (?, ?, ?, ?, ?)`)
      .run(accountId, input.date, input.quantity, input.amountMinor, input.notes?.trim() || null);
    const holdingId = Number(res.lastInsertRowid);
    checkNeverOversold(accountId);
    const unit = UNIT_NAMES[account.price_unit];
    const kind = input.quantity > 0 ? "Bought" : "Sold";
    recordAudit({
      actor,
      action: "record_holding",
      summary: `${kind} ${Math.abs(input.quantity)} ${unit} of ${METAL_NAMES[account.price_symbol].toLowerCase()} in "${account.name}" on ${input.date}`,
      details: { accountId, ...input },
      undo: [{ sql: `DELETE FROM asset_holdings WHERE id = ?`, params: [holdingId] }],
      guards: [
        {
          label: `that ${kind.toLowerCase() === "bought" ? "purchase" : "sale"}`,
          sql: `SELECT date, quantity, amount_minor, notes FROM asset_holdings WHERE id = ?`,
          params: [holdingId],
        },
      ],
    });
    return holdingId;
  });
  return sqlite.prepare(`SELECT id, account_id, date, quantity, amount_minor, notes FROM asset_holdings WHERE id = ?`).get(id) as HoldingRow;
}

/** Throws if, at any date, more has been sold than was held. Call inside atomic() after a change. */
function checkNeverOversold(accountId: number) {
  let held = 0;
  for (const h of listHoldings(accountId)) {
    held += h.quantity;
    if (held < -1e-9) throw new Error(`That sells more than was held on ${h.date}`);
  }
}

/** Removes a purchase or sale entered by mistake. */
export function deleteHolding(holdingId: number, actor: Actor) {
  const sqlite = getSqlite();
  const h = sqlite.prepare(`SELECT * FROM asset_holdings WHERE id = ?`).get(holdingId) as
    | (HoldingRow & { created_at: string })
    | undefined;
  if (!h) throw new Error(`No purchase or sale with id ${holdingId}`);
  const account = metalAccount(h.account_id);
  atomic(() => {
    sqlite.prepare(`DELETE FROM asset_holdings WHERE id = ?`).run(holdingId);
    checkNeverOversold(h.account_id);
    recordAudit({
      actor,
      action: "delete_holding",
      summary: `Removed the ${h.quantity > 0 ? "purchase" : "sale"} of ${Math.abs(h.quantity)} ${UNIT_NAMES[account.price_unit]} on ${h.date} from "${account.name}"`,
      details: h,
      undo: [
        {
          sql: `INSERT INTO asset_holdings (id, account_id, date, quantity, amount_minor, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          params: [h.id, h.account_id, h.date, h.quantity, h.amount_minor, h.notes, h.created_at],
        },
      ],
      guards: [{ label: `purchase/sale #${h.id}`, sql: `SELECT count(*) FROM asset_holdings WHERE id = ?`, params: [h.id] }],
    });
  });
}

/** Changes the purity of a metal holding (e.g. 0.75 for 18k); null = pure. */
export function setPurity(accountId: number, purity: number | null, actor: Actor) {
  const account = metalAccount(accountId);
  checkPurity(purity);
  atomic(() => {
    getSqlite().prepare(`UPDATE accounts SET purity = ? WHERE id = ?`).run(purity, accountId);
    recordAudit({
      actor,
      action: "set_purity",
      summary: `Set purity of "${account.name}" to ${purity ?? "pure"}`,
      undo: [{ sql: `UPDATE accounts SET purity = ? WHERE id = ?`, params: [account.purity, accountId] }],
      guards: [{ label: `purity of "${account.name}"`, sql: `SELECT purity FROM accounts WHERE id = ?`, params: [accountId] }],
    });
  });
}

/**
 * Sets a market price on a date (USD per troy ounce, rounded to whole dollars), as if downloaded
 * by hand. Prices normally come only from the daily download; this is for the demo data and tests.
 * Replaces any price on that date; later downloads keep it.
 */
export function setMetalPrice(symbol: Metal, date: string, priceUsd: number, actor: Actor) {
  if (!METALS.includes(symbol)) throw new Error(`Unknown metal ${symbol}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Date must be YYYY-MM-DD");
  if (!(priceUsd > 0)) throw new Error("Price must be positive");
  const sqlite = getSqlite();
  const prev = sqlite.prepare(`SELECT price_usd, source FROM market_prices WHERE symbol = ? AND date = ?`).get(symbol, date) as
    | { price_usd: number; source: string }
    | undefined;
  atomic(() => {
    sqlite
      .prepare(
        `INSERT INTO market_prices (symbol, date, price_usd, source) VALUES (?, ?, ?, 'manual')
         ON CONFLICT (symbol, date) DO UPDATE SET price_usd = excluded.price_usd, source = 'manual'`,
      )
      .run(symbol, date, Math.round(priceUsd));
    recordAudit({
      actor,
      action: "set_metal_price",
      summary: `Set ${METAL_NAMES[symbol].toLowerCase()} price on ${date} to US$${Math.round(priceUsd)}/oz`,
      undo: prev
        ? [{ sql: `UPDATE market_prices SET price_usd = ?, source = ? WHERE symbol = ? AND date = ?`, params: [prev.price_usd, prev.source, symbol, date] }]
        : [{ sql: `DELETE FROM market_prices WHERE symbol = ? AND date = ?`, params: [symbol, date] }],
      guards: [
        { label: `the price on ${date}`, sql: `SELECT price_usd, source FROM market_prices WHERE symbol = ? AND date = ?`, params: [symbol, date] },
      ],
    });
  });
}

export function priceHistory(symbol: Metal, limit = 30) {
  return getSqlite()
    .prepare(`SELECT date, price_usd, source FROM market_prices WHERE symbol = ? ORDER BY date DESC LIMIT ?`)
    .all(symbol, limit) as { date: string; price_usd: number; source: string }[];
}

