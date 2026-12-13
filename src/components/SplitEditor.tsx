"use client";

import { useState } from "react";
import { splitTransactionAction } from "@/app/actions";
import { formatMoney } from "@/lib/money";
import { ActionForm, Field } from "./forms";
import { btnSecondary } from "./ui";

type Option = { id: number; name: string };
type Candidate = { id: number; date: string; amount_minor: number; currency: string; account_name: string; description: string };
type Row = { amount: string; category_id: string; property_id: string; person: string; notes: string; transfer_to: string };
type Existing = {
  amount_minor: number;
  category_id: number | null;
  property_id: number | null;
  person_id: number | null;
  notes: string | null;
  transfer_to: number | null;
};

const cents = (s: string) => Math.round(Number(s.replace(/[$,\s]/g, "") || "0") * 100);

/**
 * Splits a transaction into parts. Amounts are entered in the transaction's direction (a $2,000
 * payment splits into 1600 and 400); a minus sign makes a part go the other way.
 */
export function SplitEditor({
  transactionId,
  amountMinor,
  currency,
  personId,
  parts,
  categories,
  properties,
  people,
  candidates,
}: {
  transactionId: number;
  amountMinor: number;
  currency: "CAD" | "USD";
  personId: number | null;
  parts: Existing[];
  categories: (Option & { full_name: string })[];
  properties: Option[];
  people: Option[];
  candidates: Candidate[];
}) {
  const sign = amountMinor < 0 ? -1 : 1;
  const blank = (amount = ""): Row => ({
    amount,
    category_id: "",
    property_id: "",
    person: personId == null ? "joint" : String(personId),
    notes: "",
    transfer_to: "",
  });
  const initial: Row[] = parts.length
    ? parts.map((p) => ({
        amount: ((sign * p.amount_minor) / 100).toFixed(2),
        category_id: p.category_id == null ? "" : String(p.category_id),
        property_id: p.property_id == null ? "" : String(p.property_id),
        person: p.person_id == null ? "joint" : String(p.person_id),
        notes: p.notes ?? "",
        transfer_to: p.transfer_to == null ? "" : String(p.transfer_to),
      }))
    : [blank(((sign * amountMinor) / 100).toFixed(2)), blank()];
  const [rows, setRows] = useState<Row[]>(initial);
  const set = (i: number, patch: Partial<Row>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const remaining = sign * amountMinor - rows.reduce((s, r) => s + cents(r.amount), 0);

  return (
    <div className="space-y-3">
      <ActionForm action={splitTransactionAction} submitLabel={parts.length ? "Save split" : "Split"} className="space-y-2">
        <input type="hidden" name="id" value={transactionId} />
        <input type="hidden" name="sign" value={sign} />
        <input type="hidden" name="parts" value={JSON.stringify(rows)} />
        {rows.map((r, i) => (
          <div key={i} className="rounded-md border border-line p-3">
            <div className="flex items-center justify-between text-xs text-muted">
              <span>Part {i + 1}</span>
              {rows.length > 2 && (
                <button type="button" className="underline" onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}>
                  remove
                </button>
              )}
            </div>
            <div className="mt-2 grid grid-cols-[8rem_1fr] gap-2">
              <Field label="Amount">
                <input inputMode="decimal" className="tabular" value={r.amount} onChange={(e) => set(i, { amount: e.target.value })} />
              </Field>
              <Field label="Category, or the other side of a transfer" className="min-w-0">
                <select
                  value={r.transfer_to ? `t${r.transfer_to}` : r.category_id ? `c${r.category_id}` : ""}
                  onChange={(e) => {
                    const v = e.target.value;
                    set(i, { category_id: v.startsWith("c") ? v.slice(1) : "", transfer_to: v.startsWith("t") ? v.slice(1) : "" });
                  }}
                >
                  <option value="">Uncategorized</option>
                  <optgroup label="Category">
                    {categories.map((c) => <option key={c.id} value={`c${c.id}`}>{c.full_name}</option>)}
                  </optgroup>
                  {candidates.length > 0 && (
                    <optgroup label="Transfer: the other side is">
                      {candidates.map((c) => (
                        <option key={c.id} value={`t${c.id}`}>
                          {c.date} · {c.account_name} · {formatMoney(c.amount_minor, c.currency)} · {c.description}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </Field>
            </div>
            <div className="mt-2 grid grid-cols-[1fr_1fr_2fr] gap-2">
              <Field label="Property" className="min-w-0">
                <select value={r.property_id} onChange={(e) => set(i, { property_id: e.target.value })}>
                  <option value="">—</option>
                  {properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </Field>
              <Field label="Who" className="min-w-0">
                <select value={r.person} onChange={(e) => set(i, { person: e.target.value })}>
                  <option value="joint">Joint</option>
                  {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </Field>
              <Field label="Notes" className="min-w-0">
                <input value={r.notes} onChange={(e) => set(i, { notes: e.target.value })} />
              </Field>
            </div>
          </div>
        ))}
        <div className="flex items-center gap-3 text-sm">
          <button type="button" className={btnSecondary} onClick={() => setRows((rs) => [...rs, blank(remaining > 0 ? (remaining / 100).toFixed(2) : "")])}>
            Add a part
          </button>
          <span className={remaining === 0 ? "text-muted" : "text-neg"}>
            {remaining === 0 ? "The parts add up to the transaction." : `${formatMoney(Math.abs(remaining), currency)} ${remaining > 0 ? "still to assign" : "too much"}`}
          </span>
        </div>
      </ActionForm>
      {parts.length > 0 && (
        <ActionForm action={splitTransactionAction} submitLabel="Remove the split" buttonClassName={btnSecondary} className="text-sm">
          <input type="hidden" name="id" value={transactionId} />
          <input type="hidden" name="parts" value="[]" />
        </ActionForm>
      )}
    </div>
  );
}
