// Local closed-trade accounting (trades.json) and re-entry cooldowns.
import fs from "node:fs";
import { repoPath } from "./repo-root.js";
import { config } from "./config.js";

const TRADES_FILE = repoPath("trades.json");

function load(file = TRADES_FILE) {
  if (!fs.existsSync(file)) return { trades: [] };
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(data.trades)) throw new Error("missing trades array");
    return data;
  } catch (e) {
    throw new Error(`${file} is unreadable (${e.message}); refusing to overwrite trade history`);
  }
}
function save(data, file = TRADES_FILE) {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

const round = (n, d = 2) => Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null;

/** Append a closed trade. `exit_sol` may be null when proceeds could not be measured. */
export function recordTrade(trade, file = TRADES_FILE) {
  const data = load(file);
  const pnlSol = Number.isFinite(trade.exit_sol) ? trade.exit_sol - trade.entry_sol : null;
  const pnlPct = pnlSol != null && trade.entry_sol > 0 ? (pnlSol / trade.entry_sol) * 100 : null;
  const entry = {
    ...trade,
    pnl_sol: round(pnlSol, 6),
    pnl_pct: round(pnlPct, 2),
    recorded_at: new Date().toISOString(),
  };
  data.trades.push(entry);
  save(data, file);
  return entry;
}

export function getPerformanceHistory({ hours = 24, limit = 50 } = {}, file = TRADES_FILE) {
  const { trades } = load(file);
  const cutoff = new Date(Date.now() - hours * 3600_000).toISOString();
  const recent = trades.filter(t => t.recorded_at >= cutoff).slice(-limit);
  const measured = recent.filter(t => t.pnl_sol != null);
  return {
    hours,
    count: recent.length,
    total_pnl_sol: round(measured.reduce((s, t) => s + t.pnl_sol, 0), 6),
    win_rate_pct: measured.length ? Math.round(measured.filter(t => t.pnl_sol > 0).length / measured.length * 100) : null,
    trades: recent,
  };
}

export function getPerformanceSummary(file = TRADES_FILE) {
  const { trades } = load(file);
  if (!trades.length) return null;
  const measured = trades.filter(t => t.pnl_sol != null);
  const wins = measured.filter(t => t.pnl_sol > 0).length;
  return {
    total_trades_closed: trades.length,
    trades_with_measured_proceeds: measured.length,
    total_pnl_sol: round(measured.reduce((s, t) => s + t.pnl_sol, 0), 6),
    avg_pnl_pct: measured.length ? round(measured.reduce((s, t) => s + t.pnl_pct, 0) / measured.length, 2) : null,
    win_rate_pct: measured.length ? Math.round(wins / measured.length * 100) : null,
  };
}

/** A mint is on cooldown after a losing close, for `reentryCooldownHours`. */
export function isMintOnCooldown(mint, now = Date.now(), file = TRADES_FILE) {
  const hours = Number(config.management.reentryCooldownHours ?? 0);
  if (!mint || !(hours > 0)) return false;
  const { trades } = load(file);
  return trades.some(t => t.mint === mint && t.pnl_sol != null && t.pnl_sol < 0 && now - Date.parse(t.closed_at ?? t.recorded_at) < hours * 3600_000);
}
