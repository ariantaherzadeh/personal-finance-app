/** Runs once when the Next.js server starts: downloads exchange rates and metal prices, then keeps them current. */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { ensureFxRates } = await import("@/lib/fx");
  const { ensureMetalPrices } = await import("@/lib/metals");
  await Promise.all([ensureFxRates(), ensureMetalPrices()]);
  setInterval(() => void Promise.all([ensureFxRates(), ensureMetalPrices()]), 60 * 60 * 1000).unref();
}
