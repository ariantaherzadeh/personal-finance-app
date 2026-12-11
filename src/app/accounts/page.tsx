import Link from "next/link";
import { connection } from "next/server";
import { createAccountAction, createMetalAccountAction } from "@/app/actions";
import { ActionForm, Field } from "@/components/forms";
import { Badge, Card, Empty, Money, PageHeader } from "@/components/ui";
import { ACCOUNT_TYPES, METAL_UNITS, METALS } from "@/db/schema";
import { describeHolding, METAL_NAMES, PURITY_OPTIONS, UNIT_NAMES } from "@/lib/metals";
import { assetSummary } from "@/lib/services/assets";
import { listAccounts } from "@/lib/services/accounts";
import { listPeople } from "@/lib/services/people";

export default async function AccountsPage() {
  await connection();
  const accounts = listAccounts({ includeArchived: true });
  const people = listPeople();
  const holdings = new Map(accounts.filter((a) => a.price_symbol).map((a) => [a.id, assetSummary(a.id)]));

  return (
    <>
      <PageHeader
        title="Accounts"
        subtitle="Balances are statement balances plus transactions since. Debts show as negative. Gold and other metals are worth what you hold at today's market price."
      />
      <div className="grid grid-cols-[1fr_320px] gap-4">
        <Card>
          {accounts.length === 0 ? (
            <Empty>No accounts yet. Create one on the right, then import a statement into it.</Empty>
          ) : (
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted">
                <tr>
                  <th className="pb-2 font-medium">Account</th>
                  <th className="pb-2 font-medium">Owner</th>
                  <th className="pb-2 font-medium">Type</th>
                  <th className="pb-2 font-medium">Country</th>
                  <th className="pb-2 font-medium">Transactions</th>
                  <th className="pb-2 text-right font-medium">Balance</th>
                </tr>
              </thead>
              <tbody>
                {accounts.map((a) => (
                  <tr key={a.id} className={`border-t border-line ${a.archived ? "opacity-50" : ""}`}>
                    <td className="py-2">
                      <Link href={`/accounts/${a.id}`} className="font-medium hover:underline">{a.name}</Link>
                      <div className="text-xs text-muted">
                        {a.institution} {a.mask ? `···${a.mask}` : ""} {a.archived ? <Badge>archived</Badge> : null}
                        {a.price_symbol && a.price_unit && (
                          <>{describeHolding(holdings.get(a.id)!.quantity, a.price_symbol, a.price_unit, a.purity)}</>
                        )}
                        {a.cards.length > 0 && (
                          <> · cards {a.cards.map((c) => `···${c.last4}${c.person_name ? ` (${c.person_name})` : ""}`).join(", ")}</>
                        )}
                      </div>
                    </td>
                    <td className="py-2">{a.owner_name ?? <span className="text-muted">Joint</span>}</td>
                    <td className="py-2">{a.price_symbol ? METAL_NAMES[a.price_symbol].toLowerCase() : a.type.replace(/_/g, " ")}</td>
                    <td className="py-2">{a.country} · {a.currency}</td>
                    <td className="py-2 tabular">
                      {a.price_symbol ? <span className="text-muted">market price</span> : a.transaction_count} {!a.price_symbol && a.last_transaction && <span className="text-xs text-muted">to {a.last_transaction}</span>}
                    </td>
                    <td className="py-2 text-right">
                      <Money minor={a.balance_minor} currency={a.currency} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>

        <div className="space-y-4">
        <Card title="New account">
          <ActionForm action={createAccountAction} submitLabel="Create account" className="space-y-3">
            <Field label="Name"><input name="name" required placeholder="TD All-Inclusive Chequing" /></Field>
            <Field label="Institution"><input name="institution" placeholder="TD" /></Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Type">
                <select name="type" defaultValue="chequing">
                  {ACCOUNT_TYPES.map((t) => <option key={t} value={t}>{t.replace(/_/g, " ")}</option>)}
                </select>
              </Field>
              <Field label="Last 4 digits"><input name="mask" maxLength={6} placeholder="card number on cards" /></Field>
              <Field label="Owner">
                <select name="owner" defaultValue="joint">
                  <option value="joint">Joint</option>
                  {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </Field>
              <Field label="Country">
                <select name="country" defaultValue="CA"><option value="CA">Canada</option><option value="US">United States</option></select>
              </Field>
              <Field label="Currency">
                <select name="currency" defaultValue="CAD"><option>CAD</option><option>USD</option></select>
              </Field>
              <Field label="Starting balance (optional)"><input name="starting_balance" inputMode="decimal" placeholder="-1250.00 if owed" /></Field>
              <Field label="As of"><input name="starting_date" type="date" /></Field>
            </div>
            <p className="text-xs text-muted">
              Leave the starting balance empty if you will import statements: each statement&apos;s closing balance is recorded automatically.
              For a house, car or investment you track by hand, set the value here and update it from the account page.
            </p>
            <p className="text-xs text-muted">
              One account per statement. If a credit card has a second cardholder, add each card (last 4 digits and
              cardholder) on the account&apos;s page. Bank accounts you share are one joint account.
            </p>
          </ActionForm>
        </Card>

        <Card title="Gold and other metals">
          <ActionForm action={createMetalAccountAction} submitLabel="Add holding" className="space-y-3">
            <Field label="Name"><input name="name" required placeholder="Gold coins (safe)" /></Field>
            <div className="grid grid-cols-2 gap-2 [&>*]:min-w-0 [&_input]:w-full [&_select]:w-full">
              <Field label="Metal">
                <select name="metal" defaultValue="XAU">
                  {METALS.map((m) => <option key={m} value={m}>{METAL_NAMES[m]}</option>)}
                </select>
              </Field>
              <Field label="Purity">
                <select name="purity" defaultValue="">
                  {PURITY_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </Field>
              <Field label="Amount held"><input name="quantity" inputMode="decimal" required placeholder="10" /></Field>
              <Field label="Unit">
                <select name="unit" defaultValue="troy_oz">
                  {METAL_UNITS.map((u) => <option key={u} value={u}>{UNIT_NAMES[u]}</option>)}
                </select>
              </Field>
              <Field label="Paid (optional)"><input name="paid" inputMode="decimal" placeholder="for gain/loss" /></Field>
              <Field label="Owner">
                <select name="owner" defaultValue="joint">
                  <option value="joint">Joint</option>
                  {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </Field>
              <Field label="Value in">
                <select name="currency" defaultValue="CAD"><option>CAD</option><option>USD</option></select>
              </Field>
              <Field label="Country">
                <select name="country" defaultValue="CA"><option value="CA">Canada</option><option value="US">United States</option></select>
              </Field>
            </div>
            <p className="text-xs text-muted">
              Tracking starts today, at today&apos;s market price (gold-api.com, USD per troy ounce, converted at the Bank of
              Canada rate) times what you hold and its purity, and follows the price every day after. That&apos;s the raw metal value: a dealer will pay somewhat less,
              and jewellery isn&apos;t valued for its workmanship. Record later purchases and sales on its page.
            </p>
          </ActionForm>
        </Card>
        </div>
      </div>
    </>
  );
}
