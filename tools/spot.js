// Spot execution: buy a screened memecoin with SOL, sell a held position back to SOL.
// Cost basis and proceeds are measured from wallet balance changes, not from API-reported
// amounts, so they reflect what actually landed on-chain.

import { config } from "../config.js";
import { log } from "../logger.js";
import { swapToken, getRawBalances } from "./wallet.js";
import { spotState } from "../spot-state.js";
import { recordTrade } from "../performance.js";
import { appendDecision } from "../decision-log.js";

const sleep = ms => new Promise(r => setTimeout(r, ms));
const SOL = () => config.tokens.SOL;

function tokenRaw(balances, mint) {
  const t = balances.tokens?.find(x => x.mint === mint);
  return t ? { raw: BigInt(t.raw_balance), decimals: t.decimals } : { raw: 0n, decimals: null };
}

/** Poll until the wallet's token balance differs from `before` (RPC reads can lag a confirmed swap). */
async function waitForTokenChange(mint, before, { attempts = 6, delayMs = 1500, wantIncrease = true } = {}) {
  for (let i = 0; i < attempts; i++) {
    const b = await getRawBalances({ force: true });
    const now = tokenRaw(b, mint);
    if (wantIncrease ? now.raw > before : now.raw < before) return { ...now, balances: b };
    if (i < attempts - 1) await sleep(delayMs);
  }
  return null;
}

export async function buyToken({ mint, symbol = null, pool = null, amount_sol, before_submit, entry_price_usd = null, entry_sol_usd = null, signal_wallets = [] }) {
  if (typeof before_submit !== "function") throw new Error("Buy requires a signal recheck (before_submit)");
  if (process.env.DRY_RUN === "true") {
    return { dry_run: true, would_buy: { mint, amount_sol }, message: "DRY RUN — no transaction sent" };
  }
  try {
    await before_submit();
    const before = tokenRaw(await getRawBalances({ force: true }), mint).raw;

    const swap = await swapToken({ input_mint: SOL(), output_mint: mint, amount: amount_sol });
    if (!swap.success) return { success: false, error: swap.error };

    const landed = await waitForTokenChange(mint, before, { wantIncrease: true });
    if (!landed) {
      // The swap was accepted but no balance change is visible. Never retry blindly: that could double-buy.
      log("buy_error", `Swap ${swap.tx} reported success but the token balance did not increase — reconcile manually`);
      return { success: false, needs_reconcile: true, tx: swap.tx, error: "swap reported success but token balance did not increase within the window" };
    }
    const received = landed.raw - before;
    const position = spotState().openPosition({
      mint, symbol, pool, entry_sol: amount_sol, entry_tokens_raw: received.toString(), decimals: landed.decimals,
      entry_price_usd, entry_sol_usd, txs: [swap.tx], signal_wallets,
    });
    appendDecision({
      type: "buy", actor: "SCREENER", pool: mint, pool_name: symbol ?? mint.slice(0, 8), position: mint,
      summary: `Bought ${amount_sol} SOL of ${symbol ?? mint.slice(0, 8)}`,
      reason: `${signal_wallets.length}-wallet convergence passed screening`,
      metrics: { amount_sol, tokens_raw: received.toString(), decimals: landed.decimals },
    });
    log("buy", `Bought ${mint.slice(0, 8)} for ${amount_sol} SOL → ${received} raw units (tx ${swap.tx})`);
    return { success: true, mint, symbol, amount_sol, tokens_raw: received.toString(), decimals: landed.decimals, tx: swap.tx, position };
  } catch (error) {
    log("buy_error", error.message);
    return { success: false, error: error.message };
  }
}

/** Sell the whole on-chain balance of a tracked position back to SOL (always 100%), with retries. */
export async function sellPosition({ mint, reason = "manual sell" }) {
  if (process.env.DRY_RUN === "true") {
    return { dry_run: true, would_sell: { mint, reason }, message: "DRY RUN — no transaction sent" };
  }
  const state = spotState();
  const pos = state.get(mint);
  if (!pos || pos.status !== "open") return { success: false, error: `No open position for ${mint}` };

  const attempts = Math.max(1, Number(config.management.sellRetryAttempts ?? 3));
  const delayMs = Math.max(0, Number(config.management.sellRetryDelayMs ?? 3000));
  let lastErr = "unknown";
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const balances = await getRawBalances({ force: true });
      const { raw } = tokenRaw(balances, mint);
      if (raw <= 0n) {
        // Already gone (sold or moved outside the bot). Proceeds cannot be measured.
        state.markClosed(mint, { close_reason: `${reason} (token balance already zero)`, exit_sol: null });
        recordTrade({ mint, symbol: pos.symbol, entry_sol: pos.entry_sol, exit_sol: null, opened_at: pos.opened_at, closed_at: new Date().toISOString(), close_reason: `${reason} (token balance already zero)`, sell_txs: [] });
        return { success: true, mint, note: "token balance already zero", pnl_sol: null, pnl_pct: null };
      }
      const solBefore = (await getRawBalances({ force: true, nativeOnly: true })).sol;
      const swap = await swapToken({ input_mint: mint, output_mint: SOL(), amount_raw: raw.toString() });
      if (!swap.success) { lastErr = swap.error; throw new Error(swap.error); }

      const after = await waitForTokenChange(mint, raw, { wantIncrease: false });
      if (!after) { lastErr = "swap reported success but token balance did not decrease"; throw new Error(lastErr); }
      const solAfter = (await getRawBalances({ force: true, nativeOnly: true })).sol;
      const exitSol = Number.isFinite(solAfter) && Number.isFinite(solBefore) ? solAfter - solBefore : null;

      state.markClosed(mint, { close_reason: reason, exit_sol: exitSol, sell_txs: [swap.tx] });
      const trade = recordTrade({
        mint, symbol: pos.symbol, entry_sol: pos.entry_sol, exit_sol: exitSol,
        opened_at: pos.opened_at, closed_at: new Date().toISOString(), peak_pnl_pct: pos.peak_pnl_pct,
        minutes_held: Math.floor((Date.now() - Date.parse(pos.opened_at)) / 60000),
        close_reason: reason, sell_txs: [swap.tx],
      });
      appendDecision({
        type: "sell", actor: "MANAGER", pool: mint, pool_name: pos.symbol ?? mint.slice(0, 8), position: mint,
        summary: `Sold ${pos.symbol ?? mint.slice(0, 8)} at ${trade.pnl_pct ?? "unmeasured"}%`, reason,
        metrics: { entry_sol: pos.entry_sol, exit_sol: exitSol, pnl_pct: trade.pnl_pct },
      });
      log("sell", `Sold ${mint.slice(0, 8)}: ${pos.entry_sol} SOL in → ${exitSol ?? "?"} SOL out (${trade.pnl_pct ?? "?"}%) — ${reason}`);
      return { success: true, mint, symbol: pos.symbol, reason, exit_sol: exitSol, pnl_sol: trade.pnl_sol, pnl_pct: trade.pnl_pct, tx: swap.tx };
    } catch (e) {
      lastErr = e.message;
      log("sell_warn", `Sell ${mint.slice(0, 8)} attempt ${attempt}/${attempts} failed: ${lastErr}`);
      if (attempt < attempts) await sleep(delayMs);
    }
  }
  log("sell_error", `Sell ${mint.slice(0, 8)} failed after ${attempts} attempts — position stays open`);
  return { success: false, error: lastErr };
}
