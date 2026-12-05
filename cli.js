#!/usr/bin/env node
import { loadEnv } from './envcrypt.js';
import { parseArgs } from 'node:util';

loadEnv();

const HELP = `Meridian — standalone wallet-triggered memecoin spot trader (Solana)

Commands:
  start                           Start wallet monitoring, auto-buy and auto-sell
  status                          Show persisted monitor state (no network)
  balance                         Read native SOL and token balances
  positions                       Open spot positions with live mark-to-market PnL
  screen --mint ADDRESS [--no-route-probe]
                                  Screen one mint, read-only; never buys
  manage                          Run one reconcile + exit-check pass
  sell --mint ADDRESS [--reason TEXT]
                                  Sell one tracked position back to SOL
  swap --from MINT --to MINT --amount NUMBER
  wallets                         List the monitored wallets
  wallets add --wallet ADDRESS [--name NAME]
  wallets remove --wallet ADDRESS
  blacklist                       List blocked token mints
  blacklist add --mint ADDRESS [--reason TEXT]
  blacklist remove --mint ADDRESS
  performance [--hours NUMBER]     Read local closed-trade history
  config                          Show non-secret screening and trading settings
  help

Flags: --dry-run forces all transaction operations to simulate only.
Configuration: user-config.json (restart the daemon after editing).
New buys are made only by wallet convergence + screening; there is no manual buy command.
`;
const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: Object.fromEntries([
    ...['wallet','name','mint','reason','from','to','amount','hours'].map(k => [k, { type: 'string' }]),
    ...['help','dry-run','no-route-probe'].map(k => [k, { type: 'boolean' }]),
  ]),
});
if (flags['dry-run']) process.env.DRY_RUN = 'true';
const out = value => process.stdout.write(JSON.stringify(value, null, 2) + '\n');
function requireFlag(key) { if (!flags[key]) throw new Error(`--${key} is required`); return flags[key]; }
async function main() {
  const [cmd = 'help', action] = positionals;
  if (flags.help || cmd === 'help') { process.stdout.write(HELP); return; }
  // Load config before tools so shadow mode is applied to every write.
  const { config } = await import('./config.js');
  switch (cmd) {
    case 'start': return (await import('./standalone/runtime.js')).startStandalone();
    case 'status': {
      const fs = await import('node:fs');
      const { repoPath } = await import('./repo-root.js');
      const file = repoPath('wallet-monitor-state.json');
      if (!fs.existsSync(file)) return out({ started: false, shadow: config.standalone.shadow });
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return out({ shadow: config.standalone.shadow, wallets: data.wallets, pending_transactions: Object.keys(data.pending).length, signals: data.signals, attempts: data.attempts });
    }
    case 'balance': return out(await (await import('./tools/wallet.js')).getWalletBalances({ force: true }));
    case 'positions': {
      const { spotState } = await import('./spot-state.js');
      const { getUsdPrices, markToMarket } = await import('./standalone/prices.js');
      const open = spotState().open();
      if (!open.length) return out({ total_positions: 0, positions: [] });
      const prices = await getUsdPrices([config.tokens.SOL, ...open.map(p => p.mint)]);
      const solUsd = prices.get(config.tokens.SOL);
      return out({
        total_positions: open.length,
        positions: open.map(p => {
          const mtm = solUsd && prices.has(p.mint) ? markToMarket(p, prices.get(p.mint), solUsd) : null;
          return { mint: p.mint, symbol: p.symbol, entry_sol: p.entry_sol, opened_at: p.opened_at, peak_pnl_pct: p.peak_pnl_pct, value_sol: mtm?.valueSol ?? null, pnl_pct: mtm?.pnlPct ?? null };
        }),
      });
    }
    case 'screen': return out(await (await import('./standalone/screening.js')).screenMint(requireFlag('mint'), { skipRouteProbe: !!flags['no-route-probe'] }));
    case 'manage': return out(await (await import('./standalone/runtime.js')).manageOnce());
    case 'sell': case 'swap': {
      const { executeTool } = await import('./tools/executor.js');
      if (cmd === 'sell') return out(await executeTool('sell_token', { mint: requireFlag('mint'), reason: flags.reason || 'manual sell' }));
      const amount = Number(requireFlag('amount'));
      if (!Number.isFinite(amount) || amount <= 0) throw new Error('--amount must be positive');
      return out(await executeTool('swap_token', { input_mint: requireFlag('from'), output_mint: requireFlag('to'), amount }));
    }
    case 'wallets': {
      const wallets = await import('./smart-wallets.js');
      if (!action) return out(wallets.listSmartWallets());
      if (action === 'add') return out(wallets.addSmartWallet({ address: requireFlag('wallet'), name: flags.name || flags.wallet.slice(0, 8), type: 'lp' }));
      if (action === 'remove') return out(wallets.removeSmartWallet({ address: requireFlag('wallet') }));
      throw new Error('Use wallets, wallets add, or wallets remove');
    }
    case 'blacklist': {
      const blocked = await import('./token-blacklist.js');
      if (!action) return out(blocked.listBlacklist());
      if (action === 'add') return out(blocked.addToBlacklist({ mint: requireFlag('mint'), reason: flags.reason || 'manual block' }));
      if (action === 'remove') return out(blocked.removeFromBlacklist({ mint: requireFlag('mint') }));
      throw new Error('Use blacklist, blacklist add, or blacklist remove');
    }
    case 'performance': {
      const { getPerformanceHistory, getPerformanceSummary } = await import('./performance.js');
      const hours = Number(flags.hours || 24);
      if (!Number.isFinite(hours) || hours <= 0) throw new Error('--hours must be positive');
      return out({ summary: getPerformanceSummary(), recent: getPerformanceHistory({ hours }) });
    }
    case 'config': return out({ shadowMode: config.standalone.shadow, trigger: config.standalone, risk: config.risk, screening: config.screening, management: config.management, schedule: config.schedule, pnl: config.pnl });
    default: throw new Error(`Unknown command "${cmd}". Run meridian help.`);
  }
}
main().catch(error => { process.stderr.write(JSON.stringify({ error: error.message }) + '\n'); process.exitCode = 1; });
