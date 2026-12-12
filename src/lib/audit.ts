import { getSqlite } from "@/db/client";
import { allowHistoryChange } from "@/db/protect";

export type Actor = "ui" | "agent" | "system";

type Param = string | number | null;

/** A statement that reverses part of a change. Undo runs them in reverse order. */
export type UndoOp = { sql: string; params: Param[] };

/**
 * A query that describes what a change produced, e.g. the columns it set on a row. Its result is
 * stored with the audit entry; undo only runs if the query still returns the same thing, so it
 * never silently overwrites or deletes something changed afterwards.
 */
export type Guard = { label: string; sql: string; params: Param[] };

type StoredUndo = { ops: UndoOp[]; checks: (Guard & { expect: string })[] };

export class UndoConflictError extends Error {}

/**
 * Runs `fn` in one database transaction. Every write calls recordAudit inside it, so a change
 * and its audit entry are saved together or not at all. Nested calls join the outer transaction.
 */
export function atomic<T>(fn: () => T): T {
  return getSqlite().transaction(fn)();
}

export function recordAudit(entry: {
  actor: Actor;
  action: string;
  summary: string;
  details?: unknown;
  undo?: UndoOp[] | null;
  guards?: Guard[];
}): number {
  const sqlite = getSqlite();
  if (!sqlite.inTransaction) {
    throw new Error(`recordAudit("${entry.action}") must run inside the change's transaction: wrap the write in atomic().`);
  }
  let undo: string | null = null;
  if (entry.undo?.length) {
    const checks = (entry.guards ?? []).map((g) => ({ ...g, expect: stateOf(g) }));
    undo = JSON.stringify({ ops: entry.undo, checks } satisfies StoredUndo);
  }
  const res = sqlite
    .prepare(`INSERT INTO audit_log (actor, action, summary, details, undo) VALUES (?, ?, ?, ?, ?)`)
    .run(entry.actor, entry.action, entry.summary, entry.details === undefined ? null : JSON.stringify(entry.details), undo);
  return Number(res.lastInsertRowid);
}

function stateOf(g: Guard): string {
  return JSON.stringify(getSqlite().prepare(g.sql).get(...g.params) ?? null);
}

type AuditRow = { id: number; summary: string; undo: string | null; undone: number };

function storedUndo(row: AuditRow): StoredUndo {
  const parsed = JSON.parse(row.undo!) as StoredUndo | UndoOp[];
  // Entries written before guards existed are a bare list of ops.
  return Array.isArray(parsed) ? { ops: parsed, checks: [] } : parsed;
}

function conflictMessage(row: AuditRow): string | null {
  const changed = storedUndo(row).checks.filter((c) => stateOf(c) !== c.expect).map((c) => c.label);
  if (!changed.length) return null;
  return (
    `Can't undo #${row.id} ("${row.summary}"): ${[...new Set(changed)].join(", ")} changed after it. ` +
    `Undo the later changes first, or make the correction by hand.`
  );
}

/** Why an entry can't be undone right now (something changed since), or null if it can. */
export function undoBlocker(id: number): string | null {
  const row = getSqlite().prepare(`SELECT * FROM audit_log WHERE id = ?`).get(id) as AuditRow | undefined;
  return row?.undo && !row.undone ? conflictMessage(row) : null;
}

/**
 * Reverses a change. Refuses (UndoConflictError) if anything it would touch was changed since:
 * undo the later changes first, or fix it by hand.
 */
export function undoAudit(id: number, actor: Actor): { ok: true; summary: string } {
  const sqlite = getSqlite();
  return atomic(() => {
    const row = sqlite.prepare(`SELECT * FROM audit_log WHERE id = ?`).get(id) as AuditRow | undefined;
    if (!row) throw new Error(`No audit entry ${id}`);
    if (row.undone) throw new Error(`Audit entry ${id} was already undone`);
    if (!row.undo) throw new Error(`Audit entry ${id} cannot be undone`);
    const conflict = conflictMessage(row);
    if (conflict) throw new UndoConflictError(conflict);
    const { ops } = storedUndo(row);
    // Undo is the one way history is removed (see src/db/protect.ts).
    allowHistoryChange(() => {
      for (const op of [...ops].reverse()) sqlite.prepare(op.sql).run(...op.params);
    });
    sqlite.prepare(`UPDATE audit_log SET undone = 1 WHERE id = ?`).run(id);
    recordAudit({ actor, action: "undo", summary: `Undid #${id}: ${row.summary}`, details: { auditId: id } });
    return { ok: true as const, summary: row.summary };
  });
}

export function recentAudit(limit = 50) {
  return getSqlite()
    .prepare(`SELECT id, at, actor, action, summary, undone, undo IS NOT NULL AS undoable FROM audit_log ORDER BY id DESC LIMIT ?`)
    .all(limit) as { id: number; at: string; actor: Actor; action: string; summary: string; undone: number; undoable: number }[];
}

/**
 * Guard on the user-visible state of a set of transactions (one, or all from an import): fields,
 * transfer link and trip/group membership. Any edit to them blocks undoing their creation.
 */
export function transactionsGuard(label: string, where: "id" | "import_id", value: number): Guard {
  return {
    label,
    sql: `SELECT count(*) AS n, json_group_array(json_array(t.id, t.date, t.amount_minor, t.description_raw, t.category_id, t.merchant,
                 t.notes, t.person_id, t.property_id, t.card_last4, t.transfer_id,
                 (SELECT group_concat(g.group_id) FROM transaction_groups g WHERE g.transaction_id = t.id))) AS state
          FROM (SELECT * FROM transactions WHERE ${where} = ? ORDER BY id) t`,
    params: [value],
  };
}
