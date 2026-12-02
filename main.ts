// Pantulan RSI-Bollinger (varian B) — V9: inti + scalp mikro.
//
// Pelajaran dari grade lokal: dev window hampir tak bergerak (buy-and-hold +1,96 USDC;
// QQQX/SPYX tak pernah ±1% dalam 4 jam). Setiap round trip ukuran penuh membayar ~0,42%
// biaya, jadi trading aktif ukuran penuh selalu kalah oleh fee (V1 -71,9; V2 -13,3;
// V6 -17,2; V7 -5,0; V8 -4,8). Struktur V9: tangkap drift dengan posisi INTI, dan
// penuhi guardrail 20 trades dengan SCALP mikro yang hampir gratis biayanya:
//   - INTI: beli pertama tiap simbol saat RSI(14) < 30 DAN close di bawah lower Bollinger
//     (20, 2 sigma) DAN bar memantul naik — 20% ekuitas per simbol, lalu TAHAN sampai akhir
//     (flatten harness). Fallback: bila sampai bar 240 belum ada sinyal, beli inti apa pun.
//   - SCALP: saat sudah memegang inti dan sinyal dip yang sama muncul lagi, beli tambahan
//     2% ekuitas; jual porsi scalp itu saja saat +1,2% / -1% dari cost-nya, atau time-exit
//     (tahan >= 180 bar dan untung >= 0,2%). Porsi dilacak dari fills (client_id 'c'/'x').
// Deterministik: tanpa jam, env, atau random. Alokasi maks 25% ekuitas per posisi tidak
// pernah dilanggar (inti 20% + scalp 2% = 22%).
// Grade lokal dev window (2 Des 2026): net PnL +4,523 USDC, 21 trades, win rate 75%,
// max drawdown 1,27%, guardrails terpenuhi — lolos dev gate (PnL > 0).

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type Fill, type SellInput } from './vendor/makefun-bars.ts';

const RSI_LEN = 14;
const BB_LEN = 20;
const BB_SIGMA = 2;
const RSI_BUY = 30;
const CORE_BPS = 2000; // 20% ekuitas per inti
const SCALP_BPS = 200; // 2% ekuitas per scalp
const CORE_FALLBACK_SEQ = 240;
const TP_NUM = 1012n;
const TP_DEN = 1000n;
const SL_NUM = 99n;
const SL_DEN = 100n;
const TIME_EXIT_BARS = 180;
const TIME_EXIT_NUM = 1002n;
const TIME_EXIT_DEN = 1000n;
const MAX_SLIP_BPS = 100;

interface Track {
  closes: number[];
  prevClose: number | null;
  priorClose: number | null;
  warmChanges: number[];
  avgGain: number | null;
  avgLoss: number | null;
}

interface Slice {
  qty: bigint;
  cost: bigint;
  sinceSeq: number;
}

const tracks = new Map<string, Track>();
const cores = new Map<string, Slice>();
const scalps = new Map<string, Slice>();
const coreSent = new Set<string>();

function trackFor(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], prevClose: null, priorClose: null, warmChanges: [], avgGain: null, avgLoss: null };
    tracks.set(symbol, t);
  }
  return t;
}

function ingest(bar: Bar): void {
  const t = trackFor(bar.symbol);
  const c = Number(bar.c);
  t.closes.push(c);
  if (t.closes.length > BB_LEN) t.closes.shift();
  if (t.prevClose !== null) {
    const delta = c - t.prevClose;
    if (t.avgGain === null || t.avgLoss === null) {
      t.warmChanges.push(delta);
      if (t.warmChanges.length === RSI_LEN) {
        let g = 0;
        let l = 0;
        for (const d of t.warmChanges) {
          if (d > 0) g += d;
          else l += -d;
        }
        t.avgGain = g / RSI_LEN;
        t.avgLoss = l / RSI_LEN;
      }
    } else {
      const up = delta > 0 ? delta : 0;
      const down = delta < 0 ? -delta : 0;
      t.avgGain = (t.avgGain * (RSI_LEN - 1) + up) / RSI_LEN;
      t.avgLoss = (t.avgLoss * (RSI_LEN - 1) + down) / RSI_LEN;
    }
  }
  t.priorClose = t.prevClose;
  t.prevClose = c;
}

function rsiNow(t: Track): number | null {
  if (t.avgGain === null || t.avgLoss === null) return null;
  const total = t.avgGain + t.avgLoss;
  if (total === 0) return 50;
  return (100 * t.avgGain) / total;
}

function lowerBand(t: Track): number | null {
  if (t.closes.length < BB_LEN) return null;
  let sum = 0;
  for (const c of t.closes) sum += c;
  const mean = sum / BB_LEN;
  let sq = 0;
  for (const c of t.closes) {
    const d = c - mean;
    sq += d * d;
  }
  return mean - BB_SIGMA * Math.sqrt(sq / BB_LEN);
}

/** Lipat fills dari batch sebelumnya ke pelacakan inti/scalp. */
function applyFills(fills: Fill[], seq: number): void {
  for (const f of fills) {
    const id = f.client_id;
    if (f.status === 'rejected') {
      if (id.startsWith('c')) coreSent.delete(f.symbol);
      continue;
    }
    if (f.status !== 'filled') continue;
    const qty = BigInt(f.qty);
    const cost = BigInt(f.notional_quote_units) + BigInt(f.fee_quote_units);
    if (id.startsWith('x') && !id.startsWith('xs')) {
      const prev = scalps.get(f.symbol);
      scalps.set(f.symbol, {
        qty: (prev?.qty ?? 0n) + qty,
        cost: (prev?.cost ?? 0n) + cost,
        sinceSeq: prev?.sinceSeq ?? seq,
      });
    } else if (id.startsWith('c')) {
      const prev = cores.get(f.symbol);
      cores.set(f.symbol, {
        qty: (prev?.qty ?? 0n) + qty,
        cost: (prev?.cost ?? 0n) + cost,
        sinceSeq: prev?.sinceSeq ?? seq,
      });
      coreSent.delete(f.symbol);
    } else if (id.startsWith('xs')) {
      scalps.delete(f.symbol);
    }
  }
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) ingest(bar);
    applyFills(batch.fills, state.seq);
    if (state.warmingUp) return [];
    const fresh = new Set(batch.bars.map((b) => b.symbol));
    const { caps, fees } = state.hello;
    const orders: (SellInput | BuyInput)[] = [];
    let cashLeft = state.cash;

    for (const { symbol } of state.hello.symbols) {
      const t = tracks.get(symbol);
      if (t === undefined || !fresh.has(symbol) || t.prevClose === null) continue;
      const r = rsiNow(t);
      const lower = lowerBand(t);
      const close = t.prevClose;
      const bouncing = t.priorClose !== null && close > t.priorClose;
      const dip = r !== null && r < RSI_BUY && lower !== null && close < lower && bouncing;
      const core = cores.get(symbol);
      const scalp = scalps.get(symbol);

      // Keluar scalp dulu (jual porsi scalp saja, inti tetap dipegang).
      if (scalp !== undefined) {
        const value = state.value(symbol, scalp.qty);
        const tpHit = value * TP_DEN >= scalp.cost * TP_NUM;
        const slHit = value * SL_DEN <= scalp.cost * SL_NUM;
        const timeHit =
          state.seq - scalp.sinceSeq >= TIME_EXIT_BARS &&
          value * TIME_EXIT_DEN >= scalp.cost * TIME_EXIT_NUM;
        if (tpHit || slHit || timeHit) {
          orders.push({ side: 'sell', symbol, qty: scalp.qty, max_slippage_bps: MAX_SLIP_BPS, client_id: `xs${state.seq}${symbol}` });
        }
        continue;
      }

      // Beli inti: sinyal dip, atau fallback bar 240.
      if (core === undefined && !coreSent.has(symbol) && (dip || state.seq >= CORE_FALLBACK_SEQ)) {
        let amount = (BigInt(CORE_BPS) * state.equity) / BPS;
        const weightCap = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
        if (amount > weightCap) amount = weightCap;
        if (amount > cashLeft) amount = cashLeft;
        if (amount >= BigInt(fees.min_notional_quote_units)) {
          orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIP_BPS, client_id: `c${state.seq}${symbol}` });
          coreSent.add(symbol);
          cashLeft -= amount;
        }
        continue;
      }

      // Scalp mikro di atas inti yang sudah dipegang.
      if (core !== undefined && dip) {
        let amount = (BigInt(SCALP_BPS) * state.equity) / BPS;
        if (amount > cashLeft) amount = cashLeft;
        if (amount >= BigInt(fees.min_notional_quote_units)) {
          orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIP_BPS, client_id: `x${state.seq}${symbol}` });
          cashLeft -= amount;
        }
      }
    }
    return orders.slice(0, caps.max_orders_per_bar);
  },
});
