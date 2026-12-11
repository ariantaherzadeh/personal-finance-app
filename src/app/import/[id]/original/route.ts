import { getSqlite } from "@/db/client";
import { absolutePath, fileResponse } from "@/lib/files";

/** The statement file an import came from: its kept copy, or for older imports the copy in data/files/. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  const imp = getSqlite()
    .prepare(
      `SELECT i.file_name, i.file_path, f.path AS kept_path
       FROM imports i LEFT JOIN stored_files f ON f.sha256 = i.file_hash WHERE i.id = ?`,
    )
    .get(id) as { file_name: string; file_path: string; kept_path: string | null } | undefined;
  if (!imp) return new Response("Not found", { status: 404 });
  try {
    return fileResponse(absolutePath(imp.kept_path ?? imp.file_path), imp.file_name);
  } catch {
    return new Response("Not found", { status: 404 });
  }
}
