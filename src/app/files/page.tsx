import Link from "next/link";
import { connection } from "next/server";
import { Card, Empty, PageHeader } from "@/components/ui";
import { listStoredFiles, type StoredFile } from "@/lib/files";

function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export default async function FilesPage() {
  await connection();
  const files = listStoredFiles();
  const byFolder = new Map<string, StoredFile[]>();
  for (const f of files) {
    const folder = f.account_name ?? "Other";
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), f]);
  }

  return (
    <>
      <PageHeader
        title="Files"
        subtitle={
          <>
            A copy of every statement and file you gave Claude, kept on this computer in <code>data/statements/</code> (one folder per
            account, named by the date it covers). It&apos;s never committed to git.
          </>
        }
      />
      {files.length === 0 ? (
        <Card>
          <Empty>
            No files yet. Statements are kept when Claude imports them; ask Claude to keep any other file, e.g. &ldquo;keep this T4&rdquo;.
          </Empty>
        </Card>
      ) : (
        <div className="space-y-4">
          {[...byFolder].map(([folder, list]) => (
            <Card key={folder} title={`${folder} · ${list.length} file${list.length === 1 ? "" : "s"}`}>
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-muted">
                  <tr>
                    <th className="pb-2 font-medium">File</th>
                    <th className="pb-2 font-medium">Covers to</th>
                    <th className="pb-2 font-medium">Note</th>
                    <th className="pb-2 text-right font-medium">Size</th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((f) => (
                    <tr key={f.id} className="border-t border-line">
                      <td className="py-1.5">
                        <a href={`/files/${f.id}`} target="_blank" rel="noreferrer" className="hover:underline">
                          {f.original_name}
                        </a>
                        <div className="text-xs text-muted">{f.path}</div>
                      </td>
                      <td className="py-1.5 tabular text-muted">{f.period_end ?? "—"}</td>
                      <td className="py-1.5 text-muted">{f.note ?? ""}</td>
                      <td className="py-1.5 text-right tabular text-muted">{size(f.size_bytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          ))}
        </div>
      )}
      <p className="mt-4 text-xs text-muted">
        Statements imported before this page existed are still in <code>data/files/</code>; open them from their{" "}
        <Link href="/import" className="underline">import</Link>.
      </p>
    </>
  );
}
