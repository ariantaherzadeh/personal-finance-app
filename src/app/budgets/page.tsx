import { connection } from "next/server";
import { setBudgetAction } from "@/app/actions";
import { Field } from "@/components/forms";
import { Bar, btn, Card, Empty, Money, PageHeader } from "@/components/ui";
import { getDisplayCurrency } from "@/app/display-currency";
import { today } from "@/lib/services/accounts";
import { listCategories } from "@/lib/services/catalog";
import { budgetStatus } from "@/lib/services/reports";

export default async function BudgetsPage({ searchParams }: PageProps<"/budgets">) {
  await connection();
  const sp = await searchParams;
  const ccy = await getDisplayCurrency();
  const month = typeof sp.month === "string" && /^\d{4}-\d{2}$/.test(sp.month) ? sp.month : today().slice(0, 7);
  const rows = budgetStatus({ month, currency: ccy });
  const expenseCats = listCategories().filter((c) => c.kind === "expense");
  const totalBudget = rows.reduce((s, r) => s + r.budget_minor, 0);
  const totalSpent = rows.reduce((s, r) => s + r.spent_minor, 0);

  return (
    <>
      <PageHeader
        title="Budgets"
        subtitle={`Monthly budgets per category, shown in ${ccy}. A budget on a parent category counts its sub-categories.`}
        actions={
          <div className="flex items-center gap-2">
            <form method="get" className="flex items-center gap-2">
              <input type="month" name="month" defaultValue={month} />
              <button className="text-sm underline">Go</button>
            </form>
          </div>
        }
      />
      <div className="grid grid-cols-[1fr_300px] gap-4">
        <Card title={`${month}: spent ${(totalSpent / 100).toFixed(0)} of ${(totalBudget / 100).toFixed(0)} ${ccy}`}>
          {rows.length === 0 ? (
            <Empty>No budgets yet. Add one on the right.</Empty>
          ) : (
            <ul className="space-y-3 text-sm">
              {rows.map((r) => {
                const over = r.spent_minor > r.budget_minor;
                return (
                  <li key={`${r.category_id}-${r.set_currency}`}>
                    <div className="flex justify-between">
                      <span>
                        {r.category}
                        {r.set_currency !== ccy && (
                          <span className="ml-2 text-xs text-muted">
                            set as <Money minor={r.set_minor} currency={r.set_currency} />
                          </span>
                        )}
                      </span>
                      <span className={over ? "text-neg" : ""}>
                        <Money minor={r.spent_minor} currency={ccy} /> / <Money minor={r.budget_minor} currency={ccy} />
                      </span>
                    </div>
                    <Bar value={r.spent_minor} max={r.budget_minor} tone={over ? "neg" : "accent"} />
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
        <Card title="Set a monthly budget">
          <form action={setBudgetAction} className="space-y-3">
            <input type="hidden" name="currency" value={ccy} />
            <Field label="Category">
              <select name="category_id" required>
                {expenseCats.map((c) => <option key={c.id} value={c.id}>{c.full_name}</option>)}
              </select>
            </Field>
            <Field label={`Amount per month (${ccy}, 0 removes)`}><input name="amount" inputMode="decimal" required /></Field>
            <button className={btn}>Save</button>
          </form>
        </Card>
      </div>
    </>
  );
}
