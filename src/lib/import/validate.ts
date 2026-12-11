import { moneyValuesInFields, toMinor } from "@/lib/money";
import type { Check, ExtractedFile, ParsedStatement, ValidationReport } from "./types";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_LIKE =
  /\b(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{1,2}[ -](jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?([ -]\d{2,4})?|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2}(,? \d{4})?)\b/i;

function isRealDate(s: string): boolean {
  if (!ISO_DATE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function fmt(minor: number): string {
  return (minor / 100).toFixed(2);
}

/**
 * Deterministic checks on a parser's output. Nothing here trusts the parser: every check is
 * recomputed from the parsed numbers and, for CSV/Excel, from the original file's cells.
 * Any "fail" blocks committing the import.
 */
export function validateParsed(
  parsed: ParsedStatement,
  file: ExtractedFile,
  accountCurrency: string,
  /** Credit card, loan, mortgage...: its balance is a debt (negative in the owner's convention). */
  isLiability = false,
): ValidationReport {
  const checks: Check[] = [];
  const txs = parsed.transactions;
  const add = (c: Check) => checks.push(c);

  add({
    id: "has_rows",
    label: "Transactions found",
    status: txs.length > 0 ? "pass" : "warn",
    detail: `${txs.length} transaction(s) parsed`,
  });

  // 1. Dates are real dates, inside the statement period.
  const badDates = txs.filter((t) => !isRealDate(t.date)).map((t) => t.date);
  add({
    id: "dates_valid",
    label: "Dates are valid",
    status: badDates.length ? "fail" : "pass",
    detail: badDates.length ? `Invalid: ${badDates.slice(0, 5).join(", ")}` : "All dates are valid YYYY-MM-DD",
  });
  if (parsed.statement_start && parsed.statement_end) {
    const outside = txs.filter(
      (t) => isRealDate(t.date) && (t.date < parsed.statement_start! || t.date > parsed.statement_end!),
    );
    add({
      id: "dates_in_period",
      label: "Dates inside statement period",
      // Card statements often include a few transactions dated just before the period.
      status: outside.length ? "warn" : "pass",
      detail: outside.length
        ? `${outside.length} row(s) outside ${parsed.statement_start}..${parsed.statement_end}`
        : `All within ${parsed.statement_start}..${parsed.statement_end}`,
    });
  }

  // 2. Amounts are usable money values.
  const badAmounts = txs.filter((t) => !Number.isFinite(t.amount) || toMinor(t.amount) === 0);
  add({
    id: "amounts_valid",
    label: "Amounts are non-zero numbers",
    status: badAmounts.length ? "fail" : "pass",
    detail: badAmounts.length ? `${badAmounts.length} row(s) with zero or invalid amounts` : "OK",
  });

  // 3. Currency matches the account.
  if (parsed.currency) {
    const ok = parsed.currency.toUpperCase() === accountCurrency;
    add({
      id: "currency",
      label: "Currency matches account",
      status: ok ? "pass" : "fail",
      detail: ok ? accountCurrency : `Statement says ${parsed.currency}, account is ${accountCurrency}`,
    });
  }

  // 4. CSV/Excel: every transaction is traceable to a row whose cells contain its amount,
  //    and every row that looks like a transaction is accounted for.
  if (file.rows) {
    const rows = file.rows;
    const problems: string[] = [];
    const used = new Map<number, number>();
    for (const t of txs) {
      if (t.source_line == null || t.source_line < 1 || t.source_line > rows.length) {
        problems.push(`"${t.description}" has no valid source line`);
        continue;
      }
      used.set(t.source_line, (used.get(t.source_line) ?? 0) + 1);
      const values = moneyValuesInFields(rows[t.source_line - 1]);
      if (!values.has(Math.abs(toMinor(t.amount)))) {
        problems.push(`L${t.source_line}: amount ${t.amount} is not in that row`);
      }
    }
    for (const [line, n] of used) if (n > 1) problems.push(`L${line} was used for ${n} transactions`);
    add({
      id: "amounts_traceable",
      label: "Every amount appears in its source row",
      status: problems.length ? "fail" : "pass",
      detail: problems.length ? problems.slice(0, 8).join("; ") : `${txs.length} row(s) matched to the file`,
    });

    const skipped = new Set(parsed.skipped_lines.map((s) => s.line));
    const missed: number[] = [];
    rows.forEach((r, i) => {
      const line = i + 1;
      if (used.has(line) || skipped.has(line)) return;
      const hasDate = r.some((c) => DATE_LIKE.test(c));
      const hasMoney = moneyValuesInFields(r).size > 0;
      if (hasDate && hasMoney) missed.push(line);
    });
    add({
      id: "rows_covered",
      label: "No transaction-like rows were missed",
      status: missed.length ? "fail" : "pass",
      detail: missed.length
        ? `Rows with a date and an amount that were neither parsed nor explained: ${missed
            .slice(0, 15)
            .map((l) => `L${l}`)
            .join(", ")}`
        : "Every row is either a transaction or explained as skipped",
    });
  }

  // 5. Opening + sum(transactions) = closing. Try the owner's convention first, then
  //    the "amount owed is positive" convention that credit-card statements print.
  const sum = txs.reduce((s, t) => s + toMinor(t.amount), 0);
  let balanceSign: 1 | -1 = 1;
  if (parsed.opening_balance != null && parsed.closing_balance != null) {
    const open = toMinor(parsed.opening_balance);
    const close = toMinor(parsed.closing_balance);
    const owner = open + sum === close;
    const owed = -open + sum === -close;
    if (!owner && owed) balanceSign = -1;
    // Both reconcile when the transactions net to zero (opening = closing). Then the numbers
    // can't tell which convention the statement prints: a debt account's balance is a debt.
    if (owner && owed && isLiability && close > 0) balanceSign = -1;
    add({
      id: "reconciles",
      label: "Opening balance + transactions = closing balance",
      status: owner || owed ? "pass" : "fail",
      detail:
        owner || owed
          ? `${fmt(open)} ${sum >= 0 ? "+" : "−"} ${fmt(Math.abs(sum))} reconciles to ${fmt(close)}${owed && !owner ? " (balances printed as amount owed)" : ""}`
          : `Off by ${fmt(Math.abs(close - (open + sum)))} (owner convention) / ${fmt(Math.abs(-close - (-open + sum)))} (owed convention)`,
    });
  } else {
    add({
      id: "reconciles",
      label: "Opening balance + transactions = closing balance",
      status: file.kind === "pdf" ? "warn" : "skip",
      detail: "Statement has no opening/closing balance to check against",
    });
  }

  // 6. Running balances printed on rows are consistent with the amounts.
  const withBal = txs.filter((t) => t.balance_after != null);
  if (withBal.length >= 2 && withBal.length === txs.length) {
    const ok = (sign: 1 | -1, order: typeof txs) => {
      for (let i = 1; i < order.length; i++) {
        const prev = sign * toMinor(order[i - 1].balance_after!);
        const cur = sign * toMinor(order[i].balance_after!);
        if (prev + toMinor(order[i].amount) !== cur) return false;
      }
      return true;
    };
    // Statements list newest-first or oldest-first; accept either order.
    const reversed = [...txs].reverse();
    const consistent = ok(1, txs) || ok(-1, txs) || ok(1, reversed) || ok(-1, reversed);
    add({
      id: "running_balance",
      label: "Running balances are consistent",
      status: consistent ? "pass" : "fail",
      detail: consistent ? `${withBal.length} running balances check out` : "Row balances don't follow from the amounts",
    });
  }

  return { passed: !checks.some((c) => c.status === "fail"), checks, balanceSign };
}
