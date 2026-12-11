import Link from "next/link";
import { connection } from "next/server";
import { Badge, Card, Empty, PageHeader } from "@/components/ui";
import { listImports } from "@/lib/import/pipeline";
import { listAccounts } from "@/lib/services/accounts";

export default async function ImportPage() {
  await connection();
  const accounts = listAccounts().filter((a) => !a.archived);
  const imports = listImports();

  return (
    <>
      <PageHeader
        title="Import statements"
        subtitle="Claude Code reads the file; the app then checks every row against the file and the statement balances before anything is saved."
      />
      <Card title="Import with Claude Code">
        {accounts.length === 0 ? (
          <Empty>
            Create the <Link href="/accounts" className="underline">account</Link> first.
          </Empty>
        ) : (
          <>
            <p className="text-sm">
              Open Claude Code in this project folder (the finance MCP server is registered in <code>.mcp.json</code>) and ask:
            </p>
            <pre className="mt-2 rounded-md bg-background p-3 text-xs">Import ~/Downloads/amex-nov.pdf into my Amex account</pre>
            <p className="mt-2 text-xs text-muted">
              Claude reads the file, the app checks the rows, and the import shows up below as &ldquo;needs review&rdquo;. Nothing is added to your accounts until you commit it.
            </p>
          </>
        )}
      </Card>

      <Card title="Imports" className="mt-4">
        {imports.length === 0 ? (
          <Empty>Nothing imported yet.</Empty>
        ) : (
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-muted">
              <tr>
                <th className="pb-2 font-medium">File</th>
                <th className="pb-2 font-medium">Account</th>
                <th className="pb-2 font-medium">Period</th>
                <th className="pb-2 font-medium">Rows</th>
                <th className="pb-2 font-medium">Parsed by</th>
                <th className="pb-2 font-medium">Checks</th>
                <th className="pb-2 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {imports.map((i) => (
                <tr key={i.id} className="border-t border-line">
                  <td className="py-1.5">
                    <Link href={`/import/${i.id}`} className="hover:underline">{i.file_name}</Link>{" "}
                    <a href={`/import/${i.id}/original`} target="_blank" rel="noreferrer" className="text-xs text-muted underline">original</a>
                  </td>
                  <td className="py-1.5">{i.account_name}</td>
                  <td className="py-1.5 tabular text-muted">{i.statement_start ? `${i.statement_start} → ${i.statement_end}` : "—"}</td>
                  <td className="py-1.5 tabular">{i.row_count}</td>
                  <td className="py-1.5 text-muted">{i.parser === "manual" ? "Manual" : "Claude"}</td>
                  <td className="py-1.5">{i.validation_passed ? <Badge tone="good">passed</Badge> : <Badge tone="bad">failed</Badge>}</td>
                  <td className="py-1.5">
                    <Badge tone={i.status === "staged" ? "warn" : i.status === "committed" ? "good" : "neutral"}>
                      {i.status === "staged" ? "needs review" : i.status}
                    </Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}
