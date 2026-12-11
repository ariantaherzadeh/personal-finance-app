import Link from "next/link";
import { connection } from "next/server";
import { createPropertyAction } from "@/app/actions";
import { Field } from "@/components/forms";
import { btn, btnSecondary, Card, Empty, Money, PageHeader } from "@/components/ui";
import { propertyPnL } from "@/lib/services/catalog";

export default async function PropertiesPage({ searchParams }: PageProps<"/properties">) {
  await connection();
  const sp = await searchParams;
  const year = typeof sp.year === "string" && /^\d{4}$/.test(sp.year) ? sp.year : String(new Date().getFullYear());
  const pnl = propertyPnL({ from: `${year}-01-01`, to: `${year}-12-31` });

  return (
    <>
      <PageHeader
        title="Rental property"
        subtitle="Tag a property's income and expenses from the Transactions page. Note which unit a transaction was for in its notes."
        actions={
          <form method="get" className="flex items-center gap-2">
            <input name="year" defaultValue={year} className="w-20" />
            <button className={btnSecondary}>Year</button>
          </form>
        }
      />
      <div className="grid grid-cols-[1fr_300px] gap-4">
        <div className="space-y-4">
          {pnl.length === 0 && (
            <Card>
              <Empty>No properties yet.</Empty>
            </Card>
          )}
          {pnl.map((p) => (
            <Card
              key={p.property_id}
              title={p.property_name}
              actions={
                <Link href={`/transactions?property=${p.property_id}&from=${year}-01-01&to=${year}-12-31`} className="text-xs text-muted hover:text-foreground">
                  {p.tx_count} transactions
                </Link>
              }
            >
              {p.tx_count === 0 ? (
                <Empty>Nothing tagged in {year}.</Empty>
              ) : (
                <table className="w-full text-sm">
                  <thead className="text-left text-xs text-muted">
                    <tr>
                      <th className="pb-2 font-medium">Category</th>
                      <th className="pb-2 font-medium">Items</th>
                      <th className="pb-2 text-right font-medium">Income</th>
                      <th className="pb-2 text-right font-medium">Expenses</th>
                    </tr>
                  </thead>
                  <tbody>
                    {p.categories.map((c) => (
                      <tr key={c.category ?? ""} className="border-t border-line">
                        <td className="py-1.5">{c.category ?? <span className="text-muted">Uncategorized</span>}</td>
                        <td className="py-1.5 tabular">{c.tx_count}</td>
                        <td className="py-1.5 text-right">{c.income_minor ? <Money minor={c.income_minor} currency={p.currency} /> : null}</td>
                        <td className="py-1.5 text-right">{c.expense_minor ? <Money minor={c.expense_minor} currency={p.currency} /> : null}</td>
                      </tr>
                    ))}
                    <tr className="border-t border-line font-medium">
                      <td className="py-1.5" colSpan={2}>Net {year}</td>
                      <td className="py-1.5 text-right"><Money minor={p.income_minor} currency={p.currency} /></td>
                      <td className="py-1.5 text-right"><Money minor={p.expense_minor} currency={p.currency} /></td>
                    </tr>
                    <tr>
                      <td colSpan={4} className="pt-1 text-right font-semibold"><Money minor={p.net_minor} currency={p.currency} sign /></td>
                    </tr>
                  </tbody>
                </table>
              )}
            </Card>
          ))}
        </div>
        <Card title="New property">
          <form action={createPropertyAction} className="space-y-3">
            <Field label="Name"><input name="name" required placeholder="Maple Street duplex" /></Field>
            <Field label="Address"><input name="address" /></Field>
            <Field label="Currency">
              <select name="currency" defaultValue="CAD"><option>CAD</option><option>USD</option></select>
            </Field>
            <button className={btn}>Create</button>
            <p className="text-xs text-muted">Track the property&apos;s value and mortgage as accounts (types &quot;property&quot; and &quot;mortgage&quot;) so they count in net worth.</p>
          </form>
        </Card>
      </div>
    </>
  );
}
