import { getSqlite } from "@/db/client";
import { LIABILITY_TYPES, type Currency } from "@/db/schema";
import { convertMinor } from "@/lib/fx";
import { BALANCE_SQL, listAccounts, today } from "./accounts";
import { flowKindSql } from "./flows";

const KIND = flowKindSql();

/** Whose transactions a report covers: a person id, "joint" (no person), or everyone (undefined). */
export type PersonFilter = number | "joint" | undefined;

function personSql(person: PersonFilter, alias = "t") {
  if (person === undefined) return "1=1";
  if (person === "joint") return `${alias}.person_id IS NULL`;
  return `${alias}.person_id = ${Math.trunc(Number(person))}`;
}

export function netWorth(opts: { currency: Currency; date?: string }) {
  // Archived accounts count too: archiving hides a closed account, it doesn't erase its balance.
  // They are listed only if they still have one (usually a mistake worth seeing).
  const accounts = listAccounts({ date: opts.date, displayCurrency: opts.currency, includeArchived: true }).filter(
    (a) => !a.archived || a.balance_minor !== 0,
  );
  let assets = 0;
  let liabilities = 0;
  for (const a of accounts) {
    // Without a rate the total can't be known: fail the way a conversion does, not with a wrong sum.
    const v = a.balance_converted_minor ?? convertMinor(a.balance_minor, a.currency, opts.currency, opts.date ?? today());
    if (a.is_liability) liabilities += v;
    else assets += v;
  }
  return { assets_minor: assets, liabilities_minor: liabilities, net_worth_minor: assets + liabilities, accounts };
}

/**
 * Net worth at the end of each of the last `months` months (balances converted at each month-end rate).
 * Includes archived accounts: a car sold last month still counted in net worth before that.
 */
export function netWorthHistory(opts: { currency: Currency; months?: number }) {
  const sqlite = getSqlite();
  const months = opts.months ?? 12;
  const accounts = sqlite
    .prepare(`SELECT a.id, a.currency, a.type FROM accounts a`)
    .all() as { id: number; currency: Currency; type: string }[];
  const bal = sqlite.prepare(`SELECT (${BALANCE_SQL}) AS b FROM accounts a WHERE a.id = :id`);
  const out: { month: string; net_worth_minor: number; assets_minor: number; liabilities_minor: number }[] = [];
  const now = new Date();
  for (let i = months - 1; i >= 0; i--) {
    const end = new Date(now.getFullYear(), now.getMonth() - i + 1, 0);
    const date = i === 0 ? today() : end.toLocaleDateString("en-CA");
    let assets = 0;
    let liabilities = 0;
    for (const a of accounts) {
      const b = convertMinor((bal.get({ id: a.id, date }) as { b: number }).b, a.currency, opts.currency, date);
      if (LIABILITY_TYPES.includes(a.type as never)) liabilities += b;
      else assets += b;
    }
    out.push({ month: date.slice(0, 7), net_worth_minor: assets + liabilities, assets_minor: assets, liabilities_minor: liabilities });
  }
  return out;
}

/** Income and spending per month, excluding transfers between your own accounts. */
export function cashflowByMonth(opts: { currency: Currency; months?: number; person?: PersonFilter }) {
  const months = opts.months ?? 12;
  const start = new Date();
  start.setMonth(start.getMonth() - (months - 1), 1);
  return getSqlite()
    .prepare(
      `SELECT substr(t.date, 1, 7) AS month,
              COALESCE(sum(CASE WHEN ${KIND} = 'income' THEN to_ccy(t.amount_minor, t.currency, :ccy, t.date) END), 0) AS income_minor,
              COALESCE(sum(CASE WHEN ${KIND} = 'expense' THEN to_ccy(t.amount_minor, t.currency, :ccy, t.date) END), 0) AS expense_minor
       FROM transaction_lines t
       JOIN accounts a ON a.id = t.account_id
       LEFT JOIN categories c ON c.id = t.category_id
       WHERE ${KIND} != 'transfer'
         AND t.date >= :start AND ${personSql(opts.person)}
       GROUP BY month ORDER BY month`,
    )
    .all({ ccy: opts.currency, start: start.toLocaleDateString("en-CA").slice(0, 8) + "01" }) as {
    month: string;
    income_minor: number;
    expense_minor: number;
  }[];
}

/**
 * Spending per top-level category in a date range (positive numbers = money spent).
 * Refunds categorized as an expense category reduce that category's spending.
 */
export function spendingByCategory(opts: { currency: Currency; from: string; to: string; person?: PersonFilter }) {
  return getSqlite()
    .prepare(
      `SELECT COALESCE(p.id, c.id) AS category_id, COALESCE(p.name, c.name, 'Uncategorized') AS category,
              -sum(to_ccy(t.amount_minor, t.currency, :ccy, t.date)) AS spent_minor, count(DISTINCT t.id) AS tx_count
       FROM transaction_lines t
       JOIN accounts a ON a.id = t.account_id
       LEFT JOIN categories c ON c.id = t.category_id
       LEFT JOIN categories p ON p.id = c.parent_id
       WHERE ${KIND} = 'expense' AND t.date BETWEEN :from AND :to AND ${personSql(opts.person)}
       GROUP BY 1, 2 ORDER BY spent_minor DESC`,
    )
    .all({ ccy: opts.currency, from: opts.from, to: opts.to }) as {
    category_id: number | null;
    category: string;
    spent_minor: number;
    tx_count: number;
  }[];
}

/**
 * Budget vs actual for one month (YYYY-MM), every budget shown in `currency`. Budgets on a parent
 * category include its children. A budget set in the other currency is converted at the rate at the
 * end of the month (today, for the current month); spending at each transaction's date.
 */
export function budgetStatus(opts: { month: string; currency: Currency }) {
  const from = `${opts.month}-01`;
  const to = `${opts.month}-31`;
  const rows = getSqlite()
    .prepare(
      `SELECT b.category_id, c.name AS category, b.amount_minor AS set_minor, b.currency AS set_currency,
              COALESCE((SELECT -sum(to_ccy(t.amount_minor, t.currency, :ccy, t.date))
                        FROM transaction_lines t LEFT JOIN categories c ON c.id = t.category_id
                        WHERE ${KIND} = 'expense' AND t.date BETWEEN :from AND :to
                          AND (t.category_id = b.category_id OR t.category_id IN (SELECT id FROM categories WHERE parent_id = b.category_id))), 0) AS spent_minor
       FROM budgets b JOIN categories c ON c.id = b.category_id
       ORDER BY c.name, b.currency`,
    )
    .all({ from, to, ccy: opts.currency }) as {
    category_id: number;
    category: string;
    set_minor: number;
    set_currency: Currency;
    spent_minor: number;
  }[];
  const monthEnd = new Date(Number(opts.month.slice(0, 4)), Number(opts.month.slice(5, 7)), 0).toLocaleDateString("en-CA");
  const rateDate = monthEnd < today() ? monthEnd : today();
  return rows.map((r) => ({
    ...r,
    currency: opts.currency,
    budget_minor: convertMinor(r.set_minor, r.set_currency, opts.currency, rateDate),
  }));
}

/**
 * Net cost of each group (trip), converted to one currency: spending minus income tagged to it
 * (e.g. a friend paying you back), not counting transfers.
 */
export function groupTotals(opts: { currency: Currency; groupIds?: number[] }) {
  const ids = opts.groupIds?.length ? `AND g.id IN (${opts.groupIds.map(Number).join(",")})` : "";
  return getSqlite()
    .prepare(
      `SELECT g.id, g.name, g.kind, g.start_date, g.end_date,
              count(DISTINCT t.id) AS tx_count, min(t.date) AS first_date, max(t.date) AS last_date,
              COALESCE(-sum(to_ccy(t.amount_minor, t.currency, :ccy, t.date)), 0) AS net_cost_minor
       FROM groups g
       LEFT JOIN transaction_groups tg ON tg.group_id = g.id
       LEFT JOIN (SELECT t.* FROM transaction_lines t LEFT JOIN categories c ON c.id = t.category_id WHERE ${KIND} != 'transfer') t
         ON t.id = tg.transaction_id
       WHERE 1=1 ${ids}
       GROUP BY g.id ORDER BY COALESCE(g.start_date, min(t.date)) DESC`,
    )
    .all({ ccy: opts.currency }) as {
    id: number;
    name: string;
    kind: string;
    start_date: string | null;
    end_date: string | null;
    tx_count: number;
    first_date: string | null;
    last_date: string | null;
    net_cost_minor: number;
  }[];
}

/**
 * Running balance after each transaction of one account over a date range, consistent with the
 * account's balance (BALANCE_SQL): a known balance (statement or entered by hand) on a day is the
 * balance at the end of that day, so the day's last row shows it and later rows continue from it.
 */
export function runningBalance(accountId: number, from: string, to: string) {
  const sqlite = getSqlite();
  const start = sqlite.prepare(`SELECT (${BALANCE_SQL}) AS b FROM accounts a WHERE a.id = :id`).get({
    id: accountId,
    date: prevDay(from),
  }) as { b: number };
  const rows = sqlite
    .prepare(
      `SELECT t.id, t.date, t.amount_minor, t.description_raw, t.card_last4,
              (SELECT name FROM people p WHERE p.id = t.person_id) AS person_name
       FROM transactions t WHERE t.account_id = :id AND t.date BETWEEN :from AND :to ORDER BY t.date, t.id`,
    )
    .all({ id: accountId, from, to }) as {
    id: number;
    date: string;
    amount_minor: number;
    description_raw: string;
    card_last4: string | null;
    person_name: string | null;
  }[];
  const snapshots = sqlite
    .prepare(`SELECT date, balance_minor FROM balance_snapshots WHERE account_id = ? AND date BETWEEN ? AND ? ORDER BY date`)
    .all(accountId, from, to) as { date: string; balance_minor: number }[];
  const snapshotOn = new Map(snapshots.map((x) => [x.date, x.balance_minor]));
  let bal = start.b;
  let next = 0; // first snapshot not yet applied
  return rows.map((r, i) => {
    // Days before this row that ended with a known balance: continue from it.
    while (next < snapshots.length && snapshots[next].date < r.date) bal = snapshots[next++].balance_minor;
    const known = snapshotOn.get(r.date);
    if (known === undefined) return { ...r, balance_minor: (bal += r.amount_minor) };
    // A known end-of-day balance: work back from it over the rest of the day's rows.
    const laterToday = rows.slice(i + 1).filter((x) => x.date === r.date).reduce((sum, x) => sum + x.amount_minor, 0);
    return { ...r, balance_minor: known - laterToday };
  });
}

function prevDay(date: string) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
