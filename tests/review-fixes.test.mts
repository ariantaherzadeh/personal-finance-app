// Regression tests for the whole-codebase review: statement sign ties, card-decided people,
// trip undo guards, running balances across known balances, and transfer matching without rates.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "finance-review-fixes-"));
process.env.FINANCE_DATA_DIR = tmp;
process.env.FINANCE_ROOT = path.resolve(import.meta.dirname, "..");
process.env.FINANCE_FX_OFFLINE = "1";

const { getSqlite } = await import("../src/db/client");
const { recentAudit, undoAudit, UndoConflictError } = await import("../src/lib/audit");
const { addCard, createAccount, listAccounts, setBalanceSnapshot } = await import("../src/lib/services/accounts");
const { createGroup } = await import("../src/lib/services/catalog");
const { createPerson } = await import("../src/lib/services/people");
const { runningBalance } = await import("../src/lib/services/reports");
const { addToGroup, createManualTransaction, findTransferCandidates, removeFromGroup } = await import("../src/lib/services/transactions");
const { getImport, importFromAgent } = await import("../src/lib/import/pipeline");
const { importContext, suggestStagedRows, transferCandidates, updateStagedRow } = await import("../src/lib/import/review");
const { validateParsed } = await import("../src/lib/import/validate");

const [alex, sam] = [createPerson("Alex", null, "system"), createPerson("Sam", null, "system")];
const last = (action: string) => recentAudit(500).find((e) => e.action === action)!.id;
let files = 0;
type Row = { date: string; description: string; amount: number; card_last4?: string | null; cardholder?: string | null };
const stage = (accountId: number, transactions: Row[], balances: { opening: number; closing: number } | null = null) => {
  const file = path.join(tmp, `statement-${++files}.csv`);
  fs.writeFileSync(file, `date,description,amount\n${files}\n`);
  return importFromAgent(accountId, file, {
    statement_start: "2025-01-01",
    statement_end: "2025-01-31",
    opening_balance: balances?.opening ?? null,
    closing_balance: balances?.closing ?? null,
    currency: "CAD",
    transactions: transactions.map((t, i) => ({ card_last4: null, cardholder: null, ...t, balance_after: null, source_line: i + 2 })),
    skipped_lines: [{ line: 1, reason: "header" }],
    notes: "",
  }).importId;
};

test("a debt statement whose transactions net to zero keeps the balance as a debt", () => {
  const pdf = { kind: "pdf" as const, rows: null, numberedText: null, pdfBase64: null };
  const parsed = {
    statement_start: "2025-01-01",
    statement_end: "2025-01-31",
    opening_balance: 500,
    closing_balance: 500,
    currency: "CAD",
    transactions: [
      { date: "2025-01-05", description: "PURCHASE", amount: -200, balance_after: null, source_line: null, card_last4: null, cardholder: null },
      { date: "2025-01-20", description: "PAYMENT", amount: 200, balance_after: null, source_line: null, card_last4: null, cardholder: null },
    ],
    skipped_lines: [],
    notes: "",
  };
  assert.equal(validateParsed(parsed, pdf, "CAD", true).balanceSign, -1);
  // A bank account with the same numbers is money you have.
  assert.equal(validateParsed(parsed, pdf, "CAD", false).balanceSign, 1);
  // Printed negative on a debt account: already the owner's convention.
  assert.equal(validateParsed({ ...parsed, opening_balance: -500, closing_balance: -500 }, pdf, "CAD", true).balanceSign, 1);
});

test("committing such a card statement records a negative balance", () => {
  const card = createAccount({ name: "Visa (zero net)", type: "credit_card", currency: "CAD", country: "CA" }, "system").id;
  const id = stage(
    card,
    [
      { date: "2025-01-05", description: "GROCERIES", amount: -200 },
      { date: "2025-01-20", description: "PAYMENT THANK YOU", amount: 200 },
    ],
    { opening: 500, closing: 500 },
  );
  assert.equal(getImport(id).import.closing_balance_minor, -50000);
});

test("the card or cardholder on the statement decides whose it is; Claude can't change it, you can", () => {
  const amex = createAccount({ name: "Amex", type: "credit_card", currency: "CAD", country: "CA", ownerPersonId: alex.id }, "system").id;
  addCard(amex, "7350", sam.id, "system");
  const id = stage(amex, [
    { date: "2025-01-03", description: "SAM COFFEE", amount: -5, card_last4: "7350" },
    { date: "2025-01-04", description: "NO CARD SHOWN", amount: -7 },
  ]);
  const [onCard, plain] = getImport(id).rows;
  assert.equal(onCard.person_id, sam.id);
  const res = suggestStagedRows(id, [
    { stagedId: onCard.id, personId: alex.id, confidence: "low", reason: "history" },
    { stagedId: plain.id, personId: sam.id, confidence: "low", reason: "history" },
  ]);
  assert.equal(getImport(id).rows[0].person_id, sam.id);
  assert.equal(getImport(id).rows[1].person_id, sam.id);
  assert.deepEqual(
    res.skipped.map((s) => [s.staged_id, s.field]),
    [[onCard.id, "person"]],
  );
  assert.equal(importContext(id).rows.find((r) => r.staged_id === onCard.id)!.fixed.person, "card");
  // Your own choice still wins over the card.
  updateStagedRow(id, onCard.id, { personId: alex.id });
  assert.equal(getImport(id).rows[0].person_id, alex.id);
});

test("undoing a trip removal is refused once those transactions are gone", () => {
  const acc = createAccount({ name: "Cash", type: "cash", currency: "CAD", country: "CA" }, "system").id;
  const trip = createGroup({ name: "Lisbon" }, "system");
  const t = createManualTransaction({ accountId: acc, date: "2025-02-01", amountMinor: -1000, description: "TAXI" }, "system");
  const created = last("create_transaction");
  addToGroup(trip, [t], "system");
  removeFromGroup(trip, [t], "system");
  const removal = last("remove_from_group");
  undoAudit(created, "ui"); // allowed: it's no longer in the trip
  assert.throws(() => undoAudit(removal, "ui"), UndoConflictError);
});

test("undoing an add to a trip is refused once it was removed by hand since", () => {
  const acc = createAccount({ name: "Cash 2", type: "cash", currency: "CAD", country: "CA" }, "system").id;
  const trip = createGroup({ name: "Porto" }, "system");
  const t = createManualTransaction({ accountId: acc, date: "2025-02-01", amountMinor: -1000, description: "TRAM" }, "system");
  addToGroup(trip, [t], "system");
  const added = last("add_to_group");
  removeFromGroup(trip, [t], "system");
  assert.throws(() => undoAudit(added, "ui"), UndoConflictError);
  undoAudit(last("remove_from_group"), "ui");
  undoAudit(added, "ui");
});

test("running balance follows a balance recorded inside the range", () => {
  const acc = createAccount(
    { name: "Chequing", type: "chequing", currency: "CAD", country: "CA", startingBalanceMinor: 100000, startingDate: "2025-03-01" },
    "system",
  ).id;
  const tx = (date: string, amount: number) => createManualTransaction({ accountId: acc, date, amountMinor: amount, description: `T ${date} ${amount}` }, "system");
  tx("2025-03-05", -10000); // 900
  tx("2025-03-10", -5000); // the bank says 2,000 at the end of the 10th (a missing deposit)
  tx("2025-03-10", -1000);
  setBalanceSnapshot(acc, "2025-03-10", 200000, "manual", "system");
  tx("2025-03-15", -2500);
  const rows = runningBalance(acc, "2025-03-02", "2025-03-31");
  assert.deepEqual(
    rows.map((r) => r.balance_minor),
    [90000, 201000, 200000, 197500],
  );
  // The last row agrees with the account's balance.
  assert.equal(listAccounts({ date: "2025-03-31" }).find((a) => a.id === acc)!.balance_minor, 197500);
});

test("transfer matching skips other-currency pairs when there is no exchange rate", () => {
  // No rates in this database at all (offline).
  assert.equal((getSqlite().prepare(`SELECT count(*) AS n FROM fx_rates`).get() as { n: number }).n, 0);
  const cad = createAccount({ name: "TD", type: "chequing", currency: "CAD", country: "CA" }, "system").id;
  const usd = createAccount({ name: "Chase", type: "chequing", currency: "USD", country: "US" }, "system").id;
  createManualTransaction({ accountId: cad, date: "2016-05-02", amountMinor: -130000, description: "TO CHASE" }, "system");
  createManualTransaction({ accountId: usd, date: "2016-05-03", amountMinor: 100000, description: "FROM TD" }, "system");
  createManualTransaction({ accountId: usd, date: "2016-05-04", amountMinor: -5000, description: "USD SAME AMOUNT OUT" }, "system");
  assert.doesNotThrow(() => findTransferCandidates(4));
  const id = stage(cad, [{ date: "2016-05-04", description: "FROM CHASE", amount: 50 }]);
  assert.doesNotThrow(() => importContext(id));
  assert.equal(transferCandidates(id).size, 0);
});
