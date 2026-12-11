import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getSqlite } from "@/db/client";
import { absolutePath, keepFile } from "@/lib/files";
import { LIABILITY_TYPES } from "@/db/schema";
import { atomic, recordAudit, transactionsGuard, type Actor } from "@/lib/audit";
import { fingerprint, toMinor } from "@/lib/money";
import { getAccount, listCards, normalizeLast4, writeBalanceSnapshot, type CardRow } from "@/lib/services/accounts";
import { listPeople, matchCardholder, type Person } from "@/lib/services/people";
import { findRule, loadRules } from "@/lib/services/rules";
import { checkLinkTarget, editedFields } from "./review";
import { extractFile } from "./extract";
import { ParsedStatement, type ValidationReport } from "./types";
import { validateParsed } from "./validate";

export type ImportRow = {
  id: number;
  account_id: number;
  file_name: string;
  file_path: string;
  file_hash: string;
  file_kind: string;
  status: "staged" | "committed" | "discarded";
  parser: string;
  statement_start: string | null;
  statement_end: string | null;
  opening_balance_minor: number | null;
  closing_balance_minor: number | null;
  validation: string | null;
  validation_passed: number | null;
  parser_notes: string | null;
  created_at: string;
  committed_at: string | null;
};

export type StagedRow = {
  id: number;
  import_id: number;
  row_index: number;
  date: string;
  amount_minor: number;
  description: string;
  balance_after_minor: number | null;
  source_line: number | null;
  card_last4: string | null;
  cardholder: string | null;
  person_id: number | null;
  is_duplicate: number;
  include: number;
  suggested_category_id: number | null;
  merchant: string | null;
  notes: string | null;
  property_id: number | null;
  link_transaction_id: number | null;
  rule_id: number | null;
  suggestion_reason: string | null;
  suggestion_confidence: "high" | "medium" | "low" | null;
  needs_input: number;
  edited_fields: string | null;
};

function assertNotAlreadyImported(accountId: number, hash: string) {
  const existing = getSqlite()
    .prepare(`SELECT id, status FROM imports WHERE account_id = ? AND file_hash = ? AND status != 'discarded'`)
    .get(accountId, hash) as { id: number; status: string } | undefined;
  if (existing) {
    throw new Error(`This file was already imported into this account (import #${existing.id}, ${existing.status}).`);
  }
}

/** Validates parsed rows against the file, marks duplicates, and stores everything as a staged import. */
function stage(opts: {
  accountId: number;
  fileName: string;
  bytes: Buffer;
  parsed: ParsedStatement;
  parser: "claude_api" | "agent" | "manual";
  actor: Actor;
}) {
  const account = getAccount(opts.accountId);
  const hash = crypto.createHash("sha256").update(opts.bytes).digest("hex");
  assertNotAlreadyImported(account.id, hash);
  const file = extractFile(opts.fileName, opts.bytes);
  const parsed = ParsedStatement.parse(opts.parsed);
  const validation = validateParsed(parsed, file, account.currency, LIABILITY_TYPES.includes(account.type));
  const sign = validation.balanceSign;

  const sqlite = getSqlite();
  // The import, its rows, their matching and the audit entry are saved together.
  return atomic(() => {
    // A readable copy under data/statements/<account>/ (or the one already kept, same contents).
    const kept = keepFile({ fileName: opts.fileName, bytes: opts.bytes, accountId: account.id, periodEnd: parsed.statement_end }, opts.actor);
    const filePath = absolutePath(kept.path);
    const res = sqlite
      .prepare(
        `INSERT INTO imports (account_id, file_name, file_path, file_hash, file_kind, status, parser,
           statement_start, statement_end, opening_balance_minor, closing_balance_minor,
           validation, validation_passed, parser_notes)
         VALUES (?, ?, ?, ?, ?, 'staged', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        account.id,
        opts.fileName,
        filePath,
        hash,
        file.kind,
        opts.parser,
        parsed.statement_start,
        parsed.statement_end,
        parsed.opening_balance == null ? null : sign * toMinor(parsed.opening_balance),
        parsed.closing_balance == null ? null : sign * toMinor(parsed.closing_balance),
        JSON.stringify(validation),
        validation.passed ? 1 : 0,
        parsed.notes || null,
      );
    const id = Number(res.lastInsertRowid);
    const insert = sqlite.prepare(
      `INSERT INTO staged_transactions (import_id, row_index, date, amount_minor, description, balance_after_minor,
         source_line, card_last4, cardholder)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    parsed.transactions.forEach((t, i) => {
      insert.run(
        id,
        i,
        t.date,
        toMinor(t.amount),
        t.description.replace(/\s+/g, " ").trim(),
        t.balance_after == null ? null : sign * toMinor(t.balance_after),
        t.source_line,
        normalizeLast4(t.card_last4),
        t.cardholder?.replace(/\s+/g, " ").trim() || null,
      );
    });
    const importId = id;

    const routing = routeStagedRows(importId);
    const stored = getImport(importId).validation as ValidationReport;
    recordAudit({
      actor: opts.actor,
      action: "stage_import",
      summary: `Staged ${parsed.transactions.length} rows from ${opts.fileName} into "${account.name}" (${validation.passed ? "checks passed" : "CHECKS FAILED"})`,
      details: { importId, duplicates: routing.duplicates },
      // Undoing a staged import discards it (nothing was saved to the ledger).
      undo: [{ sql: `UPDATE imports SET status = 'discarded' WHERE id = ?`, params: [importId] }],
      guards: [{ label: `import #${importId} (it was committed or discarded since)`, sql: `SELECT status FROM imports WHERE id = ?`, params: [importId] }],
    });
    return { importId, validation: stored, ...routing };
  });
}

/**
 * Whose transaction a row is, when the statement says so: the matched cardholder name, else the
 * cardholder of the card used (on this account). undefined when the statement doesn't decide it.
 */
export function statementPerson(
  row: Pick<StagedRow, "card_last4" | "cardholder">,
  cards: CardRow[],
  people: Person[],
): number | undefined {
  const holder = matchCardholder(row.cardholder, people);
  if (holder) return holder.id;
  const last4 = normalizeLast4(row.card_last4);
  const card = last4 ? cards.find((c) => c.last4 === last4) : undefined;
  return card?.person_id ?? undefined;
}

/**
 * Works out, for every staged row, which card was used and whose transaction it is, applies
 * rules, and marks duplicates. Safe to re-run (e.g. after adding a card, a person's statement
 * names or a rule); it never changes what you edited in review, and keeps Claude's suggestions
 * where no rule applies.
 *
 * - Card: the row's last 4 digits, if printed.
 * - Person: the matched cardholder name; else the cardholder of that card on this account;
 *   else what a rule sets; else the account's owner; else joint (null).
 */
export function routeStagedRows(importId: number) {
  const { import: imp, rows, validation } = getImport(importId);
  if (imp.status !== "staged") throw new Error(`Import ${importId} is ${imp.status}, not staged`);
  const account = getAccount(imp.account_id);
  const cards = listCards(account.id);
  const accountLast4 = normalizeLast4(account.mask);
  const people = listPeople();
  const rules = loadRules();
  const sqlite = getSqlite();
  const update = sqlite.prepare(
    `UPDATE staged_transactions SET person_id = ?, rule_id = ?, suggested_category_id = ?, merchant = ?, property_id = ?, notes = ? WHERE id = ?`,
  );
  const unknownCards = new Set<string>();
  const unknownHolders = new Set<string>();
  const perCard = new Map<string, number>();
  const perPerson = new Map<string, number>();
  let duplicates = 0;

  sqlite.transaction(() => {
    for (const r of rows) {
      const last4 = normalizeLast4(r.card_last4);
      const card = last4 ? cards.find((c) => c.last4 === last4) : undefined;
      if (last4 && !card && last4 !== accountLast4) unknownCards.add(last4);
      const holder = matchCardholder(r.cardholder, people);
      if (r.cardholder && !holder) unknownHolders.add(r.cardholder);
      const rule = findRule(rules, account.id, r.description, r.amount_minor);
      const mine = new Set(editedFields(r));
      const pick = <T,>(field: string, ruleValue: T | null | undefined, current: T) => (mine.has(field as never) ? current : ruleValue ?? current);

      const rulePerson = rule?.set_joint ? null : rule?.set_person_id;
      const fact = statementPerson(r, cards, people);
      const personId = mine.has("person")
        ? r.person_id
        : fact !== undefined
          ? fact
          : rule && (rule.set_joint || rule.set_person_id != null)
              ? (rulePerson ?? null)
              : (account.owner_person_id ?? null);
      update.run(
        personId,
        rule?.id ?? null,
        pick("category", rule?.category_id, r.suggested_category_id),
        pick("merchant", rule?.set_merchant, r.merchant),
        pick("property", rule?.set_property_id, r.property_id),
        pick("notes", rule?.set_notes, r.notes),
        r.id,
      );
      const cardKey = last4 ? `···${last4}` : "no card shown";
      perCard.set(cardKey, (perCard.get(cardKey) ?? 0) + 1);
      const who = people.find((p) => p.id === personId)?.name ?? "Joint";
      perPerson.set(who, (perPerson.get(who) ?? 0) + 1);
    }
    duplicates = markDuplicates(importId);

    if (validation) {
      const anyInfo = rows.some((r) => r.card_last4 || r.cardholder);
      const problems = [
        ...[...unknownCards].map((c) => `card ···${c} isn't set up on "${account.name}"`),
        ...[...unknownHolders].map((h) => `cardholder "${h}" doesn't match a person`),
      ];
      const check = {
        id: "cards_matched",
        label: "Cards and cardholders matched",
        status: !anyInfo ? ("skip" as const) : problems.length ? ("warn" as const) : ("pass" as const),
        detail: !anyInfo
          ? "The statement doesn't say which card or cardholder each row is for."
          : problems.length
            ? `${problems.join("; ")}. Those rows are tagged to the account's owner. Add the card (with its cardholder) or the person's statement name, then re-match.`
            : "Every row's card or cardholder matched.",
      };
      validation.checks = [...validation.checks.filter((c) => c.id !== "cards_matched"), check];
      sqlite.prepare(`UPDATE imports SET validation = ? WHERE id = ?`).run(JSON.stringify(validation), importId);
    }
  })();

  return {
    duplicates,
    rowsByCard: Object.fromEntries(perCard),
    rowsByPerson: Object.fromEntries(perPerson),
    unmatchedCards: [...unknownCards],
    unmatchedCardholders: [...unknownHolders],
  };
}

/**
 * Marks rows that are already in the account. The k-th identical row in this file is a duplicate
 * if the account already has k such rows. New duplicates are excluded; rows that stop being
 * duplicates come back; your own include/skip choices stay. Returns the number of duplicates.
 */
function markDuplicates(importId: number) {
  const { import: imp, rows } = getImport(importId);
  const sqlite = getSqlite();
  const countExisting = sqlite.prepare(`SELECT count(*) AS n FROM transactions WHERE account_id = ? AND fingerprint = ?`);
  const update = sqlite.prepare(`UPDATE staged_transactions SET is_duplicate = ?, include = ? WHERE id = ?`);
  const seen = new Map<string, number>();
  let duplicates = 0;
  for (const r of [...rows].sort((a, b) => a.row_index - b.row_index)) {
    const fp = fingerprint(imp.account_id, r.date, r.amount_minor, r.description);
    const k = (seen.get(fp) ?? 0) + 1;
    seen.set(fp, k);
    const dup = k <= (countExisting.get(imp.account_id, fp) as { n: number }).n;
    if (dup) duplicates++;
    update.run(dup ? 1 : 0, dup ? 0 : r.is_duplicate ? 1 : r.include, r.id);
  }
  return duplicates;
}

/** Agent path: the agent parsed the file itself and hands over its rows plus the file on disk. */
export function importFromAgent(accountId: number, sourcePath: string, parsed: ParsedStatement) {
  const bytes = fs.readFileSync(sourcePath);
  return stage({ accountId, fileName: path.basename(sourcePath), bytes, parsed, parser: "agent", actor: "agent" });
}

/** Line-numbered text of a CSV/Excel file, exactly as the validator will see it. */
export function readFileForParsing(sourcePath: string) {
  const bytes = fs.readFileSync(sourcePath);
  const file = extractFile(path.basename(sourcePath), bytes);
  return { kind: file.kind, rowCount: file.rows?.length ?? null, numberedText: file.numberedText };
}

export function getImport(id: number) {
  const sqlite = getSqlite();
  const imp = sqlite.prepare(`SELECT * FROM imports WHERE id = ?`).get(id) as ImportRow | undefined;
  if (!imp) throw new Error(`No import ${id}`);
  const rows = sqlite
    .prepare(`SELECT * FROM staged_transactions WHERE import_id = ? ORDER BY row_index`)
    .all(id) as StagedRow[];
  // Oldest first, for reviewing in the order things happened. Statements don't give times, so
  // same-day rows keep the order they happened in: reversed if the statement lists newest first.
  const newestFirst = rows.length > 1 && rows[0].date > rows[rows.length - 1].date;
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : newestFirst ? b.row_index - a.row_index : a.row_index - b.row_index));
  return {
    import: imp,
    validation: imp.validation ? (JSON.parse(imp.validation) as ValidationReport) : null,
    rows,
  };
}

export function listImports(limit = 100) {
  return getSqlite()
    .prepare(
      `SELECT i.*, a.name AS account_name,
              (SELECT count(*) FROM staged_transactions s WHERE s.import_id = i.id) AS row_count
       FROM imports i JOIN accounts a ON a.id = i.account_id ORDER BY i.id DESC LIMIT ?`,
    )
    .all(limit) as (ImportRow & { account_name: string; row_count: number })[];
}

export function setStagedIncluded(importId: number, stagedIds: number[], include: boolean) {
  const stmt = getSqlite().prepare(`UPDATE staged_transactions SET include = ? WHERE id = ? AND import_id = ?`);
  getSqlite().transaction(() => {
    for (const id of stagedIds) stmt.run(include ? 1 : 0, id, importId);
  })();
}

/**
 * Moves the included staged rows into `transactions` exactly as reviewed (category, description,
 * person, property, notes), links the rows marked as the other side of an existing transaction,
 * and records the statement's closing balance as a snapshot. Blocked if validation failed,
 * unless `force`. Rules are not applied again here: they already shaped the rows you reviewed.
 */
export function commitImport(importId: number, actor: Actor, opts: { force?: boolean } = {}) {
  const { import: imp, rows } = getImport(importId);
  if (imp.status !== "staged") throw new Error(`Import ${importId} is ${imp.status}, not staged`);
  if (!imp.validation_passed && !opts.force) {
    throw new Error(`Import ${importId} failed validation. Fix the parse, or commit with force after reviewing.`);
  }
  // Something may have been committed since this import was staged (e.g. an overlapping
  // statement). Re-check duplicates now; if rows the reviewer was about to save turn out to be
  // duplicates, they are excluded and the commit stops so the reviewer sees why.
  const wasIncluded = new Set(rows.filter((r) => r.include).map((r) => r.id));
  markDuplicates(importId);
  const recheck = getImport(importId).rows;
  const newDuplicates = recheck.filter((r) => r.is_duplicate && wasIncluded.has(r.id) && !r.include);
  if (newDuplicates.length) {
    throw new Error(
      `${newDuplicates.length} row(s) of import ${importId} are now duplicates of transactions saved since it was staged ` +
        `(${newDuplicates.slice(0, 3).map((r) => `${r.date} ${r.description}`).join("; ")}${newDuplicates.length > 3 ? "; …" : ""}). ` +
        `They've been excluded. Review the import again, then commit.`,
    );
  }
  const account = getAccount(imp.account_id);
  const sqlite = getSqlite();
  const included = recheck.filter((r) => r.include);
  // Links can go stale between review and commit (e.g. the other side was linked elsewhere).
  const links = included.filter((r) => r.link_transaction_id != null);
  for (const r of links) {
    try {
      checkLinkTarget(importId, r, r.link_transaction_id!, account.id);
    } catch (e) {
      throw new Error(`Can't link ${r.date} ${r.description} to #${r.link_transaction_id}: ${(e as Error).message}. Change it in review, then commit.`);
    }
  }

  // The transactions, the statement's closing balance and the audit entry are saved together,
  // so undoing the import also puts the account's earlier balance back.
  atomic(() => {
    const insert = sqlite.prepare(
      `INSERT INTO transactions (account_id, import_id, date, amount_minor, currency, description_raw, merchant, category_id, person_id,
         card_last4, property_id, notes, fingerprint)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const link = sqlite.prepare(`UPDATE transactions SET transfer_id = ? WHERE id IN (?, ?)`);
    for (const r of included) {
      const txId = Number(
        insert.run(
          account.id,
          importId,
          r.date,
          r.amount_minor,
          account.currency,
          r.description,
          r.merchant,
          r.suggested_category_id,
          r.person_id,
          r.card_last4,
          r.property_id,
          r.notes,
          fingerprint(account.id, r.date, r.amount_minor, r.description),
        ).lastInsertRowid,
      );
      if (r.link_transaction_id != null) link.run(crypto.randomUUID(), txId, r.link_transaction_id);
    }
    sqlite
      .prepare(`UPDATE imports SET status = 'committed', committed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`)
      .run(importId);

    const partners = links.map((r) => r.link_transaction_id!);
    const balance =
      imp.closing_balance_minor != null && imp.statement_end
        ? writeBalanceSnapshot(account.id, imp.statement_end, imp.closing_balance_minor, "statement", importId)
        : { undo: [], guards: [] };

    recordAudit({
      actor,
      action: "commit_import",
      summary: `Committed ${included.length} transactions from ${imp.file_name} into "${account.name}"${opts.force ? " (forced past failed checks)" : ""}`,
      details: { importId },
      // Undo runs these last to first: balance back, the import back to staged, the other sides
      // of its transfers unlinked, then its rows removed.
      undo: [
        { sql: `DELETE FROM transactions WHERE import_id = ?`, params: [importId] },
        ...(partners.length
          ? [{ sql: `UPDATE transactions SET transfer_id = NULL WHERE id IN (SELECT value FROM json_each(?))`, params: [JSON.stringify(partners)] }]
          : []),
        { sql: `UPDATE imports SET status = 'staged', committed_at = NULL WHERE id = ?`, params: [importId] },
        ...balance.undo,
      ],
      // Not once its transactions were edited, linked or added to trips, or its balance changed.
      guards: [
        transactionsGuard(`transactions from ${imp.file_name}`, "import_id", importId),
        ...(partners.length
          ? [
              {
                label: "the transactions it was linked to",
                sql: `SELECT json_group_array(json_array(id, transfer_id)) AS state FROM (SELECT id, transfer_id FROM transactions WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id)`,
                params: [JSON.stringify(partners)],
              },
            ]
          : []),
        ...balance.guards,
      ],
    });
  });
  return { committed: included.length, skipped: recheck.length - included.length, linked: links.length };
}

export function discardImport(importId: number, actor: Actor) {
  const { import: imp } = getImport(importId);
  if (imp.status !== "staged") throw new Error(`Import ${importId} is ${imp.status}`);
  atomic(() => {
    getSqlite().prepare(`UPDATE imports SET status = 'discarded' WHERE id = ?`).run(importId);
    recordAudit({
      actor,
      action: "discard_import",
      summary: `Discarded import of ${imp.file_name}`,
      undo: [{ sql: `UPDATE imports SET status = 'staged' WHERE id = ?`, params: [importId] }],
      // Not if the same file was imported again since.
      guards: [
        {
          label: `import #${importId} (the same file was imported again)`,
          sql: `SELECT (SELECT status FROM imports WHERE id = ?) AS status,
                       (SELECT count(*) FROM imports WHERE account_id = ? AND file_hash = ? AND status != 'discarded') AS active`,
          params: [importId, imp.account_id, imp.file_hash],
        },
      ],
    });
  });
}
