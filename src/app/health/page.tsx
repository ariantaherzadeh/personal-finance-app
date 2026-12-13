import Link from "next/link";
import { connection } from "next/server";
import { acceptHistoryChangesAction, runHealthCheckAction } from "@/app/actions";
import { ActionForm } from "@/components/forms";
import { Badge, btnSecondary, Card, PageHeader } from "@/components/ui";
import { dailyHealth, type HealthIssue } from "@/lib/services/health";

const CHECKS: { key: HealthIssue["check"]; title: string; what: string }[] = [
  {
    key: "statements",
    title: "Statements still add up",
    what: "Every imported statement: its opening balance plus the transactions now in the app for its dates equals its closing balance, and that closing balance is still the one recorded for its last day.",
  },
  {
    key: "history",
    title: "Past months haven't moved",
    what: "Each account's balance and your net worth at the end of every closed month are recorded the first time they're checked. A figure that later changes while nothing it's calculated from changed means the calculation changed.",
  },
  {
    key: "integrity",
    title: "The data is consistent",
    what: "Transfers have both sides, split transactions' parts add up to them, amounts are whole cents in their account's currency, nothing points at a missing row, and the protection that stops past transactions being rewritten is in place.",
  },
];

export default async function HealthPage() {
  await connection();
  const run = dailyHealth();
  const ranAt = new Date(run.ran_at).toLocaleString("en-CA", { dateStyle: "medium", timeStyle: "short" });

  return (
    <>
      <PageHeader
        title="Data checks"
        subtitle={`Is the app still telling the truth? Checked daily against your statements and past results (last run ${ranAt})`}
        actions={<ActionForm action={runHealthCheckAction} submitLabel="Check now" pendingLabel="Checking…" compact buttonClassName={btnSecondary} />}
      />

      <p className="mb-4 text-sm">
        {run.issues.length === 0 ? (
          <><Badge tone="good">All good</Badge> Checked {run.summary.statements} statement(s) and {run.summary.checkpoints} month-end figure(s) across {run.summary.accounts} account(s).</>
        ) : (
          <><Badge tone="bad">{run.issues.length} problem{run.issues.length === 1 ? "" : "s"}</Badge> Figures for the dates below may be wrong. Nothing has been changed; fix the cause, or ask Claude to look into it.</>
        )}
      </p>

      <div className="space-y-4">
        {CHECKS.map((c) => {
          const issues = run.issues.filter((i) => i.check === c.key);
          return (
            <Card key={c.key} title={<>{c.title} {issues.length ? <Badge tone="bad">{issues.length}</Badge> : <Badge tone="good">OK</Badge>}</>}>
              <p className="mb-2 text-xs text-muted">{c.what}</p>
              {issues.length > 0 && (
                <ul className="space-y-2 text-sm">
                  {issues.map((i, n) => (
                    <li key={n} className="border-t border-line pt-2 first:border-0">
                      <div className="font-medium">
                        {i.account_id != null ? (
                          <Link href={`/transactions?account=${i.account_id}`} className="hover:underline">{i.title}</Link>
                        ) : (
                          i.title
                        )}
                      </div>
                      <div className="text-muted">{i.detail}</div>
                    </li>
                  ))}
                </ul>
              )}
              {c.key === "history" && issues.length > 0 && (
                <div className="mt-3 border-t border-line pt-3 text-sm">
                  <p className="mb-2 text-muted">
                    Only if a change in how figures are calculated was intended (a fix), record the new figures as correct. Otherwise
                    it&apos;s a bug: leave this and have it fixed.
                  </p>
                  <ActionForm action={acceptHistoryChangesAction} submitLabel="Accept the new figures" pendingLabel="Accepting…" buttonClassName={btnSecondary} />
                </div>
              )}
            </Card>
          );
        })}
      </div>
    </>
  );
}
