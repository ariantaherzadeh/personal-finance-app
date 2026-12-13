"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { bulkEditAction, setCategoryAction, setPersonAction, unlinkTransferAction } from "@/app/actions";
import type { TransactionRow } from "@/lib/services/transactions";
import { formatMoney } from "@/lib/money";
import { btn } from "./ui";

type Option = { id: number; name: string };

export function TransactionTable({
  rows,
  categories,
  groups,
  properties,
  people,
}: {
  people: Option[];
  rows: TransactionRow[];
  categories: (Option & { full_name: string; parent_id: number | null })[];
  groups: Option[];
  properties: Option[];
}) {
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [, startTransition] = useTransition();
  const all = rows.length > 0 && selected.size === rows.length;

  const toggle = (id: number) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  return (
    <div>
      {selected.size > 0 && (
        <form
          action={async (f) => {
            await bulkEditAction(f);
            setSelected(new Set());
          }}
          className="sticky top-0 z-10 mb-3 flex flex-wrap items-end gap-2 rounded-lg border border-line bg-surface p-3 text-sm shadow-sm"
        >
          {[...selected].map((id) => <input key={id} type="hidden" name="ids" value={id} />)}
          <span className="self-center font-medium">{selected.size} selected</span>
          <select name="category_id" defaultValue="">
            <option value="">Category: unchanged</option>
            <option value="__none__">Clear category</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.full_name}</option>)}
          </select>
          <select name="person" defaultValue="">
            <option value="">Who: unchanged</option>
            <option value="joint">Joint</option>
            {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <select name="group_add" defaultValue="">
            <option value="">Add to trip/group…</option>
            {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
          <select name="group_remove" defaultValue="">
            <option value="">Remove from group…</option>
            {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
          {properties.length > 0 && (
            <select name="property_id" defaultValue="">
              <option value="">Property: unchanged</option>
              <option value="__none__">Not a property</option>
              {properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          )}
          <input name="notes" placeholder="Set note (optional)" />
          <button className={btn}>Apply</button>
          <button type="button" className="text-muted hover:text-foreground" onClick={() => setSelected(new Set())}>
            Cancel
          </button>
        </form>
      )}
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-muted">
          <tr>
            <th className="w-6 pb-2">
              <input type="checkbox" checked={all} onChange={() => setSelected(all ? new Set() : new Set(rows.map((r) => r.id)))} />
            </th>
            <th className="pb-2 font-medium">Date</th>
            <th className="pb-2 font-medium">Description</th>
            <th className="pb-2 font-medium">Account</th>
            <th className="pb-2 font-medium">Who</th>
            <th className="pb-2 font-medium">Category</th>
            <th className="pb-2 font-medium">Tags</th>
            <th className="pb-2 text-right font-medium">Amount</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className={`border-t border-line align-top ${selected.has(r.id) ? "bg-accent/5" : ""}`}>
              <td className="py-1.5"><input type="checkbox" checked={selected.has(r.id)} onChange={() => toggle(r.id)} /></td>
              <td className="py-1.5 tabular whitespace-nowrap text-muted">{r.date}</td>
              <td className="py-1.5">
                <Link href={`/transactions/${r.id}`} className="hover:underline">{r.merchant ?? r.description_raw}</Link>
                {r.merchant && <div className="text-xs text-muted">{r.description_raw}</div>}
                {r.notes && <div className="line-clamp-2 text-xs whitespace-pre-line italic text-muted" title={r.notes}>{r.notes}</div>}
              </td>
              <td className="py-1.5 text-muted">{r.account_name}</td>
              <td className="py-1.5">
                <select
                  className="py-0.5 text-xs"
                  value={r.person_id ?? "joint"}
                  onChange={(e) => {
                    const v = e.target.value;
                    startTransition(() => setPersonAction(r.id, v === "joint" ? null : Number(v)));
                  }}
                >
                  <option value="joint">Joint</option>
                  {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </td>
              <td className="py-1.5">
                {r.part_count > 0 ? (
                  <Link href={`/transactions/${r.id}`} className="text-xs text-muted underline">Split into {r.part_count} parts</Link>
                ) : r.transfer_id ? (
                  <form action={unlinkTransferAction} className="flex items-center gap-1">
                    <input type="hidden" name="id" value={r.id} />
                    <span className="text-xs text-muted">Transfer</span>
                    <button className="text-xs text-muted underline" title="Unlink transfer">unlink</button>
                  </form>
                ) : (
                  <select
                    className={`max-w-48 py-0.5 text-xs ${r.category_id ? "" : "border-amber-500/60"}`}
                    value={r.category_id ?? ""}
                    onChange={(e) => {
                      const v = e.target.value;
                      startTransition(() => setCategoryAction(r.id, v ? Number(v) : null));
                    }}
                  >
                    <option value="">Uncategorized</option>
                    {categories.map((c) => <option key={c.id} value={c.id}>{c.full_name}</option>)}
                  </select>
                )}
              </td>
              <td className="py-1.5 text-xs text-muted">
                {[r.group_names, r.property_name].filter(Boolean).join(" · ")}
              </td>
              <td className={`py-1.5 text-right tabular whitespace-nowrap ${r.amount_minor < 0 ? "" : "text-pos"}`}>
                {formatMoney(r.amount_minor, r.currency, { sign: r.amount_minor > 0 })}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
