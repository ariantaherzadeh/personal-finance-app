import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { addCardAction, archiveAccountAction, removeCardAction, setBalanceAction, updateAccountAction } from "@/app/actions";
import { ActionForm, Field } from "@/components/forms";
import { Badge, btnSecondary, Card, Empty, Money, PageHeader } from "@/components/ui";
import { daysAgo, getAccount, listAccounts, listSnapshots, today } from "@/lib/services/accounts";
import { listPeople } from "@/lib/services/people";
import { runningBalance } from "@/lib/services/reports";
import { MetalAccountPage } from "./metal";

export default async function AccountPage({ params }: PageProps<"/accounts/[id]">) {
  await connection();
  const id = Number((await params).id);
  let account;
  try {
    account = getAccount(id);
  } catch {
    notFound();
  }
  const all = listAccounts({ includeArchived: true });
  const withBalance = all.find((a) => a.id === id)!;
  if (withBalance.price_symbol) return <MetalAccountPage account={{ ...withBalance, price_symbol: withBalance.price_symbol }} />;
  const people = listPeople();
  const snapshots = listSnapshots(id);
  const from = daysAgo(90);
  const recent = runningBalance(id, from, today()).reverse();

  return (
    <>
      <PageHeader
        title={account.name}
        subtitle={`${account.institution ?? ""} ${account.type.replace(/_/g, " ")} · ${account.country} · ${account.currency} · ${withBalance.owner_name ?? "Joint"}`}
        actions={
          <div className="flex items-center gap-3">
            <span className="text-2xl font-semibold"><Money minor={withBalance.balance_minor} currency={account.currency} /></span>
            <form action={archiveAccountAction}>
              <input type="hidden" name="account_id" value={id} />
              <input type="hidden" name="archived" value={account.archived ? "0" : "1"} />
              <button className={btnSecondary}>{account.archived ? "Unarchive" : "Archive"}</button>
            </form>
          </div>
        }
      />
      <div className="grid grid-cols-[1fr_320px] gap-4">
        <Card title="Last 90 days, with running balance" actions={<Link href={`/transactions?account=${id}`} className="text-xs text-muted hover:text-foreground">All transactions</Link>}>
          {recent.length === 0 ? (
            <Empty>No transactions in the last 90 days.</Empty>
          ) : (
            <table className="w-full text-sm">
              <tbody>
                {recent.map((r) => (
                  <tr key={r.id} className="border-t border-line first:border-0">
                    <td className="py-1.5 text-muted tabular">{r.date}</td>
                    <td className="py-1.5">
                      {r.description_raw}
                      {(r.card_last4 || r.person_name) && (
                        <span className="ml-2 text-xs text-muted">
                          {[r.card_last4 && `···${r.card_last4}`, r.person_name].filter(Boolean).join(" · ")}
                        </span>
                      )}
                    </td>
                    <td className="py-1.5 text-right"><Money minor={r.amount_minor} currency={account.currency} sign /></td>
                    <td className="py-1.5 text-right text-muted"><Money minor={r.balance_minor} currency={account.currency} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
        <div className="space-y-4">
          <Card title="Details">
            <ActionForm action={updateAccountAction} submitLabel="Save" className="space-y-3">
              <input type="hidden" name="account_id" value={id} />
              <Field label="Name"><input name="name" defaultValue={account.name} required /></Field>
              <div className="grid grid-cols-2 gap-2">
                <Field label="Institution"><input name="institution" defaultValue={account.institution ?? ""} /></Field>
                <Field label="Last 4 digits"><input name="mask" defaultValue={account.mask ?? ""} maxLength={6} /></Field>
              </div>
              <Field label="Owner">
                <select name="owner" defaultValue={account.owner_person_id ?? "joint"}>
                  <option value="joint">Joint</option>
                  {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </Field>
            </ActionForm>
          </Card>
          <Card title="Cards">
            {withBalance.cards.length === 0 ? (
              <Empty>No cards listed. Add one per physical card when there&apos;s more than one cardholder.</Empty>
            ) : (
              <ul className="space-y-1 text-sm">
                {withBalance.cards.map((c) => (
                  <li key={c.id} className="flex items-center justify-between">
                    <span>···{c.last4} <span className="text-muted">{c.person_name ?? "no cardholder"}</span></span>
                    <ActionForm action={removeCardAction} submitLabel="remove" pendingLabel="…" compact buttonClassName="text-xs text-muted underline">
                      <input type="hidden" name="card_id" value={c.id} />
                    </ActionForm>
                  </li>
                ))}
              </ul>
            )}
            <ActionForm action={addCardAction} submitLabel="Add card" className="mt-3 border-t border-line pt-3">
              <input type="hidden" name="account_id" value={id} />
              <div className="grid grid-cols-2 gap-2">
                <Field label="Last 4 digits"><input name="last4" required maxLength={4} inputMode="numeric" /></Field>
                <Field label="Cardholder">
                  <select name="cardholder" defaultValue={account.owner_person_id ?? "joint"}>
                    <option value="joint">No one in particular</option>
                    {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </Field>
              </div>
            </ActionForm>
            <p className="mt-2 text-xs text-muted">Imports use these to tag each transaction with the card used and its cardholder.</p>
          </Card>
          <Card title="Record a balance">
            <ActionForm action={setBalanceAction} submitLabel="Save" className="space-y-3">
              <input type="hidden" name="account_id" value={id} />
              <Field label="Date"><input type="date" name="date" defaultValue={today()} required /></Field>
              <Field label={`Balance (${account.currency}, debt negative)`}><input name="balance" inputMode="decimal" required /></Field>
              <p className="text-xs text-muted">Use for valuations (home, car, investments) or to correct a starting point. Transactions after this date are added on top.</p>
            </ActionForm>
          </Card>
          <Card title="Known balances">
            {snapshots.length === 0 ? (
              <Empty>None yet.</Empty>
            ) : (
              <ul className="space-y-1 text-sm">
                {snapshots.map((s) => (
                  <li key={s.id} className="flex justify-between">
                    <span className="tabular text-muted">{s.date} <Badge>{s.source}</Badge></span>
                    <Money minor={s.balance_minor} currency={account.currency} />
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}
