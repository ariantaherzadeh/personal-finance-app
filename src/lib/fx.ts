import type Database from "better-sqlite3";
import { getSqlite } from "@/db/client";

/**
 * FX conversion. Rates come from the Bank of Canada (USD→CAD, daily, business days) and are
 * downloaded automatically (see ensureFxRates). Conversion uses the rate for the date, or the
 * closest earlier business day. There is no made-up fallback rate: with no real rate, it throws.
 */

type RateTable = { dates: string[]; rates: number[] };
let cache: RateTable | null = null;
let cacheAt = 0;

function loadRates(sqlite: Database.Database): RateTable {
  // Short TTL so the web app and the MCP server (separate processes) see each other's updates.
  if (cache && Date.now() - cacheAt < 60_000) return cache;
  const rows = sqlite
    .prepare(`SELECT date, rate FROM fx_rates WHERE base='USD' AND quote='CAD' ORDER BY date`)
    .all() as { date: string; rate: number }[];
  cache = { dates: rows.map((r) => r.date), rates: rows.map((r) => r.rate) };
  cacheAt = Date.now();
  return cache;
}

export function invalidateFxCache() {
  cache = null;
}

export function usdCadRate(date: string, sqlite: Database.Database = getSqlite()): number {
  const { dates, rates } = loadRates(sqlite);
  if (dates.length === 0) {
    throw new Error("No USD/CAD exchange rates downloaded yet. Check the internet connection, then use Settings → Fetch now.");
  }
  // binary search: last index with dates[i] <= date
  let lo = 0;
  let hi = dates.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (dates[mid] <= date) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (ans === -1) throw new Error(`No USD/CAD exchange rate on or before ${date}: Bank of Canada rates start ${dates[0]}.`);
  return rates[ans];
}

/** Converts integer minor units between CAD and USD at the rate for `date`. */
export function convertMinor(
  amountMinor: number,
  from: string,
  to: string,
  date: string,
  sqlite?: Database.Database,
): number {
  if (from === to) return amountMinor;
  const r = usdCadRate(date, sqlite);
  if (from === "USD" && to === "CAD") return Math.round(amountMinor * r);
  if (from === "CAD" && to === "USD") return Math.round(amountMinor / r);
  throw new Error(`Unsupported currency pair ${from}->${to}`);
}

/**
 * Registers SQL function `to_ccy(amount_minor, currency, target, date)` on a connection,
 * so reports and agent queries can convert inline:
 *   SELECT sum(to_ccy(amount_minor, currency, 'CAD', date)) FROM transactions ...
 * and `try_to_ccy(...)`, the same but NULL when there is no rate for the date (for matching,
 * where a pair that can't be compared is simply not a match).
 */
export function registerSqlFunctions(sqlite: Database.Database, rateSource: Database.Database) {
  sqlite.function("to_ccy", { deterministic: false }, (amount: unknown, from: unknown, to: unknown, date: unknown) => {
    if (amount === null || amount === undefined) return null;
    return convertMinor(Number(amount), String(from), String(to), String(date ?? "9999-12-31"), rateSource);
  });
  sqlite.function("try_to_ccy", { deterministic: false }, (amount: unknown, from: unknown, to: unknown, date: unknown) => {
    if (amount === null || amount === undefined) return null;
    try {
      return convertMinor(Number(amount), String(from), String(to), String(date ?? "9999-12-31"), rateSource);
    } catch {
      return null;
    }
  });
}

/** First day of the Bank of Canada FXUSDCAD series. */
const FX_SERIES_START = "2017-01-03";

const FX_REFRESH_MS = 6 * 60 * 60 * 1000;
let lastFxCheck = 0;
let fxInFlight: Promise<void> | null = null;

/**
 * Downloads any new Bank of Canada rates, at most every 6 hours per process. Called when the
 * web server and the MCP server start, and before each MCP tool call. Never throws: if the
 * download fails, existing rates stay in use and a conversion with no rate raises its own error.
 */
export function ensureFxRates(): Promise<void> {
  if (process.env.FINANCE_FX_OFFLINE === "1") return Promise.resolve();
  if (Date.now() - lastFxCheck < FX_REFRESH_MS) return Promise.resolve();
  fxInFlight ??= updateFxRates()
    .then(() => {
      lastFxCheck = Date.now();
    })
    .catch((err) => {
      lastFxCheck = Date.now() - FX_REFRESH_MS + 10 * 60 * 1000; // retry in 10 minutes
      console.error(`Could not download exchange rates: ${(err as Error).message}`);
    })
    .finally(() => {
      fxInFlight = null;
    });
  return fxInFlight;
}

/** Pulls USD/CAD daily rates from the Bank of Canada Valet API (public data, no account). */
export async function updateFxRates(): Promise<{ added: number; latest: string | null }> {
  const sqlite = getSqlite();
  const last = sqlite
    .prepare(`SELECT max(date) AS d FROM fx_rates WHERE base='USD' AND quote='CAD'`)
    .get() as { d: string | null };
  const start = last.d ?? FX_SERIES_START;
  const url = `https://www.bankofcanada.ca/valet/observations/FXUSDCAD/json?start_date=${start}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Bank of Canada API returned ${res.status}`);
  const body = (await res.json()) as { observations: { d: string; FXUSDCAD?: { v: string } }[] };
  const insert = sqlite.prepare(
    // A day's rate, once stored, is history (src/db/protect.ts): only new days are added.
    `INSERT INTO fx_rates (date, base, quote, rate, source) VALUES (?, 'USD', 'CAD', ?, 'bank_of_canada') ON CONFLICT DO NOTHING`,
  );
  let added = 0;
  sqlite.transaction(() => {
    for (const o of body.observations) {
      const v = Number(o.FXUSDCAD?.v);
      if (!Number.isFinite(v) || v <= 0) continue;
      added += insert.run(o.d, v).changes;
    }
  })();
  invalidateFxCache();
  const latest = sqlite
    .prepare(`SELECT max(date) AS d FROM fx_rates WHERE base='USD' AND quote='CAD'`)
    .get() as { d: string | null };
  return { added, latest: latest.d };
}
