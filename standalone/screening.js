import { PublicKey } from '@solana/web3.js';
import { config } from '../config.js';
import { isBlacklisted } from '../token-blacklist.js';
import { isDevBlocked, getBlockedDevs } from '../dev-blocklist.js';
import { isMintOnCooldown } from '../performance.js';
import { spotState } from '../spot-state.js';
import { fetchJson, readRpc } from './rpc.js';
import { TOKEN_PROGRAMS } from './balances.js';
import { getUsdPrices } from './prices.js';
import { rejectToken } from './token-rules.js';
import { rejectPool, volumeToTvl, volumeSurge } from './pool-rules.js';
import { requestOrder, resolveWalletAddress } from '../tools/wallet.js';

export { rejectToken };

const discovery = 'https://pool-discovery-api.datapi.meteora.ag/pools';
export async function poolDetail(address, timeframe = config.screening.timeframe) {
  const params = new URLSearchParams({ page_size: '1', filter_by: `pool_address=${address}`, timeframe });
  const result = await fetchJson(`${discovery}?${params}`);
  const pool = result.data?.find(p => p.pool_address === address);
  if (!pool) throw new Error('Pool data unavailable');
  return pool;
}

/**
 * Meteora DLMM pool-quality layer: find the mint's token/SOL pools, apply the pool rules,
 * and return the most liquid passing pool with its metrics.
 * Returns { pool, metrics } or { reason }.
 */
export async function screenPools(mint) {
  const listed = await fetchJson(`https://dlmm.datapi.meteora.ag/pools?${new URLSearchParams({ query: mint, page_size: '50', sort_by: 'tvl:desc' })}`);
  if (!Array.isArray(listed.data)) throw new Error('Invalid pool search response');
  const addresses = listed.data.filter(p => p.token_x?.address === mint && p.token_y?.address === config.tokens.SOL).map(p => p.address).slice(0, 10);
  const s = config.screening, rejected = [], candidates = [];
  for (const address of addresses) {
    try {
      const p = await poolDetail(address);
      let volume24h = null;
      if (s.minVolumeToTvl24h != null) volume24h = (await poolDetail(address, '24h')).volume;
      const why = rejectPool(p, mint, s, config.tokens.SOL, { volume24h });
      if (why) { rejected.push(why); continue; }
      let surge = null, volume30m = null;
      if (s.requireVolumeSurge) {
        volume30m = (await poolDetail(address, '30m')).volume;
        surge = volumeSurge(p.volume, volume30m);
      }
      candidates.push({ pool: p, volume24h, volume30m, surge });
    } catch (e) { rejected.push(e.message); }
  }
  candidates.sort((a, b) => b.pool.active_tvl - a.pool.active_tvl || a.pool.pool_address.localeCompare(b.pool.pool_address));
  if (!candidates.length) return { reason: rejected.slice(0, 3).join('; ') || 'No eligible token/SOL DLMM pool' };
  const best = candidates[0];
  const metrics = {
    pool: best.pool.pool_address, tvl: Number(best.pool.tvl), active_tvl: Number(best.pool.active_tvl),
    volume_window: Number(best.pool.volume), volume_24h: best.volume24h == null ? null : Number(best.volume24h),
    volume_to_tvl_24h: volumeToTvl(best.volume24h, best.pool.tvl), volume_surge_ratio: best.surge,
    bin_step: Number(best.pool.dlmm_params.bin_step), fee_active_tvl_ratio: Number(best.pool.fee_active_tvl_ratio),
    volatility: best.pool.volatility == null ? null : Number(best.pool.volatility),
  };
  if (s.requireVolumeSurge && (best.surge == null || best.surge < s.volumeSurgeRatio)) {
    return { reason: `volume surge ${best.surge == null ? 'unknown' : best.surge.toFixed(2)}x below ${s.volumeSurgeRatio}x`, metrics };
  }
  return { pool: best.pool, metrics };
}

/** On-chain mint check. Returns the token's decimals; throws when authorities are enabled or extensions are unsupported. */
export async function checkMintOnChain(mint) {
  const result = await readRpc('monitor', c => c.getParsedAccountInfo(new PublicKey(mint), 'confirmed'));
  const account = result.value;
  const info = account?.data?.parsed?.info;
  if (!account || !TOKEN_PROGRAMS.includes(account.owner.toString()) || !info || info.mintAuthority !== null || info.freezeAuthority !== null) throw new Error('On-chain mint authority check failed');
  const allowed = new Set(['metadataPointer', 'tokenMetadata']);
  if (account.owner.toString() === TOKEN_PROGRAMS[1] && !Array.isArray(info.extensions)) throw new Error('Token-2022 extensions unavailable');
  for (const extension of info.extensions || []) if (!allowed.has(extension.extension)) throw new Error(`Unsupported Token-2022 extension: ${extension.extension}`);
  if (!Number.isInteger(info.decimals)) throw new Error('Token decimals unavailable');
  return info.decimals;
}

/**
 * Ask Jupiter for an unsigned token → SOL order of roughly the intended size.
 * Nothing is signed or sent; this only proves a route exists right now.
 */
export async function probeSellRoute({ mint, decimals, amountSol, tokenUsd, solUsd, taker }) {
  const tokensUi = (amountSol * solUsd) / tokenUsd;
  const raw = Math.floor(tokensUi * 10 ** decimals);
  if (!Number.isSafeInteger(raw) || raw <= 0) return { ok: false, reason: 'Cannot size sell-route probe' };
  try {
    await requestOrder({ input_mint: mint, output_mint: config.tokens.SOL, amount_raw: String(raw), taker });
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: `No sell route: ${e.message.slice(0, 160)}` };
  }
}

/**
 * Focused screening of one triggered mint. Returns
 *   { pass: true, token, prices: { tokenUsd, solUsd }, decimals, fetchedAt }
 *   { pass: false, reason, terminal? }   (terminal = don't retry this signal)
 * `skipRouteProbe` exists only for the read-only CLI when no wallet address is configured.
 */
export async function screenMint(mint, { skipRouteProbe = false } = {}) {
  if (isBlacklisted(mint)) return { pass: false, terminal: true, reason: 'Token is blacklisted' };
  if (isMintOnCooldown(mint)) return { pass: false, terminal: true, reason: 'Token is on re-entry cooldown after a loss' };
  if (spotState().get(mint)?.status === 'open') return { pass: false, terminal: true, reason: 'Already holding this token' };

  const assets = await fetchJson(`https://datapi.jup.ag/v1/assets/search?query=${mint}`);
  const token = (Array.isArray(assets) ? assets : []).find(t => t.id === mint);
  const reason = rejectToken(token, mint, config.screening);
  if (reason) return { pass: false, reason };
  if (token.dev ? isDevBlocked(token.dev) : Object.keys(getBlockedDevs()).length > 0) return { pass: false, terminal: true, reason: 'Deployer blocked or unavailable' };
  const decimals = await checkMintOnChain(mint);

  const prices = await getUsdPrices([mint, config.tokens.SOL]);
  const tokenUsd = prices.get(mint), solUsd = prices.get(config.tokens.SOL);
  if (!tokenUsd || !solUsd) return { pass: false, reason: 'Price unavailable from the price API' };

  let poolInfo = null;
  if (config.screening.requirePool) {
    const r = await screenPools(mint);
    if (!r.pool) return { pass: false, reason: r.reason };
    poolInfo = r;
  }

  let sellRoute = 'not_required';
  if (config.screening.requireSellRoute) {
    if (skipRouteProbe) sellRoute = 'not_checked';
    else {
      let taker;
      try { taker = resolveWalletAddress(); } catch (e) { return { pass: false, reason: `Sell-route probe needs a wallet: ${e.message}` }; }
      const probe = await probeSellRoute({ mint, decimals, amountSol: config.management.deployAmountSol, tokenUsd, solUsd, taker });
      if (!probe.ok) return { pass: false, reason: probe.reason };
      sellRoute = 'ok';
    }
  }
  return { pass: true, token, decimals, pool: poolInfo?.pool ?? null, pool_metrics: poolInfo?.metrics ?? null, sell_route: sellRoute, prices: { tokenUsd, solUsd }, fetchedAt: Date.now() };
}
