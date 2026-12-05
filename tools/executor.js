import { buyToken, sellPosition } from "./spot.js";
import { getWalletBalances, swapToken } from "./wallet.js";
import { withWalletLock } from "../standalone/transactions.js";
import { invalidateBalances } from "../standalone/balances.js";
import { config, hasSolBalanceForEntry } from "../config.js";
import { spotState } from "../spot-state.js";
import { log, logAction } from "../logger.js";
import { notifyBuy, notifySell, notifySwap } from "../telegram.js";

const toolMap = {
  buy_token: buyToken,
  sell_token: sellPosition,
  swap_token: swapToken,
};

// Tools that modify on-chain state
const WRITE_TOOLS = new Set(["buy_token", "sell_token", "swap_token"]);

// Wallet-lock priority: exits jump ahead of queued entries.
const PRIORITY = { sell_token: 10, swap_token: 5, buy_token: 0 };

const NOT_BUYABLE = new Set([config.tokens.SOL, config.tokens.USDC, config.tokens.USDT]);

/**
 * Execute a tool call with safety checks and logging.
 */
export async function executeTool(name, args = {}) {
  if (WRITE_TOOLS.has(name)) return withWalletLock(async () => {
    try { return await executeToolUnlocked(name, args); }
    finally { invalidateBalances(); }
  }, PRIORITY[name] ?? 0);
  return executeToolUnlocked(name, args);
}

async function executeToolUnlocked(name, args) {
  const startTime = Date.now();
  const fn = toolMap[name];
  if (!fn) {
    const error = `Unknown tool: ${name}`;
    log("error", error);
    return { error };
  }

  if (WRITE_TOOLS.has(name)) {
    const safetyCheck = await runSafetyChecks(name, args);
    if (!safetyCheck.pass) {
      log("safety_block", `${name} blocked: ${safetyCheck.reason}`);
      return { blocked: true, reason: safetyCheck.reason };
    }
  }

  try {
    const result = await fn(args);
    const success = result?.success !== false && !result?.error;
    logAction({ tool: name, args: redact(args), result: summarizeResult(result), duration_ms: Date.now() - startTime, success });

    if (success && !result.dry_run) {
      if (name === "buy_token") {
        notifyBuy({ symbol: result.symbol, mint: args.mint, amountSol: args.amount_sol, tx: result.tx }).catch(() => {});
      } else if (name === "sell_token") {
        notifySell({ symbol: result.symbol, mint: args.mint, pnlSol: result.pnl_sol, pnlPct: result.pnl_pct, reason: args.reason, tx: result.tx }).catch(() => {});
      } else if (name === "swap_token" && result.tx) {
        notifySwap({ inputSymbol: args.input_mint?.slice(0, 8), outputSymbol: args.output_mint === config.tokens.SOL || args.output_mint === "SOL" ? "SOL" : args.output_mint?.slice(0, 8), amountIn: result.amount_in, amountOut: result.amount_out, tx: result.tx }).catch(() => {});
      }
    }
    return result;
  } catch (error) {
    logAction({ tool: name, args: redact(args), error: error.message, duration_ms: Date.now() - startTime, success: false });
    return { error: error.message, tool: name };
  }
}

/** Pre-execution checks for write operations. */
async function runSafetyChecks(name, args) {
  if (name !== "buy_token") return { pass: true };

  if (typeof args.before_submit !== "function") {
    return { pass: false, reason: "Entries require a fresh wallet-convergence signal" };
  }
  if (!args.mint || NOT_BUYABLE.has(args.mint)) return { pass: false, reason: "Mint is missing or is SOL/USDC/USDT" };

  const amount = Number(args.amount_sol);
  if (!Number.isFinite(amount) || amount <= 0) return { pass: false, reason: "Must provide a positive SOL amount (amount_sol)." };
  const minBuy = Math.max(0.001, config.management.deployAmountSol);
  if (amount < minBuy) return { pass: false, reason: `Amount ${amount} SOL is below the minimum buy amount (${minBuy} SOL).` };
  if (amount > config.risk.maxDeployAmount) return { pass: false, reason: `SOL amount ${amount} exceeds the maximum per buy (${config.risk.maxDeployAmount}).` };

  const state = spotState();
  if (state.get(args.mint)?.status === "open") return { pass: false, reason: `Already holding ${args.mint}. One position per token only.` };
  if (state.open().length >= config.risk.maxPositions) return { pass: false, reason: `Max positions (${config.risk.maxPositions}) reached.` };

  if (process.env.DRY_RUN !== "true") {
    const balance = await getWalletBalances({ force: true, nativeOnly: true });
    if (balance.error || !Number.isFinite(balance.sol)) return { pass: false, reason: "Balance read unavailable" };
    if (!hasSolBalanceForEntry(balance.sol, amount, config.management.gasReserve)) {
      const minRequired = amount + config.management.gasReserve;
      return { pass: false, reason: `Insufficient SOL: have ${balance.sol} SOL, need ${minRequired} SOL (${amount} buy + ${config.management.gasReserve} gas reserve).` };
    }
  }
  return { pass: true };
}

// Hooks are functions and must not be serialised into the audit log.
function redact(args) {
  return Object.fromEntries(Object.entries(args).filter(([, v]) => typeof v !== "function"));
}

function summarizeResult(result) {
  const str = JSON.stringify(result);
  return str.length > 1000 ? str.slice(0, 1000) + "...(truncated)" : result;
}
