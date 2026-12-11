import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "finance-people-"));
process.env.FINANCE_DATA_DIR = tmp;
process.env.FINANCE_ROOT = path.resolve(import.meta.dirname, "..");
process.env.FINANCE_FX_OFFLINE = "1";

const fixture = path.join(import.meta.dirname, "fixtures", "visa-two-cardholders.csv");

const { addCard, createAccount, listAccounts, listCards, setBalanceSnapshot } = await import("../src/lib/services/accounts");
const { importFromAgent, commitImport, getImport, routeStagedRows } = await import("../src/lib/import/pipeline");
const { listTransactions, createManualTransaction } = await import("../src/lib/services/transactions");
const { createPerson, listPeople, matchCardholder, resolvePerson, setPersonAliases } = await import("../src/lib/services/people");

const row = (line: number, date: string, description: string, amount: number, card: string, holder: string | null) => ({
  date,
  description,
  amount,
  balance_after: null,
  source_line: line,
  card_last4: card,
  cardholder: holder,
});

const parse = {
  statement_start: "2025-11-01",
  statement_end: "2025-11-30",
  opening_balance: null,
  closing_balance: null,
  currency: "CAD",
  transactions: [
    row(2, "2025-11-02", "LOBLAWS #1032", -80, "4821", "ALEX M"),
    row(3, "2025-11-05", "SHOPPERS DRUG MART", -25.5, "7350", "SAM R"),
    row(4, "2025-11-09", "PAYMENT THANK YOU", 500, "4821", "ALEX M"),
    row(5, "2025-11-12", "INDIGO BOOKS", -40, "7350", "SAM R"),
    row(6, "2025-11-20", "NETFLIX.COM", -16.99, "7777", null),
  ],
  skipped_lines: [{ line: 1, reason: "header" }],
  notes: "",
};

// A new install has no people: nobody's names are built in.
assert.deepEqual(listPeople(), []);
createPerson("Alex", null, "system");
createPerson("Sam", null, "system");
const alex = resolvePerson("Alex")!;
const sam = resolvePerson("sam")!;

describe("people", () => {
  test("people are the ones you add; joint is null", () => {
    assert.deepEqual(listPeople().map((p) => p.name), ["Alex", "Sam"]);
    assert.equal(resolvePerson("joint"), null);
    assert.throws(() => resolvePerson("Bob"), /No person "Bob"/);
  });

  test("cardholder names match by first name or statement name, never ambiguously", () => {
    const people = listPeople();
    assert.equal(matchCardholder("ALEX M", people)?.name, "Alex");
    assert.equal(matchCardholder("MS SAM R.", people)?.name, "Sam");
    assert.equal(matchCardholder("ALEXANDRA", people), null);
    assert.equal(matchCardholder("ALEX & SAM", people), null);
    setPersonAliases(sam, "S RIVERA", "system");
    assert.equal(matchCardholder("S RIVERA", listPeople())?.name, "Sam");
  });
});

describe("one credit card statement, two cardholders", () => {
  const visa = createAccount(
    { name: "Visa", type: "credit_card", currency: "CAD", country: "CA", ownerPersonId: alex },
    "system",
  );
  addCard(visa.id, "4821", alex, "system");
  addCard(visa.id, "**** 7350", sam, "system");

  test("cards are stored by their last 4 digits; re-adding one changes its cardholder", () => {
    assert.deepEqual(listCards(visa.id).map((c) => [c.last4, c.person_name]), [["4821", "Alex"], ["7350", "Sam"]]);
    addCard(visa.id, "7350", null, "system");
    assert.equal(listCards(visa.id).find((c) => c.last4 === "7350")!.person_id, null);
    addCard(visa.id, "7350", sam, "system");
    assert.throws(() => addCard(visa.id, "x", null, "system"), /last 4 digits/);
  });

  let importId = 0;
  test("each row is tagged with its card and cardholder; unknown cards are flagged", () => {
    const res = importFromAgent(visa.id, fixture, parse);
    importId = res.importId;
    assert.equal(res.validation.passed, true);
    assert.deepEqual(res.rowsByCard, { "···4821": 2, "···7350": 2, "···7777": 1 });
    // The unknown card's row falls back to the account owner.
    assert.deepEqual(res.rowsByPerson, { Alex: 3, Sam: 2 });
    assert.deepEqual(res.unmatchedCards, ["7777"]);
    const check = res.validation.checks.find((c) => c.id === "cards_matched")!;
    assert.equal(check.status, "warn");
    assert.match(check.detail, /···7777 isn't set up/);
  });

  test("adding the missing card and re-matching fixes the rows", () => {
    addCard(visa.id, "7777", sam, "system");
    const res = routeStagedRows(importId);
    assert.deepEqual(res.unmatchedCards, []);
    assert.deepEqual(res.rowsByPerson, { Alex: 2, Sam: 3 });
    assert.equal(getImport(importId).validation!.checks.find((c) => c.id === "cards_matched")!.status, "pass");
  });

  test("commit keeps card and person on each transaction; one account, one balance", () => {
    setBalanceSnapshot(visa.id, "2025-10-31", -10000, "manual", "system");
    commitImport(importId, "system");
    const rows = listTransactions({ accountId: visa.id }).rows;
    assert.equal(rows.length, 5);
    assert.equal(rows.find((r) => r.description_raw === "NETFLIX.COM")!.card_last4, "7777");
    assert.equal(listTransactions({ personId: sam }).total, 3);
    assert.equal(listTransactions({ personId: alex }).total, 2);
    // -100 - 80 - 25.50 + 500 - 40 - 16.99 = 237.51
    assert.equal(listAccounts({ date: "2025-11-30" }).find((a) => a.id === visa.id)!.balance_minor, 23751);
  });

  test("a hand-entered transaction takes its card's holder, else the account owner", () => {
    const a = createManualTransaction({ accountId: visa.id, date: "2025-12-01", amountMinor: -500, description: "COFFEE", cardLast4: "7350" }, "system");
    const b = createManualTransaction({ accountId: visa.id, date: "2025-12-01", amountMinor: -700, description: "LUNCH" }, "system");
    const rows = listTransactions({ accountId: visa.id }).rows;
    assert.equal(rows.find((r) => r.id === a)!.person_name, "Sam");
    assert.equal(rows.find((r) => r.id === b)!.person_name, "Alex");
  });

  test("on a joint account a hand-entered transaction is joint unless someone is named", () => {
    const chq = createAccount({ name: "Joint chequing", type: "chequing", currency: "CAD", country: "CA" }, "system");
    const a = createManualTransaction({ accountId: chq.id, date: "2025-11-03", amountMinor: -1200, description: "FARMERS MARKET" }, "system");
    const b = createManualTransaction(
      { accountId: chq.id, date: "2025-11-04", amountMinor: -3000, description: "HAIRCUT", personId: sam },
      "system",
    );
    const rows = listTransactions({ accountId: chq.id }).rows;
    assert.equal(rows.find((r) => r.id === a)!.person_id, null);
    assert.equal(rows.find((r) => r.id === b)!.person_name, "Sam");
    assert.equal(listTransactions({ personId: "joint", accountId: chq.id }).total, 1);
  });
});
