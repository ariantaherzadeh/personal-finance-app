import crypto from "node:crypto";
import { getSqlite } from "@/db/client";
import { atomic, recordAudit, type Actor } from "@/lib/audit";

/**
 * Split transactions. A transaction stays exactly as the bank recorded it; a split divides it into
 * parts (e.g. a mortgage payment into principal and interest), each with its own category, property,
 * person and notes. The parts add up to the transaction's amount. Reports count the parts instead of
 * the transaction (the transaction_lines view). A part can be one side of a transfer: the other side
 * is a whole transaction in another account, which is how a payment that is partly a transfer
 * (principal) and partly spending (interest) is recorded.
 */

export type PartInput = {
  /** Cents, same sign convention as the transaction. Not zero. */
  amountMinor: number;
  categoryId?: number | null;
  propertyId?: number | null;
  /** Whose it is; null = joint. Left out: the transaction's person. */
  personId?: number | null;
  notes?: string | null;
  /** A transaction in another account that is the other side of this part (makes it a transfer). */
  transferTo?: number | null;
};

export type PartRow = {
  id: number;
  transaction_id: number;
  amount_minor: number;
  category_id: number | null;
  category_name: string | null;
  property_id: number | null;
  property_name: string | null;
  person_id: number | null;
  person_name: string | null;
  transfer_id: string | null;
  /** The transaction on the other side, when this part is a transfer. */
  transfer_to: number | null;
  transfer_to_account: string | null;
  notes: string | null;
};

type Tx = { id: number; account_id: number; amount_minor: number; currency: string; person_id: number | null; transfer_id: string | null };

const getTx = (id: number) =>
  getSqlite().prepare(`SELECT id, account_id, amount_minor, currency, person_id, transfer_id FROM transactions WHERE id = ?`).get(id) as
    | Tx
    | undefined;

export const isSplit = (transactionId: number) =>
  getSqlite().prepare(`SELECT 1 FROM transaction_parts WHERE transaction_id = ? LIMIT 1`).get(transactionId) != null;

export function listParts(transactionId: number): PartRow[] {
  return getSqlite()
    .prepare(
      `SELECT p.id, p.transaction_id, p.amount_minor, p.category_id, c.name AS category_name, p.property_id,
              pr.name AS property_name, p.person_id, pe.name AS person_name, p.transfer_id, p.notes,
              o.id AS transfer_to, oa.name AS transfer_to_account
       FROM transaction_parts p
       LEFT JOIN categories c ON c.id = p.category_id
       LEFT JOIN properties pr ON pr.id = p.property_id
       LEFT JOIN people pe ON pe.id = p.person_id
       LEFT JOIN transactions o ON p.transfer_id IS NOT NULL AND o.transfer_id = p.transfer_id
       LEFT JOIN accounts oa ON oa.id = o.account_id
       WHERE p.transaction_id = ? ORDER BY p.id`,
    )
    .all(transactionId) as PartRow[];
}

const money = (minor: number, ccy: string) => `${(minor / 100).toFixed(2)} ${ccy}`;

/**
 * Splits a transaction into parts, replacing any parts it had (and the transfers they were linked
 * to). An empty list removes the split, so the transaction counts as a whole again. Logged with the
 * parts it replaced.
 */
export function setTransactionParts(transactionId: number, parts: PartInput[], actor: Actor) {
  const sqlite = getSqlite();
  const tx = getTx(transactionId);
  if (!tx) throw new Error(`No transaction #${transactionId}`);
  if (tx.transfer_id) throw new Error(`#${transactionId} is linked as a transfer as a whole. Unlink it first, then split it.`);
  if (parts.length === 1) throw new Error("A split needs at least two parts");
  for (const p of parts) {
    if (!Number.isInteger(p.amountMinor) || p.amountMinor === 0) throw new Error("Each part needs an amount in whole cents, not zero");
  }
  const sum = parts.reduce((s, p) => s + p.amountMinor, 0);
  if (parts.length && sum !== tx.amount_minor) {
    throw new Error(
      `The parts add up to ${money(sum, tx.currency)} but the transaction is ${money(tx.amount_minor, tx.currency)} ` +
        `(${money(tx.amount_minor - sum, tx.currency)} unassigned)`,
    );
  }
  const targets = parts.map((p) => p.transferTo).filter((x): x is number => x != null);
  if (new Set(targets).size !== targets.length) throw new Error("Two parts can't be linked to the same transaction");

  return atomic(() => {
    const before = listParts(transactionId);
    // Replacing the parts drops the transfers they were linked to: the other side becomes unlinked.
    const oldTransfers = before.map((p) => p.transfer_id).filter((x): x is string => x != null);
    const unlink = sqlite.prepare(`UPDATE transactions SET transfer_id = NULL WHERE transfer_id = ?`);
    for (const tid of oldTransfers) unlink.run(tid);
    sqlite.prepare(`DELETE FROM transaction_parts WHERE transaction_id = ?`).run(transactionId);

    const insert = sqlite.prepare(
      `INSERT INTO transaction_parts (transaction_id, amount_minor, category_id, property_id, person_id, transfer_id, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const linked: { transfer_id: string; to: number }[] = [];
    for (const p of parts) {
      let transferId: string | null = null;
      if (p.transferTo != null) {
        checkPartTransfer(tx, p.amountMinor, p.transferTo);
        transferId = crypto.randomUUID();
        sqlite.prepare(`UPDATE transactions SET transfer_id = ? WHERE id = ?`).run(transferId, p.transferTo);
        linked.push({ transfer_id: transferId, to: p.transferTo });
      }
      const notes = p.notes?.replace(/\r\n?/g, "\n").trim() || null;
      insert.run(
        transactionId,
        p.amountMinor,
        transferId ? null : (p.categoryId ?? null),
        p.propertyId ?? null,
        p.personId === undefined ? tx.person_id : p.personId,
        transferId,
        notes,
      );
    }
    recordAudit({
      actor,
      action: "split_transaction",
      summary: parts.length
        ? `Split transaction #${transactionId} into ${parts.length} parts`
        : `Removed the split on transaction #${transactionId}`,
      details: { transaction_id: transactionId, parts, linked, unlinked: oldTransfers, before },
    });
    return listParts(transactionId);
  });
}

/** Checks that `targetId` can be the other side of a part of `tx`; throws with the reason if not. */
function checkPartTransfer(tx: Tx, amountMinor: number, targetId: number) {
  const other = getTx(targetId);
  if (!other) throw new Error(`No transaction #${targetId} to link to`);
  if (other.account_id === tx.account_id) throw new Error(`#${targetId} is in the same account; a transfer is between two accounts`);
  if (Math.sign(other.amount_minor) === Math.sign(amountMinor)) {
    throw new Error(`#${targetId} goes the same direction as the part; one side must be money out and the other money in`);
  }
  if (other.transfer_id) throw new Error(`#${targetId} is already linked as a transfer. Unlink it first.`);
  if (isSplit(targetId)) throw new Error(`#${targetId} is split; a part can only be linked to a whole transaction`);
  if (other.currency === tx.currency && other.amount_minor !== -amountMinor) {
    throw new Error(
      `#${targetId} is ${money(other.amount_minor, other.currency)}; a transfer part in the same currency must be the same amount`,
    );
  }
}

/**
 * Transactions that could be the other side of a transfer part of `transactionId`: in another
 * account, going the other way, within `days` days, not linked and not split. Its own parts' current
 * other sides are included, so editing a split keeps them selectable.
 */
export function partTransferCandidates(transactionId: number, days = 10) {
  const tx = getTx(transactionId);
  if (!tx) return [];
  return getSqlite()
    .prepare(
      `SELECT o.id, o.date, o.amount_minor, o.currency, a.name AS account_name, COALESCE(o.merchant, o.description_raw) AS description
       FROM transactions o JOIN accounts a ON a.id = o.account_id, transactions t
       WHERE t.id = :id AND o.account_id != t.account_id AND sign(o.amount_minor) = -sign(t.amount_minor)
         AND o.date BETWEEN date(t.date, :before) AND date(t.date, :after)
         AND NOT EXISTS (SELECT 1 FROM transaction_parts p WHERE p.transaction_id = o.id)
         AND (o.transfer_id IS NULL OR o.transfer_id IN (SELECT transfer_id FROM transaction_parts WHERE transaction_id = t.id))
       ORDER BY abs(julianday(o.date) - julianday(t.date)), o.id LIMIT 50`,
    )
    .all({ id: transactionId, before: `-${Math.trunc(days)} days`, after: `+${Math.trunc(days)} days` }) as {
    id: number;
    date: string;
    amount_minor: number;
    currency: string;
    account_name: string;
    description: string;
  }[];
}

/** When a transaction is linked as a transfer, the other side: a whole transaction or a part of a split one. */
export function transferOtherSide(transactionId: number) {
  return getSqlite()
    .prepare(
      `SELECT o.id AS transaction_id, NULL AS part_id, a.name AS account_name
       FROM transactions t JOIN transactions o ON o.transfer_id = t.transfer_id AND o.id != t.id JOIN accounts a ON a.id = o.account_id
       WHERE t.id = :id
       UNION ALL
       SELECT p.transaction_id, p.id, a.name
       FROM transactions t JOIN transaction_parts p ON p.transfer_id = t.transfer_id
       JOIN transactions o ON o.id = p.transaction_id JOIN accounts a ON a.id = o.account_id
       WHERE t.id = :id`,
    )
    .get({ id: transactionId }) as { transaction_id: number; part_id: number | null; account_name: string } | undefined;
}
