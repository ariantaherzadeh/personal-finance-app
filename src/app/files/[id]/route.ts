import { absolutePath, fileResponse, getStoredFile } from "@/lib/files";

/** The kept copy of a file, opened in the browser (PDFs, images, CSV) or downloaded (Excel). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  if (!Number.isInteger(id)) return new Response("Not found", { status: 404 });
  try {
    const f = getStoredFile(id);
    return fileResponse(absolutePath(f.path), f.original_name);
  } catch {
    return new Response("Not found", { status: 404 });
  }
}
