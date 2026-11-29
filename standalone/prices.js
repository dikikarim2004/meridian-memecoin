// Fresh (uncached) USD prices from the Jupiter price API, plus position valuation.
// A price that is missing or not a positive finite number is simply absent from the map —
// it never becomes zero.

import { config } from "../config.js";
import { valueInSol, pnlPercent } from "../exit-rules.js";

const PRICE_API = "https://api.jup.ag/price/v3";

async function defaultFetchJson(url, options = {}) {
  const response = await fetch(url, { ...options, signal: options.signal ?? AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`Price request failed (HTTP ${response.status})`);
  return response.json();
}

/** @returns {Promise<Map<string, number>>} mint → usdPrice for every mint that returned a valid price */
export async function getUsdPrices(mints, { fetcher = defaultFetchJson } = {}) {
  const list = [...new Set(mints.filter(Boolean))];
  const out = new Map();
  for (let i = 0; i < list.length; i += 50) {
    const batch = list.slice(i, i + 50);
    const data = await fetcher(`${PRICE_API}?ids=${batch.join(",")}`, {
      headers: config.jupiter.apiKey ? { "x-api-key": config.jupiter.apiKey } : {},
    });
    for (const mint of batch) {
      const n = data?.[mint]?.usdPrice;
      if (typeof n === "number" && Number.isFinite(n) && n > 0) out.set(mint, n);
    }
  }
  return out;
}

/** Mark a position to market. Returns null when any needed input is unusable. */
export function markToMarket(position, tokenUsd, solUsd) {
  const tokensUi = Number(position.entry_tokens_raw) / 10 ** position.decimals;
  const valueSol = valueInSol(tokensUi, tokenUsd, solUsd);
  if (valueSol == null) return null;
  const pnl = pnlPercent(valueSol, position.entry_sol);
  if (pnl == null) return null;
  return { valueSol, pnlPct: pnl, tokenUsd, solUsd };
}
