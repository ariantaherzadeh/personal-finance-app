import { getSqlite } from "@/db/client";
import type { Currency } from "@/db/schema";
import { atomic, recordAudit, type Actor } from "@/lib/audit";
import { convertMinor } from "@/lib/fx";
import { today } from "./accounts";
import { flowKindSql } from "./flows";

/**
 * Subscriptions and other recurring charges (streaming, software, phone, gym, insurance...).
 *
 * The charges stay ordinary transactions: they're categorized, budgeted and reported like any other.
 * This only groups them. Charges belong together when their statement text (description_raw, which
 * never changes, so renaming a charge doesn't split it off) shares a key (subscriptionKey), and the app looks for keys that charge on a regular schedule at a similar amount.
 * Those are suggestions until the user decides: a subscription they have (active), one they stopped
 * (cancelled, kept so its history stays visible) or not a subscription (ignored, never suggested again).
 */

export type Cadence = "weekly" | "biweekly" | "monthly" | "quarterly" | "yearly";
export type SubscriptionStatus = "active" | "cancelled" | "ignored";

export const CADENCES: Cadence[] = ["weekly", "biweekly", "monthly", "quarterly", "yearly"];

/** Typical days between charges, the range that still counts, and charges per month. */
const CADENCE: Record<Cadence, { days: number; min: number; max: number; perMonth: number; minCharges: number }> = {
  weekly: { days: 7, min: 6, max: 8, perMonth: 52 / 12, minCharges: 4 },
  biweekly: { days: 14, min: 12, max: 16, perMonth: 26 / 12, minCharges: 3 },
  monthly: { days: 30, min: 26, max: 35, perMonth: 1, minCharges: 3 },
  quarterly: { days: 91, min: 84, max: 98, perMonth: 1 / 3, minCharges: 3 },
  yearly: { days: 365, min: 350, max: 380, perMonth: 1 / 12, minCharges: 2 },
};

/**
 * The part of a description that stays the same from charge to charge: upper case, punctuation
 * dropped, words containing digits (order numbers, phone numbers, store numbers) dropped, first
 * three words kept. "NETFLIX.COM 866-579-7172" and "Netflix.com" both give "NETFLIX COM".
 */
export function subscriptionKey(description: string): string {
  return description
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .split(" ")
    .filter((w) => w && !/\d/.test(w))
    .slice(0, 3)
    .join(" ");
}

export type Charge = {
  id: number;
  date: string;
  amount_minor: number;
  currency: Currency;
  /** What the app shows: your description, or the statement text. */
  description: string;
  description_raw: string;
  account_name: string;
  category_name: string | null;
};

export type SubscriptionView = {
  /** NULL for a suggestion nobody has decided about yet. */
  id: number | null;
  key: string;
  name: string;
  status: SubscriptionStatus | "suggested";
  cadence: Cadence | null;
  notes: string | null;
  /** The latest charge, as a positive amount in its own currency. */
  amount_minor: number;
  currency: Currency;
  last_date: string;
  /** When the next charge is due if it keeps going; NULL without a cadence. */
  next_date: string | null;
  /** No charge for well over one cadence: it may have stopped. */
  overdue: boolean;
  /** Cancelled, but charged again after you marked it cancelled. */
  charged_after_cancel: boolean;
  /** What it costs per month, in the report currency; NULL without a cadence or a rate. */
  monthly_minor: number | null;
  account_name: string;
  category_name: string | null;
  /** Every charge, newest first. */
  charges: Charge[];
};

type Row = {
  key: string;
  name: string | null;
  status: SubscriptionStatus;
  cadence: Cadence | null;
  notes: string | null;
  id: number;
  updated_at: string;
};

const KIND = flowKindSql();

/** Every charge (money out that isn't a transfer), grouped by key. */
function chargesByKey(): Map<string, Charge[]> {
  const rows = getSqlite()
    .prepare(
      `SELECT t.id, t.date, -t.amount_minor AS amount_minor, t.currency,
              COALESCE(t.merchant, t.description_raw) AS description, t.description_raw, a.name AS account_name, c.name AS category_name
       FROM transactions t
       JOIN accounts a ON a.id = t.account_id
       LEFT JOIN categories c ON c.id = t.category_id
       WHERE t.amount_minor < 0 AND ${KIND} != 'transfer'
       ORDER BY t.date DESC, t.id DESC`,
    )
    .all() as Charge[];
  const by = new Map<string, Charge[]>();
  for (const r of rows) {
    const k = subscriptionKey(r.description_raw);
    if (!k) continue;
    if (!by.has(k)) by.set(k, []);
    by.get(k)!.push(r);
  }
  return by;
}

const dayNumber = (d: string) => Math.round(Date.parse(`${d}T00:00:00Z`) / 864e5);
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/**
 * The schedule a set of charges (newest first) follows, or null when it isn't regular: enough
 * charges, most gaps between them in one cadence's range, and most amounts within 25% of the usual one.
 */
export function detectCadence(charges: { date: string; amount_minor: number }[]): Cadence | null {
  const days = [...new Set(charges.map((c) => dayNumber(c.date)))].sort((a, b) => a - b);
  if (days.length < 2) return null;
  const gaps = days.slice(1).map((d, i) => d - days[i]);
  const typical = median(gaps);
  const cadence = CADENCES.find((c) => typical >= CADENCE[c].min && typical <= CADENCE[c].max);
  if (!cadence || days.length < CADENCE[cadence].minCharges) return null;
  const { min, max } = CADENCE[cadence];
  if (gaps.filter((g) => g >= min && g <= max).length < gaps.length * 0.75) return null;
  const amounts = charges.map((c) => c.amount_minor);
  const usual = median(amounts);
  if (amounts.filter((a) => Math.abs(a - usual) <= usual * 0.25).length < amounts.length * 0.75) return null;
  return cadence;
}

function addCadence(date: string, cadence: Cadence): string {
  const d = new Date(`${date}T00:00:00Z`);
  if (cadence === "monthly" || cadence === "quarterly" || cadence === "yearly") {
    const months = cadence === "monthly" ? 1 : cadence === "quarterly" ? 3 : 12;
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + months);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
  } else {
    d.setUTCDate(d.getUTCDate() + CADENCE[cadence].days);
  }
  return d.toISOString().slice(0, 10);
}

function view(key: string, charges: Charge[], row: Row | null, cadence: Cadence | null, currency: Currency, on: string): SubscriptionView {
  const latest = charges[0];
  const next = cadence ? addCadence(latest.date, cadence) : null;
  let monthly: number | null = null;
  if (cadence) {
    try {
      monthly = Math.round(convertMinor(latest.amount_minor, latest.currency, currency, on) * CADENCE[cadence].perMonth);
    } catch {
      monthly = null; // no exchange rate yet
    }
  }
  return {
    id: row?.id ?? null,
    key,
    name: row?.name ?? latest.description,
    status: row?.status ?? "suggested",
    cadence,
    notes: row?.notes ?? null,
    amount_minor: latest.amount_minor,
    currency: latest.currency,
    last_date: latest.date,
    next_date: next,
    charged_after_cancel: row?.status === "cancelled" && latest.date > row.updated_at.slice(0, 10),
    overdue: !!cadence && dayNumber(on) - dayNumber(latest.date) > CADENCE[cadence].days + Math.max(7, CADENCE[cadence].days / 2),
    monthly_minor: monthly,
    account_name: latest.account_name,
    category_name: latest.category_name,
    charges,
  };
}

/**
 * Subscriptions the user has (active), ones they stopped (cancelled), ones they dismissed (ignored),
 * and suggestions: regular charges nobody has decided about yet that are still going.
 * Costs are in `currency`, converted at today's rate.
 */
export function listSubscriptions(opts: { currency: Currency }) {
  const on = today();
  const rows = getSqlite().prepare(`SELECT id, key, name, status, cadence, notes, updated_at FROM subscriptions`).all() as Row[];
  const decided = new Map(rows.map((r) => [r.key, r]));
  const out: SubscriptionView[] = [];
  for (const [key, charges] of chargesByKey()) {
    const row = decided.get(key) ?? null;
    const cadence = row?.cadence ?? detectCadence(charges);
    if (!row) {
      if (!cadence) continue;
      const v = view(key, charges, null, cadence, opts.currency, on);
      if (!v.overdue) out.push(v); // a regular charge that stopped long ago isn't worth suggesting
      continue;
    }
    out.push(view(key, charges, row, cadence, opts.currency, on));
    decided.delete(key);
  }
  const byNext = (a: SubscriptionView, b: SubscriptionView) => (a.next_date ?? "9999").localeCompare(b.next_date ?? "9999");
  const of = (s: SubscriptionView["status"]) => out.filter((v) => v.status === s);
  const active = of("active").sort(byNext);
  const monthly = active.reduce((sum, v) => sum + (v.monthly_minor ?? 0), 0);
  return {
    active,
    suggested: of("suggested").sort((a, b) => (b.monthly_minor ?? 0) - (a.monthly_minor ?? 0)),
    cancelled: of("cancelled").sort((a, b) => b.last_date.localeCompare(a.last_date)),
    ignored: of("ignored").sort((a, b) => a.name.localeCompare(b.name)),
    /** Of active subscriptions, in `currency`. Ones without a cadence or a rate aren't counted. */
    monthly_total_minor: monthly,
    yearly_total_minor: monthly * 12,
    /** Active ones left out of the totals (no cadence yet, or no exchange rate). */
    uncounted: active.filter((v) => v.monthly_minor == null).length,
    currency: opts.currency,
  };
}

/** The key for a transaction's statement text, to track it as a subscription from the transaction. */
export function keyForTransaction(transactionId: number): string {
  const t = getSqlite().prepare(`SELECT description_raw AS d FROM transactions WHERE id = ?`).get(transactionId) as
    | { d: string }
    | undefined;
  if (!t) throw new Error(`No transaction #${transactionId}`);
  const key = subscriptionKey(t.d);
  if (!key) throw new Error(`Transaction #${transactionId}'s statement text has no words to recognize it by`);
  return key;
}

/**
 * Records a decision about a recurring charge: it's a subscription you have (active), you stopped it
 * (cancelled), or it isn't one (ignored). "clear" forgets the decision, so it can be suggested again.
 * Optionally sets the name shown and the cadence (for one the app can't work out, e.g. a yearly
 * charge seen once). Logged and undoable.
 */
export function setSubscription(
  input: { key: string; status: SubscriptionStatus | "clear"; name?: string | null; cadence?: Cadence | null; notes?: string | null },
  actor: Actor,
) {
  const key = subscriptionKey(input.key);
  if (!key) throw new Error("Give the charge's description (or its key) to recognize it by");
  if (input.cadence != null && !CADENCES.includes(input.cadence)) throw new Error(`Cadence must be one of ${CADENCES.join(", ")}`);
  return atomic(() => {
    const sqlite = getSqlite();
    const prev = sqlite.prepare(`SELECT * FROM subscriptions WHERE key = ?`).get(key) as
      | { id: number; key: string; name: string | null; status: string; cadence: string | null; notes: string | null; created_at: string; updated_at: string }
      | undefined;
    if (input.status === "clear") {
      if (!prev) return { key, status: "clear" as const };
      sqlite.prepare(`DELETE FROM subscriptions WHERE key = ?`).run(key);
    } else {
      const name = input.name !== undefined ? input.name?.trim() || null : (prev?.name ?? null);
      const cadence = input.cadence !== undefined ? input.cadence : ((prev?.cadence as Cadence | null) ?? null);
      const notes = input.notes !== undefined ? input.notes?.trim() || null : (prev?.notes ?? null);
      sqlite
        .prepare(
          `INSERT INTO subscriptions (key, name, status, cadence, notes) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (key) DO UPDATE SET name = excluded.name, status = excluded.status, cadence = excluded.cadence,
             notes = excluded.notes, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
        )
        .run(key, name, input.status, cadence, notes);
    }
    const label = input.name?.trim() || prev?.name || key;
    const verb = { active: "Tracking as a subscription", cancelled: "Marked cancelled", ignored: "Not a subscription", clear: "Forgot the decision about" }[
      input.status
    ];
    recordAudit({
      actor,
      action: "set_subscription",
      summary: `${verb}: ${label}`,
      details: { ...input, key },
      // Undo runs these last to first: remove what's there now, then put back what was.
      undo: [
        ...(prev
          ? [
              {
                sql: `INSERT INTO subscriptions (id, key, name, status, cadence, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                params: [prev.id, prev.key, prev.name, prev.status, prev.cadence, prev.notes, prev.created_at, prev.updated_at],
              },
            ]
          : []),
        { sql: `DELETE FROM subscriptions WHERE key = ?`, params: [key] },
      ],
      guards: [
        {
          label: `the subscription "${label}"`,
          sql: `SELECT name, status, cadence, notes FROM subscriptions WHERE key = ?`,
          params: [key],
        },
      ],
    });
    return { key, status: input.status };
  });
}
