import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { trackTransactionSubscriptionAction, updateTransactionAction } from "@/app/actions";
import { ActionForm, Field } from "@/components/forms";
import { Card, Money, PageHeader } from "@/components/ui";
import { listCategories, listProperties } from "@/lib/services/catalog";
import { listPeople } from "@/lib/services/people";
import { CADENCES } from "@/lib/services/subscriptions";
import { listParts, partTransferCandidates, transferOtherSide } from "@/lib/services/splits";
import { getTransaction } from "@/lib/services/transactions";
import { SplitEditor } from "@/components/SplitEditor";

export default async function TransactionPage({ params }: PageProps<"/transactions/[id]">) {
  await connection();
  const t = getTransaction(Number((await params).id));
  if (!t) notFound();
  const categories = listCategories();
  const people = listPeople();
  const properties = listProperties();
  const parts = listParts(t.id);
  const split = parts.length > 0;
  const otherSide = t.transfer_id ? transferOtherSide(t.id) : undefined;

  const facts: [string, React.ReactNode][] = [
    ["Date", t.date],
    ["Amount", <Money key="m" minor={t.amount_minor} currency={t.currency} sign />],
    ["Account", <Link key="a" href={`/accounts/${t.account_id}`} className="hover:underline">{t.account_name}</Link>],
    ...(t.card_last4 ? ([["Card", `···${t.card_last4}`]] as [string, React.ReactNode][]) : []),
    ...(otherSide
      ? ([
          [
            "Transfer with",
            <Link key="o" href={`/transactions/${otherSide.transaction_id}`} className="hover:underline">
              {otherSide.part_id ? "Part of " : ""}#{otherSide.transaction_id} · {otherSide.account_name}
            </Link>,
          ],
        ] as [string, React.ReactNode][])
      : []),
    ["Added", t.import_id ? <Link key="i" href={`/import/${t.import_id}`} className="hover:underline">From statement import #{t.import_id}</Link> : "By hand"],
    ["Last changed", t.updated_at.slice(0, 16).replace("T", " ") + " UTC"],
  ];

  return (
    <>
      <PageHeader
        title={t.merchant ?? t.description_raw}
        subtitle={<Link href="/transactions" className="hover:underline">← Transactions</Link>}
      />
      <div className="grid grid-cols-[1fr_300px] items-start gap-4">
        <Card title="Edit">
          {/* key: selects only read defaultValue when mounted, so remount them after each save. */}
          <ActionForm action={updateTransactionAction} submitLabel="Save" className="space-y-3">
            <input type="hidden" name="id" value={t.id} />
            <Field label="Description">
              <input name="merchant" defaultValue={t.merchant ?? ""} placeholder={t.description_raw} />
            </Field>
            <p className="-mt-2 text-xs text-muted">Shown instead of the statement text. Leave empty to show the statement text.</p>
            <Field label="Notes">
              <textarea name="notes" defaultValue={t.notes ?? ""} rows={8} placeholder="Anything worth remembering about this transaction" />
            </Field>
            <div className="grid grid-cols-3 gap-2">
              {t.transfer_id ? (
                <Field label="Category"><span className="py-1.5 text-sm text-muted">Transfer between your accounts</span></Field>
              ) : split ? (
                <Field label="Category"><span className="py-1.5 text-sm text-muted">Split into {parts.length} parts (below)</span></Field>
              ) : (
                <Field label="Category">
                  <select key={t.updated_at} name="category_id" defaultValue={t.category_id ?? ""}>
                    <option value="">Uncategorized</option>
                    {categories.map((c) => <option key={c.id} value={c.id}>{c.full_name}</option>)}
                  </select>
                </Field>
              )}
              <Field label="Who">
                <select key={t.updated_at} name="person" defaultValue={t.person_id ?? "joint"}>
                  <option value="joint">Joint</option>
                  {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </Field>
              {split ? (
                <Field label="Property"><span className="py-1.5 text-sm text-muted">Set on each part</span></Field>
              ) : (
                <Field label="Property">
                  <select key={t.updated_at} name="property_id" defaultValue={t.property_id ?? ""}>
                    <option value="">—</option>
                    {properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </Field>
              )}
            </div>
          </ActionForm>
        </Card>
        <div className="space-y-4">
          <Card title="From the statement">
            <p className="font-mono text-sm break-words">{t.description_raw}</p>
            <p className="mt-2 text-xs text-muted">The original text, as imported. It never changes.</p>
          </Card>
          {t.amount_minor < 0 && !t.transfer_id && (
            <Card title="Subscription">
              <p className="text-xs text-muted">
                A charge that repeats? Track it, and every charge with the same statement text, on the{" "}
                <Link href="/subscriptions" className="underline">Subscriptions</Link> page.
              </p>
              <ActionForm action={trackTransactionSubscriptionAction} submitLabel="Track as a subscription" className="mt-2 space-y-2">
                <input type="hidden" name="transaction_id" value={t.id} />
                <select name="cadence" defaultValue="monthly" className="w-full">
                  {CADENCES.map((c) => <option key={c} value={c}>{c === "biweekly" ? "every 2 weeks" : c}</option>)}
                </select>
              </ActionForm>
            </Card>
          )}
          <Card title="Details">
            <dl className="space-y-1.5 text-sm">
              {facts.map(([k, v]) => (
                <div key={k} className="flex justify-between gap-3">
                  <dt className="text-muted">{k}</dt>
                  <dd className="text-right">{v}</dd>
                </div>
              ))}
            </dl>
          </Card>
        </div>
      </div>
      <Card title="Split" className="mt-4">
        {t.transfer_id ? (
          <p className="text-sm text-muted">This transaction is linked as a transfer as a whole. Unlink it to split it.</p>
        ) : (
          <>
            <p className="mb-3 text-xs text-muted">
              When one transaction is several things, such as a mortgage payment that is principal and interest, split it into
              parts. Each part has its own category, property and person, and reports count the parts. The transaction itself
              stays as the bank recorded it. A part can be the transfer to another of your accounts, such as the principal paid to
              the mortgage.
            </p>
            <SplitEditor
              key={t.updated_at + parts.map((p) => p.id).join(",")}
              transactionId={t.id}
              amountMinor={t.amount_minor}
              currency={t.currency}
              personId={t.person_id}
              parts={parts}
              categories={categories}
              properties={properties}
              people={people}
              candidates={partTransferCandidates(t.id)}
            />
          </>
        )}
      </Card>
    </>
  );
}
