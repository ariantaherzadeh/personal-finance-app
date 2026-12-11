import Link from "next/link";
import { connection } from "next/server";
import { createGroupAction } from "@/app/actions";
import { Field } from "@/components/forms";
import { btn, Card, Empty, Money, PageHeader } from "@/components/ui";
import { getDisplayCurrency } from "@/app/display-currency";
import { groupTotals } from "@/lib/services/reports";

export default async function GroupsPage() {
  await connection();
  const ccy = await getDisplayCurrency();
  const groups = groupTotals({ currency: ccy });

  return (
    <>
      <PageHeader
        title="Trips & groups"
        subtitle={`Bundle transactions from any account or currency, shown in ${ccy}. Add transactions to a group from the Transactions page (select rows → Add to trip).`}
      />
      <div className="grid grid-cols-[1fr_300px] gap-4">
        <Card>
          {groups.length === 0 ? (
            <Empty>No trips or groups yet.</Empty>
          ) : (
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted">
                <tr>
                  <th className="pb-2 font-medium">Name</th>
                  <th className="pb-2 font-medium">Dates</th>
                  <th className="pb-2 font-medium">Transactions</th>
                  <th className="pb-2 text-right font-medium">Net cost</th>
                </tr>
              </thead>
              <tbody>
                {groups.map((g) => (
                  <tr key={g.id} className="border-t border-line">
                    <td className="py-2">
                      <Link href={`/transactions?group=${g.id}`} className="font-medium hover:underline">{g.name}</Link>
                      <div className="text-xs text-muted">{g.kind}</div>
                    </td>
                    <td className="py-2 tabular text-muted">{g.start_date ?? g.first_date ?? "—"} → {g.end_date ?? g.last_date ?? ""}</td>
                    <td className="py-2 tabular">{g.tx_count}</td>
                    <td className="py-2 text-right"><Money minor={g.net_cost_minor} currency={ccy} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
        <Card title="New trip or group">
          <form action={createGroupAction} className="space-y-3">
            <Field label="Name"><input name="name" required placeholder="Lisbon, May 2026" /></Field>
            <Field label="Kind">
              <select name="kind" defaultValue="trip"><option>trip</option><option>project</option><option>event</option><option>other</option></select>
            </Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Start"><input type="date" name="start_date" /></Field>
              <Field label="End"><input type="date" name="end_date" /></Field>
            </div>
            <Field label="Notes"><input name="notes" /></Field>
            <button className={btn}>Create</button>
          </form>
        </Card>
      </div>
    </>
  );
}
