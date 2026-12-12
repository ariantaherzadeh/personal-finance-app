/** Starts the real MCP server over stdio against a temp database and calls a few tools. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = path.resolve(import.meta.dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "finance-mcp-"));
const transport = new StdioClientTransport({
  command: "npx",
  args: ["tsx", "--tsconfig", path.join(root, "tsconfig.json"), path.join(root, "src/mcp/server.mts")],
  env: { ...process.env, FINANCE_DATA_DIR: tmp, FINANCE_FX_OFFLINE: "1" } as Record<string, string>,
  cwd: os.tmpdir(), // prove the server doesn't depend on the working directory
});
const client = new Client({ name: "test", version: "0" });
await client.connect(transport);
after(() => client.close());

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  if (res.isError) throw new Error(res.content[0].text);
  return JSON.parse(res.content[0].text);
};

test("lists tools", async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const n of ["query_sql", "stage_statement", "bulk_categorize", "recent_changes"]) assert.ok(names.includes(n), n);
  assert.ok(!names.includes("undo_change"), "there is no undo");
});

test("agent import flow end to end", async () => {
  const acct = await call("create_account", { name: "Amex Cobalt", type: "credit_card", currency: "CAD", country: "CA" });
  const file = path.join(root, "tests/fixtures/chequing-nov.csv");
  const read = await call("read_statement_file", { path: file });
  assert.match(read.numberedText, /^L1: Date \| Description/);
  const staged = await call("stage_statement", {
    account_id: acct.id,
    path: file,
    parsed: {
      statement_start: "2025-11-01", statement_end: "2025-11-30", opening_balance: 1000, closing_balance: 2254.94, currency: "CAD",
      transactions: [
        { date: "2025-11-03", description: "PAYROLL ACME CORP", amount: 2500, balance_after: 3500, source_line: 3 },
        { date: "2025-11-05", description: "LOBLAWS #123 TORONTO", amount: -1234.56, balance_after: 2265.44, source_line: 4 },
        { date: "2025-11-07", description: "STARBUCKS 4471", amount: -5.25, balance_after: 2260.19, source_line: 5 },
        { date: "2025-11-07", description: "STARBUCKS 4471", amount: -5.25, balance_after: 2254.94, source_line: 6 },
      ],
      skipped_lines: [{ line: 1, reason: "header" }, { line: 2, reason: "opening balance" }],
      notes: "",
    },
  });
  assert.equal(staged.validation.passed, true);
  await call("commit_import", { import_id: staged.importId });
  const q = await call("query_sql", { sql: "SELECT count(*) AS n, sum(amount_minor) AS total FROM transactions" });
  assert.deepEqual(q.rows[0], { n: 4, total: 125494 });
  const dry = await call("bulk_categorize", { pattern: "loblaws", category: "Groceries" });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.matched, 1);
});

test("query_sql refuses writes", async () => {
  await assert.rejects(call("query_sql", { sql: "DELETE FROM transactions" }), /read queries/);
});
