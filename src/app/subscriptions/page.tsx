import Link from "next/link";
import { connection } from "next/server";
import { setSubscriptionAction } from "@/app/actions";
import { getDisplayCurrency } from "@/app/display-currency";
import { ActionForm } from "@/components/forms";
import { Badge, Card, Empty, Money, PageHeader, Stat } from "@/components/ui";
import { CADENCES, listSubscriptions, type SubscriptionView } from "@/lib/services/subscriptions";

const CADENCE_LABEL: Record<string, string> = {
  weekly: "Weekly",
  biweekly: "Every 2 weeks",
  monthly: "Monthly",
  quarterly: "Every 3 months",
  yearly: "Yearly",
};

const link = "text-xs text-muted underline hover:text-foreground";

/** A small button that records one decision about a subscription. */
function Decide({ s, status, label }: { s: SubscriptionView; status: string; label: string }) {
  return (
    <ActionForm action={setSubscriptionAction} submitLabel={label} pendingLabel="…" compact buttonClassName={link}>
      <input type="hidden" name="key" value={s.key} />
      <input type="hidden" name="status" value={status} />
    </ActionForm>
  );
}

/** Its charges, plus renaming it and setting how often it charges. */
function Details({ s }: { s: SubscriptionView }) {
  return (
    <details className="mt-1">
      <summary className="cursor-pointer text-xs text-muted">
        {s.charges.length} charge{s.charges.length === 1 ? "" : "s"}
        {s.status !== "suggested" && " · rename or change how often"}
      </summary>
      <ul className="mt-1 space-y-0.5 text-xs">
        {s.charges.slice(0, 24).map((c) => (
          <li key={c.id} className="flex justify-between gap-3">
            <Link href={`/transactions/${c.id}`} className="hover:underline">
              <span className="tabular text-muted">{c.date}</span> {c.description} <span className="text-muted">· {c.account_name}</span>
            </Link>
            <Money minor={c.amount_minor} currency={c.currency} />
          </li>
        ))}
        {s.charges.length > 24 && <li className="text-muted">…and {s.charges.length - 24} earlier</li>}
      </ul>
      {s.status !== "suggested" && (
        <ActionForm action={setSubscriptionAction} submitLabel="Save" className="mt-2 flex flex-wrap items-end gap-2">
          <input type="hidden" name="key" value={s.key} />
          <input type="hidden" name="status" value={s.status} />
          <input name="name" defaultValue={s.name} placeholder="Name" className="w-48" />
          <select name="cadence" defaultValue={s.cadence ?? ""}>
            <option value="">Work it out from the charges</option>
            {CADENCES.map((c) => <option key={c} value={c}>{CADENCE_LABEL[c]}</option>)}
          </select>
        </ActionForm>
      )}
    </details>
  );
}

function Row({ s, ccy, actions }: { s: SubscriptionView; ccy: string; actions: React.ReactNode }) {
  return (
    <tr className="border-t border-line align-top first:border-0">
      <td className="py-2 pr-3">
        <div className="font-medium">{s.name}</div>
        <div className="text-xs text-muted">
          {[s.category_name ?? "Uncategorized", s.account_name].join(" · ")}
        </div>
        <Details s={s} />
      </td>
      <td className="py-2 pr-3 text-sm">{s.cadence ? CADENCE_LABEL[s.cadence] : <span className="text-muted">Not sure yet</span>}</td>
      <td className="py-2 pr-3 text-right"><Money minor={s.amount_minor} currency={s.currency} /></td>
      <td className="py-2 pr-3 text-sm tabular">
        <div>{s.last_date}</div>
        {s.status === "active" && s.next_date && (
          <div className="text-xs text-muted">
            {s.overdue ? <Badge tone="warn">no charge since {s.last_date}</Badge> : <>next ≈ {s.next_date}</>}
          </div>
        )}
      </td>
      <td className="py-2 pr-3 text-right text-sm">
        {s.monthly_minor != null && s.status !== "cancelled" ? <Money minor={s.monthly_minor} currency={ccy} /> : <span className="text-muted">—</span>}
      </td>
      <td className="py-2 text-right">
        <div className="flex flex-col items-end gap-1">{actions}</div>
      </td>
    </tr>
  );
}

function Table({ rows, ccy, actions, dateLabel = "Last charge" }: { rows: SubscriptionView[]; ccy: string; actions: (s: SubscriptionView) => React.ReactNode; dateLabel?: string }) {
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-left text-xs text-muted">
          <th className="pb-1 pr-3 font-normal">Name</th>
          <th className="pb-1 pr-3 font-normal">How often</th>
          <th className="pb-1 pr-3 text-right font-normal">Amount</th>
          <th className="pb-1 pr-3 font-normal">{dateLabel}</th>
          <th className="pb-1 pr-3 text-right font-normal">Per month ({ccy})</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {rows.map((s) => <Row key={s.key} s={s} ccy={ccy} actions={actions(s)} />)}
      </tbody>
    </table>
  );
}

export default async function SubscriptionsPage() {
  await connection();
  const ccy = await getDisplayCurrency();
  const subs = listSubscriptions({ currency: ccy });

  return (
    <>
      <PageHeader
        title="Subscriptions"
        subtitle={`Recurring charges found in your transactions, with costs in ${ccy}. They're still ordinary transactions: categorize and budget them as usual.`}
      />

      <div className="mb-4 grid grid-cols-3 gap-4">
        <Stat label="Per month" minor={subs.monthly_total_minor} currency={ccy} />
        <Stat label="Per year" minor={subs.yearly_total_minor} currency={ccy} />
        <div className="rounded-lg border border-line bg-surface p-4">
          <div className="text-xs text-muted">Subscriptions</div>
          <div className="mt-1 text-2xl font-semibold">{subs.active.length}</div>
          {subs.uncounted > 0 && <div className="text-xs text-muted">{subs.uncounted} not in the totals: set how often they charge</div>}
        </div>
      </div>

      <div className="space-y-4">
        <Card title="Your subscriptions">
          {subs.active.length === 0 ? (
            <Empty>None yet. Confirm the ones found below, or open any transaction and choose “Track as a subscription”.</Empty>
          ) : (
            <Table rows={subs.active} ccy={ccy} actions={(s) => <Decide s={s} status="cancelled" label="I cancelled it" />} />
          )}
        </Card>

        {subs.suggested.length > 0 && (
          <Card title={<>Found in your transactions <Badge tone="warn">{subs.suggested.length}</Badge></>}>
            <p className="mb-2 text-xs text-muted">Charges that repeat on a schedule at about the same amount. Confirm the ones that are subscriptions.</p>
            <Table
              rows={subs.suggested}
              ccy={ccy}
              actions={(s) => (
                <>
                  <Decide s={s} status="active" label="It's a subscription" />
                  <Decide s={s} status="ignored" label="Not a subscription" />
                </>
              )}
            />
          </Card>
        )}

        {subs.cancelled.length > 0 && (
          <Card title="Cancelled">
            <Table
              rows={subs.cancelled}
              ccy={ccy}
              dateLabel="Last charge"
              actions={(s) => (
                <>
                  {s.charged_after_cancel && <Badge tone="bad">charged after you cancelled</Badge>}
                  <Decide s={s} status="active" label="Still have it" />
                </>
              )}
            />
          </Card>
        )}

        {subs.ignored.length > 0 && (
          <details className="text-sm">
            <summary className="cursor-pointer text-muted">Not subscriptions ({subs.ignored.length})</summary>
            <ul className="mt-2 space-y-1">
              {subs.ignored.map((s) => (
                <li key={s.key} className="flex items-center justify-between gap-2">
                  <span>{s.name}</span>
                  <Decide s={s} status="clear" label="Suggest it again" />
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </>
  );
}
