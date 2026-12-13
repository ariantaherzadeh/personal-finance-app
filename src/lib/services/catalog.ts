/** Categories, groups (trips etc.), properties and budgets. */
import { getSqlite } from "@/db/client";
import type { Currency } from "@/db/schema";
import { atomic, recordAudit, type Actor } from "@/lib/audit";
import { flowKindSql } from "./flows";

export type Category = { id: number; name: string; parent_id: number | null; kind: "income" | "expense" | "transfer"; full_name: string };

export function listCategories(): Category[] {
  return getSqlite()
    .prepare(
      `SELECT c.id, c.name, c.parent_id, c.kind,
              CASE WHEN p.id IS NULL THEN c.name ELSE p.name || ' › ' || c.name END AS full_name
       FROM categories c LEFT JOIN categories p ON p.id = c.parent_id
       ORDER BY CASE c.kind WHEN 'income' THEN 0 WHEN 'expense' THEN 1 ELSE 2 END, COALESCE(p.name, c.name), c.parent_id IS NOT NULL, c.name`,
    )
    .all() as Category[];
}

export function createCategory(input: { name: string; parentId?: number | null; kind?: Category["kind"] }, actor: Actor) {
  const sqlite = getSqlite();
  let kind = input.kind;
  if (input.parentId) {
    const parent = sqlite.prepare(`SELECT kind FROM categories WHERE id = ?`).get(input.parentId) as { kind: Category["kind"] } | undefined;
    if (!parent) throw new Error(`No parent category ${input.parentId}`);
    kind = parent.kind;
  }
  const dupe = sqlite
    .prepare(`SELECT id FROM categories WHERE lower(name) = lower(?) AND parent_id IS ?`)
    .get(input.name.trim(), input.parentId ?? null) as { id: number } | undefined;
  if (dupe) return dupe.id;
  return atomic(() => {
    const id = Number(
      sqlite
        .prepare(`INSERT INTO categories (name, parent_id, kind) VALUES (?, ?, ?)`)
        .run(input.name.trim(), input.parentId ?? null, kind ?? "expense").lastInsertRowid,
    );
    recordAudit({
      actor,
      action: "create_category",
      summary: `Created category "${input.name}"`,
    });
    return id;
  });
}

/** Looks a category up by id, exact name, or "Parent › Child"/"Parent > Child" path. */
export function resolveCategory(ref: number | string): Category {
  const all = listCategories();
  const found =
    typeof ref === "number"
      ? all.find((c) => c.id === ref)
      : all.find((c) => c.full_name.toLowerCase() === ref.toLowerCase().replace(/\s*>\s*/g, " › ")) ??
        all.find((c) => c.name.toLowerCase() === ref.toLowerCase());
  if (!found) throw new Error(`No category "${ref}". Use list_categories to see the options, or create_category.`);
  return found;
}

// ---------- Groups (trips, projects, events) ----------

export type GroupSummary = {
  id: number;
  name: string;
  kind: string;
  start_date: string | null;
  end_date: string | null;
  notes: string | null;
  tx_count: number;
  first_date: string | null;
  last_date: string | null;
};

export function listGroups(): GroupSummary[] {
  return getSqlite()
    .prepare(
      `SELECT g.*, count(t.id) AS tx_count, min(t.date) AS first_date, max(t.date) AS last_date
       FROM groups g
       LEFT JOIN transaction_groups tg ON tg.group_id = g.id
       LEFT JOIN transactions t ON t.id = tg.transaction_id
       GROUP BY g.id ORDER BY COALESCE(g.start_date, min(t.date)) DESC, g.id DESC`,
    )
    .all() as GroupSummary[];
}

export function createGroup(
  input: { name: string; kind?: "trip" | "project" | "event" | "other"; startDate?: string | null; endDate?: string | null; notes?: string | null },
  actor: Actor,
) {
  return atomic(() => {
    const id = Number(
      getSqlite()
        .prepare(`INSERT INTO groups (name, kind, start_date, end_date, notes) VALUES (?, ?, ?, ?, ?)`)
        .run(input.name.trim(), input.kind ?? "trip", input.startDate ?? null, input.endDate ?? null, input.notes ?? null).lastInsertRowid,
    );
    recordAudit({
      actor,
      action: "create_group",
      summary: `Created ${input.kind ?? "trip"} "${input.name}"`,
    });
    return id;
  });
}

export function getGroup(id: number) {
  const g = getSqlite().prepare(`SELECT * FROM groups WHERE id = ?`).get(id) as GroupSummary | undefined;
  if (!g) throw new Error(`No group ${id}`);
  return g;
}

// ---------- Properties ----------

export function listProperties() {
  return getSqlite().prepare(`SELECT * FROM properties ORDER BY name`).all() as {
    id: number;
    name: string;
    address: string | null;
    currency: Currency;
    notes: string | null;
  }[];
}

export function createProperty(input: { name: string; address?: string | null; currency: Currency }, actor: Actor) {
  return atomic(() => {
    const id = Number(
      getSqlite()
        .prepare(`INSERT INTO properties (name, address, currency) VALUES (?, ?, ?)`)
        .run(input.name.trim(), input.address ?? null, input.currency).lastInsertRowid,
    );
    recordAudit({
      actor,
      action: "create_property",
      summary: `Created property "${input.name}"`,
    });
    return id;
  });
}

/**
 * Income and expenses tagged to each property, in the property's currency, optionally for a
 * date range, with a per-category breakdown (income and spending as defined in flows.ts, so a
 * refund on repairs lowers expenses). Which unit a transaction was for lives in its notes.
 */
const KIND = flowKindSql();

export function propertyPnL(opts: { from?: string; to?: string; propertyId?: number } = {}) {
  const sqlite = getSqlite();
  const byCategory = sqlite.prepare(
    `SELECT c.name AS category,
            COALESCE(sum(CASE WHEN ${KIND} = 'income' THEN to_ccy(t.amount_minor, t.currency, :ccy, t.date) END), 0) AS income_minor,
            COALESCE(sum(CASE WHEN ${KIND} = 'expense' THEN to_ccy(t.amount_minor, t.currency, :ccy, t.date) END), 0) AS expense_minor,
            count(DISTINCT t.id) AS tx_count
     FROM transaction_lines t LEFT JOIN categories c ON c.id = t.category_id
     WHERE t.property_id = :pid AND ${KIND} != 'transfer'
       AND (:from IS NULL OR t.date >= :from) AND (:to IS NULL OR t.date <= :to)
     GROUP BY c.name ORDER BY income_minor DESC, expense_minor ASC`,
  );
  return listProperties()
    .filter((p) => opts.propertyId == null || p.id === opts.propertyId)
    .map((p) => {
      const categories = byCategory.all({ pid: p.id, ccy: p.currency, from: opts.from ?? null, to: opts.to ?? null }) as {
        category: string | null;
        income_minor: number;
        expense_minor: number;
        tx_count: number;
      }[];
      const income = categories.reduce((s, c) => s + c.income_minor, 0);
      const expense = categories.reduce((s, c) => s + c.expense_minor, 0);
      return {
        property_id: p.id,
        property_name: p.name,
        currency: p.currency,
        income_minor: income,
        expense_minor: expense,
        net_minor: income + expense,
        tx_count: categories.reduce((s, c) => s + c.tx_count, 0),
        categories,
      };
    });
}

// ---------- Budgets ----------

/**
 * Sets a category's monthly budget (0 removes it). A category has one budget: setting it in one
 * currency replaces a budget set earlier in the other.
 */
export function setBudget(categoryId: number, amountMinor: number, currency: Currency, actor: Actor) {
  atomic(() => {
    const sqlite = getSqlite();
    const prev = sqlite.prepare(`SELECT amount_minor, currency FROM budgets WHERE category_id = ?`).all(categoryId) as {
      amount_minor: number;
      currency: Currency;
    }[];
    sqlite.prepare(`DELETE FROM budgets WHERE category_id = ?`).run(categoryId);
    if (amountMinor > 0) {
      sqlite.prepare(`INSERT INTO budgets (category_id, amount_minor, currency) VALUES (?, ?, ?)`).run(categoryId, amountMinor, currency);
    }
    recordAudit({
      actor,
      action: "set_budget",
      summary:
        amountMinor > 0
          ? `Budget for category #${categoryId}: ${(amountMinor / 100).toFixed(2)} ${currency}/month`
          : `Removed the budget for category #${categoryId}`,
      details: { categoryId, amountMinor, currency, previous: prev },
    });
  });
}
