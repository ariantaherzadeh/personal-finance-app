import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, getSqlite } from "@/db/client";
import { atomic, recordAudit, type Actor } from "@/lib/audit";
import { detectKind } from "@/lib/import/extract";
import { getAccount, today } from "@/lib/services/accounts";

/** Readable copies of every file you gave Claude: data/statements/<account name>/ or Other/. */
export const STATEMENTS_DIR = "statements";
const OTHER_FOLDER = "Other";

export type StoredFile = {
  id: number;
  sha256: string;
  original_name: string;
  path: string;
  kind: "csv" | "xlsx" | "pdf" | "other";
  size_bytes: number;
  account_id: number | null;
  account_name: string | null;
  period_end: string | null;
  note: string | null;
  created_at: string;
};

/** A name that is safe as one folder or file name on macOS, Windows and Linux. */
export function safeName(name: string, fallback = "file"): string {
  const cleaned = name
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s.]+|[\s.]+$/g, "");
  return (cleaned || fallback).slice(0, 120).trim() || fallback;
}

/** Absolute path of a stored file, refusing anything that would point outside the data folder. */
export function absolutePath(relative: string): string {
  const root = path.resolve(/*turbopackIgnore: true*/ DATA_DIR);
  const abs = path.resolve(root, relative);
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error("That file isn't in the data folder");
  return abs;
}

export function getStoredFile(id: number): StoredFile {
  const row = getSqlite()
    .prepare(`SELECT f.*, a.name AS account_name FROM stored_files f LEFT JOIN accounts a ON a.id = f.account_id WHERE f.id = ?`)
    .get(id) as StoredFile | undefined;
  if (!row) throw new Error(`No stored file ${id}`);
  return row;
}

export function listStoredFiles(opts: { accountId?: number } = {}): StoredFile[] {
  return getSqlite()
    .prepare(
      `SELECT f.*, a.name AS account_name FROM stored_files f LEFT JOIN accounts a ON a.id = f.account_id
       WHERE (:account IS NULL OR f.account_id = :account)
       ORDER BY COALESCE(a.name, '~'), COALESCE(f.period_end, substr(f.created_at, 1, 10)) DESC, f.id DESC`,
    )
    .all({ account: opts.accountId ?? null }) as StoredFile[];
}

/**
 * Keeps a copy of a file under data/statements/: "<account name>/<date> <original name>" (the date
 * is the statement's last day when known, else today), or "Other/..." when it isn't for one
 * account. A file already kept (same contents) isn't copied again; its existing entry is returned.
 * Undo removes the entry; the copy stays on disk.
 */
export function keepFile(
  input: { fileName: string; bytes: Buffer; accountId?: number | null; periodEnd?: string | null; note?: string | null },
  actor: Actor,
): StoredFile & { already_kept: boolean } {
  const sqlite = getSqlite();
  const sha256 = crypto.createHash("sha256").update(input.bytes).digest("hex");
  const existing = sqlite.prepare(`SELECT id FROM stored_files WHERE sha256 = ?`).get(sha256) as { id: number } | undefined;
  if (existing) return { ...getStoredFile(existing.id), already_kept: true };

  const account = input.accountId != null ? getAccount(input.accountId) : null;
  const folder = path.posix.join(STATEMENTS_DIR, account ? safeName(account.name, `Account ${account.id}`) : OTHER_FOLDER);
  const date = input.periodEnd && /^\d{4}-\d{2}-\d{2}$/.test(input.periodEnd) ? input.periodEnd : today();
  const original = path.basename(input.fileName);
  const ext = path.extname(original).toLowerCase();
  const stem = safeName(path.basename(original, path.extname(original)));
  fs.mkdirSync(absolutePath(folder), { recursive: true });

  // A different file with the same name: add (2), (3)...
  let rel = "";
  for (let n = 1; ; n++) {
    rel = path.posix.join(folder, `${date} ${stem}${n > 1 ? ` (${n})` : ""}${ext}`);
    const abs = absolutePath(rel);
    const taken = sqlite.prepare(`SELECT 1 FROM stored_files WHERE path = ?`).get(rel);
    if (taken) continue;
    if (!fs.existsSync(abs)) {
      fs.writeFileSync(abs, input.bytes, { flag: "wx" });
      break;
    }
    // Left behind by an undone entry: reuse it if it's this same file.
    if (crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex") === sha256) break;
  }

  return atomic(() => {
    const id = Number(
      sqlite
        .prepare(
          `INSERT INTO stored_files (sha256, original_name, path, kind, size_bytes, account_id, period_end, note)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(sha256, original, rel, detectKind(original, input.bytes), input.bytes.length, account?.id ?? null, input.periodEnd ?? null, input.note?.trim() || null)
        .lastInsertRowid,
    );
    recordAudit({
      actor,
      action: "keep_file",
      summary: `Kept a copy of ${original} in ${folder}/`,
      details: { id, path: rel },
      undo: [{ sql: `DELETE FROM stored_files WHERE id = ?`, params: [id] }],
      guards: [
        {
          label: `the kept file ${original}`,
          sql: `SELECT json_array(path, account_id, period_end, note) AS state FROM stored_files WHERE id = ?`,
          params: [id],
        },
      ],
    });
    return { ...getStoredFile(id), already_kept: false };
  });
}

/** keepFile for a file on this computer (what Claude passes over MCP). */
export function keepFileFromPath(
  sourcePath: string,
  opts: { accountId?: number | null; periodEnd?: string | null; note?: string | null },
  actor: Actor,
) {
  return keepFile({ fileName: path.basename(sourcePath), bytes: fs.readFileSync(sourcePath), ...opts }, actor);
}

const CONTENT_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".csv": "text/csv; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".heic": "image/heic",
};

/** An HTTP response with a stored file, opened in the browser where it can show it (PDFs, images). */
export function fileResponse(absPath: string, downloadName: string): Response {
  if (!fs.existsSync(absPath)) return new Response("This file is no longer in the data folder.", { status: 404 });
  const ext = path.extname(downloadName || absPath).toLowerCase();
  const type = CONTENT_TYPES[ext] ?? "application/octet-stream";
  const inline = type === "application/pdf" || type.startsWith("image/") || type.startsWith("text/");
  const ascii = downloadName.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return new Response(new Uint8Array(fs.readFileSync(absPath)), {
    headers: {
      "Content-Type": type,
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
      "X-Content-Type-Options": "nosniff",
      // Shown as a document, never run as a page of this app.
      "Content-Security-Policy": "sandbox",
      "Cache-Control": "private, no-store",
    },
  });
}
