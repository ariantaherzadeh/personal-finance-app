// Market-priced assets (physical gold, ...): quantity held x price, in net worth and history.
// Tracking starts the day a holding is added, so "today" is set with a mocked clock.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";

process.env.FINANCE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "finance-metals-"));
process.env.FINANCE_ROOT = path.resolve(import.meta.dirname, "..");
process.env.FINANCE_FX_OFFLINE = "1";
mock.timers.enable({ apis: ["Date"], now: new Date("2024-06-10T12:00:00") });

const { getSqlite, getReadOnlySqlite } = await import("../src/db/client");
const { recentAudit, undoAudit, UndoConflictError } = await import("../src/lib/audit");
const { positionOf, updateMetalPrices } = await import("../src/lib/metals");
const { createAccount, listAccounts, setBalanceSnapshot } = await import("../src/lib/services/accounts");
const { assetSummary, deleteHolding, recordHolding, setMetalPrice, setPurity } = await import("../src/lib/services/assets");
const { netWorth } = await import("../src/lib/services/reports");

// USD→CAD 1.40 from 2024 on; gold US$2,000/oz on 2024-06-03, US$2,500 on 2025-01-02. Today is 2024-06-10.
getSqlite()
  .prepare(`INSERT INTO fx_rates (date, base, quote, rate, source) VALUES ('2024-01-02', 'USD', 'CAD', 1.4, 'test')`)
  .run();
setMetalPrice("XAU", "2024-06-03", 2000, "system");
setMetalPrice("XAU", "2025-01-02", 2500, "system");
const last = (action: string) => recentAudit(500).find((e) => e.action === action)!.id;

const gold = createAccount(
  {
    name: "Gold coins",
    type: "other_asset",
    currency: "CAD",
    country: "CA",
    metal: { symbol: "XAU", unit: "troy_oz", purity: null },
    firstHolding: { quantity: 2, amountMinor: 560000 },
  },
  "system",
).id;

test("valued at quantity x price, converted to the account's currency", () => {
  const s = assetSummary(gold, "2024-07-01");
  assert.equal(s.quantity, 2);
  assert.equal(s.price_usd, 2000);
  assert.equal(s.value_minor, 2 * 2000 * 1.4 * 100); // C$5,600
  assert.equal(s.cost_minor, 560000);
  assert.equal(s.gain_minor, 0);
  // Later price, same holding.
  assert.equal(assetSummary(gold, "2025-02-01").value_minor, 2 * 2500 * 1.4 * 100);
});

test("account balances and net worth use the market value; before it was added it's worth nothing", () => {
  const acc = (date: string) => listAccounts({ date }).find((a) => a.id === gold)!;
  assert.equal(acc("2025-02-01").balance_minor, 700000);
  assert.equal(acc("2024-06-01").balance_minor, 0);
  assert.equal(netWorth({ currency: "CAD", date: "2025-02-01" }).assets_minor, 700000);
  // Agent SQL sees the same value.
  const row = getReadOnlySqlite().prepare(`SELECT asset_value(?, '2025-02-01') AS v`).get(gold) as { v: number };
  assert.equal(row.v, 700000);
});

test("before any known price it counts at cost", () => {
  const early = createAccount(
    {
      name: "Old silver",
      type: "other_asset",
      currency: "CAD",
      country: "CA",
      metal: { symbol: "XAG", unit: "g", purity: 0.925 },
      firstHolding: { quantity: 500, amountMinor: 30000 },
    },
    "system",
  ).id;
  const s = assetSummary(early, "2024-07-01");
  assert.equal(s.price_usd, null);
  assert.equal(s.value_minor, 30000);
  assert.equal(s.gain_minor, null);
});

test("grams and purity: 31.1 g of 18k gold is 0.75 troy oz of gold", () => {
  const ring = createAccount(
    {
      name: "Ring",
      type: "other_asset",
      currency: "USD",
      country: "CA",
      metal: { symbol: "XAU", unit: "g", purity: 0.75 },
      firstHolding: { quantity: 31.1034768, amountMinor: null },
    },
    "system",
  ).id;
  const s = assetSummary(ring, "2024-06-10");
  assert.equal(s.value_minor, 0.75 * 2000 * 100); // US$1,500, no conversion
  assert.equal(s.cost_minor, null); // price paid unknown
  assert.equal(s.gain_minor, null);
  setPurity(ring, 0.9167, "system");
  assert.equal(assetSummary(ring, "2024-06-10").value_minor, Math.round(0.9167 * 2000 * 100));
});

test("sales reduce quantity and cost at average cost; can't sell more than held", () => {
  recordHolding(gold, { date: "2024-09-01", quantity: 2, amountMinor: 640000 }, "system"); // 4 oz, cost 12,000
  recordHolding(gold, { date: "2025-01-15", quantity: -1, amountMinor: 350000 }, "system");
  const s = assetSummary(gold, "2025-02-01");
  assert.equal(s.quantity, 3);
  assert.equal(s.cost_minor, 900000); // 3/4 of 12,000
  assert.equal(s.value_minor, 3 * 2500 * 1.4 * 100);
  assert.equal(s.gain_minor, 1050000 - 900000);
  assert.throws(() => recordHolding(gold, { date: "2025-02-01", quantity: -5, amountMinor: null }, "system"), /more than was held/);
  // A sale dated before the purchases that cover it is refused too.
  assert.throws(() => recordHolding(gold, { date: "2024-06-10", quantity: -3, amountMinor: null }, "system"), /more than was held/);
  // Nothing before the day it was added.
  assert.throws(() => recordHolding(gold, { date: "2024-06-09", quantity: 1, amountMinor: null }, "system"), /started on 2024-06-10/);
  assert.equal(assetSummary(gold, "2025-02-01").holdings.length, 3);
});

test("positionOf: all sold leaves zero cost; a missing price makes cost unknown", () => {
  assert.deepEqual(positionOf([{ date: "2024-01-01", quantity: 1, amount_minor: 100 }, { date: "2024-02-01", quantity: -1, amount_minor: 150 }]), {
    quantity: 0,
    cost_minor: 0,
  });
  assert.equal(positionOf([{ date: "2024-01-01", quantity: 1, amount_minor: null }]).cost_minor, null);
});

test("no balances on a metal holding; deleting a trade is undoable", () => {
  assert.throws(() => setBalanceSnapshot(gold, "2025-01-01", 1, "manual", "system"), /record a purchase or sale/);
  const sale = assetSummary(gold).holdings.find((h) => h.quantity < 0)!;
  deleteHolding(sale.id, "system");
  assert.equal(assetSummary(gold, "2025-02-01").quantity, 4);
  undoAudit(last("delete_holding"), "ui");
  assert.equal(assetSummary(gold, "2025-02-01").quantity, 3);
});

test("a downloaded price never replaces one set by hand; price undo restores the old one", () => {
  getSqlite()
    .prepare(
      `INSERT INTO market_prices (symbol, date, price_usd, source) VALUES ('XAU', '2025-01-02', 9999, 'gold-api')
       ON CONFLICT (symbol, date) DO UPDATE SET price_usd = excluded.price_usd WHERE market_prices.source = 'gold-api'`,
    )
    .run();
  assert.equal(assetSummary(gold, "2025-02-01").price_usd, 2500);
  setMetalPrice("XAU", "2025-01-02", 2600, "system");
  assert.equal(assetSummary(gold, "2025-02-01").price_usd, 2600);
  undoAudit(last("set_metal_price"), "ui");
  assert.equal(assetSummary(gold, "2025-02-01").price_usd, 2500);
});

test("creating the holding can't be undone once trades were added", () => {
  const id = createAccount(
    {
      name: "Bar",
      type: "other_asset",
      currency: "CAD",
      country: "CA",
      metal: { symbol: "XAU", unit: "kg", purity: null },
      firstHolding: { quantity: 1, amountMinor: null },
    },
    "system",
  ).id;
  const created = last("create_account");
  recordHolding(id, { date: "2024-07-01", quantity: 0.5, amountMinor: null }, "system");
  assert.throws(() => undoAudit(created, "ui"), UndoConflictError);
  undoAudit(last("record_holding"), "ui");
  undoAudit(created, "ui");
  const left = getSqlite().prepare(`SELECT (SELECT count(*) FROM asset_holdings WHERE account_id = ?) + (SELECT count(*) FROM accounts WHERE id = ?) AS n`).get(id, id) as { n: number };
  assert.equal(left.n, 0);
});

test("validation", () => {
  const base = { name: "X", type: "other_asset" as const, currency: "CAD" as const, country: "CA" as const };
  assert.throws(() => createAccount({ ...base, metal: { symbol: "XAU", unit: "g", purity: 1.5 } }, "system"), /Purity/);
  assert.throws(() => createAccount({ ...base, type: "loan", metal: { symbol: "XAU", unit: "g" } }, "system"), /asset/);
  assert.throws(
    () => createAccount({ ...base, firstHolding: { quantity: 1, amountMinor: null } }, "system"),
    /market-priced/,
  );
  const chq = createAccount({ ...base, type: "chequing" }, "system").id;
  assert.throws(() => recordHolding(chq, { date: "2024-01-01", quantity: 1, amountMinor: null }, "system"), /isn't a market-priced/);
});

test("tracking starts the day it's added, at that day's price, which is whole dollars", async () => {
  mock.timers.setTime(new Date("2025-03-03T09:00:00").getTime());
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ price: 2650.62, currency: "USD" })) as typeof fetch;
  try {
    const bar = createAccount(
      {
        name: "Bar added later",
        type: "other_asset",
        currency: "USD",
        country: "US",
        metal: { symbol: "XAU", unit: "troy_oz", purity: null },
        firstHolding: { quantity: 1, amountMinor: 250000 },
      },
      "system",
    ).id;
    await updateMetalPrices();
    const s = assetSummary(bar, "2025-03-03");
    assert.deepEqual(s.holdings.map((h) => h.date), ["2025-03-03"]);
    assert.equal(s.price_usd, 2651);
    assert.equal(s.price_date, "2025-03-03");
    assert.equal(s.value_minor, 265100);
    assert.equal(assetSummary(bar, "2025-03-02").value_minor, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
  setMetalPrice("XAU", "2025-03-04", 2700.5, "system");
  assert.equal(assetSummary(gold, "2025-03-04").price_usd, 2701);
});
