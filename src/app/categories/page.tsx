import { connection } from "next/server";
import { createCategoryAction, createRuleAction, deleteRuleAction } from "@/app/actions";
import { ActionForm, Field } from "@/components/forms";
import { btn, Card, Empty, PageHeader } from "@/components/ui";
import { listAccounts } from "@/lib/services/accounts";
import { listCategories, listProperties } from "@/lib/services/catalog";
import { listPeople } from "@/lib/services/people";
import { describeRule, listRules } from "@/lib/services/rules";

export default async function CategoriesPage() {
  await connection();
  const categories = listCategories();
  const parents = categories.filter((c) => c.parent_id == null);
  const rules = listRules();
  const accounts = listAccounts();
  const people = listPeople();
  const properties = listProperties();

  return (
    <>
      <PageHeader title="Categories & rules" subtitle="Rules are decisions you've made about transactions: they apply to every import, and Claude follows them." />
      <div className="grid grid-cols-2 gap-4">
        <div className="space-y-4">
          <Card title="New rule">
            <ActionForm action={createRuleAction} submitLabel="Save rule" className="space-y-3">
              <p className="text-xs text-muted">
                A rule is a decision: matching transactions always get what it sets, on every import. Claude suggests the rest, and
                you can still change any row in review.
              </p>
              <div className="text-xs font-medium uppercase tracking-wide text-muted">When</div>
              <div className="grid grid-cols-[110px_1fr] gap-2">
                <Field label="Description">
                  <select name="match_type" defaultValue="contains"><option>contains</option><option>equals</option><option>regex</option></select>
                </Field>
                <Field label="Text (any case)"><input name="pattern" required placeholder="UBER EATS" /></Field>
              </div>
              <div className="grid grid-cols-4 gap-2">
                <Field label="Account" className="col-span-2">
                  <select name="account_id" defaultValue="">
                    <option value="">Any account</option>
                    {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </select>
                </Field>
                <Field label="Money">
                  <select name="direction" defaultValue="">
                    <option value="">In or out</option>
                    <option value="out">Out</option>
                    <option value="in">In</option>
                  </select>
                </Field>
                <div />
                <Field label="Amount from"><input name="amount_min" inputMode="decimal" placeholder="any" /></Field>
                <Field label="to"><input name="amount_max" inputMode="decimal" placeholder="any" /></Field>
              </div>
              <div className="text-xs font-medium uppercase tracking-wide text-muted">Set (leave blank to leave alone)</div>
              <Field label="Category">
                <select name="category_id" defaultValue="">
                  <option value="">—</option>
                  {categories.map((c) => <option key={c.id} value={c.id}>{c.full_name}{c.kind === "transfer" ? " (transfer, not spending)" : ""}</option>)}
                </select>
              </Field>
              <Field label="Rename description to"><input name="set_merchant" placeholder="Uber Eats" /></Field>
              <div className="grid grid-cols-2 gap-2">
                <Field label="Who">
                  <select name="set_person" defaultValue="">
                    <option value="">—</option>
                    <option value="joint">Joint</option>
                    {people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </Field>
                <Field label="Property">
                  <select name="set_property_id" defaultValue="">
                    <option value="">—</option>
                    {properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </Field>
              </div>
              <Field label="Note"><input name="set_notes" placeholder="e.g. Unit 2" /></Field>
              <Field label="Existing transactions">
                <select name="apply_existing" defaultValue="uncategorized">
                  <option value="uncategorized">Apply to uncategorized matches</option>
                  <option value="all">Apply to all matches (overwrite)</option>
                  <option value="no">Leave existing ones alone</option>
                </select>
              </Field>
            </ActionForm>
          </Card>
          <Card title={`Rules (${rules.length})`}>
            {rules.length === 0 ? (
              <Empty>No rules yet.</Empty>
            ) : (
              <ul className="space-y-1 text-sm">
                {rules.map((r) => (
                  <li key={r.id} className="flex items-baseline justify-between gap-2 border-t border-line pt-1 first:border-0">
                    <span>{describeRule(r)}</span>
                    <ActionForm action={deleteRuleAction} submitLabel="delete" pendingLabel="…" compact buttonClassName="text-xs text-muted underline">
                      <input type="hidden" name="rule_id" value={r.id} />
                    </ActionForm>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
        <div className="space-y-4">
          <Card title="New category">
            <form action={createCategoryAction} className="flex flex-wrap items-end gap-2">
              <Field label="Name"><input name="name" required /></Field>
              <Field label="Under">
                <select name="parent_id" defaultValue="">
                  <option value="">(top level)</option>
                  {parents.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </Field>
              <Field label="Kind (top level only)">
                <select name="kind" defaultValue="expense"><option>expense</option><option>income</option><option>transfer</option></select>
              </Field>
              <button className={btn}>Add</button>
            </form>
          </Card>
          <Card title="Categories">
            <ul className="columns-2 text-sm">
              {parents.map((p) => (
                <li key={p.id} className="mb-3 break-inside-avoid">
                  <div className="font-medium">{p.name} <span className="text-xs text-muted">{p.kind}</span></div>
                  <ul className="ml-3 text-muted">
                    {categories.filter((c) => c.parent_id === p.id).map((c) => <li key={c.id}>{c.name}</li>)}
                  </ul>
                </li>
              ))}
            </ul>
          </Card>
        </div>
      </div>
    </>
  );
}
