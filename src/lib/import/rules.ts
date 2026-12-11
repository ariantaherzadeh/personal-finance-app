/** How to turn a statement into rows: given to Claude Code by the MCP server's import prompt and tools. */
export const PARSING_RULES = `Rules:
- Output every transaction on the statement, in the order the statement lists them. Do not merge, drop or invent rows.
- Sign convention is from the account owner's point of view, regardless of how the bank prints it:
  negative = money out of the owner's pocket or new debt (purchases, fees, interest charged, withdrawals, payments sent);
  positive = money in or debt paid down (deposits, salary, refunds, a payment received by a credit card).
  On a credit card statement a purchase is negative and the monthly payment is positive.
- Balances (opening, closing, per-row) use the same convention: money owed on a credit card, loan or mortgage is a NEGATIVE balance.
- Copy amounts exactly as printed (to the cent). Copy descriptions as printed, collapsing whitespace.
- Dates as YYYY-MM-DD. Use the transaction date, not the posting date, when both are shown. Infer the year from the statement period when rows omit it.
- For CSV/spreadsheet input (lines prefixed "L<n>:"): set source_line on each transaction to its row number, and list EVERY other row in skipped_lines with a reason (header, total, opening balance, blank, etc.). A row is one transaction at most.
- For PDFs, source_line is null and skipped_lines is empty. Take opening/closing balance and statement period from the statement summary.
- When the statement shows which card or cardholder a row belongs to (a card number column, a "Card ending 1234" or cardholder-name section heading on credit card statements with more than one card), set card_last4 and/or cardholder on every row it applies to. Otherwise leave them null. Stage the whole statement against its one account; the app tags each row with its card and person.
- Use null for anything the document does not show. Mention anything ambiguous in notes.`;
