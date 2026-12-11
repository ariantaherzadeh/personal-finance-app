import { z } from "zod";

/**
 * What a parser (the app's Claude call, or an agent over MCP) must produce for one statement.
 * Amounts are decimal numbers in the account's currency, using the owner's sign convention:
 * negative = money out / new debt, positive = money in / debt paid down.
 */
export const ParsedStatement = z.object({
  statement_start: z.string().nullable().describe("First day the statement covers, YYYY-MM-DD, or null if not shown"),
  statement_end: z.string().nullable().describe("Last day the statement covers, YYYY-MM-DD, or null if not shown"),
  opening_balance: z
    .number()
    .nullable()
    .describe("Balance before the first transaction, owner's sign convention (debt is negative), or null if not shown"),
  closing_balance: z
    .number()
    .nullable()
    .describe("Balance after the last transaction, owner's sign convention (debt is negative), or null if not shown"),
  currency: z.string().nullable().describe("ISO currency code shown on the statement, e.g. CAD or USD"),
  transactions: z.array(
    z.object({
      date: z.string().describe("Transaction (not posting) date, YYYY-MM-DD"),
      description: z.string().describe("Description exactly as printed, whitespace collapsed"),
      amount: z.number().describe("Signed amount: negative = money out / new debt, positive = money in / payment"),
      balance_after: z
        .number()
        .nullable()
        .describe("Running balance printed on this row, owner's sign convention, or null"),
      source_line: z
        .number()
        .int()
        .nullable()
        .describe("For CSV/spreadsheet input: the L-number of the row this came from. Null for PDFs."),
      card_last4: z
        .string()
        .nullable()
        .optional()
        .describe("Last 4 digits of the card this row was made on, if the statement shows it (per row or per cardholder section); else null"),
      cardholder: z
        .string()
        .nullable()
        .optional()
        .describe("Cardholder name as printed for this row or its section, if the statement shows it; else null"),
    }),
  ),
  skipped_lines: z
    .array(z.object({ line: z.number().int(), reason: z.string() }))
    .describe("For CSV/spreadsheet input: every row that is NOT a transaction (headers, totals, opening balance rows) with a short reason"),
  notes: z.string().describe("Anything ambiguous the reviewer should know; empty string if nothing"),
});
export type ParsedStatement = z.infer<typeof ParsedStatement>;

export type FileKind = "csv" | "xlsx" | "pdf" | "other";

/** Source file contents made ready for parsing and for verification. */
export type ExtractedFile = {
  kind: FileKind;
  /** For tabular files: rows of cells, index 0 = line 1. */
  rows: string[][] | null;
  /** For tabular files: the text Claude sees, one "L<n>: cell | cell" line per row. */
  numberedText: string | null;
  /** For PDFs: raw bytes, base64. */
  pdfBase64: string | null;
};

export type CheckStatus = "pass" | "fail" | "warn" | "skip";
export type Check = { id: string; label: string; status: CheckStatus; detail: string };
export type ValidationReport = {
  passed: boolean;
  checks: Check[];
  /** +1 if balances were given in the owner's convention, -1 if given as "amount owed". */
  balanceSign: 1 | -1;
};
