import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { commitImportAction, discardImportAction, rematchImportAction, updateStagedRowAction } from "@/app/actions";
import { ActionForm, Field } from "@/components/forms";
import { Badge, btn, btnSecondary, Card, Money, PageHeader } from "@/components/ui";
import { getImport } from "@/lib/import/pipeline";
import type { CheckStatus } from "@/lib/import/types";
import { getAccount } from "@/lib/services/accounts";
import { listPeople } from "@/lib/services/people";
import { listCategories, listProperties } from "@/lib/services/catalog";
import { lockedFields, statementFacts, transferCandidates, type ReviewField, type TransferCandidate } from "@/lib/import/review";
import { describeRule, listRules } from "@/lib/services/rules";
import { getSqlite } from "@/db/client";

const FIELD_NAMES: Record<ReviewField, string> = {
  category: "Category",
  merchant: "Description",
  person: "Who",
  property: "Property",
  notes: "Notes",
  link: "Transfer link",
};

const fmt = (minor: number, currency: string) => (minor / 100).toLocaleString("en-CA", { style: "currency", currency, signDisplay: "always" });

function linkLabel(o: Pick<TransferCandidate, "account_name" | "date" | "amount_minor" | "currency" | "description" | "one_sided">) {
  return `${o.account_name} · ${o.date} · ${fmt(o.amount_minor, o.currency)} · ${o.description}${o.one_sided ? " (marked as a transfer, other side missing)" : ""}`;
}

const TONE: Record<CheckStatus, "good" | "bad" | "warn" | "neutral"> = { pass: "good", fail: "bad", warn: "warn", skip: "neutral" };

export default async function ImportReview({ params, searchParams }: PageProps<"/import/[id]">) {
  await connection();
  const id = Number((await params).id);
  const { notice, error } = await searchParams;
  let data;
  try {
    data = getImport(id);
  } catch {
    notFound();
  }
  const { import: imp, validation, rows } = data;
  const account = getAccount(imp.account_id);
  const categories = listCategories();
  const categoryNames = new Map(categories.map((c) => [c.id, c.full_name]));
  const people = listPeople();
  const peopleNames = new Map(people.map((p) => [p.id, p.name]));
  const properties = listProperties();
  const propertyNames = new Map(properties.map((p) => [p.id, p.name]));
  const rules = new Map(listRules().map((r) => [r.id, r]));
  const facts = statementFacts(id);
  const candidates = imp.status === "staged" ? transferCandidates(id) : new Map<number, TransferCandidate[]>();
  // Links Claude or you chose that aren't among the automatic matches (e.g. a fee changed the amount).
  const linked = new Map(
    (
      getSqlite()
        .prepare(
          `SELECT t.id, a.name AS account_name, t.date, t.amount_minor, t.currency, COALESCE(t.merchant, t.description_raw) AS description, 0 AS one_sided
           FROM transactions t JOIN accounts a ON a.id = t.account_id
           WHERE t.id IN (SELECT link_transaction_id FROM staged_transactions WHERE import_id = ?)`,
        )
        .all(id) as (TransferCandidate & { id: number })[]
    ).map((t) => [t.id, t]),
  );
  const showCards = rows.some((r) => r.card_last4 || r.cardholder);
  const included = rows.filter((r) => r.include);
  const sum = included.reduce((s, r) => s + r.amount_minor, 0);
  const dupes = rows.filter((r) => r.is_duplicate).length;
  const waiting = rows.filter((r) => r.include && r.needs_input).length;
  const staged = imp.status === "staged";

  return (
    <>
      <PageHeader
        title={imp.file_name}
        subtitle={
          <>
            Into <Link href={`/accounts/${account.id}`} className="underline">{account.name}</Link> · {imp.statement_start ? `${imp.statement_start} → ${imp.statement_end}` : "no period shown"} ·{" "}
            parsed by Claude · <Badge tone={staged ? "warn" : "neutral"}>{imp.status}</Badge> ·{" "}
            <a href={`/import/${id}/original`} target="_blank" rel="noreferrer" className="underline">Open original</a>
          </>
        }
        actions={
          staged && (
            <div className="flex gap-2">
              <form action={rematchImportAction}>
                <input type="hidden" name="import_id" value={id} />
                <button className={btnSecondary} title="Re-run card and person matching after changing accounts or people">Re-match</button>
              </form>
              <form action={discardImportAction}>
                <input type="hidden" name="import_id" value={id} />
                <button className={btnSecondary}>Discard</button>
              </form>
              <form action={commitImportAction}>
                <input type="hidden" name="import_id" value={id} />
                {!validation?.passed && <input type="hidden" name="force" value="1" />}
                <button className={btn}>
                  {validation?.passed ? `Commit ${included.length} transactions` : `Commit anyway (checks failed)`}
                </button>
              </form>
            </div>
          )
        }
      />

      {typeof error === "string" && staged && (
        <div className="mb-4 rounded-md border border-red-500/50 bg-red-500/10 p-3 text-sm">
          Nothing was saved. {error}
        </div>
      )}
      {notice === "new-duplicates" && staged && (
        <div className="mb-4 rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm">
          Nothing was saved. Some rows are now duplicates of transactions saved after this import was staged, for example
          from an overlapping statement. They&apos;re marked below and excluded. Check the list, then commit again.
        </div>
      )}
      <div className="grid grid-cols-[minmax(0,1fr)_300px] items-start gap-4">
        <Card title={`${rows.length} rows, oldest first · ${included.length} to import · ${dupes} already in the account${waiting ? ` · ${waiting} need your input` : ""}`}>
          <div>
            {rows.map((r) => {
              const locked = lockedFields(r, facts);
              const rule = r.rule_id ? rules.get(r.rule_id) : undefined;
              const options = candidates.get(r.id) ?? [];
              const current = r.link_transaction_id && !options.some((o) => o.id === r.link_transaction_id) ? linked.get(r.link_transaction_id) : undefined;
              // Remount the uncontrolled inputs after each save so they show what was saved.
              const key = JSON.stringify([r.include, r.suggested_category_id, r.merchant, r.person_id, r.property_id, r.notes, r.link_transaction_id]);
              return (
                <div key={r.id} className={`border-t border-line py-3 first:border-0 ${r.include ? "" : "opacity-55"}`}>
                  <div className="flex items-baseline gap-3">
                    <span className="w-24 shrink-0 tabular text-sm text-muted">{r.date}</span>
                    <span className="min-w-0 flex-1 text-sm">
                      <span className="font-mono">{r.description}</span>
                      {r.source_line && <span className="ml-1 text-xs text-muted">L{r.source_line}</span>}
                      {showCards && (r.card_last4 || r.cardholder) && (
                        <span className="ml-2 text-xs text-muted">{[r.card_last4 && `···${r.card_last4}`, r.cardholder].filter(Boolean).join(" · ")}</span>
                      )}{" "}
                      {r.is_duplicate ? <Badge tone="warn">already in the account</Badge> : null}{" "}
                      {r.needs_input ? <Badge tone="warn">needs your input</Badge> : null}
                    </span>
                    <span className="text-right"><Money minor={r.amount_minor} currency={account.currency} sign /></span>
                    <span className="w-24 text-right text-xs text-muted">
                      {r.balance_after_minor != null && <Money minor={r.balance_after_minor} currency={account.currency} />}
                    </span>
                  </div>
                  {(rule || r.suggestion_reason) && (
                    <div className="mt-1 ml-27 space-y-0.5 text-xs text-muted">
                      {rule && <div>Rule: {describeRule(rule)}</div>}
                      {r.suggestion_reason && (
                        <div>
                          Claude{r.suggestion_confidence ? ` (${r.suggestion_confidence === "high" ? "sure" : r.suggestion_confidence === "medium" ? "fairly sure" : "unsure"})` : ""}: {r.suggestion_reason}
                        </div>
                      )}
                    </div>
                  )}
                  {staged ? (
                    <ActionForm key={key} action={updateStagedRowAction} submitLabel="Save" className="mt-2 ml-27">
                      <input type="hidden" name="import_id" value={id} />
                      <input type="hidden" name="staged_id" value={r.id} />
                      <div className="grid grid-cols-[auto_1.3fr_1.3fr_0.8fr_1fr] items-end gap-2 [&>*]:min-w-0 [&_input:not([type=checkbox])]:w-full [&_select]:w-full">
                        <label className="flex items-center gap-1.5 pb-1.5 text-sm">
                          <input type="checkbox" name="include" value="1" defaultChecked={!!r.include} /> Import
                        </label>
                        <Field label="Description">
                          <input name="merchant" defaultValue={r.merchant ?? ""} placeholder={r.description} />
                        </Field>
                        <Field label="Category">
                          <select name="category_id" defaultValue={r.suggested_category_id ?? ""}>
                            <option value="">Uncategorized</option>
                            {categories.map((c) => <option key={c.id} value={c.id}>{c.full_name}{c.kind === "transfer" ? " (transfer)" : ""}</option>)}
                          </select>
                        </Field>
                        <Field label="Who">
                          <select name="person" defaultValue={r.person_id ?? "joint"}>
                            <option value="joint">Joint</option>
                            {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                          </select>
                        </Field>
                        <Field label="Property">
                          <select name="property_id" defaultValue={r.property_id ?? ""}>
                            <option value="">—</option>
                            {properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                          </select>
                        </Field>
                      </div>
                      <div className="mt-2 grid grid-cols-[1.3fr_1fr] gap-2 [&>*]:min-w-0 [&_input:not([type=checkbox])]:w-full [&_select]:w-full">
                        <Field label="Other side of a transfer">
                          <select name="link_transaction_id" defaultValue={r.link_transaction_id ?? ""}>
                            <option value="">{options.length || current ? "Not linked" : "Not linked (nothing matching in your other accounts)"}</option>
                            {current && <option value={current.id}>{linkLabel(current)}</option>}
                            {options.map((o) => <option key={o.id} value={o.id}>{linkLabel(o)}</option>)}
                          </select>
                        </Field>
                        <Field label="Notes">
                          <input name="notes" defaultValue={r.notes ?? ""} placeholder="Anything worth remembering" />
                        </Field>
                      </div>
                      <p className="mt-1 text-xs text-muted">
                        {(["category", "merchant", "person", "property", "notes", "link"] as ReviewField[])
                          .filter((f) => locked.has(f))
                          .map((f) => `${FIELD_NAMES[f]} set by ${{ rule: "a rule", you: "you", card: "the card on the statement" }[locked.get(f)!]}`)
                          .join(" · ")}
                      </p>
                    </ActionForm>
                  ) : (
                    <div className="mt-1 ml-27 text-xs text-muted">
                      {[
                        r.include ? "Imported" : "Skipped",
                        r.merchant && `as "${r.merchant}"`,
                        r.suggested_category_id && categoryNames.get(r.suggested_category_id),
                        r.person_id ? peopleNames.get(r.person_id) : "Joint",
                        r.property_id && propertyNames.get(r.property_id),
                        r.link_transaction_id && `linked to #${r.link_transaction_id}`,
                        r.notes,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </Card>

        <div className="space-y-4">
          <Card title={validation?.passed ? "Checks passed" : "Checks failed"}>
            <ul className="space-y-2 text-sm">
              {validation?.checks.map((c) => (
                <li key={c.id}>
                  <div className="flex items-center gap-2">
                    <Badge tone={TONE[c.status]}>{c.status}</Badge>
                    <span>{c.label}</span>
                  </div>
                  <div className="mt-0.5 text-xs text-muted">{c.detail}</div>
                </li>
              ))}
            </ul>
          </Card>
          <Card title="Summary">
            <dl className="grid grid-cols-2 gap-y-1 text-sm">
              <dt className="text-muted">Opening</dt>
              <dd className="text-right">{imp.opening_balance_minor != null ? <Money minor={imp.opening_balance_minor} currency={account.currency} /> : "—"}</dd>
              <dt className="text-muted">Net of included rows</dt>
              <dd className="text-right"><Money minor={sum} currency={account.currency} sign /></dd>
              <dt className="text-muted">Closing</dt>
              <dd className="text-right">{imp.closing_balance_minor != null ? <Money minor={imp.closing_balance_minor} currency={account.currency} /> : "—"}</dd>
            </dl>
            {imp.parser_notes && <p className="mt-3 border-t border-line pt-3 text-xs text-muted">Parser notes: {imp.parser_notes}</p>}
          </Card>
        </div>
      </div>
    </>
  );
}
