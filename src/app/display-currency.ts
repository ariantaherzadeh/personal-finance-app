import { cookies } from "next/headers";
import type { Currency } from "@/db/schema";

/** The cookie that remembers which currency the app shows totals in. A display setting, not data. */
export const DISPLAY_CURRENCY_COOKIE = "ccy";

/** The currency totals are shown in: US dollars unless the user switched to Canadian. */
export async function getDisplayCurrency(): Promise<Currency> {
  return (await cookies()).get(DISPLAY_CURRENCY_COOKIE)?.value === "CAD" ? "CAD" : "USD";
}
