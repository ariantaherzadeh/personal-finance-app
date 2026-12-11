"use client";

import { useActionState, type ReactNode } from "react";
import type { ActionState } from "@/app/actions";
import { btn } from "./ui";

/** A form bound to a server action that returns {error?, message?}, with pending + result display. */
export function ActionForm({
  action,
  children,
  submitLabel,
  pendingLabel,
  className = "",
  compact = false,
  buttonClassName = btn,
}: {
  action: (state: ActionState, f: FormData) => Promise<ActionState>;
  children?: ReactNode;
  submitLabel: string;
  pendingLabel?: string;
  className?: string;
  /** A small inline button (e.g. "remove" in a list): no gap above, no success message. */
  compact?: boolean;
  buttonClassName?: string;
}) {
  const [state, formAction, pending] = useActionState(action, null);
  return (
    <form action={formAction} className={className}>
      {children}
      <div className={compact ? "flex items-center justify-end gap-2" : "mt-3 flex items-center gap-3"}>
        <button className={buttonClassName} disabled={pending}>
          {pending ? (pendingLabel ?? "Working…") : submitLabel}
        </button>
        {state?.error && <span className="text-sm text-neg">{state.error}</span>}
        {state?.message && !compact && <span className="text-sm text-pos">{state.message}</span>}
      </div>
    </form>
  );
}

export function Field({ label, children, className = "" }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={`flex flex-col gap-1 ${className}`}>
      <label>{label}</label>
      {children}
    </div>
  );
}
