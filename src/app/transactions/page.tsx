import Link from "next/link";
import { connection } from "next/server";
import { addManualTransactionAction, linkTransferAction } from "@/app/actions";
import { ActionForm, Field } from "@/components/forms";
import { TransactionTable } from "@/components/TransactionTable";
import { btnSecondary, Card, Empty, Money, PageHeader } from "@/components/ui";
import { getSqlite } from "@/db/client";
import { getDisplayCurrency } from "@/app/display-currency";
import { convertMinor } from "@/lib/fx";
import { listAccounts, today } from "@/lib/services/accounts";
import { listCategories, listGroups, listProperties } from "@/lib/services/catalog";
import { listPeople } from "@/lib/services/people";
import { filteredFlowAmounts, findTransferCandidates, listTransactions, type TransactionFilter } from "@/lib/services/transactions";

const PAGE = 200;

export default async function TransactionsPage({ searchParams }: PageProps<"/transactions">) {
  await connection();
  const sp = await searchParams;
  const s = (k: string) => (typeof sp[k] === "string" && sp[k] !== "" ? (sp[k] as string) : undefined);
  const page = Math.max(1, Number(s("page") ?? 1));
  const filter: TransactionFilter = {
    accountId: s("account") ? Number(s("account")) : undefined,
    categoryId: s("category") === "none" ? "none" : s("category") ? Number(s("category")) : undefined,
    groupId: s("group") ? Number(s("group")) : undefined,
    propertyId: s("property") ? Number(s("property")) : undefined,
    personId: s("who") === "joint" ? "joint" : s("who") ? Number(s("who")) : undefined,
    search: s("q"),
    from: s("from"),
    to: s("to"),
    limit: PAGE,
    offset: (page - 1) * PAGE,
  };
  const { rows, total } = listTransactions(filter);
  const accounts = listAccounts({ includeArchived: true });
  const categories = listCategories();
  const groups = listGroups();
  const people = listPeople();
  const properties = listProperties();

  // Totals of the whole filtered set (not just this page), converted at each transaction's date.
  // null when a transaction is older than the first exchange rate, so it can't be converted.
  const ccy = await getDisplayCurrency();
  const totals = (() => {
    // A split transaction counts as its parts, so a mortgage payment counts only its interest.
    const all = filteredFlowAmounts(filter);
    const t = { in: 0, out: 0, count: all.length };
    try {
      for (const r of all) {
        const v = convertMinor(r.amount_minor, r.currency, ccy, r.date);
        if (v > 0) t.in += v;
        else t.out += v;
      }
    } catch {
      return null;
    }
    return t;
  })();

  const qs = (over: Record<string, string | number | undefined>) =>
    new URLSearchParams(
      Object.entries({ ...Object.fromEntries(Object.entries(sp).map(([k, v]) => [k, String(v ?? "")])), ...over }).filter(([, v]) => v !== undefined && v !== "") as [string, string][],
    ).toString();

  return (
    <>
      <PageHeader title="Transactions" subtitle={`${total} matching · transfers between your own accounts are left out of the in/out totals`} />

      <Card className="mb-4">
        <form className="flex flex-wrap items-end gap-2" method="get">
          <Field label="Search"><input name="q" defaultValue={s("q")} placeholder="Description, statement text, notes" /></Field>
          <Field label="Account">
            <select name="account" defaultValue={s("account") ?? ""}>
              <option value="">All</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </Field>
          <Field label="Category">
            <select name="category" defaultValue={s("category") ?? ""}>
              <option value="">All</option>
              <option value="none">Uncategorized</option>
              {categories.map((c) => <option key={c.id} value={c.id}>{c.full_name}</option>)}
            </select>
          </Field>
          <Field label="Trip / group">
            <select name="group" defaultValue={s("group") ?? ""}>
              <option value="">Any</option>
              {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          </Field>
          <Field label="Who">
            <select name="who" defaultValue={s("who") ?? ""}>
              <option value="">Everyone</option>
              <option value="joint">Joint</option>
              {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </Field>
          <Field label="From"><input type="date" name="from" defaultValue={s("from")} /></Field>
          <Field label="To"><input type="date" name="to" defaultValue={s("to")} /></Field>
          <button className={btnSecondary}>Filter</button>
          <Link href="/transactions" className="self-center text-sm text-muted hover:text-foreground">Reset</Link>
        </form>
        {totals === null ? (
          <p className="mt-3 border-t border-line pt-3 text-sm text-muted">
            Totals can&apos;t be shown in {ccy}: some transactions are older than the first downloaded exchange rate.
          </p>
        ) : (
          totals.count > 0 && (
            <div className="mt-3 flex flex-wrap gap-4 border-t border-line pt-3 text-sm">
              <span className="text-muted">In {ccy}</span>
              <span>In <Money minor={totals.in} currency={ccy} /></span>
              <span>Out <Money minor={totals.out} currency={ccy} /></span>
              <span>Net <Money minor={totals.in + totals.out} currency={ccy} sign /></span>
            </div>
          )
        )}
      </Card>

      <div className="grid grid-cols-[1fr_280px] gap-4">
        <Card>
          {rows.length === 0 ? (
            <Empty>No transactions match. Import a statement to get started.</Empty>
          ) : (
            <TransactionTable
              rows={rows}
              categories={categories}
              groups={groups.map((g) => ({ id: g.id, name: g.name }))}
              properties={properties}
              people={people.map((p) => ({ id: p.id, name: p.name }))}
            />
          )}
          {total > PAGE && (
            <div className="mt-4 flex justify-between text-sm">
              {page > 1 ? <Link href={`/transactions?${qs({ page: page - 1 })}`} className="underline">← Newer</Link> : <span />}
              <span className="text-muted">Page {page} of {Math.ceil(total / PAGE)}</span>
              {page * PAGE < total ? <Link href={`/transactions?${qs({ page: page + 1 })}`} className="underline">Older →</Link> : <span />}
            </div>
          )}
        </Card>

        <Card title="Add a transaction by hand">
          <ActionForm action={addManualTransactionAction} submitLabel="Add" className="space-y-3">
            <Field label="Account">
              <select name="account_id" required>
                {accounts.filter((a) => !a.archived).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
            </Field>
            <Field label="Date"><input type="date" name="date" defaultValue={today()} required /></Field>
            <Field label="Amount (negative = spent)"><input name="amount" inputMode="decimal" required placeholder="-24.50" /></Field>
            <Field label="Description"><input name="description" required /></Field>
            <Field label="Who">
              <select name="person" defaultValue="">
                <option value="">Account&apos;s owner</option>
                <option value="joint">Joint</option>
                {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
            <Field label="Category">
              <select name="category_id" defaultValue="">
                <option value="">Uncategorized</option>
                {categories.map((c) => <option key={c.id} value={c.id}>{c.full_name}</option>)}
              </select>
            </Field>
          </ActionForm>
        </Card>
      </div>
      <TransferSuggestions />
    </>
  );
}

function TransferSuggestions() {
  const pairs = findTransferCandidates(4, 20) as {
    out_id: number; out_date: string; out_amount: number; out_currency: string; out_account: string; out_description: string;
    in_id: number; in_date: string; in_amount: number; in_currency: string; in_account: string; in_description: string;
  }[];
  const hasTx = (getSqlite().prepare(`SELECT 1 FROM transactions LIMIT 1`).get()) != null;
  if (!hasTx || pairs.length === 0) return null;
  return (
    <Card className="mt-4" title="Possible transfers between your accounts">
      <p className="mb-3 text-xs text-muted">Linking them keeps credit-card payments and moves between accounts out of income and spending.</p>
      <table className="w-full text-sm">
        <tbody>
          {pairs.map((p) => (
            <tr key={`${p.out_id}-${p.in_id}`} className="border-t border-line first:border-0">
              <td className="py-1.5">{p.out_date} · {p.out_account}<div className="text-xs text-muted">{p.out_description}</div></td>
              <td className="py-1.5 text-right"><Money minor={p.out_amount} currency={p.out_currency} /></td>
              <td className="px-3 py-1.5 text-muted">→</td>
              <td className="py-1.5">{p.in_date} · {p.in_account}<div className="text-xs text-muted">{p.in_description}</div></td>
              <td className="py-1.5 text-right"><Money minor={p.in_amount} currency={p.in_currency} sign /></td>
              <td className="py-1.5 text-right">
                <form action={linkTransferAction}>
                  <input type="hidden" name="out_id" value={p.out_id} />
                  <input type="hidden" name="in_id" value={p.in_id} />
                  <button className={btnSecondary}>Link</button>
                </form>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}
