// Pure token-level screening rules (no network, no Solana imports).
// Every threshold treats missing/unknown data as a failure.

const number = value => value == null || value === '' ? null : Number.isFinite(Number(value)) ? Number(value) : null;

/**
 * Returns a rejection reason, or null when the token passes.
 * `token` is the Jupiter asset-search record for `mint`.
 */
export function rejectToken(token, mint, s, now = Date.now()) {
  if (token?.id !== mint) return 'Token mint mismatch';
  const updated = Date.parse(token.updatedAt);
  if (!Number.isFinite(updated) || now - updated > 90_000 || updated > now + 5000) return 'Token data is stale or has no timestamp';
  const audit = token.audit;
  if (audit?.mintAuthorityDisabled !== true || audit?.freezeAuthorityDisabled !== true) return 'Mint/freeze authority is enabled or unknown';
  for (const [key, limit] of [['topHoldersPercentage', s.maxTop10Pct], ['botHoldersPercentage', s.maxBotHoldersPct]]) {
    const n = number(audit[key]);
    if (n == null || n < 0 || n > limit) return `${key} failed (${n ?? 'unknown'})`;
  }
  if (number(token.fees) == null || token.fees < s.minTokenFeesSol) return 'Token fees below threshold or unknown';
  if (s.allowedLaunchpads.length && !s.allowedLaunchpads.includes(token.launchpad)) return 'Launchpad is not allowed';
  if (s.blockedLaunchpads.includes(token.launchpad)) return 'Launchpad is blocked';
  if (number(token.holderCount) == null || token.holderCount < s.minHolders) return 'Insufficient holders';
  if (number(token.mcap) == null || token.mcap < s.minMcap || token.mcap > s.maxMcap) return 'Market cap outside limits';
  if (number(token.organicScore) == null || token.organicScore < s.minOrganic) return 'Organic activity below threshold';
  if (!(number(token.usdPrice) > 0)) return 'Token price unavailable';
  if (s.minLiquidityUsd != null) {
    const liquidity = number(token.liquidity);
    if (liquidity == null || liquidity < s.minLiquidityUsd) return 'Liquidity below threshold or unknown';
  }
  const age = (now - Date.parse(token.createdAt)) / 3600_000;
  if ((s.minTokenAgeHours != null || s.maxTokenAgeHours != null) && (!Number.isFinite(age) || age < 0)) return 'Token age unknown';
  if (s.minTokenAgeHours != null && age < s.minTokenAgeHours) return 'Token too young';
  if (s.maxTokenAgeHours != null && age > s.maxTokenAgeHours) return 'Token too old';
  return null;
}
