import type { Currency } from "@/db/schema";

/** 12.34 → 1234. Rounds half away from zero to avoid float drift (e.g. 1.005). */
export function toMinor(amount: number): number {
  return Math.sign(amount) * Math.round(Math.abs(amount) * 100 + Number.EPSILON);
}

export function fromMinor(minor: number): number {
  return minor / 100;
}

export function formatMoney(minor: number, currency: Currency | string, opts: { sign?: boolean } = {}): string {
  const s = new Intl.NumberFormat("en-CA", {
    style: "currency",
    currency,
    currencyDisplay: "narrowSymbol",
    signDisplay: opts.sign ? "exceptZero" : "auto",
  }).format(minor / 100);
  return currency === "USD" ? `US${s}` : s;
}

/**
 * Parses money tokens as they appear on bank statements, into cents.
 * Handles "1,234.56", "$1,234.56", "(12.00)", "-12.00", "12.00-", "12.00 CR", "1 234,56".
 * Returns null if the text is not a money value.
 */
export function parseMoneyToken(raw: string): number | null {
  let s = raw.trim();
  if (!s) return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  if (/\s*(CR|DR)$/i.test(s)) {
    negative = /DR$/i.test(s);
    s = s.replace(/\s*(CR|DR)$/i, "");
  }
  if (s.endsWith("-")) {
    negative = true;
    s = s.slice(0, -1);
  }
  if (s.startsWith("-")) {
    negative = !negative;
    s = s.slice(1);
  }
  s = s.replace(/^[A-Z]{0,3}\$|^\$|\s*\$$/g, "").trim();
  let normalized: string;
  if (/^\d{1,3}([   ]\d{3})*,\d{2}$/.test(s) || /^\d+,\d{2}$/.test(s)) {
    normalized = s.replace(/[   ]/g, "").replace(",", ".");
  } else if (/^\d{1,3}(,\d{3})*(\.\d{1,2})?$/.test(s) || /^\d+(\.\d{1,2})?$/.test(s)) {
    normalized = s.replace(/,/g, "");
  } else {
    return null;
  }
  const value = toMinor(Number(normalized));
  return negative ? -value : value;
}

/** All absolute money values (in cents) found in the cells of one spreadsheet/CSV row. */
export function moneyValuesInFields(fields: string[]): Set<number> {
  const out = new Set<number>();
  for (const f of fields) {
    const v = parseMoneyToken(f);
    if (v !== null) out.add(Math.abs(v));
  }
  return out;
}

export function normalizeDescription(s: string): string {
  return s.toUpperCase().replace(/\s+/g, " ").trim();
}

export function fingerprint(accountId: number, date: string, amountMinor: number, description: string): string {
  return `${accountId}|${date}|${amountMinor}|${normalizeDescription(description)}`;
}
