/**
 * The one definition of what counts as income, spending, or neither, used by every report.
 *
 * - transfer: moving money between your own accounts. Either linked as a transfer, or in a
 *   category of kind 'transfer' (e.g. a card payment whose other side isn't imported). Never
 *   income or spending.
 * - otherwise the category's kind: 'income' or 'expense'. A refund in an expense category is a
 *   positive expense row, so it reduces spending rather than counting as income.
 * - uncategorized: by sign; money in is income, money out is spending.
 *
 * Spending = -sum(amount_minor) of 'expense' rows; income = sum(amount_minor) of 'income' rows.
 *
 * Reports read the transaction_lines view (src/db/views.ts), not transactions: a split transaction
 * counts as its parts, each with its own category, property, person and transfer.
 */
export type FlowKind = "income" | "expense" | "transfer";

/** SQL expression giving a transaction's FlowKind. Needs `t` (transactions) and `c` (its category, LEFT JOIN). */
export function flowKindSql(t = "t", c = "c") {
  return `(CASE WHEN ${t}.transfer_id IS NOT NULL OR ${c}.kind = 'transfer' THEN 'transfer'
               WHEN ${c}.kind IS NOT NULL THEN ${c}.kind
               WHEN ${t}.amount_minor > 0 THEN 'income' ELSE 'expense' END)`;
}
