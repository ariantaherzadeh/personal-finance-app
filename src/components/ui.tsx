import Link from "next/link";
import type { ReactNode } from "react";
import { formatMoney } from "@/lib/money";

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-muted">{subtitle}</p>}
      </div>
      {actions}
    </div>
  );
}

export function Card({ title, children, className = "", actions }: { title?: ReactNode; children: ReactNode; className?: string; actions?: ReactNode }) {
  return (
    <section className={`rounded-lg border border-line bg-surface p-4 ${className}`}>
      {(title || actions) && (
        <div className="mb-3 flex items-center justify-between gap-2">
          {title && <h2 className="text-sm font-medium">{title}</h2>}
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}

export function Money({ minor, currency, sign = false, className = "" }: { minor: number; currency: string; sign?: boolean; className?: string }) {
  const color = minor < 0 ? "text-neg" : minor > 0 && sign ? "text-pos" : "";
  return <span className={`tabular whitespace-nowrap ${color} ${className}`}>{formatMoney(minor, currency, { sign })}</span>;
}

export function Stat({ label, minor, currency }: { label: string; minor: number; currency: string }) {
  return (
    <div className="rounded-lg border border-line bg-surface p-4">
      <div className="text-xs text-muted">{label}</div>
      <div className="mt-1 text-2xl font-semibold tracking-tight">
        <Money minor={minor} currency={currency} />
      </div>
    </div>
  );
}

export function Badge({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "good" | "bad" | "warn" }) {
  const tones = {
    neutral: "bg-background text-muted",
    good: "bg-pos/10 text-pos",
    bad: "bg-neg/10 text-neg",
    warn: "bg-amber-500/10 text-amber-700",
  };
  return <span className={`inline-block rounded px-1.5 py-0.5 text-xs font-medium ${tones[tone]}`}>{children}</span>;
}

export const btn =
  "inline-flex items-center rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50";
export const btnSecondary =
  "inline-flex items-center rounded-md border border-line bg-surface px-3 py-1.5 text-sm font-medium hover:bg-background disabled:opacity-50";

/** Segmented links that set one search param, keeping the others. */
export function Segmented({
  options,
  param,
  value,
  params,
  path,
}: {
  options: { value: string; label: string }[];
  param: string;
  value: string;
  params: Record<string, string | undefined>;
  path: string;
}) {
  return (
    <div className="inline-flex rounded-md border border-line bg-surface p-0.5 text-sm">
      {options.map((o) => {
        const q = new URLSearchParams(Object.entries({ ...params, [param]: o.value }).filter(([, v]) => v) as [string, string][]);
        return (
          <Link
            key={o.value}
            href={`${path}?${q}`}
            className={`rounded px-2.5 py-1 ${o.value === value ? "bg-accent text-white" : "text-muted hover:text-foreground"}`}
          >
            {o.label}
          </Link>
        );
      })}
    </div>
  );
}

/** Simple horizontal bar, width relative to `max`. */
export function Bar({ value, max, tone = "accent" }: { value: number; max: number; tone?: "accent" | "neg" | "pos" }) {
  const pct = max > 0 ? Math.min(100, (Math.abs(value) / max) * 100) : 0;
  const color = tone === "neg" ? "bg-neg" : tone === "pos" ? "bg-pos" : "bg-accent";
  return (
    <div className="h-2 w-full rounded-full bg-background">
      <div className={`h-2 rounded-full ${color}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="py-6 text-center text-sm text-muted">{children}</p>;
}
