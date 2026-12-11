// Recurring charges: spotted from the transactions, then confirmed, cancelled or dismissed by the user.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

process.env.FINANCE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "finance-subscriptions-"));
process.env.FINANCE_ROOT = path.resolve(import.meta.dirname, "..");
process.env.FINANCE_FX_OFFLINE = "1";

const { getSqlite } = await import("../src/db/client");
getSqlite()
  .prepare(`INSERT INTO fx_rates (date, base, quote, rate, source) VALUES ('2020-01-02', 'USD', 'CAD', 1.25, 'test')`)
  .run();
const { recentAudit, undoAudit } = await import("../src/lib/audit");
const { createAccount } = await import("../src/lib/services/accounts");
const { createManualTransaction } = await import("../src/lib/services/transactions");
const { detectCadence, keyForTransaction, listSubscriptions, setSubscription, subscriptionKey } = await import("../src/lib/services/subscriptions");

const day = (n: number) => new Date(Date.now() - n * 864e5).toLocaleDateString("en-CA");
const card = createAccount({ name: "Visa", type: "credit_card", currency: "USD", country: "US", startingBalanceMinor: 0, startingDate: "2020-01-01" }, "system").id;
const cad = createAccount({ name: "TD", type: "chequing", currency: "CAD", country: "CA", startingBalanceMinor: 0, startingDate: "2020-01-01" }, "system").id;
const charge = (accountId: number, daysAgo: number, amountMinor: number, description: string) =>
  createManualTransaction({ accountId, date: day(daysAgo), amountMinor, description }, "system");

// Monthly streaming, with a changing reference number in the statement text.
for (const [i, d] of [5, 35, 65, 96].entries()) charge(card, d, -15_49, `STREAMFLIX.COM 866-555-01${i}`);
// Monthly phone bill in CAD.
for (const d of [10, 40, 71]) charge(cad, d, -50_00, "MAPLE MOBILE PAYMENT");
// Groceries: often, but not on a schedule or at one amount.
for (const [d, a] of [[2, -83_12], [9, -12_40], [11, -140_00], [30, -55_55]] as const) charge(card, d, a, "CORNER GROCER");
// A gym that stopped a year ago: regular, but not worth suggesting any more.
for (const d of [400, 430, 460, 490]) charge(card, d, -40_00, "IRONWORKS GYM");

test("keys ignore numbers, punctuation and case", () => {
  assert.equal(subscriptionKey("STREAMFLIX.COM 866-555-0100"), "STREAMFLIX COM");
  assert.equal(subscriptionKey("Streamflix.com"), "STREAMFLIX COM");
});

test("cadence needs regular gaps at a steady amount", () => {
  const monthly = [5, 35, 65].map((d) => ({ date: day(d), amount_minor: 10_00 }));
  assert.equal(detectCadence(monthly), "monthly");
  assert.equal(detectCadence(monthly.map((c, i) => ({ ...c, amount_minor: [10_00, 90_00, 3_00][i] }))), null);
  assert.equal(detectCadence([{ date: day(1), amount_minor: 1 }, { date: day(2), amount_minor: 1 }]), null);
});

test("regular charges still going are suggested; groceries and stopped ones aren't", () => {
  const s = listSubscriptions({ currency: "USD" });
  assert.deepEqual(s.suggested.map((v) => v.key).sort(), ["MAPLE MOBILE PAYMENT", "STREAMFLIX COM"]);
  const flix = s.suggested.find((v) => v.key === "STREAMFLIX COM")!;
  assert.equal(flix.cadence, "monthly");
  assert.equal(flix.charges.length, 4);
  assert.equal(flix.monthly_minor, 15_49);
  assert.equal(s.suggested.find((v) => v.key === "MAPLE MOBILE PAYMENT")!.monthly_minor, 40_00); // 50 CAD / 1.25
  assert.equal(s.active.length, 0);
});

test("confirming, cancelling and dismissing, each undoable", () => {
  setSubscription({ key: "STREAMFLIX.COM 866-555-0199", status: "active", name: "Streamflix" }, "ui");
  setSubscription({ key: "MAPLE MOBILE PAYMENT", status: "active" }, "ui");
  let s = listSubscriptions({ currency: "CAD" });
  assert.deepEqual(s.active.map((v) => v.name).sort(), ["MAPLE MOBILE PAYMENT", "Streamflix"]);
  assert.equal(s.monthly_total_minor, 50_00 + Math.round(15_49 * 1.25));
  assert.equal(s.yearly_total_minor, s.monthly_total_minor * 12);

  setSubscription({ key: "STREAMFLIX COM", status: "cancelled" }, "ui");
  s = listSubscriptions({ currency: "USD" });
  assert.equal(s.cancelled[0].name, "Streamflix"); // the name is kept
  assert.equal(s.cancelled[0].charged_after_cancel, false);

  setSubscription({ key: "CORNER GROCER", status: "ignored" }, "ui");
  assert.equal(listSubscriptions({ currency: "USD" }).ignored[0].key, "CORNER GROCER");

  // Undo, newest first: groceries forgotten, Streamflix active again, then (past the phone bill) never decided.
  const audits = recentAudit(10).filter((a) => a.action === "set_subscription");
  undoAudit(audits[0].id, "ui");
  undoAudit(audits[1].id, "ui");
  s = listSubscriptions({ currency: "USD" });
  assert.equal(s.ignored.length, 0);
  assert.equal(s.active.find((v) => v.key === "STREAMFLIX COM")!.name, "Streamflix");
  undoAudit(audits[3].id, "ui"); // audits[2] is the phone bill
  assert.ok(listSubscriptions({ currency: "USD" }).suggested.some((v) => v.key === "STREAMFLIX COM"));
});

test("a charge seen once can be tracked from its transaction with a cadence", () => {
  const id = charge(card, 20, -99_00, "CLOUDBOX ANNUAL #4471");
  assert.equal(keyForTransaction(id), "CLOUDBOX ANNUAL");
  setSubscription({ key: keyForTransaction(id), status: "active", cadence: "yearly" }, "ui");
  const v = listSubscriptions({ currency: "USD" }).active.find((x) => x.key === "CLOUDBOX ANNUAL")!;
  assert.equal(v.cadence, "yearly");
  assert.equal(v.monthly_minor, 8_25);
  assert.equal(v.overdue, false);
  setSubscription({ key: "CLOUDBOX ANNUAL", status: "clear" }, "ui");
  assert.ok(!listSubscriptions({ currency: "USD" }).active.some((x) => x.key === "CLOUDBOX ANNUAL"));
});
