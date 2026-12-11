import type Database from "better-sqlite3";
import { getSqlite } from "@/db/client";
import type { Metal, MetalUnit } from "@/db/schema";
import { convertMinor } from "@/lib/fx";

/**
 * Market-priced assets (physical gold, silver, ...). An account with `price_symbol` set is
 * valued as quantity held x market price on the date, converted to the account's currency.
 * Prices are USD per troy ounce, downloaded daily from gold-api.com (free, no account) and
 * kept in market_prices; earlier dates can be filled in by hand.
 */

export const METAL_NAMES: Record<Metal, string> = { XAU: "Gold", XAG: "Silver", XPT: "Platinum", XPD: "Palladium" };
export const UNIT_NAMES: Record<MetalUnit, string> = { troy_oz: "troy oz", g: "g", kg: "kg" };

const GRAMS_PER_TROY_OZ = 31.1034768;
/** Troy ounces in one of each unit. */
export const TROY_OZ_PER_UNIT: Record<MetalUnit, number> = { troy_oz: 1, g: 1 / GRAMS_PER_TROY_OZ, kg: 1000 / GRAMS_PER_TROY_OZ };

export type HoldingRow = {
  id: number;
  account_id: number;
  date: string;
  quantity: number;
  amount_minor: number | null;
  notes: string | null;
};

export type Position = {
  /** Quantity held, in the account's unit. */
  quantity: number;
  /** What the quantity still held cost (average cost), in the account's currency; null if a purchase price is missing. */
  cost_minor: number | null;
};

/**
 * Quantity held and its cost from purchases and sales in date order (within a day, purchases
 * first). A sale removes cost at the average cost per unit (what's sold is assumed to be a share
 * of everything held).
 */
export function positionOf(holdings: Pick<HoldingRow, "date" | "quantity" | "amount_minor">[]): Position {
  let quantity = 0;
  let cost: number | null = 0;
  for (const h of [...holdings].sort(holdingOrder)) {
    if (h.quantity > 0) {
      quantity += h.quantity;
      cost = cost == null || h.amount_minor == null ? null : cost + h.amount_minor;
    } else if (h.quantity < 0) {
      const share = quantity > 0 ? Math.min(1, -h.quantity / quantity) : 1;
      if (cost != null) cost = Math.round(cost * (1 - share));
      quantity = Math.max(0, quantity + h.quantity);
    }
  }
  // Floating-point dust from many entries in grams.
  quantity = Math.round(quantity * 1e6) / 1e6;
  return { quantity, cost_minor: quantity === 0 ? 0 : cost };
}

/** Date order, and on the same day purchases before sales (a same-day sale can use that day's purchase). */
export function holdingOrder(a: Pick<HoldingRow, "date" | "quantity">, b: Pick<HoldingRow, "date" | "quantity">) {
  if (a.date !== b.date) return a.date < b.date ? -1 : 1;
  return Number(a.quantity < 0) - Number(b.quantity < 0);
}

export type MetalAccount = {
  id: number;
  currency: string;
  price_symbol: Metal;
  price_unit: MetalUnit;
  purity: number | null;
};

/** Latest USD price per troy ounce on or before `date`, or null if none is known yet. */
export function metalPrice(symbol: string, date: string, sqlite: Database.Database = getSqlite()) {
  return (
    (sqlite
      .prepare(`SELECT date, price_usd, source FROM market_prices WHERE symbol = ? AND date <= ? ORDER BY date DESC LIMIT 1`)
      .get(symbol, date) as { date: string; price_usd: number; source: string } | undefined) ?? null
  );
}

export type Valuation = Position & {
  value_minor: number;
  /** Price used: USD per troy ounce, and its date. Null before the first known price. */
  price_usd: number | null;
  price_date: string | null;
  /** value - cost; null when the cost isn't known or there is no price. */
  gain_minor: number | null;
  /**
   * True when the price is known but there is no USD exchange rate for the date (none downloaded
   * yet, or before the Bank of Canada series starts): the asset is then carried at cost.
   */
  rate_missing: boolean;
};

/**
 * Value of a metal account at the end of `date`, in the account's currency (nothing before the day
 * it was added, since nothing is held then). Before the first known price, or with no exchange rate to convert it, the asset is carried at what it cost (so
 * it doesn't drop out of net worth, and a missing rate never breaks the pages that list balances).
 */
export function valueMetalAccount(account: MetalAccount, date: string, sqlite: Database.Database = getSqlite()): Valuation {
  const holdings = sqlite
    .prepare(`SELECT date, quantity, amount_minor FROM asset_holdings WHERE account_id = ? AND date <= ?`)
    .all(account.id, date) as Pick<HoldingRow, "date" | "quantity" | "amount_minor">[];
  const pos = positionOf(holdings);
  const price = metalPrice(account.price_symbol, date, sqlite);
  const atCost = (rateMissing: boolean): Valuation => ({
    ...pos,
    value_minor: pos.quantity === 0 ? 0 : (pos.cost_minor ?? 0),
    price_usd: price?.price_usd ?? null,
    price_date: price?.date ?? null,
    gain_minor: pos.quantity === 0 ? 0 : null,
    rate_missing: rateMissing,
  });
  if (!price || pos.quantity === 0) return atCost(false);
  const troyOz = pos.quantity * TROY_OZ_PER_UNIT[account.price_unit] * (account.purity ?? 1);
  const usdMinor = Math.round(troyOz * price.price_usd * 100);
  let value: number;
  try {
    value = convertMinor(usdMinor, "USD", account.currency, date, sqlite);
  } catch {
    return atCost(true);
  }
  return {
    ...pos,
    value_minor: value,
    price_usd: price.price_usd,
    price_date: price.date,
    gain_minor: pos.cost_minor == null ? null : value - pos.cost_minor,
    rate_missing: false,
  };
}

/**
 * Registers SQL function `asset_value(account_id, date)` on a connection: the value of a
 * market-priced account in its own currency. Reads through `source` (a separate connection),
 * because the calling connection is busy running the outer query.
 */
export function registerAssetFunctions(sqlite: Database.Database, source: Database.Database) {
  sqlite.function("asset_value", { deterministic: false }, (accountId: unknown, date: unknown) => {
    const account = source
      .prepare(`SELECT id, currency, price_symbol, price_unit, purity FROM accounts WHERE id = ?`)
      .get(Number(accountId)) as MetalAccount | undefined;
    if (!account?.price_symbol) return null;
    return valueMetalAccount(account, String(date ?? "9999-12-31"), source).value_minor;
  });
}

// ---------- Prices ----------

const PRICE_REFRESH_MS = 6 * 60 * 60 * 1000;
let lastPriceCheck = 0;
let priceInFlight: Promise<void> | null = null;

/**
 * Downloads today's prices for the metals held, at most every 6 hours per process. Called with
 * the FX refresh. Never throws: if the download fails, the last known price stays in use.
 */
export function ensureMetalPrices(): Promise<void> {
  if (process.env.FINANCE_FX_OFFLINE === "1") return Promise.resolve();
  if (Date.now() - lastPriceCheck < PRICE_REFRESH_MS) return Promise.resolve();
  priceInFlight ??= updateMetalPrices()
    .then(() => {
      lastPriceCheck = Date.now();
    })
    .catch((err) => {
      lastPriceCheck = Date.now() - PRICE_REFRESH_MS + 10 * 60 * 1000; // retry in 10 minutes
      console.error(`Could not download metal prices: ${(err as Error).message}`);
    })
    .finally(() => {
      priceInFlight = null;
    });
  return priceInFlight;
}

/**
 * Fetches the current spot price of each metal held in an account and stores it as today's
 * price (local date), in whole US dollars per troy ounce. A price entered by hand for today is kept.
 */
export async function updateMetalPrices(): Promise<{ updated: { symbol: string; price_usd: number }[] }> {
  const sqlite = getSqlite();
  const symbols = (
    sqlite.prepare(`SELECT DISTINCT price_symbol AS s FROM accounts WHERE price_symbol IS NOT NULL`).all() as { s: string }[]
  ).map((r) => r.s);
  const date = new Date().toLocaleDateString("en-CA");
  const updated: { symbol: string; price_usd: number }[] = [];
  for (const symbol of symbols) {
    const res = await fetch(`https://api.gold-api.com/price/${symbol}`);
    if (!res.ok) throw new Error(`gold-api.com returned ${res.status} for ${symbol}`);
    const body = (await res.json()) as { price?: number; currency?: string };
    if (body.currency !== "USD" || !Number.isFinite(body.price) || body.price! <= 0) {
      throw new Error(`gold-api.com sent an unexpected price for ${symbol}`);
    }
    const price = Math.round(body.price!);
    sqlite
      .prepare(
        `INSERT INTO market_prices (symbol, date, price_usd, source) VALUES (?, ?, ?, 'gold-api')
         ON CONFLICT (symbol, date) DO UPDATE SET price_usd = excluded.price_usd WHERE market_prices.source = 'gold-api'`,
      )
      .run(symbol, date, price);
    updated.push({ symbol, price_usd: price });
  }
  return { updated };
}

/** Common purities for the forms; "" = pure (bullion bars and coins). */
export const PURITY_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "Pure (bullion, .999)" },
  { value: "0.9167", label: "22k (.917)" },
  { value: "0.875", label: "21k (.875)" },
  { value: "0.75", label: "18k (.750)" },
  { value: "0.585", label: "14k (.585)" },
  { value: "0.417", label: "10k (.417)" },
  { value: "0.925", label: "Sterling silver (.925)" },
];

export function purityLabel(purity: number | null): string {
  if (purity == null) return "pure";
  return PURITY_OPTIONS.find((o) => o.value && Math.abs(Number(o.value) - purity) < 1e-4)?.label ?? `${purity} pure`;
}

/** "10 troy oz of gold (18k (.750))" */
export function describeHolding(quantity: number, symbol: Metal, unit: MetalUnit, purity: number | null): string {
  const q = Number(quantity.toFixed(4));
  return `${q} ${UNIT_NAMES[unit]} of ${METAL_NAMES[symbol].toLowerCase()}${purity == null ? "" : `, ${purityLabel(purity)}`}`;
}
