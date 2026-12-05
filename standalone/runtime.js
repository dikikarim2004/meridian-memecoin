// Standalone spot-trader orchestrator:
//   wallet monitor → convergence signal → token screening → revalidated BUY (SOL → token)
//   → fast price poller → deterministic SELL (token → SOL).
// No LLM authority. Entry and exit paths are independent; wallet writes are serialized
// by the wallet lock (sell > other writes > buy) in standalone/transactions.js.

import fs from "node:fs";
import { config, computeBuyAmount, hasSolBalanceForEntry } from "../config.js";
import { log } from "../logger.js";
import { repoPath } from "../repo-root.js";
import { sendMessage as tgSend, isEnabled as tgEnabled } from "../telegram.js";
import { MonitorStore, finishSignal } from "./store.js";
import { WalletMonitor } from "./monitor.js";
import { screenMint, poolDetail } from "./screening.js";
import { tvlDrained } from "./pool-rules.js";
import { exposureStillPresent } from "./events.js";
import { getUsdPrices, markToMarket } from "./prices.js";
import { executeTool } from "../tools/executor.js";
import { getWalletBalances, getRawBalances } from "../tools/wallet.js";
import { evaluateExit } from "../exit-rules.js";
import { spotState } from "../spot-state.js";
import { recordTrade } from "../performance.js";
import { startAdmin } from "./telegram-admin.js";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const RECONCILE_GRACE_MS = 5 * 60_000;

let store = null;
let monitor = null;
let lockPath = null;
let stopAdmin = null;
let shuttingDown = false;
let checkBusy = false;
let pursuing = false;
const timers = {};
const signalQueue = [];
const lastFailNotice = new Map();
const tvlSamples = new Map();   // mint → [{ t, tvl }] (in memory; rebuilt after a restart)
const drainStreak = new Map(); // mint → consecutive drained polls
let watchBusy = false;

async function notify(text) {
  try { if (tgEnabled()) await tgSend(text); } catch { /* notifications are best-effort */ }
}
const done = (signal, reason) => finishSignal(store, signal, reason, config.standalone);

// ─── Signal pursuit (entries) ────────────────────────────────────────────────

function onSignal(signal) {
  signalQueue.push(signal);
  void drainSignals();
}

async function drainSignals() {
  if (pursuing) return;
  pursuing = true;
  try {
    while (signalQueue.length && !shuttingDown) {
      const signal = signalQueue.shift();
      try {
        await pursueSignal(signal);
      } catch (e) {
        try { done(signal, `error: ${e.message}`); } catch { /* never let bookkeeping crash the loop */ }
        log("signal_error", `Signal ${signal.mint.slice(0, 8)} aborted: ${e.message}`);
      }
    }
  } finally {
    pursuing = false;
  }
}

// Screen and buy within the signal deadline. Terminal outcomes finish the signal;
// temporary failures retry every retrySec until the deadline expires.
async function pursueSignal(signal) {
  const wallets = signal.events.map(e => `${e.wallet.slice(0, 6)}(◎${e.depositSol.toFixed(1)})`).join(", ");
  log("signal", `Convergence on ${signal.mint.slice(0, 8)}: ${signal.events.length} wallets [${wallets}] — screening with ${config.standalone.screeningDeadlineSec}s deadline`);
  let lastReason = "no attempt";
  while (!shuttingDown && !signal.done && Date.now() < signal.deadline) {
    const reason = await attemptEntry(signal);
    if (reason == null) return;
    lastReason = reason;
    const wait = Math.min(config.standalone.retrySec * 1000, signal.deadline - Date.now());
    if (wait > 0) await sleep(wait);
  }
  if (!signal.done) {
    done(signal, lastReason);
    log("signal", `Signal ${signal.mint.slice(0, 8)} expired: ${lastReason}`);
  }
}

// One entry attempt. Returns null when the signal is finished (bought, terminal
// rejection, or fatal condition), or a reason string to retry.
async function attemptEntry(signal) {
  const mint = signal.mint;
  const attempt = store.data.attempts[mint];
  // One attempt chain per mint; bounded retries only for temporary failures.
  if (attempt && ["entered", "proposed", "submitting", "needs_reconcile"].includes(attempt.status)) {
    done(signal, `mint already attempted (${attempt.status})`);
    return null;
  }
  if (attempt?.status === "failed" && (attempt.failures ?? 0) >= 2) {
    done(signal, "buy failed repeatedly");
    return null;
  }

  const state = spotState();
  if (state.get(mint)?.status === "open") { done(signal, "already holding"); return null; }
  if (state.open().length >= config.risk.maxPositions) { done(signal, "portfolio full"); return null; }

  let screened;
  try {
    screened = await screenMint(mint);
  } catch (e) {
    return `screening error: ${e.message}`;
  }
  if (!screened.pass) {
    if (screened.terminal) { done(signal, `blocked: ${screened.reason}`); return null; }
    return screened.reason;
  }

  const gate = await finalRecheck(signal, screened);
  if (gate) return gate;

  const balances = await getWalletBalances({ force: true, nativeOnly: true });
  if (balances.error || !Number.isFinite(balances.sol)) return "balance read unavailable";
  if (!hasSolBalanceForEntry(balances.sol, config.management.minSolToOpen, config.management.gasReserve)) {
    done(signal, "insufficient spendable SOL");
    return null;
  }
  const amountSol = computeBuyAmount(balances.sol);
  const symbol = screened.token.symbol ?? null;

  // Checkpoint before anything is submitted: a crash mid-sequence leaves a recovery pointer
  // instead of a silent duplicate-buy risk.
  store.data.attempts[mint] = {
    at: Date.now(), mint, symbol, wallets: signal.events.map(e => e.wallet),
    status: "submitting", failures: attempt?.failures ?? 0, txs: [],
  };
  store.save();

  let submitted = 0;
  const result = await executeTool("buy_token", {
    mint, symbol, pool: screened.pool?.pool_address ?? null, amount_sol: amountSol,
    entry_price_usd: screened.prices.tokenUsd, entry_sol_usd: screened.prices.solUsd,
    signal_wallets: signal.events.map(e => e.wallet),
    before_submit: async () => {
      if (submitted++ > 0) return;
      const fresh = await finalRecheck(signal, screened);
      if (fresh) throw new Error(`Pre-submit recheck failed: ${fresh}`);
    },
  }).catch(e => ({ error: e.message }));

  const record = store.data.attempts[mint];
  if (result?.needs_reconcile) {
    record.status = "needs_reconcile";
    record.txs = result.tx ? [result.tx] : [];
    record.error = result.error;
    store.save();
    done(signal, "needs on-chain reconciliation");
    log("entry_error", `Buy ${mint.slice(0, 8)}: ${result.error} (tx ${result.tx}) — reconcile manually before re-enabling this mint`);
    void notify(`⚠️ Buy ${symbol ?? mint.slice(0, 8)} needs manual reconciliation (tx ${String(result.tx).slice(0, 16)}…)`);
    return null;
  }

  const ok = result && result.success !== false && !result.error && !result.blocked;
  if (ok) {
    record.status = result.dry_run ? "proposed" : "entered";
    record.txs = result.tx ? [result.tx] : [];
    record.amountSol = amountSol;
    store.save();
    done(signal, record.status === "proposed" ? "shadow proposal recorded" : "entered");
    const label = result.dry_run ? "[SHADOW] Would buy" : "Bought";
    log("entry", `${label} ${amountSol} SOL of ${symbol ?? mint.slice(0, 8)} (${mint.slice(0, 8)}, ${signal.events.length}-wallet convergence)`);
    if (result.dry_run) void notify(`🕯️ Shadow proposal: buy ${amountSol} SOL of ${symbol ?? mint.slice(0, 8)} (${signal.events.length} wallets)`);
    return null;
  }

  record.status = "failed";
  record.failures = (record.failures ?? 0) + 1;
  record.error = result?.error || result?.reason || "unknown";
  store.save();
  return `buy failed (${record.error})`;
}

// Immediate pre-buy conditions: the triggering wallets still hold their exposure, the
// price has not run away since screening, and spendable funds cover the buy.
// Returns null when everything holds, else the reason.
async function finalRecheck(signal, screened) {
  let present = 0;
  for (const e of signal.events) {
    try { if (await exposureStillPresent(e)) present++; } catch { /* unreadable position = not confirmed */ }
  }
  if (present < config.standalone.walletThreshold) {
    return `wallet exposure gone (${present}/${signal.events.length} remain)`;
  }
  try {
    const fresh = await getUsdPrices([signal.mint]);
    const base = screened.prices.tokenUsd;
    const now = fresh.get(signal.mint);
    if (!(base > 0) || !(now > 0)) return "price unavailable for move check";
    const movePct = Math.abs(now - base) / base * 100;
    if (movePct > config.standalone.maxPriceMovePct) return `price moved ${movePct.toFixed(1)}% since screening`;
  } catch (e) {
    return `fresh price read failed (${e.message})`;
  }
  const balances = await getWalletBalances({ force: true, nativeOnly: true });
  if (balances.error || !Number.isFinite(balances.sol)) return "balance read unavailable";
  if (!hasSolBalanceForEntry(balances.sol, config.management.minSolToOpen, config.management.gasReserve)) return "insufficient spendable SOL";
  return null;
}

// ─── Exits (deterministic, no LLM) ──────────────────────────────────────────

// Prices every open position, updates peak/trailing state, and sells when an exit signal
// has been confirmed on `confirmTicks` consecutive polls. A missing price is skipped,
// never treated as zero.
export async function checkExits() {
  if (checkBusy || shuttingDown) return;
  const state = spotState();
  if (state.open().length === 0) return;
  checkBusy = true;
  try {
    const open = state.open();
    const SOL = config.tokens.SOL;
    const prices = await getUsdPrices([SOL, ...open.map(p => p.mint)]);
    const solUsd = prices.get(SOL);
    if (!solUsd) { log("poll_warn", "SOL price unavailable — holding this tick"); return; }
    const confirmTicks = Math.max(1, Number(config.pnl.confirmTicks ?? 2));
    for (const p of open) {
      const mtm = prices.has(p.mint) ? markToMarket(p, prices.get(p.mint), solUsd) : null;
      if (!mtm) { state.registerExitSignal(p.mint, null, confirmTicks); continue; }
      state.confirmPeak(p.mint, mtm.pnlPct, confirmTicks);
      if (config.management.trailingTakeProfit) state.armTrailing(p.mint, config.management.trailingTriggerPct);
      const exit = evaluateExit(state.get(p.mint), mtm.pnlPct, config.management);
      const { fire } = state.registerExitSignal(p.mint, exit?.action ?? null, confirmTicks);
      if (!exit || !fire) continue;
      log("poll", `Exit confirmed (${confirmTicks} ticks): ${p.symbol ?? p.mint.slice(0, 8)} — ${exit.reason} — selling`);
      const res = await executeTool("sell_token", { mint: p.mint, reason: exit.reason }).catch(e => ({ error: e.message }));
      const ok = res?.success !== false && !res?.error && !res?.blocked;
      log("poll", `${p.symbol ?? p.mint.slice(0, 8)}: ${ok ? (res.dry_run ? "[SHADOW] would sell" : "sold") : `sell FAILED — ${res?.error || res?.reason || "unknown"}`}`);
      if (!ok && Date.now() - (lastFailNotice.get(p.mint) ?? 0) > 5 * 60_000) {
        lastFailNotice.set(p.mint, Date.now());
        void notify(`⚠️ Sell FAILED for ${p.symbol ?? p.mint.slice(0, 8)}: ${res?.error || res?.reason || "unknown"}`);
      }
      break; // one sell per tick
    }
  } catch (e) {
    log("poll_warn", `Exit check failed — holding: ${e.message}`);
  } finally {
    checkBusy = false;
  }
}

// Positions whose tokens left the wallet outside the bot are closed in local state so the
// slot is freed. A failed balance read never closes anything.
export async function reconcilePositions() {
  const state = spotState();
  const open = state.open();
  if (!open.length) return;
  let balances;
  try { balances = await getRawBalances({ force: true }); }
  catch (e) { log("manage_warn", `Balance read unavailable — not reconciling: ${e.message}`); return; }
  if (!Array.isArray(balances?.tokens)) return;
  for (const p of open) {
    if (Date.now() - Date.parse(p.opened_at) < RECONCILE_GRACE_MS) continue;
    if (balances.tokens.some(t => t.mint === p.mint)) continue;
    const reason = "closed outside the bot (token balance zero)";
    state.markClosed(p.mint, { close_reason: reason, exit_sol: null });
    recordTrade({ mint: p.mint, symbol: p.symbol, entry_sol: p.entry_sol, exit_sol: null, opened_at: p.opened_at, closed_at: new Date().toISOString(), close_reason: reason, sell_txs: [] });
    log("manage", `${p.symbol ?? p.mint.slice(0, 8)}: ${reason}`);
    void notify(`ℹ️ ${p.symbol ?? p.mint.slice(0, 8)} is no longer in the wallet — marked closed (proceeds not measured)`);
  }
}

// Pool-liquidity watch (Meteora Pool Discovery). A drop of tvlDrainExitPct inside
// tvlDrainWindowMin is treated as a possible rug and sells the whole position.
export async function watchPools() {
  const pct = config.management.tvlDrainExitPct;
  if (pct == null || watchBusy || shuttingDown) return;
  const open = spotState().open().filter(p => p.pool);
  if (!open.length) return;
  watchBusy = true;
  try {
    for (const p of open) {
      let tvl;
      try { tvl = Number((await poolDetail(p.pool)).tvl); } catch (e) { log("watch_warn", `${p.symbol ?? p.mint.slice(0, 8)}: pool read failed — ${e.message}`); continue; }
      if (!(tvl > 0)) continue;
      const now = Date.now();
      const samples = (tvlSamples.get(p.mint) ?? []).filter(x => now - x.t <= config.management.tvlDrainWindowMin * 60_000);
      samples.push({ t: now, tvl });
      tvlSamples.set(p.mint, samples);
      if (!tvlDrained(samples, now, config.management.tvlDrainWindowMin, pct)) { drainStreak.delete(p.mint); continue; }
      const streak = (drainStreak.get(p.mint) ?? 0) + 1;
      drainStreak.set(p.mint, streak);
      if (streak < 2) continue; // require two consecutive drained polls
      drainStreak.delete(p.mint);
      const reason = `TVL drain: pool TVL fell >= ${pct}% within ${config.management.tvlDrainWindowMin}m`;
      log("watch", `${p.symbol ?? p.mint.slice(0, 8)}: ${reason} — selling all`);
      const res = await executeTool("sell_token", { mint: p.mint, reason }).catch(e => ({ error: e.message }));
      if (res?.success === false || res?.error) void notify(`⚠️ TVL-drain sell FAILED for ${p.symbol ?? p.mint.slice(0, 8)}: ${res?.error || res?.reason}`);
    }
  } finally { watchBusy = false; }
}

// Slow backstop pass: reconcile, then run the same exit check as the fast poller.
export async function manageOnce() {
  if (shuttingDown) return null;
  await reconcilePositions();
  if (spotState().open().length === 0) return "No open positions";
  await checkExits();
  return null;
}

function startExitPoller() {
  const pollMs = Math.max(1, Number(config.pnl.pollIntervalSec ?? 5)) * 1000;
  timers.exits = setInterval(() => { void checkExits(); }, pollMs);
}

// ─── Lifecycle ───────────────────────────────────────────────────────────────

function startHeartbeat() {
  timers.heartbeat = setInterval(() => {
    const stats = monitor?.stats ?? {};
    const active = Object.values(store.data.signals).filter(s => !s.done).length;
    const pending = Object.keys(store.data.pending).length;
    const lag = stats.lastLagMs != null ? `${(stats.lastLagMs / 1000).toFixed(1)}s` : "n/a";
    log("heartbeat", `mode=${config.standalone.shadow ? "shadow" : "live"} | monitor tx=${stats.transactions ?? 0} entries=${stats.entries ?? 0} lag=${lag} pending=${pending} errors=${stats.errors ?? 0} | signals active=${active} queued=${signalQueue.length} | open positions=${spotState().open().length}`);
    store.prune();
    store.save();
  }, 60_000);
}

function acquireLock() {
  lockPath = repoPath("standalone.lock");
  if (fs.existsSync(lockPath)) {
    const pid = Number(fs.readFileSync(lockPath, "utf8").trim());
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch { /* not running or invalid pid */ }
    if (alive && pid !== process.pid) throw new Error(`Another standalone instance is running (pid ${pid}) — refusing to start`);
    log("runtime", `Removing stale standalone lock (pid ${pid || "unknown"} is not running)`);
    fs.rmSync(lockPath);
  }
  fs.writeFileSync(lockPath, String(process.pid));
}

async function shutdown(signalName) {
  if (shuttingDown) return;
  shuttingDown = true;
  log("runtime", `${signalName} received — shutting down`);
  for (const timer of Object.values(timers)) clearInterval(timer);
  try { stopAdmin?.(); } catch { /* best-effort */ }
  try { await monitor?.stop(); } catch { /* best-effort */ }
  await Promise.race([notify(`🛑 Meridian stopped (${signalName})`), sleep(3000)]).catch(() => {});
  try { if (lockPath) fs.rmSync(lockPath, { force: true }); } catch { /* best-effort */ }
  process.exit(0);
}

export async function startStandalone() {
  if (!config.standalone.monitorRpcUrl) throw new Error("Standalone requires RPC_URL or MONITOR_RPC_URL");
  acquireLock();

  store = new MonitorStore();
  for (const [mint, attempt] of Object.entries(store.data.attempts)) {
    if (attempt.status === "submitting" || attempt.status === "needs_reconcile") {
      log("runtime_warn", `Mint ${mint.slice(0, 8)} is in state "${attempt.status}" (txs ${attempt.txs?.length ?? 0}) — reconcile on-chain before re-enabling entries`);
    }
  }

  monitor = new WalletMonitor(store, config.standalone, { onSignal });
  log("runtime", `Spot trader starting — ${config.standalone.shadow ? "SHADOW MODE (proposals recorded, nothing submitted)" : "LIVE MODE"} | threshold=${config.standalone.walletThreshold} wallets / ${config.standalone.windowSec}s window | screening deadline=${config.standalone.screeningDeadlineSec}s`);

  await monitor.start();
  if (!monitor.healthy()) {
    log("runtime_warn", "Monitor baseline incomplete — wallets without a portfolio baseline produce no signals until reconciliation succeeds");
  }

  timers.manage = setInterval(() => { void manageOnce(); }, Math.max(1, config.schedule.managementIntervalMin) * 60_000);
  startExitPoller();
  timers.watch = setInterval(() => { void watchPools(); }, Math.max(5, Number(config.management.poolWatchSec ?? 30)) * 1000);
  startHeartbeat();
  void manageOnce();
  stopAdmin = startAdmin({
    monitor,
    activeSignals: () => Object.values(store.data.signals).filter(s => !s.done).length,
  });

  const trackedWallets = Object.keys(store.data.wallets).length;
  void notify(`🤖 Meridian spot trader started — ${config.standalone.shadow ? "SHADOW (nothing submitted)" : "LIVE"}\n${trackedWallets} wallet(s) monitored | trigger: ${config.standalone.walletThreshold} within ${config.standalone.windowSec}s | exits: ${config.pnl.pollIntervalSec}s price poller`);

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  log("runtime", `Running — price poller every ${config.pnl.pollIntervalSec}s + backstop every ${config.schedule.managementIntervalMin}m; waiting for wallet convergence`);
}

// Test hooks (not used at runtime).
export const _test = { attemptEntry, init(s) { store = s; } };
