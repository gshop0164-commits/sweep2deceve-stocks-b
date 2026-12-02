[![Pantulan RSI-Bollinger](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/gshop0164-commits/sweep2deceve-stocks-b/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/gshop0164-commits/sweep2deceve-stocks-b/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# Pantulan RSI-Bollinger (varian B)

Bot mean-reversion untuk [stocks-race-24h-20261202-0400](https://make.fun/bounty/stocks-race-24h-20261202-0400):
trading 4 tokenized stock (NVDAX, QQQX, SPYX, TSLAX) vs USDC di replay 1 menit, modal
paper 1.000 USDC, long only.

## Strategi

Dev window hampir tak bergerak (buy-and-hold cuma +1,96 USDC; QQQX/SPYX tak pernah
bergerak ±1% dalam 4 jam), sementara satu round trip ukuran penuh membayar ~0,42%
biaya — jadi trading aktif ukuran penuh selalu kalah oleh fee. Struktur bot ini:

- **Inti**: beli pertama tiap simbol saat RSI(14) < 30 DAN close di bawah lower
  Bollinger Band (20, 2σ) DAN bar memantul naik — 20% ekuitas per simbol, lalu
  **tahan sampai akhir** (flatten harness) untuk menangkap drift. Fallback: bila
  sampai bar 240 belum ada sinyal, beli inti apa pun.
- **Scalp mikro**: saat sudah memegang inti dan sinyal dip yang sama muncul lagi,
  beli tambahan 2% ekuitas; jual porsi scalp itu saja saat TP +1,2% / SL −1% dari
  cost-nya, atau time-exit (tahan ≥ 180 bar dan untung ≥ 0,2%). Porsi dilacak dari
  fills (`client_id` `c…` untuk inti, `x…` untuk scalp).
- Alokasi maks 22% ekuitas per simbol (inti 20% + scalp 2%), maks 4 posisi,
  `max_slippage_bps` 100 tiap order. Deterministik: tanpa jam, env, atau random.

## Hasil grade lokal (dev window)

- Net PnL **+4,523 USDC** (return +0,45%)
- 21 trades, win rate 75%, max drawdown 1,27%
- Guardrails terpenuhi (≥ 20 trades, drawdown ≤ 25%) — lolos dev gate (PnL > 0)

## Menjalankan

Entrypoint `main.ts` (Node 22, type-stripping). Shim protokol
`vendor/makefun-bars.ts` adalah salinan byte-identik dari SDK kit
(`sdk/makefun-bars.ts`).

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```
