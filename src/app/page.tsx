import Link from "next/link";
import { METAL_NAMES } from "@/lib/metals";
import { connection } from "next/server";
import { Badge, Bar, Card, Empty, Money, PageHeader, Segmented, Stat } from "@/components/ui";
import { getSqlite } from "@/db/client";
import { cashflowByMonth, netWorth, netWorthHistory, spendingByCategory, type PersonFilter } from "@/lib/services/reports";
import { getDisplayCurrency } from "@/app/display-currency";
import { dailyHealth } from "@/lib/services/health";
import { listPeople } from "@/lib/services/people";
import { today } from "@/lib/services/accounts";

const TYPE_LABEL: Record<string, string> = {
  chequing: "Chequing",
  savings: "Savings",
  credit_card: "Credit card",
  line_of_credit: "Line of credit",
  loan: "Loan",
  mortgage: "Mortgage",
  investment: "Investment",
  retirement: "Retirement",
  property: "Property",
  vehicle: "Vehicle",
  cash: "Cash",
  other_asset: "Other asset",
  other_liability: "Other liability",
};

export default async function Overview({ searchParams }: PageProps<"/">) {
  await connection();
  const sp = await searchParams;
  const ccy = await getDisplayCurrency();
  const people = listPeople();
  const whoParam = typeof sp.who === "string" ? sp.who : "";
  const who: PersonFilter = whoParam === "joint" ? "joint" : people.some((p) => String(p.id) === whoParam) ? Number(whoParam) : undefined;
  const whoLabel = who === undefined ? "" : who === "joint" ? " · joint only" : ` · ${people.find((p) => p.id === who)?.name} only`;
  const params = { who: who === undefined ? undefined : String(who) };

  const nw = netWorth({ currency: ccy });
  const history = netWorthHistory({ currency: ccy, months: 12 });
  const flow = cashflowByMonth({ currency: ccy, months: 12, person: who });
  const monthStart = today().slice(0, 8) + "01";
  const spending = spendingByCategory({ currency: ccy, from: monthStart, to: today(), person: who });
  const sqlite = getSqlite();
  const uncategorized = (sqlite.prepare(`SELECT count(DISTINCT id) AS n FROM transaction_lines WHERE category_id IS NULL AND transfer_id IS NULL`).get() as { n: number }).n;
  const staged = (sqlite.prepare(`SELECT count(*) AS n FROM imports WHERE status = 'staged'`).get() as { n: number }).n;
  const fxCount = (sqlite.prepare(`SELECT count(*) AS n FROM fx_rates`).get() as { n: number }).n;
  const health = dailyHealth();

  const maxHistory = Math.max(1, ...history.map((h) => Math.abs(h.net_worth_minor)));
  const maxFlow = Math.max(1, ...flow.flatMap((f) => [f.income_minor, -f.expense_minor]));
  const maxSpend = Math.max(1, ...spending.map((s) => s.spent_minor));

  return (
    <>
      <PageHeader
        title="Overview"
        subtitle={`All accounts, shown in ${ccy}`}
        actions={
          <div className="flex gap-2">
          </div>
        }
      />

      {health.issues.length > 0 && (
        <Link href="/health" className="mb-4 block rounded-md border border-neg bg-surface px-3 py-2 text-sm">
          <Badge tone="bad">Data check</Badge> {health.issues.length} problem{health.issues.length === 1 ? "" : "s"} found: some figures may not
          match your statements or past results. See what and why →
        </Link>
      )}

      {(people.length === 0 || staged > 0 || uncategorized > 0 || fxCount === 0) && (
        <div className="mb-4 flex flex-wrap gap-2 text-sm">
          {people.length === 0 && (
            <Link href="/settings" className="rounded-md border border-line bg-surface px-3 py-1.5">
              <Badge tone="warn">Start here</Badge> Add the people in your household, so accounts and spending can be tagged by person
            </Link>
          )}
          {staged > 0 && (
            <Link href="/import" className="rounded-md border border-line bg-surface px-3 py-1.5">
              <Badge tone="warn">{staged}</Badge> import(s) waiting for review
            </Link>
          )}
          {uncategorized > 0 && (
            <Link href="/transactions?category=none" className="rounded-md border border-line bg-surface px-3 py-1.5">
              <Badge tone="warn">{uncategorized}</Badge> uncategorized transaction(s)
            </Link>
          )}
          {fxCount === 0 && (
            <Link href="/settings" className="rounded-md border border-line bg-surface px-3 py-1.5">
              <Badge tone="warn">FX</Badge> Exchange rates haven&apos;t downloaded: CAD/USD totals can&apos;t be shown
            </Link>
          )}
        </div>
      )}

      <div className="grid grid-cols-3 gap-4">
        <Stat label="Net worth" minor={nw.net_worth_minor} currency={ccy} />
        <Stat label="Assets" minor={nw.assets_minor} currency={ccy} />
        <Stat label="Liabilities" minor={nw.liabilities_minor} currency={ccy} />
      </div>

      <div className="mt-4 grid grid-cols-2 gap-4">
        <Card title="Net worth, month end">
          <div className="flex h-36 items-end gap-1.5">
            {history.map((h) => (
              <div key={h.month} className="flex flex-1 flex-col items-center gap-1" title={`${h.month}: ${(h.net_worth_minor / 100).toFixed(2)} ${ccy}`}>
                <div className={`w-full rounded-t ${h.net_worth_minor < 0 ? "bg-neg" : "bg-accent"}`} style={{ height: `${(Math.abs(h.net_worth_minor) / maxHistory) * 120}px` }} />
                <span className="text-[10px] text-muted">{h.month.slice(5)}</span>
              </div>
            ))}
          </div>
        </Card>

        <Card
          title={`Income vs spending (transfers excluded)${whoLabel}`}
          actions={
            <Segmented
              path="/"
              param="who"
              value={who === undefined ? "" : String(who)}
              params={params}
              options={[{ value: "", label: "Everyone" }, ...people.map((p) => ({ value: String(p.id), label: p.name })), { value: "joint", label: "Joint" }]}
            />
          }
        >
          {flow.length === 0 ? (
            <Empty>No transactions yet.</Empty>
          ) : (
            <div className="flex h-36 items-end gap-1.5">
              {flow.map((f) => (
                <div key={f.month} className="flex flex-1 flex-col items-center gap-1" title={`${f.month}: in ${(f.income_minor / 100).toFixed(0)}, out ${(-f.expense_minor / 100).toFixed(0)}`}>
                  <div className="flex w-full items-end gap-0.5">
                    <div className="flex-1 rounded-t bg-pos" style={{ height: `${(f.income_minor / maxFlow) * 120}px` }} />
                    <div className="flex-1 rounded-t bg-neg" style={{ height: `${(-f.expense_minor / maxFlow) * 120}px` }} />
                  </div>
                  <span className="text-[10px] text-muted">{f.month.slice(5)}</span>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-4">
        <Card title="Accounts" actions={<Link href="/accounts" className="text-xs text-muted hover:text-foreground">Manage</Link>}>
          {nw.accounts.length === 0 ? (
            <Empty>
              No accounts yet. <Link href="/accounts" className="underline">Add one</Link>.
            </Empty>
          ) : (
            <table className="w-full text-sm">
              <tbody>
                {nw.accounts.map((a) => (
                  <tr key={a.id} className="border-t border-line first:border-0">
                    <td className="py-1.5">
                      <Link href={`/transactions?account=${a.id}`} className="hover:underline">{a.name}</Link>
                      <div className="text-xs text-muted">
                        {a.price_symbol ? METAL_NAMES[a.price_symbol] : TYPE_LABEL[a.type]} · {a.country} {a.last_transaction ? `· last ${a.last_transaction}` : ""}
                      </div>
                    </td>
                    <td className="py-1.5 text-right">
                      <Money minor={a.balance_minor} currency={a.currency} />
                      {a.currency !== ccy && a.balance_converted_minor != null && (
                        <div className="text-xs text-muted">
                          ≈ <Money minor={a.balance_converted_minor} currency={ccy} />
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>

        <Card title={`Spending this month${whoLabel}`}>
          {spending.length === 0 ? (
            <Empty>No spending recorded this month.</Empty>
          ) : (
            <ul className="space-y-2 text-sm">
              {spending.map((s) => (
                <li key={s.category}>
                  <div className="flex justify-between">
                    <Link href={`/transactions?category=${s.category_id ?? "none"}&from=${monthStart}`} className="hover:underline">{s.category}</Link>
                    <Money minor={s.spent_minor} currency={ccy} />
                  </div>
                  <Bar value={s.spent_minor} max={maxSpend} />
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </>
  );
}
