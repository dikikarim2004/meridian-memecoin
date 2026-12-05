import fs from "fs";
import { REPO_ROOT, repoPath } from "./repo-root.js";

export { REPO_ROOT, repoPath };

const USER_CONFIG_PATH = repoPath("user-config.json");

const u = fs.existsSync(USER_CONFIG_PATH)
  ? JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"))
  : {};

// Apply wallet/RPC from user-config if not already in env
if (u.rpcUrl)    process.env.RPC_URL            ||= u.rpcUrl;
if (u.walletKey) process.env.WALLET_PRIVATE_KEY ||= u.walletKey;
if (u.dryRun !== undefined) process.env.DRY_RUN ||= String(u.dryRun);
if (u.telegramChatId) process.env.TELEGRAM_CHAT_ID ||= String(u.telegramChatId);

function nonEmptyString(...values) {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

// `null` in user-config.json means "disabled" for the nullable limits below.
const orNull = (value, fallback) => (value === undefined ? fallback : value);

export const config = {
  // Shadow mode never submits transactions.
  standalone: {
    shadow: u.shadowMode !== false,
    monitorRpcUrl: nonEmptyString(process.env.MONITOR_RPC_URL, u.monitorRpcUrl, process.env.RPC_URL),
    monitorWsUrl: nonEmptyString(process.env.MONITOR_WS_URL, u.monitorWsUrl),
    balanceRpcUrl: nonEmptyString(process.env.BALANCE_RPC_URL, u.balanceRpcUrl, process.env.RPC_URL),
    fallbackRpcUrl: nonEmptyString(process.env.FALLBACK_RPC_URL, u.fallbackRpcUrl),
    walletAddress: nonEmptyString(process.env.WALLET_ADDRESS, u.walletAddress),
    walletThreshold: u.walletThreshold ?? 2,
    windowSec: u.walletWindowSec ?? 120,
    screeningDeadlineSec: u.screeningDeadlineSec ?? 120,
    retrySec: u.screeningRetrySec ?? 15,
    reconcileSec: u.walletReconcileSec ?? 30,
    minDepositSol: u.minSmartWalletDepositSol ?? 0.1,
    maxPriceMovePct: u.maxEntryPriceMovePct ?? 5,
    cooldownSec: u.walletSignalCooldownSec ?? 300,
    maxPendingTransactions: u.maxPendingWalletTransactions ?? 1000,
    walletGroups: u.walletGroups ?? {},
  },

  // ─── Risk limits ─────────────────────────
  risk: {
    maxPositions:    u.maxPositions    ?? 3,
    maxDeployAmount: u.maxDeployAmount ?? 50, // max SOL per single buy
  },

  // ─── Token screening thresholds ──────────
  // Applied to the token returned by Jupiter's asset search for the triggered mint.
  screening: {
    minOrganic:        u.minOrganic        ?? 60,
    minHolders:        u.minHolders        ?? 500,
    minMcap:           u.minMcap           ?? 150_000,
    maxMcap:           u.maxMcap           ?? 10_000_000,
    minTokenFeesSol:   u.minTokenFeesSol   ?? 30,   // global fees paid (priority+jito tips). below = bundled/scam
    maxBotHoldersPct:  u.maxBotHoldersPct  ?? 30,   // max bot holder addresses % (Jupiter audit)
    maxTop10Pct:       u.maxTop10Pct       ?? 60,   // max top-10 holder concentration
    allowedLaunchpads: u.allowedLaunchpads ?? [],   // allow-list launchpads, [] = no allow-list
    blockedLaunchpads: u.blockedLaunchpads ?? [],
    minTokenAgeHours:  orNull(u.minTokenAgeHours, null), // null = no minimum
    maxTokenAgeHours:  orNull(u.maxTokenAgeHours, null), // null = no maximum
    // Optional. Only enforced when a number is set; then a token with an unknown
    // liquidity value is rejected. Verify the field exists with `node cli.js screen --mint ...`.
    minLiquidityUsd:   orNull(u.minLiquidityUsd, null),
    // Require that Jupiter can quote a token → SOL route for the intended size before buying.
    requireSellRoute:  u.requireSellRoute ?? true,

    // ─── Meteora DLMM pool-quality layer (token/SOL pool must exist and pass) ───
    requirePool:          u.requirePool ?? true,
    timeframe:            u.timeframe ?? "5m",          // Pool Discovery timeframe for volume / fee ratio
    minTvl:               u.minTvl ?? 10_000,
    maxTvl:               orNull(u.maxTvl, null),        // null = no cap
    minVolume:            u.minVolume ?? 500,            // volume over `timeframe`
    minVolumeToTvl24h:    orNull(u.minVolumeToTvl24h, 1), // 24h volume / TVL; null = off
    minFeeActiveTvlRatio: u.minFeeActiveTvlRatio ?? 0.05,
    minBinStep:           u.minBinStep ?? 80,
    maxBinStep:           u.maxBinStep ?? 125,
    // Optional momentum gate: 5m volume vs the average of the 5 preceding 5m windows (30m − 5m).
    requireVolumeSurge:   u.requireVolumeSurge ?? false,
    volumeSurgeRatio:     u.volumeSurgeRatio ?? 5,
  },

  // ─── Trade management (buy size + exits) ─
  management: {
    deployAmountSol:   u.deployAmountSol   ?? 0.001, // minimum / floor buy size in SOL
    minSolToOpen:      u.minSolToOpen      ?? 0.001,
    gasReserve:        u.gasReserve        ?? 0.009,
    positionSizePct:   u.positionSizePct   ?? 0.35,
    // Percent PnL is mark-to-market versus the SOL actually spent on the buy.
    stopLossPct:       orNull(u.stopLossPct, -30),   // null = no stop loss
    takeProfitPct:     orNull(u.takeProfitPct, 5),   // null = no fixed take profit
    // Trailing TP replaces the fixed take profit when enabled.
    trailingTakeProfit: u.trailingTakeProfit ?? false,
    trailingTriggerPct: u.trailingTriggerPct ?? 3,   // arm trailing at X% PnL
    trailingDropPct:    u.trailingDropPct    ?? 1.5, // sell when PnL falls X points from the peak
    reentryCooldownHours: u.reentryCooldownHours ?? 12, // after a losing trade, don't re-buy this mint
    // Emergency exit when pool TVL falls by tvlDrainExitPct within tvlDrainWindowMin (null = off).
    tvlDrainExitPct:   orNull(u.tvlDrainExitPct, 80),
    tvlDrainWindowMin: u.tvlDrainWindowMin ?? 15,
    poolWatchSec:      u.poolWatchSec ?? 30,
    sellRetryAttempts: u.sellRetryAttempts ?? 3,
    sellRetryDelayMs:  u.sellRetryDelayMs  ?? 3000,
  },

  schedule: {
    managementIntervalMin: u.managementIntervalMin ?? 10,
  },

  // ─── Common token mints ──────────────────
  tokens: {
    SOL:  "So11111111111111111111111111111111111111112",
    USDC: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    USDT: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
  },

  // ─── Exit poller (Jupiter price API) ─────
  pnl: {
    pollIntervalSec: Number(u.pnlPollIntervalSec ?? 5),
    // Consecutive confirming polls required before a peak is raised or an exit fires.
    confirmTicks: Number(u.pnlConfirmTicks ?? 2),
  },

  jupiter: {
    // Env only. No default key and, unlike the original code, no default referral fee.
    apiKey: process.env.JUPITER_API_KEY ?? "",
    referralAccount: process.env.JUPITER_REFERRAL_ACCOUNT ?? "",
    referralFeeBps: Number(process.env.JUPITER_REFERRAL_FEE_BPS ?? 0),
  },
};

// Shadow applies to every transaction path, including CLI commands.
if (config.standalone.shadow) process.env.DRY_RUN = "true";

/**
 * Buy size for a given wallet balance (compounds with wallet growth).
 * clamp(deployable × positionSizePct, floor = deployAmountSol, ceil = maxDeployAmount)
 */
export function computeBuyAmount(walletSol) {
  const reserve  = config.management.gasReserve      ?? 0.2;
  const pct      = config.management.positionSizePct ?? 0.35;
  const floor    = config.management.deployAmountSol;
  const ceil     = config.risk.maxDeployAmount;
  const deployable = Math.max(0, walletSol - reserve);
  const dynamic    = deployable * pct;
  const result     = Math.min(ceil, Math.max(floor, dynamic));
  return solToLamports(result) / 1_000_000_000;
}

export function solToLamports(sol) {
  return Number.isFinite(sol) ? Math.round(sol * 1_000_000_000) : NaN;
}

export function hasSolBalanceForEntry(walletSol, buyFloorSol, gasReserveSol) {
  const balanceLamports = solToLamports(walletSol);
  const requiredLamports = solToLamports(buyFloorSol) + solToLamports(gasReserveSol);
  return Number.isSafeInteger(balanceLamports) &&
    Number.isSafeInteger(requiredLamports) &&
    balanceLamports >= requiredLamports;
}
