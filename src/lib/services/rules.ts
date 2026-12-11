import { getSqlite } from "@/db/client";
import { atomic, recordAudit, type Actor } from "@/lib/audit";

/**
 * A rule is a decision you made: transactions that match it always get what it sets, during
 * import and when applied to existing transactions. Claude suggests everything rules don't cover.
 */
export type Rule = {
  id: number;
  // When it matches
  match_type: "contains" | "equals" | "regex";
  /** Matched case-insensitively against the statement's description. */
  pattern: string;
  account_id: number | null;
  direction: "in" | "out" | null;
  /** Positive cents, whatever the direction. */
  amount_min_minor: number | null;
  amount_max_minor: number | null;
  // What it sets (NULL = leave alone)
  category_id: number | null;
  set_merchant: string | null;
  set_person_id: number | null;
  set_joint: number;
  set_property_id: number | null;
  set_notes: string | null;
  priority: number;
};

export type RuleRow = Rule & { category_name: string | null; person_name: string | null; property_name: string | null; account_name: string | null };

/** Fields of a transaction a rule can set, by the names used in review. */
export type RuleField = "category" | "merchant" | "person" | "property" | "notes";

export function ruleFields(rule: Rule): RuleField[] {
  const f: RuleField[] = [];
  if (rule.category_id != null) f.push("category");
  if (rule.set_merchant != null) f.push("merchant");
  if (rule.set_person_id != null || rule.set_joint) f.push("person");
  if (rule.set_property_id != null) f.push("property");
  if (rule.set_notes != null) f.push("notes");
  return f;
}

export function listRules(): RuleRow[] {
  return getSqlite()
    .prepare(
      `SELECT r.*, c.name AS category_name, p.name AS person_name, pr.name AS property_name, a.name AS account_name
       FROM rules r
       LEFT JOIN categories c ON c.id = r.category_id
       LEFT JOIN people p ON p.id = r.set_person_id
       LEFT JOIN properties pr ON pr.id = r.set_property_id
       LEFT JOIN accounts a ON a.id = r.account_id
       ORDER BY r.priority DESC, r.id`,
    )
    .all() as RuleRow[];
}

export function loadRules(): Rule[] {
  return getSqlite().prepare(`SELECT * FROM rules ORDER BY priority DESC, id`).all() as Rule[];
}

type Matchable = Pick<Rule, "match_type" | "pattern"> & Partial<Pick<Rule, "direction" | "amount_min_minor" | "amount_max_minor">>;

export function ruleMatches(rule: Matchable, description: string, amountMinor?: number): boolean {
  if (amountMinor != null) {
    if (rule.direction === "in" && amountMinor <= 0) return false;
    if (rule.direction === "out" && amountMinor >= 0) return false;
    const abs = Math.abs(amountMinor);
    if (rule.amount_min_minor != null && abs < rule.amount_min_minor) return false;
    if (rule.amount_max_minor != null && abs > rule.amount_max_minor) return false;
  }
  const d = description.toLowerCase();
  const p = rule.pattern.toLowerCase();
  if (rule.match_type === "equals") return d.trim() === p.trim();
  if (rule.match_type === "regex") {
    try {
      return new RegExp(rule.pattern, "i").test(description);
    } catch {
      return false;
    }
  }
  return d.includes(p);
}

/** First matching rule (highest priority, then oldest) for a transaction in an account. */
export function findRule(rules: Rule[], accountId: number, description: string, amountMinor: number): Rule | undefined {
  return rules.find((r) => (r.account_id == null || r.account_id === accountId) && ruleMatches(r, description, amountMinor));
}

/** Describes a rule in words: `"UBER EATS" (out, $10–$50) → Food › Delivery, "Uber Eats", Sam`. */
export function describeRule(r: RuleRow): string {
  const money = (m: number) => `$${(m / 100).toFixed(2)}`;
  const when = [
    r.account_name && `on ${r.account_name}`,
    r.direction && (r.direction === "in" ? "money in" : "money out"),
    r.amount_min_minor != null && r.amount_max_minor != null
      ? r.amount_min_minor === r.amount_max_minor
        ? money(r.amount_min_minor)
        : `${money(r.amount_min_minor)}–${money(r.amount_max_minor)}`
      : r.amount_min_minor != null
        ? `≥ ${money(r.amount_min_minor)}`
        : r.amount_max_minor != null && `≤ ${money(r.amount_max_minor)}`,
  ].filter(Boolean);
  const sets = [
    r.category_name,
    r.set_merchant && `"${r.set_merchant}"`,
    r.set_joint ? "joint" : r.person_name,
    r.property_name,
    r.set_notes && `note "${r.set_notes}"`,
  ].filter(Boolean);
  return `${r.match_type} "${r.pattern}"${when.length ? ` (${when.join(", ")})` : ""} → ${sets.join(", ")}`;
}

export type RuleInput = {
  pattern: string;
  matchType?: Rule["match_type"];
  accountId?: number | null;
  direction?: "in" | "out" | null;
  /** Positive cents. */
  amountMinMinor?: number | null;
  amountMaxMinor?: number | null;
  categoryId?: number | null;
  setMerchant?: string | null;
  /** A person id, "joint", or null/undefined to leave whose it is alone. */
  setPerson?: number | "joint" | null;
  setPropertyId?: number | null;
  setNotes?: string | null;
  priority?: number;
};

export function createRule(input: RuleInput, actor: Actor): number {
  const pattern = input.pattern?.trim();
  if (!pattern) throw new Error("A rule needs description text to match");
  const matchType = input.matchType ?? "contains";
  if (matchType === "regex") {
    try {
      new RegExp(pattern, "i");
    } catch (e) {
      throw new Error(`Invalid regex: ${(e as Error).message}`);
    }
  }
  const blank = (v: string | null | undefined) => (v?.trim() ? v.trim() : null);
  const min = input.amountMinMinor ?? null;
  const max = input.amountMaxMinor ?? null;
  if ((min != null && min < 0) || (max != null && max < 0)) throw new Error("Amounts in a rule are positive; use direction for in or out");
  if (min != null && max != null && min > max) throw new Error("The minimum amount is above the maximum");
  const row = {
    match_type: matchType,
    pattern,
    account_id: input.accountId ?? null,
    direction: input.direction ?? null,
    amount_min_minor: min,
    amount_max_minor: max,
    category_id: input.categoryId ?? null,
    set_merchant: blank(input.setMerchant),
    set_person_id: typeof input.setPerson === "number" ? input.setPerson : null,
    set_joint: input.setPerson === "joint" ? 1 : 0,
    set_property_id: input.setPropertyId ?? null,
    set_notes: blank(input.setNotes),
    priority: input.priority ?? 0,
  };
  if (!ruleFields({ id: 0, ...row }).length) throw new Error("A rule has to set something: a category, description, person, property or note");
  const sqlite = getSqlite();
  return atomic(() => {
    const cols = Object.keys(row);
    const id = Number(
      sqlite
        .prepare(`INSERT INTO rules (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
        .run(...Object.values(row)).lastInsertRowid,
    );
    const described = describeRule(listRules().find((r) => r.id === id)!);
    recordAudit({
      actor,
      action: "create_rule",
      summary: `Rule: ${described}`,
      details: row,
      undo: [{ sql: `DELETE FROM rules WHERE id = ?`, params: [id] }],
      guards: [{ label: "the rule", sql: `SELECT json_array(${cols.join(", ")}) AS state FROM rules WHERE id = ?`, params: [id] }],
    });
    return id;
  });
}

export function deleteRule(id: number, actor: Actor) {
  const sqlite = getSqlite();
  const rule = listRules().find((r) => r.id === id);
  if (!rule) throw new Error(`No rule ${id}`);
  const raw = sqlite.prepare(`SELECT * FROM rules WHERE id = ?`).get(id) as Record<string, string | number | null>;
  const cols = Object.keys(raw);
  atomic(() => {
    // Staged rows it matched keep their values; they just stop being fixed by the rule.
    sqlite.prepare(`DELETE FROM rules WHERE id = ?`).run(id);
    recordAudit({
      actor,
      action: "delete_rule",
      summary: `Deleted rule: ${describeRule(rule)}`,
      undo: [{ sql: `INSERT INTO rules (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, params: Object.values(raw) }],
      guards: [{ label: "the rule", sql: `SELECT count(*) AS n FROM rules WHERE id = ?`, params: [id] }],
    });
  });
}

/** The transaction fields a rule sets, ready for updateTransactions. */
export function rulePatch(rule: Rule) {
  return {
    ...(rule.category_id != null && { categoryId: rule.category_id }),
    ...(rule.set_merchant != null && { merchant: rule.set_merchant }),
    ...(rule.set_joint ? { personId: null } : rule.set_person_id != null ? { personId: rule.set_person_id } : {}),
    ...(rule.set_property_id != null && { propertyId: rule.set_property_id }),
    ...(rule.set_notes != null && { notes: rule.set_notes }),
  };
}
