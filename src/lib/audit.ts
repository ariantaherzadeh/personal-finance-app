import { getSqlite } from "@/db/client";

export type Actor = "ui" | "agent" | "system";

/**
 * Runs `fn` in one database transaction. Every write calls recordAudit inside it, so a change
 * and its record are saved together or not at all. Nested calls join the outer transaction.
 */
export function atomic<T>(fn: () => T): T {
  return getSqlite().transaction(fn)();
}

/**
 * Records a change in the change history (the audit log): who made it, what it did, and the
 * details, including what it replaced where that matters. The history is append-only
 * (src/db/protect.ts). There's no undo: a mistake is fixed with a new change, which is recorded too.
 */
export function recordAudit(entry: { actor: Actor; action: string; summary: string; details?: unknown }): number {
  const sqlite = getSqlite();
  if (!sqlite.inTransaction) {
    throw new Error(`recordAudit("${entry.action}") must run inside the change's transaction: wrap the write in atomic().`);
  }
  const res = sqlite
    .prepare(`INSERT INTO audit_log (actor, action, summary, details) VALUES (?, ?, ?, ?)`)
    .run(entry.actor, entry.action, entry.summary, entry.details === undefined ? null : JSON.stringify(entry.details));
  return Number(res.lastInsertRowid);
}

export function recentAudit(limit = 50) {
  return getSqlite()
    .prepare(`SELECT id, at, actor, action, summary, details FROM audit_log ORDER BY id DESC LIMIT ?`)
    .all(limit) as { id: number; at: string; actor: Actor; action: string; summary: string; details: string | null }[];
}
