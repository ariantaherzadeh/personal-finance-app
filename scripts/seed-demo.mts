/**
 * Fills a separate demo database with sample data so the UI can be tried out.
 * Usage: npm run demo:seed && npm run demo   (uses ./.demo-data, never your real ./data)
 */
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const dir = path.join(root, ".demo-data");
fs.rmSync(dir, { recursive: true, force: true });
process.env.FINANCE_DATA_DIR = dir;
process.env.FINANCE_ROOT = root;

// Demo dates are written for Nov–Dec 2025; shift them so "November" is last month.
const now = new Date();
const offset = (now.getFullYear() - 2025) * 12 + now.getMonth() - 11; // months to add to 2025-11 → last month
const d = (iso: string) => {
  const [y, m, day] = iso.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1 + offset, day));
  return t.toISOString().slice(0, 10);
};

const { addCard, createAccount, today } = await import("../src/lib/services/accounts");
const { importFromAgent, commitImport } = await import("../src/lib/import/pipeline");
const tx = await import("../src/lib/services/transactions");
const catalog = await import("../src/lib/services/catalog");
const { updateFxRates } = await import("../src/lib/fx");
// A fictional household. New installs start with no people; the demo adds two.
const { createPerson } = await import("../src/lib/services/people");
const alex = createPerson("Alex", null, "system").id;
const sam = createPerson("Sam", null, "system").id;

const chequing = createAccount({ name: "TD Chequing", institution: "TD", type: "chequing", currency: "CAD", country: "CA", mask: "6203" }, "system");
const amex = createAccount(
  { name: "Amex Cobalt", institution: "American Express", type: "credit_card", currency: "CAD", country: "CA", mask: "4821", ownerPersonId: alex, startingBalanceMinor: -45000, startingDate: d("2025-10-31") },
  "system",
);
// One Amex statement, two cards: Alex's and Sam's supplementary card.
addCard(amex.id, "4821", alex, "system");
addCard(amex.id, "7350", sam, "system");
const chase = createAccount(
  { name: "Chase Checking", institution: "Chase", type: "chequing", currency: "USD", country: "US", ownerPersonId: alex, startingBalanceMinor: 300000, startingDate: d("2025-10-31") },
  "system",
);
createAccount({ name: "Maple Street duplex", type: "property", currency: "CAD", country: "CA", startingBalanceMinor: 125000000, startingDate: d("2025-10-31") }, "system");
const mortgage = createAccount(
  { name: "Maple Street mortgage", institution: "RBC", type: "mortgage", currency: "CAD", country: "CA", startingBalanceMinor: -78000000, startingDate: d("2025-10-31") },
  "system",
);

fs.mkdirSync(dir, { recursive: true });
const fixture = path.join(dir, "chequing-statement.csv");
fs.writeFileSync(
  fixture,
  fs.readFileSync(path.join(root, "tests/fixtures/chequing-nov.csv"), "utf8").replace(/2025-\d\d-\d\d/g, (m) => d(m)),
);
const { importId } = importFromAgent(chequing.id, fixture, {
  statement_start: d("2025-11-01"),
  statement_end: d("2025-11-30"),
  opening_balance: 1000,
  closing_balance: 2254.94,
  currency: "CAD",
  transactions: [
    { date: d("2025-11-03"), description: "PAYROLL ACME CORP", amount: 2500, balance_after: 3500, source_line: 3 },
    { date: d("2025-11-05"), description: "LOBLAWS #123 TORONTO", amount: -1234.56, balance_after: 2265.44, source_line: 4 },
    { date: d("2025-11-07"), description: "STARBUCKS 4471", amount: -5.25, balance_after: 2260.19, source_line: 5 },
    { date: d("2025-11-07"), description: "STARBUCKS 4471", amount: -5.25, balance_after: 2254.94, source_line: 6 },
  ],
  skipped_lines: [{ line: 1, reason: "header" }, { line: 2, reason: "opening balance" }],
  notes: "",
});
commitImport(importId, "system");

const add = (accountId: number, date: string, amount: number, description: string, category?: string, cardLast4?: string) =>
  tx.createManualTransaction(
    {
      accountId,
      date,
      amountMinor: Math.round(amount * 100),
      description,
      categoryId: category ? catalog.resolveCategory(category).id : null,
      cardLast4,
    },
    "system",
  );

// A trip paid partly in CAD (Amex) and partly in USD (Chase)
const trip = catalog.createGroup({ name: "New York trip", kind: "trip", startDate: d("2025-11-12"), endDate: d("2025-11-16") }, "system");
const tripTx = [
  add(amex.id, d("2025-11-02"), -612.4, "AIR CANADA TORONTO", "Flights"),
  add(chase.id, d("2025-11-13"), -820, "THE HOXTON WILLIAMSBURG", "Lodging"),
  add(chase.id, d("2025-11-14"), -96.3, "CARBONE NEW YORK", "Restaurants"),
  add(chase.id, d("2025-11-15"), -42, "MOMA ADMISSION", "Travel Activities"),
];
tx.addToGroup(trip, tripTx, "system");

add(amex.id, d("2025-11-09"), -86.12, "UBER EATS TORONTO");
add(amex.id, d("2025-11-20"), -23.4, "UBER EATS TORONTO", undefined, "7350");
add(amex.id, d("2025-12-03"), -64.2, "SHOPPERS DRUG MART #812", "Pharmacy", "7350");
add(amex.id, d("2025-12-02"), -145.88, "LOBLAWS #123 TORONTO", "Groceries");
// Recurring charges for the Subscriptions page: two confirmed, one cancelled, the rest left as suggestions.
for (const m of ["10", "11", "12"]) {
  add(amex.id, d(`2025-${m}-04`), -16.99, `NETFLIX.COM 866-579-71${m}`, "Software & Streaming");
  add(chase.id, d(`2025-${m}-11`), -11.99, "SPOTIFY USA", "Software & Streaming");
  add(amex.id, d(`2025-${m}-18`), -65, "ROGERS WIRELESS PAYMENT", "Phone");
}
for (const m of ["10", "11", "12"]) add(chase.id, d(`2025-${m}-02`), -45, "IRONWORKS GYM BROOKLYN", "Fitness");
const subs = await import("../src/lib/services/subscriptions");
subs.setSubscription({ key: "NETFLIX.COM", status: "active", name: "Netflix" }, "system");
subs.setSubscription({ key: "ROGERS WIRELESS PAYMENT", status: "active", name: "Rogers phone" }, "system");
subs.setSubscription({ key: "IRONWORKS GYM BROOKLYN", status: "cancelled", name: "Ironworks gym" }, "system");
// After the imported November chequing statement, so that statement still adds up (see Data checks).
const pay = add(amex.id, d("2025-12-02"), 450, "PAYMENT RECEIVED - THANK YOU");
const payOut = add(chequing.id, d("2025-12-02"), -450, "AMEX BILL PAYMENT");
add(chase.id, d("2025-12-01"), 5200, "DIRECT DEP ACME US PAYROLL", "Salary");
add(chase.id, d("2025-12-03"), -2400, "RENT BROOKLYN APT", "Rent");
const principal = add(mortgage.id, d("2025-12-01"), 1350.0, "MORTGAGE PAYMENT PRINCIPAL", "Loan Payment");
// The payment from chequing: $1,350 of it paid down the mortgage (a transfer), $630 was interest.
const mortgagePay = add(chequing.id, d("2025-12-01"), -1980, "RBC MORTGAGE PMT");

// Rental property: everything is tagged to the property; the unit, if any, goes in the notes.
const prop = catalog.createProperty({ name: "Maple Street duplex", currency: "CAD" }, "system");
const rentIn = add(chequing.id, d("2025-12-01"), 2300, "E-TRANSFER RENT UPPER UNIT", "Rental Income");
const repair = add(chequing.id, d("2025-12-05"), -380, "HOME DEPOT #7011", "Repairs");
const tax = add(chequing.id, d("2025-12-02"), -1650, "CITY OF TORONTO PROPERTY TAX", "Rental Property Tax");
const insurance = add(chequing.id, d("2025-12-02"), -210, "SQUARE ONE INSURANCE", "Rental Insurance");
tx.updateTransactions([rentIn, repair, tax, insurance], { propertyId: prop }, "system");
tx.updateTransactions([rentIn], { notes: "Unit 1" }, "system");
tx.updateTransactions([repair], { notes: "Unit 2: kitchen faucet" }, "system");
const splits = await import("../src/lib/services/splits");
splits.setTransactionParts(
  mortgagePay,
  [
    { amountMinor: -135000, transferTo: principal },
    { amountMinor: -63000, categoryId: catalog.resolveCategory("Rental Mortgage Interest").id, propertyId: prop },
  ],
  "system",
);

catalog.setBudget(catalog.resolveCategory("Food").id, 90000, "CAD", "system");
catalog.setBudget(catalog.resolveCategory("Restaurants").id, 30000, "CAD", "system");

// A rule (a decision you've made), and the December chequing statement staged for review, with
// suggestions the way Claude makes them during an import.
const { createRule } = await import("../src/lib/services/rules");
const review = await import("../src/lib/import/review");
createRule({ pattern: "TIM HORTONS", categoryId: catalog.resolveCategory("Coffee").id, setMerchant: "Tim Hortons" }, "system");
const cardPay = add(amex.id, d("2025-12-27"), 300, "PAYMENT RECEIVED - THANK YOU", "Credit Card Payment");
const decRows = [
  { date: d("2025-12-30"), description: "INTERAC E-TRANSFER SAM", amount: -200 },
  { date: d("2025-12-29"), description: "AMEX BILL PAYMENT", amount: -300 },
  { date: d("2025-12-22"), description: "TIM HORTONS #2231", amount: -4.85 },
  { date: d("2025-12-22"), description: "ENBRIDGE GAS", amount: -96.4 },
  { date: d("2025-12-15"), description: "PAYROLL ACME CORP", amount: 2500 },
];
const decFile = path.join(dir, "td-chequing-december.csv");
fs.writeFileSync(decFile, ["Date,Description,Amount", ...decRows.map((r) => `${r.date},${r.description},${r.amount.toFixed(2)}`)].join("\n") + "\n");
const { importId: decImport } = importFromAgent(chequing.id, decFile, {
  statement_start: d("2025-12-01"),
  statement_end: d("2025-12-31"),
  opening_balance: null,
  closing_balance: null,
  currency: "CAD",
  transactions: decRows.map((r, i) => ({ ...r, balance_after: null, source_line: i + 2 })),
  skipped_lines: [{ line: 1, reason: "header" }],
  notes: "",
});
const staged = (text: string) => review.importContext(decImport).rows.find((r) => r.description.startsWith(text))!.staged_id;
review.suggestStagedRows(decImport, [
  { stagedId: staged("INTERAC"), confidence: "low", needsInput: true, reason: "An e-transfer to Sam: money to her own account (a transfer), or paying her back for something (spending)?" },
  { stagedId: staged("AMEX BILL"), linkTransactionId: cardPay, categoryId: catalog.resolveCategory("Credit Card Payment").id, confidence: "high", reason: "The Amex received $300.00 two days earlier; this is the other side of that payment." },
  { stagedId: staged("ENBRIDGE"), categoryId: catalog.resolveCategory("Utilities").id, propertyId: prop, merchant: "Enbridge Gas", confidence: "medium", reason: "Gas bill; you pay utilities for the Maple Street duplex from this account. Check whether it's the duplex or home." },
  { stagedId: staged("PAYROLL"), categoryId: catalog.resolveCategory("Salary").id, merchant: "Acme payroll", confidence: "high", reason: "Categorized as Salary every time before." },
]);

// Real Bank of Canada rates, like the app itself uses.
const fx = await updateFxRates();
console.log(`Downloaded ${fx.added} USD/CAD rates (latest ${fx.latest})`);

// Gold, valued at the market price from today, the day it's added: today's real price is
// downloaded (if that fails, a made-up price for today stands in).
const assets = await import("../src/lib/services/assets");
const { updateMetalPrices } = await import("../src/lib/metals");
const coins = createAccount(
  {
    name: "Gold coins",
    type: "other_asset",
    currency: "CAD",
    country: "CA",
    ownerPersonId: sam,
    metal: { symbol: "XAU", unit: "troy_oz", purity: null },
    firstHolding: { quantity: 4, amountMinor: 2_016_000, notes: "4 Maple Leaf coins" },
  },
  "system",
);
// Tracking starts the day a holding is added (today), at today's price.
assets.recordHolding(coins.id, { date: today(), quantity: 1, amountMinor: 520_000, notes: "1 Maple Leaf" }, "system");
createAccount(
  {
    name: "Family jewellery",
    type: "other_asset",
    currency: "CAD",
    country: "CA",
    metal: { symbol: "XAU", unit: "g", purity: 0.75 },
    firstHolding: { quantity: 85, amountMinor: null, notes: "18k set" },
  },
  "system",
);
await updateMetalPrices().catch((e) => {
  console.log(`No gold price downloaded (${(e as Error).message}); using US$3,600/oz for today`);
  assets.setMetalPrice("XAU", today(), 3600, "system");
});

console.log(`Demo data written to ${dir} (credit-card payment #${pay}/#${payOut} left unlinked to show transfer suggestions; December statement staged as import #${decImport})`);
