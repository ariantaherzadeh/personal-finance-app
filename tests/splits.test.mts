// Split transactions: a transaction divided into parts that reports count instead of it.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

process.env.FINANCE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "finance-splits-"));
process.env.FINANCE_ROOT = path.resolve(import.meta.dirname, "..");
process.env.FINANCE_FX_OFFLINE = "1";

const { getSqlite } = await import("../src/db/client");
const { allowHistoryChange } = await import("../src/db/protect");
const { recentAudit } = await import("../src/lib/audit");
const { createAccount, listAccounts } = await import("../src/lib/services/accounts");
const { createPerson } = await import("../src/lib/services/people");
const { createProperty, propertyPnL, resolveCategory } = await import("../src/lib/services/catalog");
const { runHealthCheck } = await import("../src/lib/services/health");
const { cashflowByMonth, spendingByCategory } = await import("../src/lib/services/reports");
const { listParts, setTransactionParts, transferOtherSide } = await import("../src/lib/services/splits");
const { bulkCategorize, createManualTransaction, filteredFlowAmounts, findTransferCandidates, getTransaction, linkTransfer, listTransactions, unlinkTransfer } =
  await import("../src/lib/services/transactions");

const chq = createAccount({ name: "Chequing", type: "chequing", currency: "CAD", country: "CA" }, "system").id;
const mortgage = createAccount(
  { name: "Mortgage", type: "mortgage", currency: "CAD", country: "CA", startingBalanceMinor: -300_000_00, startingDate: "2026-01-01" },
  "system",
).id;
const sam = createPerson("Sam", null, "system").id;
const duplex = createProperty({ name: "Duplex", currency: "CAD" }, "system");
const month = new Date().toLocaleDateString("en-CA").slice(0, 7);
const date = `${month}-03`;
const cat = (name: string) => resolveCategory(name).id;
const add = (accountId: number, amount: number, description: string, categoryId: number | null = null) =>
  createManualTransaction({ accountId, date, amountMinor: amount, description, categoryId }, "system");
const balance = (id: number) => listAccounts({ includeArchived: true }).find((a) => a.id === id)!.balance_minor;
const integrity = () => runHealthCheck().issues.filter((i) => i.check === "integrity");

describe("a mortgage payment split into principal and interest", () => {
  const payment = add(chq, -2000_00, "MORTGAGE PMT");
  const principal = add(mortgage, 1600_00, "PAYMENT RECEIVED");
  const chqBefore = balance(chq);

  test("linking the whole payment to the principal is refused: the amounts differ", () => {
    assert.throws(() => linkTransfer(payment, principal, "system"), /different amounts.*split #\d+/);
  });

  test("the parts must add up to the transaction", () => {
    assert.throws(
      () => setTransactionParts(payment, [{ amountMinor: -1600_00, transferTo: principal }, { amountMinor: -300_00 }], "system"),
      /add up to -1900\.00 CAD but the transaction is -2000\.00 CAD/,
    );
    assert.throws(() => setTransactionParts(payment, [{ amountMinor: -2000_00 }], "system"), /at least two parts/);
    assert.throws(
      () => setTransactionParts(payment, [{ amountMinor: -1500_00, transferTo: principal }, { amountMinor: -500_00 }], "system"),
      /same amount/,
    );
    assert.equal(listParts(payment).length, 0, "a refused split changes nothing");
  });

  test("splitting links the principal part as a transfer and categorizes the interest", () => {
    const parts = setTransactionParts(
      payment,
      [
        { amountMinor: -1600_00, transferTo: principal },
        { amountMinor: -400_00, categoryId: cat("Rental Mortgage Interest"), propertyId: duplex, personId: sam, notes: "December interest" },
      ],
      "system",
    );
    assert.equal(parts.length, 2);
    assert.equal(parts[0].transfer_to, principal);
    assert.equal(parts[0].transfer_to_account, "Mortgage");
    assert.equal(parts[1].category_name, "Rental Mortgage Interest");
    assert.equal(transferOtherSide(principal)?.transaction_id, payment);
    assert.equal(getTransaction(payment)!.part_count, 2);
  });

  test("the transaction and the balances are unchanged", () => {
    const t = getTransaction(payment)!;
    assert.equal(t.amount_minor, -2000_00);
    assert.equal(t.transfer_id, null);
    assert.equal(balance(chq), chqBefore);
  });

  test("reports count the interest as spending and leave out the principal", () => {
    const spent = spendingByCategory({ currency: "CAD", from: `${month}-01`, to: `${month}-31` });
    assert.deepEqual(spent.map((r) => [r.category, r.spent_minor]), [["Rental Property", 400_00]]);
    const flow = cashflowByMonth({ currency: "CAD", months: 1 }).find((r) => r.month === month)!;
    assert.equal(flow.expense_minor, -400_00);
    assert.equal(flow.income_minor, 0);
    const [pnl] = propertyPnL({ propertyId: duplex });
    assert.equal(pnl.expense_minor, -400_00);
  });

  test("the transaction list's totals count the parts that are money in or out", () => {
    assert.deepEqual(filteredFlowAmounts({ search: "MORTGAGE" }).map((r) => r.amount_minor), [-400_00]);
    assert.deepEqual(filteredFlowAmounts({ propertyId: duplex }).map((r) => r.amount_minor), [-400_00]);
    assert.deepEqual(filteredFlowAmounts({ accountId: mortgage }), [], "the principal received is a transfer");
  });

  test("filters find a split transaction by its parts", () => {
    assert.deepEqual(listTransactions({ propertyId: duplex }).rows.map((r) => r.id), [payment]);
    assert.deepEqual(listTransactions({ personId: sam }).rows.map((r) => r.id), [payment]);
    assert.deepEqual(listTransactions({ categoryId: cat("Rental Property") }).rows.map((r) => r.id), [payment]);
    assert.ok(!listTransactions({ categoryId: "none" }).rows.some((r) => r.id === payment));
  });

  test("the data check is satisfied: the transfer has two sides and the parts add up", () => {
    assert.deepEqual(integrity(), []);
  });

  test("a split transaction can't be linked as a whole, nor suggested as a transfer", () => {
    const other = add(mortgage, 2000_00, "OTHER");
    assert.throws(() => linkTransfer(payment, other, "system"), /is split/);
    assert.ok(!findTransferCandidates().some((c) => (c as { out_id: number }).out_id === payment));
  });

  test("rules and bulk categorizing leave split transactions alone", () => {
    const res = bulkCategorize({ pattern: "MORTGAGE PMT", categoryId: cat("Rent") }, "system");
    assert.equal(res.matched, 0);
  });

  test("unlinking from the other side keeps the part, no longer a transfer", () => {
    unlinkTransfer(principal, "system");
    const [p] = listParts(payment);
    assert.equal(p.transfer_id, null);
    assert.equal(getTransaction(principal)!.transfer_id, null);
    assert.deepEqual(integrity(), []);
    const d = JSON.parse(recentAudit(5).find((e) => e.action === "unlink_transfer")!.details!);
    assert.equal(d.parts[0].transaction_id, payment);
  });

  test("re-splitting replaces the parts, logged with what they were", () => {
    setTransactionParts(
      payment,
      [
        { amountMinor: -1600_00, transferTo: principal },
        { amountMinor: -350_00, categoryId: cat("Rental Mortgage Interest"), propertyId: duplex },
        { amountMinor: -50_00, categoryId: cat("Bank Fees") },
      ],
      "system",
    );
    assert.equal(listParts(payment).length, 3);
    assert.equal(listParts(payment)[1].person_id, null, "left out, the person is the transaction's (joint)");
    const entry = recentAudit(5).find((e) => e.action === "split_transaction")!;
    const d = JSON.parse(entry.details!);
    assert.equal(d.before.length, 2);
    assert.equal(d.before[1].notes, "December interest");
  });

  test("removing the split unlinks its transfer and counts the transaction whole again", () => {
    setTransactionParts(payment, [], "system");
    assert.equal(listParts(payment).length, 0);
    assert.equal(getTransaction(principal)!.transfer_id, null);
    const flow = cashflowByMonth({ currency: "CAD", months: 1 }).find((r) => r.month === month)!;
    assert.equal(flow.expense_minor, -2000_00);
    assert.deepEqual(integrity(), []);
  });
});

describe("splits and history", () => {
  test("a part can't be moved to another transaction", () => {
    const a = add(chq, -50_00, "SHOP A");
    add(chq, -50_00, "SHOP B");
    setTransactionParts(a, [{ amountMinor: -30_00, categoryId: cat("Groceries") }, { amountMinor: -20_00, categoryId: cat("Household") }], "system");
    const [p] = listParts(a);
    assert.throws(() => getSqlite().prepare(`UPDATE transaction_parts SET transaction_id = transaction_id + 1 WHERE id = ?`).run(p.id), /can't be changed/);
  });

  test("a transaction linked as a whole can't be split until unlinked", () => {
    const out = add(chq, -75_00, "TO MORTGAGE");
    const inn = add(mortgage, 75_00, "FROM CHEQUING");
    linkTransfer(out, inn, "system");
    assert.throws(() => setTransactionParts(out, [{ amountMinor: -70_00 }, { amountMinor: -5_00 }], "system"), /Unlink it first/);
  });

  test("the data check reports parts that no longer add up", () => {
    const t = add(chq, -90_00, "SPLIT ME");
    setTransactionParts(t, [{ amountMinor: -60_00, categoryId: cat("Groceries") }, { amountMinor: -30_00, categoryId: cat("Coffee") }], "system");
    allowHistoryChange(() => getSqlite().prepare(`UPDATE transaction_parts SET amount_minor = -10 WHERE transaction_id = ? AND amount_minor = -3000`).run(t));
    assert.ok(integrity().some((i) => /parts don't match/.test(i.title) && i.detail.includes(`#${t}`)));
  });
});
