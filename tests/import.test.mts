/**
 * End-to-end checks of the import pipeline and the write tools, against a throwaway database.
 * Run with: npm test
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { before, describe, test } from "node:test";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "finance-test-"));
process.env.FINANCE_DATA_DIR = tmp;
process.env.FINANCE_ROOT = path.resolve(import.meta.dirname, "..");
process.env.FINANCE_FX_OFFLINE = "1"; // no network in tests; rates are inserted below

const fixture = (name: string) => path.join(import.meta.dirname, "fixtures", name);

// Imported after the env is set, so the app opens the temp database.
const { getSqlite, getReadOnlySqlite } = await import("../src/db/client");
const { createAccount, listAccounts } = await import("../src/lib/services/accounts");
const { importFromAgent, commitImport, getImport } = await import("../src/lib/import/pipeline");
const { bulkCategorize, listTransactions } = await import("../src/lib/services/transactions");
const { resolveCategory } = await import("../src/lib/services/catalog");
const { undoAudit } = await import("../src/lib/audit");
const { parseMoneyToken } = await import("../src/lib/money");
const { runReadOnlyQuery } = await import("../src/mcp/query");
const { convertMinor, invalidateFxCache } = await import("../src/lib/fx");

const goodParse = {
  statement_start: "2025-11-01",
  statement_end: "2025-11-30",
  opening_balance: 1000,
  closing_balance: 2254.94,
  currency: "CAD",
  transactions: [
    { date: "2025-11-03", description: "PAYROLL ACME CORP", amount: 2500, balance_after: 3500, source_line: 3 },
    { date: "2025-11-05", description: "LOBLAWS #123 TORONTO", amount: -1234.56, balance_after: 2265.44, source_line: 4 },
    { date: "2025-11-07", description: "STARBUCKS 4471", amount: -5.25, balance_after: 2260.19, source_line: 5 },
    { date: "2025-11-07", description: "STARBUCKS 4471", amount: -5.25, balance_after: 2254.94, source_line: 6 },
  ],
  skipped_lines: [
    { line: 1, reason: "header" },
    { line: 2, reason: "opening balance row" },
  ],
  notes: "",
};

let accountId: number;

before(() => {
  accountId = createAccount({ name: "TD Chequing", institution: "TD", type: "chequing", currency: "CAD", country: "CA" }, "system").id;
});

describe("money parsing", () => {
  test("statement number formats", () => {
    assert.equal(parseMoneyToken("1,234.56"), 123456);
    assert.equal(parseMoneyToken("$1,234.56"), 123456);
    assert.equal(parseMoneyToken("(12.00)"), -1200);
    assert.equal(parseMoneyToken("12.00-"), -1200);
    assert.equal(parseMoneyToken("1 234,56"), 123456);
    assert.equal(parseMoneyToken("2025-11-03"), null);
    assert.equal(parseMoneyToken("STARBUCKS"), null);
  });
});

describe("validation", () => {
  test("a wrong amount is caught", () => {
    const bad = structuredClone(goodParse);
    bad.transactions[1].amount = -1234.65; // transposed digits
    bad.closing_balance = 2254.85;
    const other = createAccount({ name: "Scratch 1", type: "chequing", currency: "CAD", country: "CA" }, "system").id;
    const { validation } = importFromAgent(other, fixture("chequing-nov.csv"), bad);
    assert.equal(validation.passed, false);
    assert.equal(validation.checks.find((c) => c.id === "amounts_traceable")?.status, "fail");
  });

  test("a dropped row is caught", () => {
    const bad = structuredClone(goodParse);
    bad.transactions.splice(2, 1);
    const other = createAccount({ name: "Scratch 2", type: "chequing", currency: "CAD", country: "CA" }, "system").id;
    const { validation, importId } = importFromAgent(other, fixture("chequing-nov.csv"), bad);
    assert.equal(validation.passed, false);
    assert.equal(validation.checks.find((c) => c.id === "rows_covered")?.status, "fail");
    assert.equal(validation.checks.find((c) => c.id === "reconciles")?.status, "fail");
    assert.throws(() => commitImport(importId, "system"), /failed validation/);
  });
});

describe("import and commit", () => {
  test("a correct parse passes, commits, and sets the balance", () => {
    const { importId, validation } = importFromAgent(accountId, fixture("chequing-nov.csv"), goodParse);
    assert.equal(validation.passed, true, JSON.stringify(validation.checks, null, 2));
    const res = commitImport(importId, "system");
    assert.equal(res.committed, 4);
    const acct = listAccounts({ date: "2025-12-31" }).find((a) => a.id === accountId)!;
    assert.equal(acct.balance_minor, 225494);
  });

  test("the same file cannot be imported twice", () => {
    assert.throws(() => importFromAgent(accountId, fixture("chequing-nov.csv"), goodParse), /already imported/);
  });

  test("an overlapping statement flags only the real duplicates", () => {
    const { importId, duplicates } = importFromAgent(accountId, fixture("chequing-nov-dec.csv"), {
      statement_start: null,
      statement_end: null,
      opening_balance: null,
      closing_balance: null,
      currency: "CAD",
      transactions: [
        { date: "2025-11-07", description: "STARBUCKS 4471", amount: -5.25, balance_after: 2260.19, source_line: 2 },
        { date: "2025-11-07", description: "STARBUCKS 4471", amount: -5.25, balance_after: 2254.94, source_line: 3 },
        { date: "2025-12-01", description: "RENT PAYMENT", amount: -1800, balance_after: 454.94, source_line: 4 },
      ],
      skipped_lines: [{ line: 1, reason: "header" }],
      notes: "",
    });
    assert.equal(duplicates, 2);
    assert.equal(commitImport(importId, "system").committed, 1);
    const acct = listAccounts({ date: "2025-12-31" }).find((a) => a.id === accountId)!;
    assert.equal(acct.balance_minor, 45494);
  });

  test("staged rows keep the review state", () => {
    const { rows } = getImport(1);
    assert.ok(rows.length > 0);
  });
});

describe("agent write tools", () => {
  test("bulk categorize: dry run, apply, undo", () => {
    const coffee = resolveCategory("Food > Coffee");
    const dry = bulkCategorize({ pattern: "starbucks", categoryId: coffee.id, dryRun: true }, "agent");
    assert.equal(dry.matched, 2);
    assert.equal(listTransactions({ categoryId: coffee.id }).total, 0);

    bulkCategorize({ pattern: "starbucks", categoryId: coffee.id, createRule: true }, "agent");
    assert.equal(listTransactions({ categoryId: coffee.id }).total, 2);

    const auditId = (getSqlite().prepare(`SELECT id FROM audit_log WHERE action = 'update_transactions' ORDER BY id DESC`).get() as { id: number }).id;
    undoAudit(auditId, "agent");
    assert.equal(listTransactions({ categoryId: coffee.id }).total, 0);
  });
});

describe("exchange rates", () => {
  test("conversion refuses to guess when there is no real rate", () => {
    invalidateFxCache();
    assert.throws(() => convertMinor(10000, "USD", "CAD", "2025-11-15"), /No USD\/CAD exchange rates/);
    assert.equal(convertMinor(10000, "CAD", "CAD", "2025-11-15"), 10000);
  });

  test("uses the rate for the day, or the closest earlier business day", () => {
    const ins = getSqlite().prepare(`INSERT INTO fx_rates (date, base, quote, rate, source) VALUES (?, 'USD', 'CAD', ?, 'test')`);
    ins.run("2025-10-01", 1.39);
    ins.run("2025-11-13", 1.4);
    ins.run("2025-11-14", 1.41);
    invalidateFxCache();
    assert.equal(convertMinor(10000, "USD", "CAD", "2025-11-14"), 14100);
    assert.equal(convertMinor(10000, "USD", "CAD", "2025-11-16"), 14100); // Sunday → Friday's rate
    assert.throws(() => convertMinor(10000, "USD", "CAD", "2025-09-30"), /on or before 2025-09-30/);
  });
});

describe("read-only SQL", () => {
  test("SELECT works and can convert currency", () => {
    const res = runReadOnlyQuery(`SELECT sum(to_ccy(amount_minor, currency, 'USD', date)) AS usd FROM transactions`);
    assert.equal(res.rows.length, 1);
    assert.equal(typeof (res.rows[0] as { usd: number }).usd, "number");
  });

  test("writes are refused", () => {
    assert.throws(() => runReadOnlyQuery(`DELETE FROM transactions`));
    assert.throws(() => runReadOnlyQuery(`SELECT 1; DELETE FROM transactions`));
    assert.throws(() => getReadOnlySqlite().prepare(`DELETE FROM transactions`).run(), /readonly/i);
  });
});
