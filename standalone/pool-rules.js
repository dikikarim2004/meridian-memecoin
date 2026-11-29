// Pure Meteora DLMM pool-quality rules (no network). Unknown data always rejects.
const number = value => value == null || value === '' ? null : Number.isFinite(Number(value)) ? Number(value) : null;

/**
 * `p` is a Pool Discovery record for the configured timeframe. `extra.volume24h` is the same
 * pool's volume from a 24h query (needed only when minVolumeToTvl24h is set).
 * Returns a rejection reason or null.
 */
export function rejectPool(p, mint, s, quoteMint, extra = {}) {
  if (p.token_x?.address !== mint || p.token_y?.address !== quoteMint || p.pool_type !== 'dlmm') return 'Requires an exact-mint DLMM token/SOL pool';
  if (p.is_blacklisted !== false) return 'Pool blacklist status unsafe or unknown';
  if (!Array.isArray(p.token_x.warnings) || !Array.isArray(p.token_y.warnings)) return 'Pool token warnings unavailable';
  if ([...p.token_x.warnings, ...p.token_y.warnings].some(w => ['critical', 'danger', 'warning'].includes(w.severity))) return 'Pool token warning';
  for (const [label, raw, min, max] of [
    ['TVL', p.tvl, s.minTvl, s.maxTvl],
    ['active TVL', p.active_tvl, s.minTvl, null],
    ['volume', p.volume, s.minVolume, null],
    ['fee/active TVL', p.fee_active_tvl_ratio, s.minFeeActiveTvlRatio, null],
    ['bin step', p.dlmm_params?.bin_step, s.minBinStep, s.maxBinStep],
  ]) {
    const n = number(raw);
    if (n == null || (min != null && n < min) || (max != null && n > max)) return `${label} outside limits or unknown`;
  }
  if (!(number(p.pool_price) > 0)) return 'Pool price unavailable';
  if (s.minVolumeToTvl24h != null) {
    const ratio = volumeToTvl(extra.volume24h, p.tvl);
    if (ratio == null || ratio < s.minVolumeToTvl24h) return `24h volume/TVL ${ratio == null ? 'unknown' : ratio.toFixed(2)} below ${s.minVolumeToTvl24h}`;
  }
  return null;
}

export function volumeToTvl(volume24h, tvl) {
  const v = number(volume24h), t = number(tvl);
  return v == null || t == null || !(t > 0) || v < 0 ? null : v / t;
}

/** 5m volume divided by the mean of the five preceding 5m windows ((30m − 5m) / 5). Null when unusable. */
export function volumeSurge(volume5m, volume30m) {
  const v5 = number(volume5m), v30 = number(volume30m);
  if (v5 == null || v30 == null || v30 < v5) return null;
  const avg = (v30 - v5) / 5;
  return avg > 0 ? v5 / avg : null;
}

/** True when TVL fell by `drainPct` percent from the highest sample inside the window. */
export function tvlDrained(samples, now, windowMin, drainPct) {
  const inWindow = samples.filter(x => now - x.t <= windowMin * 60_000 && Number.isFinite(x.tvl) && x.tvl > 0);
  if (inWindow.length < 2) return false;
  const peak = Math.max(...inWindow.map(x => x.tvl));
  const latest = inWindow[inWindow.length - 1].tvl;
  return latest <= peak * (1 - drainPct / 100);
}
