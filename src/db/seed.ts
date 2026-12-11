import { sql } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema";

const DEFAULT_CATEGORIES: Record<string, { kind: "income" | "expense" | "transfer"; children: string[] }> = {
  Income: { kind: "income", children: ["Salary", "Rental Income", "Interest & Dividends", "Refunds", "Other Income"] },
  Housing: { kind: "expense", children: ["Rent", "Mortgage Interest", "Property Tax", "Utilities", "Home Insurance", "Maintenance"] },
  "Rental Property": { kind: "expense", children: ["Repairs", "Property Management", "Rental Utilities", "Rental Insurance", "Rental Property Tax", "Rental Mortgage Interest"] },
  Food: { kind: "expense", children: ["Groceries", "Restaurants", "Coffee"] },
  Transportation: { kind: "expense", children: ["Fuel", "Public Transit", "Rideshare & Taxi", "Parking", "Car Insurance", "Car Maintenance"] },
  Travel: { kind: "expense", children: ["Flights", "Lodging", "Travel Activities"] },
  Shopping: { kind: "expense", children: ["Clothing", "Electronics", "Household"] },
  Health: { kind: "expense", children: ["Medical", "Pharmacy", "Fitness"] },
  "Bills & Subscriptions": { kind: "expense", children: ["Phone", "Internet", "Software & Streaming"] },
  Entertainment: { kind: "expense", children: [] },
  "Fees & Interest": { kind: "expense", children: ["Bank Fees", "Interest Charges", "FX Fees"] },
  Taxes: { kind: "expense", children: [] },
  Gifts: { kind: "expense", children: [] },
  Education: { kind: "expense", children: [] },
  Transfers: { kind: "transfer", children: ["Credit Card Payment", "Internal Transfer", "Currency Exchange", "Loan Payment"] },
};

/** Inserts the starter category tree the first time the database is created. */
export function seedDefaults(db: BetterSQLite3Database<typeof schema>) {
  const count = db.select({ n: sql<number>`count(*)` }).from(schema.categories).get()?.n ?? 0;
  if (count > 0) return;
  db.transaction((tx) => {
    for (const [name, { kind, children }] of Object.entries(DEFAULT_CATEGORIES)) {
      const parent = tx.insert(schema.categories).values({ name, kind }).returning().get();
      for (const child of children) {
        tx.insert(schema.categories).values({ name: child, kind, parentId: parent.id }).run();
      }
    }
  });
}
