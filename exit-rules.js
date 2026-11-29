// Deterministic, side-effect-free exit rules for spot positions.

/**
 * Mark-to-market PnL percent versus the SOL actually spent.
 * Returns null for any unusable input — missing data is never treated as zero.
 */
export function pnlPercent(valueSol, costSol) {
  if (!Number.isFinite(valueSol) || !Number.isFinite(costSol)) return null;
  if (!(costSol > 0) || valueSol < 0) return null;
  return (valueSol / costSol - 1) * 100;
}

/**
 * Value of a token holding in SOL from two USD prices.
 * Returns null unless every input is a finite positive number.
 */
export function valueInSol(tokensUi, tokenUsd, solUsd) {
  if (![tokensUi, tokenUsd, solUsd].every(n => Number.isFinite(n) && n > 0)) return null;
  return (tokensUi * tokenUsd) / solUsd;
}

/**
 * Decide whether a position should be sold. `position` carries the persisted
 * peak/trailing state; `pnl` is the current PnL percent (null = unknown → no action).
 * Returns { action, reason } or null.
 */
export function evaluateExit(position, pnl, mgmt) {
  if (pnl == null || !Number.isFinite(pnl)) return null;

  if (mgmt.stopLossPct != null && pnl <= mgmt.stopLossPct) {
    return { action: "STOP_LOSS", reason: `stop loss: PnL ${pnl.toFixed(2)}% <= ${mgmt.stopLossPct}%` };
  }

  if (mgmt.trailingTakeProfit) {
    if (position.trailing_active) {
      const peak = position.peak_pnl_pct ?? 0;
      const drop = peak - pnl;
      if (drop >= mgmt.trailingDropPct) {
        return { action: "TRAILING_TP", reason: `trailing take profit: peak ${peak.toFixed(2)}% -> ${pnl.toFixed(2)}% (drop ${drop.toFixed(2)} >= ${mgmt.trailingDropPct})` };
      }
    }
    return null;
  }

  if (mgmt.takeProfitPct != null && pnl >= mgmt.takeProfitPct) {
    return { action: "TAKE_PROFIT", reason: `take profit: PnL ${pnl.toFixed(2)}% >= ${mgmt.takeProfitPct}%` };
  }
  return null;
}
