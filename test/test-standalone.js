/**
 * Unit tests for the standalone wallet-trigger + spot-trading pipeline (no network, no wallet).
 * Run: node test/test-standalone.js
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import bs58 from "bs58";
import { config } from "../config.js";
import { MonitorStore, qualifyingEvents, acceptEvents, finishSignal } from "../standalone/store.js";
import { decodeEvents, transactionEntries } from "../standalone/events.js";
import { aggregateTokenAccounts } from "../standalone/balances.js";
import { rejectToken } from "../standalone/token-rules.js";
import { withWalletLock } from "../standalone/transactions.js";
import { evaluateExit, pnlPercent, valueInSol } from "../exit-rules.js";
import { SpotState } from "../spot-state.js";
import { markToMarket, getUsdPrices } from "../standalone/prices.js";
import { recordTrade, getPerformanceSummary, getPerformanceHistory, isMintOnCooldown } from "../performance.js";
import { computeBuyAmount, hasSolBalanceForEntry, solToLamports } from "../config.js";
import { rejectPool, volumeToTvl, volumeSurge, tvlDrained } from "../standalone/pool-rules.js";

const options = {
  walletThreshold: 2,
  windowSec: 120,
  screeningDeadlineSec: 120,
  minDepositSol: 0.1,
  cooldownSec: 300,
  walletGroups: {},
};

let failed = 0;
function check(name, cond, detail = "") {
  const ok = !!cond;
  if (!ok) failed++;
  console.log(`${ok ? "  ✓" : "  ✗"} ${name}${!ok && detail ? ` — ${detail}` : ""}`);
}

const MINT = "Mint111111111111111111111111111111111111111";
const POOL_A = "Po01AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const POOL_B = "Po02BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const W1 = "Wa11eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const W2 = "Wa22eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const W3 = "Wa33eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const pk = s => ({ toString: () => s });

function entry(overrides = {}) {
  return {
    id: `sig:${overrides.wallet ?? W1}:${overrides.position ?? "pos1"}`,
    signature: "sig",
    wallet: W1, position: "pos1", pool: POOL_A, mint: MINT,
    at: Date.now(), slot: 100, depositSol: 1, shares: "1000",
    ...overrides,
  };
}

// ─── Token-level trigger ─────────────────────────────────────────────────────
console.log("\n[1] qualifyingEvents — aggregation, dedup, grouping, dust, expiry");

{
  const now = Date.now();
  const evts = [
    entry({ wallet: W1, pool: POOL_A, position: "p1", at: now - 90_000 }),
    entry({ wallet: W1, pool: POOL_B, position: "p2", at: now - 30_000 }), // same wallet, later counts
    entry({ wallet: W2, pool: POOL_A, position: "p3", at: now - 10_000 }),
  ];
  const q = qualifyingEvents(evts, MINT, options, now);
  check("cross-pool entries by the same wallet count once", q.length === 2 && q.find(e => e.wallet === W1).position === "p2", JSON.stringify(q.map(e => e.position)));

  const grouped = qualifyingEvents([
    entry({ wallet: W1, at: now - 10_000 }),
    entry({ wallet: W2, at: now - 20_000 }),
    entry({ wallet: W3, at: now - 5_000 }),
  ], MINT, { ...options, walletGroups: { [W1]: "op1", [W2]: "op1" } }, now);
  check("wallets sharing an operator group count once", grouped.length === 2 && grouped.every(e => e.wallet !== W2), JSON.stringify(grouped.map(e => e.wallet)));

  check("dust deposits excluded", qualifyingEvents([entry({ wallet: W1, depositSol: 0.01 })], MINT, options, now).length === 0);
  check("events past the window excluded", qualifyingEvents([entry({ wallet: W1, at: now - 121_000 })], MINT, options, now).length === 0);
  check("other mints ignored", qualifyingEvents([entry({ wallet: W1, mint: "Other111111111111111111111111111111111111111" })], MINT, options, now).length === 0);
}

console.log("\n[2] acceptEvents / finishSignal — thresholds, cooldowns, dedup");
{
  const file = path.join(os.tmpdir(), `wm-test-${Date.now()}.json`);
  const store = new MonitorStore(file);
  const now = Date.now();

  const first = acceptEvents(store, [entry({ wallet: W1 })], options, now);
  check("one wallet does not trigger", first.length === 0);

  const second = acceptEvents(store, [entry({ wallet: W2, position: "p3" })], options, now + 1000);
  check("second distinct wallet triggers a signal", second.length === 1 && second[0].mint === MINT);
  check("signal deadline set from screening window", Math.abs(second[0].deadline - (now + 1000 + options.screeningDeadlineSec * 1000)) < 5);

  const third = acceptEvents(store, [entry({ wallet: W3, position: "p4" })], options, now + 2000);
  check("no duplicate signal while one is active", third.length === 0);

  // Duplicate event ids must not inflate anything.
  const dup = acceptEvents(store, [entry({ wallet: W2, position: "p3" })], options, now + 3000);
  check("duplicate event ids ignored", dup.length === 0 && store.data.events.filter(e => e.id === `sig:${W2}:p3`).length === 1);

  finishSignal(store, second[0], "test done", options, now + 4000);
  const stale = acceptEvents(store, [], options, now + 5000);
  check("completed signal not reused within cooldown", stale.length === 0 && second[0].done && second[0].cooldownUntil === now + 4000 + options.cooldownSec * 1000);

  // After the cooldown, only events newer than the close can form a new signal.
  const afterCooldown = now + 4000 + options.cooldownSec * 1000 + 1000;
  const retriggerOld = acceptEvents(store, [entry({ wallet: W3, position: "p5", at: now })], options, afterCooldown);
  check("old events cannot re-trigger after cooldown", retriggerOld.length === 0);
  const retriggerFresh = acceptEvents(store, [
    entry({ wallet: W3, position: "p6", at: afterCooldown - 1000 }),
    entry({ wallet: W1, position: "p7", at: afterCooldown - 500, pool: POOL_B }),
  ], options, afterCooldown);
  check("fresh events re-trigger after cooldown", retriggerFresh.length === 1);

  // Restart recovery: a new store instance must load the same history.
  const reopened = new MonitorStore(file);
  check("state persists across restart", reopened.data.events.length === store.data.events.length && reopened.data.signals[MINT] != null);

  // Attempt records expire after a day (unless mid-submit).
  reopened.data.attempts[MINT] = { at: Date.now() - 25 * 3600_000, status: "failed", failures: 1 };
  reopened.data.attempts["Mint999999999999999999999999999999999999999"] = { at: Date.now() - 25 * 3600_000, status: "submitting" };
  reopened.prune();
  check("attempt records pruned after 24h except mid-submit", reopened.data.attempts[MINT] === undefined && Object.keys(reopened.data.attempts).length === 1);

  fs.rmSync(file, { force: true });
  const bad = path.join(os.tmpdir(), `wm-bad-${Date.now()}.json`);
  fs.writeFileSync(bad, JSON.stringify({ version: 99 }));
  let refused = false;
  try { new MonitorStore(bad); } catch { refused = true; }
  check("invalid monitor state refused, not discarded", refused);
  fs.rmSync(bad, { force: true });
}

// ─── Event decoding ──────────────────────────────────────────────────────────
console.log("\n[3] decodeEvents — only verified DLMM program, only CPI events");
{
  const coder = { decode: payload => {
    const buf = Buffer.from(payload, "base64");
    const kind = buf.subarray(0, 4).toString("utf8");
    if (kind === "ADD1") return { name: "addLiquidity", data: { from: pk(W1), position: pk("pos1"), lbPair: pk(POOL_A), amounts: [{ toString: () => "100000000" }, { toString: () => "500000000" }] } };
    if (kind === "ADD2") return { name: "addLiquidity", data: { from: pk(W2), position: pk("pos2"), lbPair: pk(POOL_A), amounts: [{ toString: () => "100000000" }, { toString: () => "500000000" }] } };
    if (kind === "REMV") return { name: "removeLiquidity", data: {} };
    return null;
  } };
  const cpi = kind => Buffer.concat([Buffer.from([228, 69, 165, 46, 81, 203, 154, 29]), Buffer.from(kind), Buffer.alloc(8)]);
  const PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
  const OTHER = "Vote111111111111111111111111111111111111111";
  const tx = (instructions, { err = null } = {}) => ({
    blockTime: Math.floor(Date.now() / 1000),
    meta: { err, innerInstructions: [{ index: 0, instructions }] },
    transaction: { message: { staticAccountKeys: [pk(PROGRAM), pk(OTHER)] } },
  });
  const ix = (programIdx, data) => ({ programIdIndex: programIdx, data: bs58.encode(data) });

  const decoded = decodeEvents(tx([ix(0, cpi("ADD1")), ix(1, cpi("ADD2")), ix(0, cpi("REMV"))]), coder);
  check("decodes DLMM CPI events only", decoded.length === 2 && decoded.filter(e => e.name === "addLiquidity").length === 1);
  check("failed transaction yields nothing", decodeEvents(tx([ix(0, cpi("ADD1"))], { err: "x" }), coder).length === 0);
  check("missing blockTime yields nothing", decodeEvents({ ...tx([ix(0, cpi("ADD1"))]), blockTime: null }, coder).length === 0);
  const junk = decodeEvents(tx([{ programIdIndex: 0, data: bs58.encode(Buffer.alloc(32)) }]), coder);
  check("non-CPI instruction data ignored", junk.length === 0);
}

console.log("\n[4] transactionEntries — rebalances, ownership, quote side, dust");
{
  const now = Date.now();
  const coder = { decode: payload => {
    const kind = Buffer.from(payload, "base64").subarray(0, 4).toString("utf8");
    if (kind === "ADD1") return { name: "addLiquidity", data: { from: pk(W1), position: pk("pos1"), lbPair: pk(POOL_A), amounts: [{ toString: () => "100000000" }, { toString: () => "500000000" }] } };
    if (kind === "DUST") return { name: "addLiquidity", data: { from: pk(W1), position: pk("pos1"), lbPair: pk(POOL_A), amounts: [{ toString: () => "1000000" }, { toString: () => "10000000" }] } };
    if (kind === "REMV") return { name: "removeLiquidity", data: {} };
    return null;
  } };
  const cpi = kind => Buffer.concat([Buffer.from([228, 69, 165, 46, 81, 203, 154, 29]), Buffer.from(kind), Buffer.alloc(8)]);
  const inner = kind => [{ index: 0, instructions: [{ programIdIndex: 0, data: bs58.encode(cpi(kind)) }] }];
  const snapshot = async (position, wallet, pool) => wallet === W1 && pool === POOL_A ? {
    shares: "1000", xMint: MINT, yMint: config.tokens.SOL, lower: 50, upper: 90, active: 60, inRange: true,
  } : null;
  const DLMM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
  const tx = (kind = "ADD1", extra = {}) => ({
    meta: { err: null, innerInstructions: inner(kind) },
    transaction: { message: { staticAccountKeys: [pk(DLMM)] } },
    blockTime: Math.floor(now / 1000) - 3, slot: 500, ...extra,
  });

  const entries = await transactionEntries(tx(), "sig", W1, options, snapshot, coder, now);
  check("valid SOL-side deposit extracted", entries.length === 1 && entries[0].mint === MINT && Math.abs(entries[0].depositSol - 0.5) < 1e-9);

  check("stale transaction ignored", (await transactionEntries(tx("ADD1", { blockTime: Math.floor(now / 1000) - 500 }), "sig", W1, options, snapshot, coder, now)).length === 0);
  check("other wallet's deposit ignored", (await transactionEntries(tx(), "sig", W2, options, snapshot, coder, now)).length === 0);
  check("position snapshot mismatch ignored", (await transactionEntries(tx(), "sig", W1, options, async () => null, coder, now)).length === 0);

  const removeThenAdd = [{ index: 0, instructions: [
    { programIdIndex: 0, data: bs58.encode(cpi("REMV")) },
    { programIdIndex: 0, data: bs58.encode(cpi("ADD1")) },
  ] }];
  check("withdraw-and-redeposit is not an entry", (await transactionEntries({ ...tx(), meta: { err: null, innerInstructions: removeThenAdd } }, "sig", W1, options, snapshot, coder, now)).length === 0);

  check("dust deposit filtered", (await transactionEntries(tx("DUST"), "sig", W1, options, snapshot, coder, now)).length === 0);

  const tokenOnly = async () => ({ shares: "1000", xMint: MINT, yMint: "Othr111111111111111111111111111111111111111", lower: 50, upper: 90, active: 60, inRange: true });
  check("token-only (inventory) pair filtered", (await transactionEntries(tx(), "sig", W1, options, tokenOnly, coder, now)).length === 0);
}

// ─── Balances ────────────────────────────────────────────────────────────────
console.log("\n[5] aggregateTokenAccounts — SPL + Token-2022, no phantom zeros");
{
  const acct = (mint, amount, decimals) => ({ account: { data: { parsed: { info: { mint, tokenAmount: { amount: String(amount), decimals } } } } } });
  const tokens = aggregateTokenAccounts([
    { value: [acct(MINT, 1000, 6), acct(config.tokens.USDC, 0, 6)] },
    { value: [acct(MINT, 2500, 6)] },
  ]);
  check("same mint aggregated across programs", tokens.length === 1 && tokens[0].balance === 0.0035 && tokens[0].mint === MINT);
  check("zero-balance accounts dropped", !tokens.some(t => t.mint === config.tokens.USDC));
  let conflicted = false;
  try { aggregateTokenAccounts([{ value: [acct(MINT, 1, 6)] }, { value: [acct(MINT, 1, 9)] }]); } catch { conflicted = true; }
  check("conflicting decimals rejected", conflicted);
}

// ─── Screening gates ─────────────────────────────────────────────────────────
console.log("\n[6] rejectToken — missing data never passes");
{
  const now = Date.now();
  const base = {
    id: MINT, updatedAt: new Date(now - 10_000).toISOString(),
    audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true, topHoldersPercentage: 30, botHoldersPercentage: 10 },
    fees: 50, launchpad: null, holderCount: 800, mcap: 400_000, organicScore: 75, usdPrice: 0.0004,
    createdAt: new Date(now - 3 * 3600_000).toISOString(),
  };
  check("healthy token passes", rejectToken(base, MINT, config.screening, now) === null);
  check("mint mismatch rejected", rejectToken(base, POOL_A, config.screening, now) !== null);
  check("stale token data rejected", rejectToken({ ...base, updatedAt: new Date(now - 300_000).toISOString() }, MINT, config.screening, now) !== null);
  check("missing audit rejected", rejectToken({ ...base, audit: undefined }, MINT, config.screening, now) !== null);
  check("mint authority still enabled rejected", rejectToken({ ...base, audit: { ...base.audit, mintAuthorityDisabled: false } }, MINT, config.screening, now) !== null);
  check("unknown holder concentration rejected", rejectToken({ ...base, audit: { ...base.audit, topHoldersPercentage: null } }, MINT, config.screening, now) !== null);
  check("missing price rejected", rejectToken({ ...base, usdPrice: undefined }, MINT, config.screening, now) !== null);
  check("market cap above cap rejected", rejectToken({ ...base, mcap: 999_000_000 }, MINT, config.screening, now) !== null);
  const withLiq = { ...config.screening, minLiquidityUsd: 20_000 };
  check("liquidity check off by default", config.screening.minLiquidityUsd === null);
  check("unknown liquidity rejected when a minimum is set", rejectToken(base, MINT, withLiq, now) !== null);
  check("low liquidity rejected when a minimum is set", rejectToken({ ...base, liquidity: 5_000 }, MINT, withLiq, now) !== null);
  check("enough liquidity passes when a minimum is set", rejectToken({ ...base, liquidity: 50_000 }, MINT, withLiq, now) === null);
  check("token younger than minimum age rejected", rejectToken(base, MINT, { ...config.screening, minTokenAgeHours: 6 }, now) !== null);
}

// ─── Coordination + rules ────────────────────────────────────────────────────
console.log("\n[7] withWalletLock — exits jump the queue, never concurrent");
{
  const order = [];
  const job = (label, ms) => async () => { order.push(`start:${label}`); await new Promise(r => setTimeout(r, ms)); order.push(`end:${label}`); };
  const first = withWalletLock(job("deploy", 40), 0);
  const second = withWalletLock(job("close", 1), 10);
  const third = withWalletLock(job("claim", 1), 5);
  await Promise.all([first, second, third]);
  check("serialized execution", order[0] === "start:deploy" && order[1] === "end:deploy");
  check("exit priority runs before other writes", order[2] === "start:close" && order[4] === "start:claim");
}

console.log("\n[8] exit rules");
{
  const mgmt = { stopLossPct: -30, takeProfitPct: 5, trailingTakeProfit: false, trailingTriggerPct: 3, trailingDropPct: 1.5 };
  const pos = { peak_pnl_pct: 0, trailing_active: false };
  check("stop loss sells", evaluateExit(pos, -35, mgmt)?.action === "STOP_LOSS");
  check("stop loss boundary sells", evaluateExit(pos, -30, mgmt)?.action === "STOP_LOSS");
  check("take profit sells at any profit above the threshold", evaluateExit(pos, 5.01, mgmt)?.action === "TAKE_PROFIT");
  check("between stop loss and take profit holds", evaluateExit(pos, 2, mgmt) === null);
  check("unknown PnL never sells", evaluateExit(pos, null, mgmt) === null && evaluateExit(pos, NaN, mgmt) === null);
  check("disabled stop loss never stop-sells", evaluateExit(pos, -95, { ...mgmt, stopLossPct: null }) === null);
  const trail = { ...mgmt, trailingTakeProfit: true };
  check("trailing replaces fixed take profit", evaluateExit(pos, 20, trail) === null);
  check("unarmed trailing holds", evaluateExit({ peak_pnl_pct: 10, trailing_active: false }, 5, trail) === null);
  check("armed trailing sells on drop from peak", evaluateExit({ peak_pnl_pct: 10, trailing_active: true }, 8.4, trail)?.action === "TRAILING_TP");
  check("armed trailing holds above the drop", evaluateExit({ peak_pnl_pct: 10, trailing_active: true }, 9, trail) === null);

  check("pnlPercent basic", Math.abs(pnlPercent(1.1, 1) - 10) < 1e-9);
  check("pnlPercent refuses bad inputs", pnlPercent(null, 1) === null && pnlPercent(1, 0) === null && pnlPercent(-1, 1) === null && pnlPercent(NaN, 1) === null);
  check("valueInSol", Math.abs(valueInSol(1000, 0.001, 100) - 0.01) < 1e-12);
  check("valueInSol refuses zero/missing prices", valueInSol(1000, 0, 100) === null && valueInSol(1000, 0.001, undefined) === null);
  const position = { entry_tokens_raw: "1000000000", decimals: 6, entry_sol: 0.01 };
  const mtm = markToMarket(position, 0.00001, 100); // 1000 tokens × $0.00001 = $0.01 = 0.0001 SOL
  check("markToMarket value and pnl", mtm && Math.abs(mtm.valueSol - 0.0001) < 1e-12 && Math.abs(mtm.pnlPct - (-99)) < 1e-6, JSON.stringify(mtm));
  check("markToMarket null on missing price", markToMarket(position, undefined, 100) === null);
  const big = markToMarket({ entry_tokens_raw: "900000000000000000000", decimals: 9, entry_sol: 1 }, 1, 100);
  check("markToMarket handles balances above 2^53 raw units", big && Number.isFinite(big.valueSol));

  check("default entry threshold is 0.01 SOL including reserve", hasSolBalanceForEntry(0.01, config.management.minSolToOpen, config.management.gasReserve));
  check("SOL sizing uses integer lamports", solToLamports(0.01) === 10_000_000);
  check("default buy floor supports 0.001 SOL", config.management.deployAmountSol === 0.001 && computeBuyAmount(0.01) === 0.001);
  const prev = { ...config.management };
  config.management.deployAmountSol = 0.5; config.management.gasReserve = 0.2; config.management.positionSizePct = 0.35;
  check("buy size uses the floor on small wallets", computeBuyAmount(0.8) === 0.5);
  check("buy size scales with the wallet", computeBuyAmount(4) === 1.33);
  config.management.deployAmountSol = 0.001; config.management.gasReserve = 0.009; config.management.positionSizePct = 0.35;
  check("0.01 SOL balance can size a 0.001 SOL position", computeBuyAmount(0.01) === 0.001);
  check("position sizing retains sub-cent SOL precision", computeBuyAmount(0.02) === 0.00385);
  Object.assign(config.management, prev);
}

console.log("\n[9] SpotState — positions, peak and exit confirmation, corruption refusal");
{
  const file = path.join(os.tmpdir(), `spot-test-${Date.now()}.json`);
  const st = new SpotState(file);
  st.openPosition({ mint: MINT, symbol: "TST", entry_sol: 0.5, entry_tokens_raw: "123456789", decimals: 6 });
  check("position opens and persists", new SpotState(file).get(MINT)?.status === "open");
  let dup = false;
  try { st.openPosition({ mint: MINT, entry_sol: 1, entry_tokens_raw: "1", decimals: 6 }); } catch { dup = true; }
  check("duplicate open position refused", dup);

  check("single noisy tick does not raise the peak", st.confirmPeak(MINT, 12, 2) === false && st.get(MINT).peak_pnl_pct === 0);
  check("second consecutive higher tick raises the peak", st.confirmPeak(MINT, 12, 2) === true && st.get(MINT).peak_pnl_pct === 12);
  check("a lower tick clears the pending peak", (st.confirmPeak(MINT, 20, 2), st.confirmPeak(MINT, 5, 2) === false) && st.get(MINT).pending_peak_pnl_pct === null);
  check("trailing arms once the peak reaches the trigger", st.armTrailing(MINT, 3) === true && st.get(MINT).trailing_active === true);

  check("exit needs consecutive identical signals", st.registerExitSignal(MINT, "TAKE_PROFIT", 2).fire === false && st.registerExitSignal(MINT, "TAKE_PROFIT", 2).fire === true);
  st.registerExitSignal(MINT, "STOP_LOSS", 2);
  check("a changed signal restarts the streak", st.registerExitSignal(MINT, "TAKE_PROFIT", 2).fire === false);
  st.registerExitSignal(MINT, null, 2);
  check("a cleared signal resets the streak", st.get(MINT).pending_exit_count === 0);

  st.markClosed(MINT, { close_reason: "test", exit_sol: 0.6 });
  check("closed position leaves the open list", st.open().length === 0 && st.get(MINT).status === "closed");
  check("closed position can be re-opened later", (st.openPosition({ mint: MINT, entry_sol: 0.5, entry_tokens_raw: "1", decimals: 6 }), st.open().length === 1));

  fs.writeFileSync(file, "{not json");
  let refused = false;
  try { new SpotState(file); } catch { refused = true; }
  check("corrupt state file refused, not reset", refused);
  fs.rmSync(file, { force: true });
}

console.log("\n[10] performance — trade log and re-entry cooldown");
{
  const file = path.join(os.tmpdir(), `trades-test-${Date.now()}.json`);
  check("empty history has no summary", getPerformanceSummary(file) === null);
  recordTrade({ mint: MINT, entry_sol: 0.5, exit_sol: 0.4, closed_at: new Date().toISOString(), close_reason: "stop loss" }, file);
  recordTrade({ mint: POOL_A, entry_sol: 0.5, exit_sol: 0.55, closed_at: new Date().toISOString(), close_reason: "take profit" }, file);
  recordTrade({ mint: POOL_B, entry_sol: 0.5, exit_sol: null, closed_at: new Date().toISOString(), close_reason: "closed outside the bot" }, file);
  const sum = getPerformanceSummary(file);
  check("PnL computed from entry and exit SOL", sum.total_pnl_sol === -0.05 && sum.win_rate_pct === 50, JSON.stringify(sum));
  check("unmeasured proceeds are excluded, not counted as zero", sum.total_trades_closed === 3 && sum.trades_with_measured_proceeds === 2);
  check("history window returns trades", getPerformanceHistory({ hours: 1 }, file).count === 3);
  check("losing mint is on cooldown", isMintOnCooldown(MINT, Date.now(), file) === true);
  check("winning mint is not on cooldown", isMintOnCooldown(POOL_A, Date.now(), file) === false);
  check("cooldown expires", isMintOnCooldown(MINT, Date.now() + 13 * 3600_000, file) === false);
  fs.writeFileSync(file, "garbage");
  let refused = false;
  try { getPerformanceSummary(file); } catch { refused = true; }
  check("corrupt trade log refused, not overwritten", refused);
  fs.rmSync(file, { force: true });
}

console.log("\n[11] prices — only valid positive prices are returned");
{
  const fetcher = async url => ({ A: { usdPrice: 2 }, B: { usdPrice: 0 }, C: {}, D: { usdPrice: "3" }, E: { usdPrice: 5 } });
  const m = await getUsdPrices(["A", "B", "C", "D", "E", "A"], { fetcher });
  check("valid prices kept, zero/missing/non-numeric dropped", m.size === 2 && m.get("A") === 2 && m.get("E") === 5 && !m.has("B") && !m.has("C") && !m.has("D"));
  const urls = [];
  await getUsdPrices(Array.from({ length: 120 }, (_, i) => `M${i}`), { fetcher: async url => (urls.push(url), {}) });
  check("requests are batched in groups of 50", urls.length === 3);
}

console.log("\n[12] finishSignal — works when the caller omits options (regression)");
{
  const file = path.join(os.tmpdir(), `fs-test-${Date.now()}.json`);
  const store = new MonitorStore(file);
  const signal = { mint: MINT };
  let threw = false;
  try { finishSignal(store, signal, "x"); } catch { threw = true; }
  check("no throw and signal marked done with a default cooldown", !threw && signal.done === true && signal.cooldownUntil > Date.now());
  fs.rmSync(file, { force: true });
}

console.log("\n[13] pool-quality rules (Meteora DLMM)");
{
  const SOLM = config.tokens.SOL;
  const pool = { pool_type: "dlmm", token_x: { address: MINT, warnings: [] }, token_y: { address: SOLM, warnings: [] }, is_blacklisted: false,
    tvl: 50_000, active_tvl: 40_000, volume: 2_000, fee_active_tvl_ratio: 0.2, pool_price: 0.0001, dlmm_params: { bin_step: 100 } };
  const s = { ...config.screening };
  check("healthy pool passes (24h volume/TVL 3x)", rejectPool(pool, MINT, s, SOLM, { volume24h: 150_000 }) === null);
  check("24h volume/TVL below 1x rejected", rejectPool(pool, MINT, s, SOLM, { volume24h: 20_000 }) !== null);
  check("unknown 24h volume rejected when the ratio is required", rejectPool(pool, MINT, s, SOLM, {}) !== null);
  check("ratio check can be disabled", rejectPool(pool, MINT, { ...s, minVolumeToTvl24h: null }, SOLM, {}) === null);
  check("wrong quote token rejected", rejectPool({ ...pool, token_y: { address: MINT, warnings: [] } }, MINT, s, SOLM, { volume24h: 150_000 }) !== null);
  check("TVL below minimum rejected", rejectPool({ ...pool, tvl: 5_000 }, MINT, s, SOLM, { volume24h: 150_000 }) !== null);
  check("TVL above optional cap rejected", rejectPool(pool, MINT, { ...s, maxTvl: 40_000 }, SOLM, { volume24h: 150_000 }) !== null);
  check("bin step outside range rejected", rejectPool({ ...pool, dlmm_params: { bin_step: 10 } }, MINT, s, SOLM, { volume24h: 150_000 }) !== null);
  check("missing bin step rejected", rejectPool({ ...pool, dlmm_params: {} }, MINT, s, SOLM, { volume24h: 150_000 }) !== null);
  check("pool token warning rejected", rejectPool({ ...pool, token_x: { address: MINT, warnings: [{ severity: "warning" }] } }, MINT, s, SOLM, { volume24h: 150_000 }) !== null);
  check("blacklisted/unknown pool rejected", rejectPool({ ...pool, is_blacklisted: undefined }, MINT, s, SOLM, { volume24h: 150_000 }) !== null);
  check("volumeToTvl", volumeToTvl(150_000, 50_000) === 3 && volumeToTvl(null, 5) === null && volumeToTvl(5, 0) === null);
  check("volumeSurge = 5m / mean of 5 prior windows", Math.abs(volumeSurge(500, 600) - 25) < 1e-9);
  check("volumeSurge null on inconsistent or empty history", volumeSurge(500, 400) === null && volumeSurge(500, 500) === null && volumeSurge(null, 5) === null);
  const t0 = 1_000_000_000;
  const mk = (...v) => v.map((tvl, i) => ({ t: t0 + i * 30_000, tvl }));
  check("TVL drain detected (>=80% inside the window)", tvlDrained(mk(100, 90, 15), t0 + 60_000, 15, 80) === true);
  check("moderate TVL drop is not a drain", tvlDrained(mk(100, 90, 50), t0 + 60_000, 15, 80) === false);
  check("single sample never drains", tvlDrained(mk(100), t0, 15, 80) === false);
  check("samples older than the window are ignored", tvlDrained(mk(100, 10), t0 + 60 * 60_000, 15, 80) === false);
}

console.log("\n[14] every exit sells 100% (no partial sales)");
{
  const mgmt = { stopLossPct: -30, takeProfitPct: 5, trailingTakeProfit: false, takeProfitTiers: [{ pnlPct: 1, sellPct: 10 }] };
  check("take profit result carries no partial fraction", evaluateExit({}, 6, mgmt)?.action === "TAKE_PROFIT" && !("sellFraction" in evaluateExit({}, 6, mgmt)));
  check("legacy takeProfitTiers setting is ignored", evaluateExit({}, 2, mgmt) === null);
  check("stop loss carries no partial fraction", !("sellFraction" in evaluateExit({}, -40, mgmt)));
  check("config exposes no tiers", config.management.takeProfitTiers === undefined);
  const st = new SpotState(path.join(os.tmpdir(), `nopartial-${Date.now()}.json`));
  check("state has no partial-sale API", st.reduce === undefined);
}

console.log(failed === 0 ? "\nALL TESTS PASSED" : `\n${failed} TEST(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
