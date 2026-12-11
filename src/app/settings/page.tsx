import { connection } from "next/server";
import { createPersonAction, setPersonAliasesAction, undoAction, updateFxAction } from "@/app/actions";
import { ActionForm } from "@/components/forms";
import { Badge, btnSecondary, Card, Empty, PageHeader } from "@/components/ui";
import { DB_PATH, getSqlite } from "@/db/client";
import { recentAudit, undoBlocker } from "@/lib/audit";
import { listPeople } from "@/lib/services/people";

export default async function SettingsPage({ searchParams }: PageProps<"/settings">) {
  await connection();
  const blockedId = Number((await searchParams).blocked);
  const blocked = blockedId ? undoBlocker(blockedId) : null;
  const fx = getSqlite().prepare(`SELECT count(*) AS n, min(date) AS first, max(date) AS last FROM fx_rates`).get() as {
    n: number;
    first: string | null;
    last: string | null;
  };
  const latest = fx.last
    ? (getSqlite().prepare(`SELECT rate FROM fx_rates WHERE date = ? AND base = 'USD'`).get(fx.last) as { rate: number })
    : null;
  const audit = recentAudit(100);
  const people = listPeople();

  return (
    <>
      <PageHeader title="Settings & history" />
      <div className="grid grid-cols-[1fr_340px] gap-4">
        <Card title="Change history" actions={<span className="text-xs text-muted">Changes by you (ui) and Claude (agent)</span>}>
          {blocked && (
            <div className="mb-3 rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm">{blocked}</div>
          )}
          {audit.length === 0 ? (
            <Empty>No changes yet.</Empty>
          ) : (
            <table className="w-full text-sm">
              <tbody>
                {audit.map((a) => (
                  <tr key={a.id} className={`border-t border-line first:border-0 ${a.undone ? "opacity-45" : ""}`}>
                    <td className="py-1.5 pr-2 tabular text-xs text-muted whitespace-nowrap">{a.at.slice(0, 16).replace("T", " ")}</td>
                    <td className="py-1.5 pr-2"><Badge tone={a.actor === "agent" ? "warn" : "neutral"}>{a.actor}</Badge></td>
                    <td className="py-1.5">{a.summary}</td>
                    <td className="py-1.5 text-right">
                      {a.undoable && !a.undone ? (
                        <form action={undoAction}>
                          <input type="hidden" name="audit_id" value={a.id} />
                          <button className="text-xs underline">undo</button>
                        </form>
                      ) : a.undone ? (
                        <span className="text-xs text-muted">undone</span>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
        <div className="space-y-4">
          <Card title="People">
            <p className="mb-3 text-xs text-muted">
              Transactions and accounts belong to one person or are joint. Statement names are how a person appears as cardholder on
              statements (e.g. their full name), so imports can tell whose card a row is on. A first name already matches.
            </p>
            <ul className="space-y-3">
              {people.map((p) => (
                <li key={p.id}>
                  <ActionForm action={setPersonAliasesAction} submitLabel="Save" className="flex items-end gap-2">
                    <input type="hidden" name="person_id" value={p.id} />
                    <label className="flex-1">
                      <span className="text-sm font-medium">{p.name}</span>
                      <input name="aliases" defaultValue={p.aliases ?? ""} placeholder="Statement names, comma-separated" className="mt-1 w-full" />
                    </label>
                  </ActionForm>
                </li>
              ))}
            </ul>
            <ActionForm action={createPersonAction} submitLabel="Add person" className="mt-4 flex items-end gap-2 border-t border-line pt-3">
              <input name="name" placeholder="Name" required className="flex-1" />
            </ActionForm>
          </Card>
          <Card title="Exchange rates (USD → CAD)">
            <p className="text-sm">
              {fx.n === 0 ? (
                <>No rates downloaded yet, so CAD/USD conversions can&apos;t run. Check the internet connection and fetch them.</>
              ) : (
                <>
                  {fx.n} daily Bank of Canada rates, {fx.first} to {fx.last}. Latest: 1 USD = {latest?.rate} CAD. Updated automatically every few hours.
                </>
              )}
            </p>
            <ActionForm action={updateFxAction} submitLabel="Fetch now" className="mt-2" />
          </Card>
          <Card title="Data">
            <p className="text-sm">Database file:</p>
            <code className="mt-1 block break-all text-xs text-muted">{DB_PATH}</code>
            <p className="mt-2 text-xs text-muted">Back up by copying the data folder (database and original statement files) somewhere safe.</p>
          </Card>
          <Card title="Claude access">
            <p className="text-sm">The MCP server is registered for Claude Code in this project&apos;s <code>.mcp.json</code>. See the README to add it to Claude Desktop.</p>
            <a className={`${btnSecondary} mt-2`} href="https://code.claude.com/docs/en/mcp" target="_blank" rel="noreferrer">MCP docs</a>
          </Card>
        </div>
      </div>
    </>
  );
}
