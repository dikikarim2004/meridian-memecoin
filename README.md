# Meridian Memecoin Trader

Bot Solana standalone yang **membeli** memecoin (swap SOL → token) saat token lolos screening, dan **menjual** (swap token → SOL) saat posisi mencapai aturan exit. Bot ini **bukan LP** — tidak ada deposit likuiditas Meteora.

Diubah dari Meridian (wallet-triggered Meteora DLMM bot). **Murni bot berbasis aturan — tanpa LLM.** Semua penjualan selalu **100% posisi** (tidak ada penjualan parsial).

## Alur

1. Pantau wallet yang Anda daftarkan (WebSocket + backfill). Deteksi: ≥ N wallet berbeda menambah likuiditas sisi-SOL ke **mint yang sama** dalam jendela waktu (default 2 wallet / 120 detik). *Bagian deteksi ini tidak diubah dari kode asli.*
2. Screening token (Jupiter asset search + cek on-chain) **dan kualitas pool Meteora DLMM** (pool token/SOL harus ada dan lolos TVL, volume, volume/TVL 24h, bin step, fee/TVL aktif, warning): mint/freeze authority nonaktif, holder, mcap, organic score, fees, bot/top-10 holder, launchpad, umur token, blacklist, dev blocklist, cooldown, dan **probe rute jual** (Jupiter bisa memberi order token → SOL).
3. Cek ulang sebelum beli: wallet pemicu masih memegang posisi, harga tidak bergerak > `maxEntryPriceMovePct` sejak screening, saldo SOL cukup.
4. Beli via Jupiter Swap V2. Posisi dicatat dari **perubahan saldo on-chain** (SOL yang dibayar, token yang diterima).
5. Poller harga (default 5 dtk) menghitung PnL mark-to-market. Exit harus terkonfirmasi `pnlConfirmTicks` tick berturut-turut, lalu **seluruh saldo token dijual ke SOL** (retry bila gagal).

## Penyesuaian dari PDF "Kualitas Likuiditas Meteora DLMM"

| Saran PDF | Status |
|---|---|
| Filter TVL, holder, umur token | Dipakai (`minTvl`, `minHolders`, `minTokenAgeHours`) |
| Volume/TVL 24 jam (>1x sehat, >3x ideal) | Dipakai: `minVolumeToTvl24h` (default 1) dari query pool 24h |
| Bin step 50–200 untuk memecoin | Dipakai, default 80–125 (nilai asli Meridian) |
| Pool token/SOL harus ada (anti ghost-liquidity) | Dipakai: `requirePool` |
| Lonjakan volume (5m vs rata-rata) | Dipakai opsional: `requireVolumeSurge` (default mati) |
| Take profit bertingkat/parsial | **Dihapus** sesuai permintaan: semua exit menjual 100% |
| Exit darurat TVL turun 80% dalam 15 menit | Dipakai: `tvlDrainExitPct` / `tvlDrainWindowMin`, polling tiap 30 dtk |
| Stop loss drawdown dari entry | Dipakai: `stopLossPct` |
| Cek authority mint/freeze | Sudah ada (dan authority yang sudah dicabut tidak bisa diaktifkan lagi) |
| Dry-run / human-in-the-loop | Shadow mode sudah ada |
| Stream gRPC (Bitquery/NoLimitNodes) | **Tidak dipasang** — sesuai permintaan, deteksi tetap lewat Helius RPC/WebSocket yang sekarang |
| Swap lewat SDK Meteora + `swapQuote` + slippage cap | **Tidak dipasang** — eksekusi tetap Jupiter Swap V2 (rute lintas pool, terverifikasi di kode); parameter slippage Jupiter belum terverifikasi |
| Priority fee kompetitif / MEV | Tidak diatur eksplisit; belum ada kode terverifikasi untuk itu |
| Fee mode "Quote + Compounding", dynamic fee `feeBps` | Tidak dipasang — field di API belum terverifikasi |
| ATH take-profit, deteksi `active_id`, panic detector, volume-crash exit | Tidak dipasang |
| "Harga bagus" = momentum + harga masuk wajar | Sebagian: guard harga tidak lari + filter lonjakan volume opsional |

Catatan: angka di PDF (58 detik, ambang 3x, 80%/15 menit, dst.) berasal dari sumber yang dikutip PDF, bukan hasil verifikasi saya. Gunakan sebagai titik awal, lalu backtest/tuning sendiri — PDF sendiri menyatakan "harga bagus" perlu tuning empiris.

## Aturan exit (default, ubah di user-config.json)

| Setting | Default | Arti |
|---|---|---|
| `takeProfitPct` | 5 | jual **100%** saat PnL ≥ 5% (turunkan untuk "berapapun profit") |
| `stopLossPct` | -30 | jual saat PnL ≤ -30% (`null` = nonaktif) |
| `trailingTakeProfit` | false | bila true, menggantikan take profit tetap |
| `tvlDrainExitPct` / `tvlDrainWindowMin` | 80 / 15 | jual semua bila TVL pool turun sebesar itu dalam jendela waktu (2 poll berturut-turut) |
| `reentryCooldownHours` | 12 | token yang ditutup rugi tidak dibeli lagi selama ini |

Default di atas adalah pilihan konversi ini, bukan data dari kode asli — sesuaikan.

## Ukuran posisi dan saldo SOL

Default sizing mengizinkan pembukaan posisi mulai dari **0,001 SOL** dengan saldo
minimum **0,01 SOL**: `deployAmountSol: 0.001`, `minSolToOpen: 0.001`, dan
`gasReserve: 0.009`. Ini adalah batas konfigurasi, bukan jaminan bahwa biaya jaringan,
priority fee, atau quote swap pada saat transaksi akan muat dalam reserve. Nilai
`positionSizePct` dapat menghasilkan ukuran posisi lebih besar dari floor; ukuran akhir
tetap dibatasi oleh `maxDeployAmount`.
`minSmartWalletDepositSol` adalah filter deposit wallet pemicu dan terpisah dari saldo
wallet bot.

## Batasan penting (jujur)

- **Tidak ada filter yang bisa menjamin harga akan naik.** "Harga murah" tidak bisa ditentukan dari data yang terverifikasi di kode; bot hanya membeli token yang lolos filter keamanan/kualitas dan harganya tidak lari sejak screening.
- PnL = nilai pasar (harga API × jumlah) vs SOL yang dibayar. **Tidak termasuk slippage/fee saat jual**; hasil nyata dicatat setelah penjualan (`node cli.js performance`). Take profit kecil bisa berakhir rugi bersih pada token tipis.
- Deteksi masih memakai konvergensi wallet LP (sumber data terverifikasi di kode). Sumber discovery lain butuh endpoint yang diverifikasi dulu.
- `minLiquidityUsd` default nonaktif karena field likuiditas di API Jupiter belum terverifikasi; cek dengan `node cli.js screen --mint ...` lalu aktifkan.
- Jika swap dilaporkan sukses tetapi saldo tidak berubah, mint ditandai `needs_reconcile` dan **tidak dicoba ulang otomatis** — cek on-chain manual.
- Nama field Meteora Pool Discovery dan Jupiter yang dipakai berasal dari kode asli Meridian; belum dicek ulang terhadap API hidup. Metrik volume per-timeframe (5m/30m/24h) diasumsikan mengikuti parameter `timeframe` seperti di kode asli.
- Belum diuji terhadap API/RPC asli (hanya simulasi dengan chain dan endpoint palsu).

## Perubahan keamanan dari kode asli

- Dihapus: API key Jupiter milik orang lain yang tertanam di kode. Isi `JUPITER_API_KEY` sendiri.
- Dihapus: referral fee 0,5% (50 bps) default ke akun yang tertanam. Sekarang nonaktif; aktifkan via env hanya dengan akun Anda.
- Diperbaiki: `finishSignal` dipanggil tanpa argumen `options` sehingga melempar error (terbukti saat dijalankan).
- Baru: bila `walletAddress` ≠ wallet dari private key, bot menolak jalan.
- Telegram cukup `TELEGRAM_BOT_TOKEN` + `TELEGRAM_ALLOWED_USER_IDS`; `TELEGRAM_CHAT_ID` opsional (bila kosong dipakai ID user pertama di allowlist). Kirim `/start` ke bot sekali agar bot boleh mengirim pesan.
- Kunci penandatangan harus diberikan melalui environment server, tidak melalui Telegram. Admin Telegram hanya dapat melihat status konfigurasi dan mengatur alamat read-only; fitur impor/ekspor private key lewat chat tidak tersedia.
- Enkripsi `.env` memakai AES-256-GCM dengan salt dan nonce acak. Kunci enkripsi harus disimpan terpisah dari file `.env` (misalnya sebagai secret environment pada server); menyimpan `.envrypt` di samping `.env` tidak melindungi keduanya bila host atau folder itu terekspos.
- Kunci Envrypt minimal 16 karakter.
- Nilai terenkripsi versi lama memakai XOR berulang dan tidak lagi diterima saat startup. Dekripsi nilai lama secara eksplisit, lalu enkripsi ulang sebelum menjalankan versi ini.

## Setup

Use Node.js 22 or newer and install the exact dependency tree from the committed lockfile:

```sh
npm ci
npm run setup
node cli.js wallets add --wallet ADDRESS --name NAMA   # minimal 2
cp .env.example .env   # isi JUPITER_API_KEY, WALLET_PRIVATE_KEY
npm test
npm start              # shadow mode default: tidak mengirim transaksi
```

Mulai dari shadow mode. Untuk live: `shadowMode: false` dan hapus `DRY_RUN=true`, lalu restart. Mulai dengan nominal kecil.
Sebelum mengaktifkan live di production, jalankan `npm ci`, `npm test`, dan
`npm audit --omit=dev`; tinjau semua advisory yang masih tersisa dan uji endpoint
RPC/Jupiter/Meteora yang akan digunakan. Tes lokal tidak mengirim transaksi live.

## CLI

`status`, `balance`, `positions`, `screen --mint`, `manage`, `sell --mint`, `swap`, `wallets`, `blacklist`, `performance`, `config`. Tidak ada perintah beli manual.

File state lokal: `spot-positions.json`, `trades.json`, `wallet-monitor-state.json` (jangan dihapus saat ada posisi/attempt `submitting`).
