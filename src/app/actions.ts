"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import type { AccountType, Currency, Metal, MetalUnit } from "@/db/schema";
import { DISPLAY_CURRENCY_COOKIE } from "@/app/display-currency";
import { deleteRule } from "@/lib/services/rules";
import { updateFxRates } from "@/lib/fx";
import { updateMetalPrices } from "@/lib/metals";
import { deleteHolding, recordHolding, setPurity } from "@/lib/services/assets";
import { commitImport, discardImport, routeStagedRows } from "@/lib/import/pipeline";
import { updateStagedRow } from "@/lib/import/review";
import { toMinor } from "@/lib/money";
import { addCard, createAccount, removeCard, setAccountArchived, setBalanceSnapshot, updateAccount } from "@/lib/services/accounts";
import { createPerson, setPersonAliases } from "@/lib/services/people";
import { acceptHistoryChanges, runHealthCheck } from "@/lib/services/health";
import { keyForTransaction, setSubscription, type Cadence, type SubscriptionStatus } from "@/lib/services/subscriptions";
import { createCategory, createGroup, createProperty, setBudget } from "@/lib/services/catalog";
import { setTransactionParts } from "@/lib/services/splits";
import {
  addToGroup,
  createAndApplyRule,
  createManualTransaction,
  linkTransfer,
  removeFromGroup,
  unlinkTransfer,
  updateTransactions,
} from "@/lib/services/transactions";

const str = (f: FormData, k: string) => {
  const v = f.get(k);
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
};
const num = (f: FormData, k: string) => {
  const v = str(f, k);
  return v === null ? null : Number(v);
};
const money = (f: FormData, k: string) => {
  const v = str(f, k);
  return v === null ? null : toMinor(Number(v.replace(/[$,\s]/g, "")));
};

function refresh() {
  revalidatePath("/", "layout");
}

/** A "who" select: "joint" (or empty) → null, otherwise a person id. */
const person = (f: FormData, k: string) => {
  const v = str(f, k);
  return v === null || v === "joint" ? null : Number(v);
};

export type ActionState = { error?: string; message?: string } | null;

// ---------- Accounts ----------

export async function createAccountAction(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    createAccount(
      {
        name: str(f, "name")!,
        institution: str(f, "institution"),
        type: str(f, "type") as AccountType,
        currency: str(f, "currency") as Currency,
        country: str(f, "country") as "CA" | "US",
        mask: str(f, "mask"),
        ownerPersonId: person(f, "owner"),
        startingBalanceMinor: money(f, "starting_balance"),
        startingDate: str(f, "starting_date"),
      },
      "ui",
    );
  } catch (e) {
    return { error: (e as Error).message };
  }
  refresh();
  return { message: "Account created" };
}

/** A metal holding (gold, ...) valued at the market price, with its first purchase. */
export async function createMetalAccountAction(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    const quantity = num(f, "quantity");
    if (quantity == null || !(quantity > 0)) throw new Error("Enter how much you hold");
    createAccount(
      {
        name: str(f, "name")!,
        type: "other_asset",
        currency: str(f, "currency") as Currency,
        country: str(f, "country") as "CA" | "US",
        ownerPersonId: person(f, "owner"),
        notes: str(f, "notes"),
        metal: { symbol: str(f, "metal") as Metal, unit: str(f, "unit") as MetalUnit, purity: num(f, "purity") },
        firstHolding: { quantity, amountMinor: money(f, "paid") },
      },
      "ui",
    );
  } catch (e) {
    return { error: (e as Error).message };
  }
  await updateMetalPrices().catch(() => undefined); // first price now, not in a few hours
  refresh();
  return { message: "Holding added" };
}

/** Records a purchase or sale on a metal holding. */
export async function recordHoldingAction(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    const quantity = num(f, "quantity");
    if (quantity == null || !(quantity > 0)) throw new Error("Enter a positive quantity");
    const sold = str(f, "kind") === "sell";
    recordHolding(
      num(f, "account_id")!,
      { date: str(f, "date")!, quantity: sold ? -quantity : quantity, amountMinor: money(f, "amount"), notes: str(f, "notes") },
      "ui",
    );
  } catch (e) {
    return { error: (e as Error).message };
  }
  refresh();
  return { message: "Saved" };
}

export async function deleteHoldingAction(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    deleteHolding(num(f, "holding_id")!, "ui");
  } catch (e) {
    return { error: (e as Error).message };
  }
  refresh();
  return { message: "Removed" };
}

export async function setPurityAction(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    setPurity(num(f, "account_id")!, num(f, "purity"), "ui");
  } catch (e) {
    return { error: (e as Error).message };
  }
  refresh();
  return { message: "Saved" };
}


export async function updateAccountAction(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    updateAccount(
      num(f, "account_id")!,
      {
        name: str(f, "name") ?? "",
        institution: str(f, "institution"),
        mask: str(f, "mask"),
        ownerPersonId: person(f, "owner"),
      },
      "ui",
    );
  } catch (e) {
    return { error: (e as Error).message };
  }
  refresh();
  return { message: "Saved" };
}

export async function addCardAction(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    addCard(num(f, "account_id")!, str(f, "last4") ?? "", person(f, "cardholder"), "ui");
  } catch (e) {
    return { error: (e as Error).message };
  }
  refresh();
  return { message: "Saved" };
}

export async function removeCardAction(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    removeCard(num(f, "card_id")!, "ui");
  } catch (e) {
    return { error: (e as Error).message };
  }
  refresh();
  return { message: "Removed" };
}

export async function createPersonAction(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    createPerson(str(f, "name") ?? "", str(f, "aliases"), "ui");
  } catch (e) {
    return { error: (e as Error).message };
  }
  refresh();
  return { message: "Added" };
}

export async function setPersonAliasesAction(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    setPersonAliases(num(f, "person_id")!, str(f, "aliases"), "ui");
  } catch (e) {
    return { error: (e as Error).message };
  }
  refresh();
  return { message: "Saved" };
}

export async function setBalanceAction(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    const balance = money(f, "balance");
    if (balance == null || !Number.isFinite(balance)) throw new Error("Enter the balance as a number, e.g. -1250.00");
    setBalanceSnapshot(num(f, "account_id")!, str(f, "date")!, balance, "manual", "ui");
  } catch (e) {
    return { error: (e as Error).message };
  }
  refresh();
  return { message: "Saved" };
}

export async function archiveAccountAction(f: FormData) {
  setAccountArchived(num(f, "account_id")!, str(f, "archived") === "1", "ui");
  refresh();
}

// ---------- Import ----------

export async function rematchImportAction(f: FormData) {
  routeStagedRows(num(f, "import_id")!);
  refresh();
}

/** Saves your review of one staged row. Raw strings keep empty fields as "clear it". */
export async function updateStagedRowAction(_: ActionState, f: FormData): Promise<ActionState> {
  const raw = (k: string) => (f.has(k) ? String(f.get(k) ?? "") : undefined);
  const id = (k: string) => {
    const v = raw(k);
    return v === undefined ? undefined : v === "" ? null : Number(v);
  };
  try {
    const person = raw("person");
    const res = updateStagedRow(num(f, "import_id")!, num(f, "staged_id")!, {
      include: f.get("include") === "1",
      merchant: raw("merchant"),
      notes: raw("notes"),
      categoryId: id("category_id"),
      personId: person === undefined ? undefined : person === "joint" ? null : Number(person),
      propertyId: id("property_id"),
      linkTransactionId: id("link_transaction_id"),
    });
    refresh();
    return { message: res.changed ? "Saved" : "No changes" };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

export async function commitImportAction(f: FormData) {
  const id = num(f, "import_id")!;
  let notice = "";
  try {
    commitImport(id, "ui", { force: str(f, "force") === "1" });
  } catch (e) {
    // Nothing was saved: show the review page again with why (e.g. rows that became duplicates
    // since staging, now excluded, or a transfer link that went stale).
    const message = (e as Error).message;
    notice = /now duplicates/.test(message) ? "?notice=new-duplicates" : `?error=${encodeURIComponent(message)}`;
  }
  refresh();
  redirect(`/import/${id}${notice}`);
}

export async function discardImportAction(f: FormData) {
  discardImport(num(f, "import_id")!, "ui");
  refresh();
  redirect("/import");
}

// ---------- Transactions ----------

/** Bulk edit from the transactions table. Empty fields are left unchanged; "__none__" clears. */
export async function bulkEditAction(f: FormData) {
  const ids = f.getAll("ids").map(Number).filter(Boolean);
  if (!ids.length) return;
  const cat = str(f, "category_id");
  const prop = str(f, "property_id");
  const groupAdd = num(f, "group_add");
  const groupRemove = num(f, "group_remove");
  const notes = f.get("notes");
  const who = str(f, "person");
  updateTransactions(
    ids,
    {
      categoryId: cat === null ? undefined : cat === "__none__" ? null : Number(cat),
      propertyId: prop === null ? undefined : prop === "__none__" ? null : Number(prop),
      personId: who === null ? undefined : who === "joint" ? null : Number(who),
      notes: typeof notes === "string" && notes !== "" ? notes : undefined,
    },
    "ui",
  );
  if (groupAdd) addToGroup(groupAdd, ids, "ui");
  if (groupRemove) removeFromGroup(groupRemove, ids, "ui");
  refresh();
}

/** The edit form on a transaction's own page. */
export async function updateTransactionAction(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    const cat = str(f, "category_id");
    const prop = str(f, "property_id");
    const who = str(f, "person");
    updateTransactions(
      [num(f, "id")!],
      {
        merchant: String(f.get("merchant") ?? ""),
        notes: String(f.get("notes") ?? ""),
        ...(f.has("category_id") ? { categoryId: cat === null ? null : Number(cat) } : {}),
        ...(f.has("property_id") ? { propertyId: prop === null ? null : Number(prop) } : {}),
        personId: who === null || who === "joint" ? null : Number(who),
      },
      "ui",
    );
  } catch (e) {
    return { error: (e as Error).message };
  }
  refresh();
  return { message: "Saved" };
}

/**
 * Splits a transaction. `parts` is JSON: [{amount, category_id, property_id, person, notes, transfer_to}],
 * amounts in dollars in the transaction's direction (a minus sign for a part going the other way).
 */
export async function splitTransactionAction(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    const id = num(f, "id")!;
    const sign = Number(str(f, "sign")) < 0 ? -1 : 1;
    const raw = JSON.parse(String(f.get("parts") ?? "[]")) as {
      amount: string;
      category_id: string;
      property_id: string;
      person: string;
      notes: string;
      transfer_to: string;
    }[];
    const opt = (v: string) => (v === "" ? null : Number(v));
    setTransactionParts(
      id,
      raw.map((p) => ({
        amountMinor: sign * toMinor(Number(String(p.amount).replace(/[$,\s]/g, "") || "0")),
        categoryId: opt(p.category_id),
        propertyId: opt(p.property_id),
        personId: p.person === "" || p.person === "joint" ? null : Number(p.person),
        notes: p.notes,
        transferTo: opt(p.transfer_to),
      })),
      "ui",
    );
  } catch (e) {
    return { error: (e as Error).message };
  }
  refresh();
  return { message: "Saved" };
}

export async function setCategoryAction(id: number, categoryId: number | null) {
  updateTransactions([id], { categoryId }, "ui");
  refresh();
}

export async function setPersonAction(id: number, personId: number | null) {
  updateTransactions([id], { personId }, "ui");
  refresh();
}

export async function linkTransferAction(f: FormData) {
  linkTransfer(num(f, "out_id")!, num(f, "in_id")!, "ui");
  refresh();
}

export async function unlinkTransferAction(f: FormData) {
  unlinkTransfer(num(f, "id")!, "ui");
  refresh();
}

export async function addManualTransactionAction(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    createManualTransaction(
      {
        personId: str(f, "person") === null ? undefined : person(f, "person"),
        accountId: num(f, "account_id")!,
        date: str(f, "date")!,
        amountMinor: money(f, "amount")!,
        description: str(f, "description")!,
        categoryId: num(f, "category_id"),
      },
      "ui",
    );
  } catch (e) {
    return { error: (e as Error).message };
  }
  refresh();
  return { message: "Added" };
}

// ---------- Categories, rules, groups, properties, budgets ----------

export async function createCategoryAction(f: FormData) {
  createCategory({ name: str(f, "name")!, parentId: num(f, "parent_id"), kind: (str(f, "kind") as "expense") ?? undefined }, "ui");
  refresh();
}

export async function createRuleAction(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    const person = str(f, "set_person");
    const existing = str(f, "apply_existing");
    const { matched } = createAndApplyRule(
      {
        pattern: str(f, "pattern")!,
        matchType: (str(f, "match_type") as "contains") ?? "contains",
        accountId: num(f, "account_id"),
        direction: (str(f, "direction") as "in" | "out" | null) ?? null,
        amountMinMinor: money(f, "amount_min"),
        amountMaxMinor: money(f, "amount_max"),
        categoryId: num(f, "category_id"),
        setMerchant: str(f, "set_merchant"),
        setPerson: person === "joint" ? "joint" : person ? Number(person) : null,
        setPropertyId: num(f, "set_property_id"),
        setNotes: str(f, "set_notes"),
      },
      existing === "no" ? "none" : existing === "uncategorized" ? "uncategorized" : "all",
      "ui",
    );
    refresh();
    return {
      message: existing === "no" ? `Rule saved for future imports (${matched} existing matches left unchanged)` : `Rule saved and applied to ${matched} transaction(s)`,
    };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

export async function deleteRuleAction(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    deleteRule(num(f, "rule_id")!, "ui");
  } catch (e) {
    return { error: (e as Error).message };
  }
  refresh();
  return { message: "Deleted" };
}

export async function createGroupAction(f: FormData) {
  createGroup(
    { name: str(f, "name")!, kind: (str(f, "kind") as "trip") ?? "trip", startDate: str(f, "start_date"), endDate: str(f, "end_date"), notes: str(f, "notes") },
    "ui",
  );
  refresh();
}

export async function createPropertyAction(f: FormData) {
  createProperty(
    {
      name: str(f, "name")!,
      address: str(f, "address"),
      currency: str(f, "currency") as Currency,
    },
    "ui",
  );
  refresh();
}

export async function setBudgetAction(f: FormData) {
  setBudget(num(f, "category_id")!, money(f, "amount") ?? 0, str(f, "currency") as Currency, "ui");
  refresh();
}

// ---------- Settings ----------

export async function updateFxAction(): Promise<ActionState> {
  try {
    const r = await updateFxRates();
    const m = await updateMetalPrices();
    refresh();
    const metals = m.updated.map((u) => `${u.symbol} US$${u.price_usd.toFixed(2)}`).join(", ");
    return { message: `Fetched ${r.added} daily rates. Latest: ${r.latest ?? "none"}${metals ? `. Metal prices: ${metals}` : ""}` };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** Switches the currency every total is shown in. Only a display setting: no data changes. */
export async function setDisplayCurrencyAction(formData: FormData) {
  const ccy = formData.get("ccy") === "CAD" ? "CAD" : "USD";
  (await cookies()).set(DISPLAY_CURRENCY_COOKIE, ccy, { path: "/", maxAge: 60 * 60 * 24 * 365 * 10, sameSite: "lax", httpOnly: true });
  revalidatePath("/", "layout");
}

// ---------- Subscriptions ----------

/** Confirms, cancels, dismisses or forgets a recurring charge (by key), optionally renaming it or setting how often it charges. */
export async function setSubscriptionAction(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    const cadence = str(f, "cadence");
    setSubscription(
      {
        key: str(f, "key")!,
        status: str(f, "status") as SubscriptionStatus | "clear",
        ...(f.has("name") ? { name: str(f, "name") } : {}),
        ...(f.has("cadence") ? { cadence: (cadence as Cadence) ?? null } : {}),
      },
      "ui",
    );
  } catch (e) {
    return { error: (e as Error).message };
  }
  refresh();
  return { message: "Saved" };
}

/** Tracks the charges like this transaction as a subscription (for one the app didn't spot, e.g. a yearly charge). */
export async function trackTransactionSubscriptionAction(_: ActionState, f: FormData): Promise<ActionState> {
  try {
    const cadence = str(f, "cadence") as Cadence | undefined;
    setSubscription({ key: keyForTransaction(num(f, "transaction_id")!), status: "active", cadence: cadence ?? null }, "ui");
  } catch (e) {
    return { error: (e as Error).message };
  }
  refresh();
  return { message: "Added to Subscriptions" };
}

// ---------- Data checks ----------

export async function runHealthCheckAction(): Promise<ActionState> {
  try {
    const run = runHealthCheck();
    refresh();
    return { message: run.issues.length ? `${run.issues.length} problem(s) found` : "Everything checks out" };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** Records the current figures for past months as correct, after an intended change in how they're calculated. */
export async function acceptHistoryChangesAction(): Promise<ActionState> {
  try {
    const r = acceptHistoryChanges("ui");
    refresh();
    return { message: `Accepted ${r.accepted} figure(s)` };
  } catch (e) {
    return { error: (e as Error).message };
  }
}
