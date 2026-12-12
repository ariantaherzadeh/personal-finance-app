import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import Link from "next/link";
import { Suspense } from "react";
import "./globals.css";
import { setDisplayCurrencyAction } from "@/app/actions";
import { getDisplayCurrency } from "@/app/display-currency";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  title: "Finances",
  description: "Personal finance ledger",
};

const NAV = [
  { href: "/", label: "Overview" },
  { href: "/transactions", label: "Transactions" },
  { href: "/accounts", label: "Accounts" },
  { href: "/import", label: "Import" },
  { href: "/files", label: "Files" },
  { href: "/budgets", label: "Budgets" },
  { href: "/subscriptions", label: "Subscriptions" },
  { href: "/groups", label: "Trips & groups" },
  { href: "/properties", label: "Rental property" },
  { href: "/categories", label: "Categories & rules" },
  { href: "/health", label: "Data checks" },
  { href: "/settings", label: "Settings & history" },
];

export default async function RootLayout({ children }: LayoutProps<"/">) {
  const ccy = await getDisplayCurrency();
  return (
    <html lang="en" className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}>
      <body className="min-h-full font-sans">
        <div className="flex min-h-screen">
          <nav className="w-52 shrink-0 border-r border-line bg-surface px-3 py-5">
            <div className="mb-6 px-2 text-sm font-semibold tracking-tight">Finances</div>
            <ul className="space-y-0.5">
              {NAV.map((n) => (
                <li key={n.href}>
                  <Link href={n.href} className="block rounded-md px-2 py-1.5 text-sm text-muted hover:bg-background hover:text-foreground">
                    {n.label}
                  </Link>
                </li>
              ))}
            </ul>
            <form action={setDisplayCurrencyAction} className="mt-6 px-2">
              <div className="mb-1.5 text-xs text-muted">Show totals in</div>
              <div className="inline-flex rounded-md border border-line bg-background p-0.5 text-sm">
                {(["USD", "CAD"] as const).map((c) => (
                  <button
                    key={c}
                    name="ccy"
                    value={c}
                    aria-pressed={c === ccy}
                    className={`rounded px-2.5 py-1 ${c === ccy ? "bg-accent text-white" : "text-muted hover:text-foreground"}`}
                  >
                    {c}
                  </button>
                ))}
              </div>
            </form>
          </nav>
          <main className="min-w-0 flex-1 px-8 py-6">
            <Suspense fallback={<p className="text-sm text-muted">Loading…</p>}>{children}</Suspense>
          </main>
        </div>
      </body>
    </html>
  );
}
