// Persistent spot-position registry (spot-positions.json).
// One record per mint. A corrupt file is refused, never silently reset:
// losing track of an open position would leave tokens unmanaged.

import fs from "node:fs";
import { repoPath } from "./repo-root.js";

export class SpotState {
  constructor(file = repoPath("spot-positions.json")) {
    this.file = file;
    this.data = { positions: {}, lastUpdated: null };
    if (fs.existsSync(file)) {
      let parsed;
      try { parsed = JSON.parse(fs.readFileSync(file, "utf8")); }
      catch (e) { throw new Error(`${file} is unreadable (${e.message}); refusing to discard position history`); }
      if (!parsed || typeof parsed.positions !== "object" || Array.isArray(parsed.positions)) {
        throw new Error(`${file} has an unexpected shape; refusing to discard position history`);
      }
      this.data = parsed;
    }
  }

  save() {
    this.data.lastUpdated = new Date().toISOString();
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
  }

  get(mint) { return this.data.positions[mint] ?? null; }
  all() { return Object.values(this.data.positions); }
  open() { return this.all().filter(p => p.status === "open"); }

  /** Record a verified buy. `entry_sol` is the SOL spent; `entry_tokens_raw` the on-chain balance increase. */
  openPosition({ mint, symbol = null, pool = null, entry_sol, entry_tokens_raw, decimals, entry_price_usd = null, entry_sol_usd = null, txs = [], signal_wallets = [] }) {
    if (this.get(mint)?.status === "open") throw new Error(`Position for ${mint} is already open`);
    this.data.positions[mint] = {
      mint, symbol, pool, status: "open",
      entry_sol, entry_tokens_raw: String(entry_tokens_raw), decimals,
      entry_price_usd, entry_sol_usd,
      opened_at: new Date().toISOString(), txs, signal_wallets,
      peak_pnl_pct: 0, pending_peak_pnl_pct: null, pending_peak_confirm_count: 0,
      pending_exit_action: null, pending_exit_count: 0,
      trailing_active: false,
      closed_at: null, close_reason: null,
    };
    this.save();
    return this.data.positions[mint];
  }

  markClosed(mint, fields = {}) {
    const p = this.get(mint);
    if (!p || p.status !== "open") return null;
    Object.assign(p, fields, { status: "closed", closed_at: new Date().toISOString() });
    this.save();
    return p;
  }

  /**
   * Raise the confirmed peak only after `confirmTicks` consecutive polls above the
   * current peak, so one noisy price tick cannot arm a false trailing drop.
   * Returns true when the peak was raised.
   */
  confirmPeak(mint, candidatePnlPct, confirmTicks = 2) {
    const p = this.get(mint);
    if (!p || p.status !== "open" || candidatePnlPct == null || !Number.isFinite(candidatePnlPct)) return false;
    const currentPeak = p.peak_pnl_pct ?? 0;
    if (candidatePnlPct <= currentPeak) {
      if (p.pending_peak_pnl_pct != null) { p.pending_peak_pnl_pct = null; p.pending_peak_confirm_count = 0; this.save(); }
      return false;
    }
    if (p.pending_peak_pnl_pct != null && candidatePnlPct >= p.pending_peak_pnl_pct) {
      p.pending_peak_confirm_count = (p.pending_peak_confirm_count ?? 1) + 1;
      p.pending_peak_pnl_pct = candidatePnlPct;
    } else {
      p.pending_peak_pnl_pct = candidatePnlPct;
      p.pending_peak_confirm_count = 1;
    }
    if (p.pending_peak_confirm_count >= confirmTicks) {
      p.peak_pnl_pct = Math.max(currentPeak, p.pending_peak_pnl_pct);
      p.pending_peak_pnl_pct = null;
      p.pending_peak_confirm_count = 0;
      this.save();
      return true;
    }
    this.save();
    return false;
  }

  /** Arm trailing take-profit once the confirmed peak reached the trigger. */
  armTrailing(mint, triggerPct) {
    const p = this.get(mint);
    if (!p || p.status !== "open" || p.trailing_active) return false;
    if ((p.peak_pnl_pct ?? 0) >= triggerPct) { p.trailing_active = true; this.save(); return true; }
    return false;
  }

  /**
   * Consecutive-tick confirmation for an exit signal: it fires only after
   * `confirmTicks` consecutive polls report the SAME action. A cleared or
   * changed signal resets the streak. Returns { fire, action, count }.
   */
  registerExitSignal(mint, action, confirmTicks = 2) {
    const p = this.get(mint);
    if (!p || p.status !== "open") return { fire: false, action: null, count: 0 };
    if (!action) {
      if (p.pending_exit_action != null) { p.pending_exit_action = null; p.pending_exit_count = 0; this.save(); }
      return { fire: false, action: null, count: 0 };
    }
    if (p.pending_exit_action === action) p.pending_exit_count = (p.pending_exit_count ?? 1) + 1;
    else { p.pending_exit_action = action; p.pending_exit_count = 1; }
    const count = p.pending_exit_count;
    const fire = count >= confirmTicks;
    if (fire) { p.pending_exit_action = null; p.pending_exit_count = 0; }
    this.save();
    return { fire, action, count };
  }
}

let singleton = null;
export function spotState() {
  if (!singleton) singleton = new SpotState();
  return singleton;
}
