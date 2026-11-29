# Engineering guide — Meridian Memecoin Trader

Spot trader (SOL ↔ memecoin), not an LP bot. Entries come only from wallet convergence + screening.

- `standalone/runtime.js`: signal pursuit, buy, fast exit poller (`checkExits`), reconcile.
- `standalone/screening.js` + `token-rules.js` (pure rules) + `prices.js` (fresh Jupiter prices, mark-to-market).
- `tools/spot.js`: `buyToken` / `sellPosition` (cost basis and proceeds from balance deltas). `tools/wallet.js`: Jupiter Swap V2.
- `tools/executor.js`: safety checks + wallet-lock priority (sell > swap > buy).
- `standalone/pool-rules.js` (pure DLMM pool rules, volume surge, TVL drain).
- `runtime.js` also runs `watchPools` (TVL-drain exit).
- `exit-rules.js` (pure), `spot-state.js` (positions), `performance.js` (trades, cooldown).
- `standalone/{monitor,events,store}.js`: unchanged wallet detection (needs @meteora-ag/dlmm only to decode events).

Invariants: pure rules, no LLM; every sell is 100% of the position; missing data never passes or counts as zero; never retry a buy after `needs_reconcile`; corrupt state files are refused, not reset; shadow mode forces DRY_RUN; keep entry screening independent of exit polling. Run `npm test`; never send live transactions to validate a change.
