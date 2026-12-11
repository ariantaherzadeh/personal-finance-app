import {
  archiveAccountAction,
  deleteHoldingAction,
  recordHoldingAction,
  setPurityAction,
  updateAccountAction,
} from "@/app/actions";
import { ActionForm, Field } from "@/components/forms";
import { Badge, btnSecondary, Card, Empty, Money, PageHeader } from "@/components/ui";
import type { Metal } from "@/db/schema";
import { describeHolding, METAL_NAMES, PURITY_OPTIONS, UNIT_NAMES, purityLabel } from "@/lib/metals";
import { today, type AccountWithBalance } from "@/lib/services/accounts";
import { assetSummary, priceHistory, trackingStart } from "@/lib/services/assets";
import { listPeople } from "@/lib/services/people";

/** Page for a market-priced asset: what's held, what it's worth, purchases and sales, prices. */
export function MetalAccountPage({ account }: { account: AccountWithBalance & { price_symbol: Metal } }) {
  const s = assetSummary(account.id);
  const unit = account.price_unit!;
  const metal = METAL_NAMES[account.price_symbol];
  const prices = priceHistory(account.price_symbol, 10);
  const people = listPeople();
  const usd = (v: number) => `US$${Math.round(v).toLocaleString("en-CA")}`;
  const start = trackingStart(account);

  return (
    <>
      <PageHeader
        title={account.name}
        subtitle={`${describeHolding(s.quantity, account.price_symbol, unit, account.purity)} · valued in ${account.currency} · ${account.owner_name ?? "Joint"}`}
        actions={
          <div className="flex items-center gap-3">
            <span className="text-2xl font-semibold"><Money minor={s.value_minor} currency={account.currency} /></span>
            <form action={archiveAccountAction}>
              <input type="hidden" name="account_id" value={account.id} />
              <input type="hidden" name="archived" value={account.archived ? "0" : "1"} />
              <button className={btnSecondary}>{account.archived ? "Unarchive" : "Archive"}</button>
            </form>
          </div>
        }
      />
      <div className="grid grid-cols-[minmax(0,1fr)_320px] gap-4">
        <div className="space-y-4">
          {s.rate_missing && (
            <div className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
              No USD/CAD exchange rate yet, so this counts at what it cost for now. Fetch rates in Settings.
            </div>
          )}
          <Card title="Value">
            <dl className="grid grid-cols-[repeat(auto-fit,minmax(120px,1fr))] gap-4 text-sm">
              <div>
                <dt className="text-xs text-muted">Held</dt>
                <dd className="tabular">{Number(s.quantity.toFixed(4))} {UNIT_NAMES[unit]}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">{metal} price</dt>
                <dd className="tabular">
                  {s.price_usd == null ? <span className="text-muted">not downloaded yet</span> : <>{usd(s.price_usd)}/oz</>}
                  {s.price_date && s.price_date !== today() && <div className="text-xs text-muted">from {s.price_date}</div>}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Cost</dt>
                <dd>{s.cost_minor == null ? <span className="text-muted">a purchase price is missing</span> : <Money minor={s.cost_minor} currency={account.currency} />}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Gain / loss</dt>
                <dd>{s.gain_minor == null ? <span className="text-muted">—</span> : <Money minor={s.gain_minor} currency={account.currency} sign />}</dd>
              </div>
            </dl>
            <p className="mt-3 text-xs text-muted">
              Market value of the metal: quantity × purity ({purityLabel(account.purity)}) × price per troy ounce, converted at the
              Bank of Canada rate. Tracked since {start}, when it was added, at that day&apos;s price and every day after. If no
              price or exchange rate is available yet, it counts at what it cost. Cost uses the average price paid; a sale removes
              its share of the cost.
            </p>
          </Card>

          <Card title="Purchases and sales">
            {s.holdings.length === 0 ? (
              <Empty>None recorded.</Empty>
            ) : (
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-muted">
                  <tr>
                    <th className="pb-2 font-medium">Date</th>
                    <th className="pb-2 font-medium"></th>
                    <th className="pb-2 text-right font-medium">Quantity</th>
                    <th className="pb-2 text-right font-medium">Paid / received</th>
                    <th className="pb-2 font-medium"></th>
                  </tr>
                </thead>
                <tbody>
                  {s.holdings.map((h) => (
                    <tr key={h.id} className="border-t border-line">
                      <td className="py-1.5 tabular text-muted">{h.date}</td>
                      <td className="py-1.5">
                        <Badge tone={h.quantity > 0 ? "good" : "warn"}>{h.quantity > 0 ? "bought" : "sold"}</Badge>
                        {h.notes && <span className="ml-2 text-xs text-muted">{h.notes}</span>}
                      </td>
                      <td className="whitespace-nowrap py-1.5 pl-3 text-right tabular">{Math.abs(h.quantity)} {UNIT_NAMES[unit]}</td>
                      <td className="whitespace-nowrap py-1.5 pl-3 text-right">
                        {h.amount_minor == null ? <span className="text-muted">—</span> : <Money minor={h.amount_minor} currency={account.currency} />}
                      </td>
                      <td className="py-1.5 pl-3 text-right">
                        <ActionForm action={deleteHoldingAction} submitLabel="remove" pendingLabel="…" compact buttonClassName="text-xs text-muted underline">
                          <input type="hidden" name="holding_id" value={h.id} />
                        </ActionForm>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <p className="mt-3 text-xs text-muted">
              Paying for metal from a bank account shows there as a withdrawal: give it a transfer category (e.g. Internal Transfer)
              so it counts as moving money into this asset, not as spending.
            </p>
          </Card>
        </div>

        <div className="space-y-4">
          <Card title="Record a purchase or sale">
            <ActionForm action={recordHoldingAction} submitLabel="Save" className="space-y-3">
              <input type="hidden" name="account_id" value={account.id} />
              <div className="grid grid-cols-2 gap-2 [&>*]:min-w-0 [&_input]:w-full [&_select]:w-full">
                <Field label="Kind">
                  <select name="kind" defaultValue="buy"><option value="buy">Bought</option><option value="sell">Sold</option></select>
                </Field>
                <Field label="Date"><input type="date" name="date" defaultValue={today()} min={start} required /></Field>
                <Field label={`Quantity (${UNIT_NAMES[unit]})`}><input name="quantity" inputMode="decimal" required /></Field>
                <Field label={`Paid / received (${account.currency})`}><input name="amount" inputMode="decimal" /></Field>
              </div>
              <Field label="Note"><input name="notes" placeholder="e.g. 2 Maple Leaf coins" /></Field>
            </ActionForm>
          </Card>

          <Card title="Details">
            <ActionForm action={updateAccountAction} submitLabel="Save" className="space-y-3">
              <input type="hidden" name="account_id" value={account.id} />
              <Field label="Name"><input name="name" defaultValue={account.name} required /></Field>
              <Field label="Owner">
                <select name="owner" defaultValue={account.owner_person_id ?? "joint"}>
                  <option value="joint">Joint</option>
                  {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </Field>
            </ActionForm>
            <ActionForm action={setPurityAction} submitLabel="Save purity" className="mt-3 space-y-3 border-t border-line pt-3">
              <input type="hidden" name="account_id" value={account.id} />
              <Field label="Purity">
                <select name="purity" defaultValue={PURITY_OPTIONS.find((o) => o.value && account.purity != null && Math.abs(Number(o.value) - account.purity) < 1e-4)?.value ?? (account.purity == null ? "" : String(account.purity))}>
                  {PURITY_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  {account.purity != null && !PURITY_OPTIONS.some((o) => o.value && Math.abs(Number(o.value) - account.purity!) < 1e-4) && (
                    <option value={String(account.purity)}>{account.purity}</option>
                  )}
                </select>
              </Field>
            </ActionForm>
          </Card>

          <Card title={`${metal} prices`}>
            {prices.length === 0 ? (
              <Empty>None yet. Today&apos;s price downloads automatically every few hours (Settings → Fetch now to get it now).</Empty>
            ) : (
              <ul className="space-y-1 text-sm">
                {prices.map((p) => (
                  <li key={p.date} className="flex justify-between">
                    <span className="tabular text-muted">{p.date} {p.source === "manual" && <Badge>entered</Badge>}</span>
                    <span className="tabular">{usd(p.price_usd)}/oz</span>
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
