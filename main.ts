// Multi-asset trend bot for the xStocks one-minute replay (24-hour race edition).
//
// Four symbols share one cash account. A round trip pays pool fees plus
// slippage and impact, so each symbol is traded only on a dip inside an
// established uptrend: price above its slow EMA, fast EMA above slow, and
// the close stretched below the fast EMA, which tends to snap back. Size
// is capped against visible pool depth. Exits use a hard stop, a
// volatility-scaled trailing stop that tightens after a banked gain, a
// trend-break exit, and a holding cap. Cooldowns and an equity breaker
// keep a bad stretch from bleeding fees. Pure function of the batches.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const WINDOW_BARS = 1440;
const LAST_BUY_SEQ = WINDOW_BARS - 45;

const FAST_LEN = 21;
const SLOW_LEN = 90;
const MOM_LEN = 30;
const VOL_LEN = 60;
const WARMUP = 120;

const DIP_BPS = -25;
const CRASH_FLOOR_BPS = -120;

const IMPACT_BPS = 6;
const MAX_LEGS = 2;
const LEG_MIN = 50_000_000n;
const LEG_MAX = 250_000_000n;

const STOP_BPS = 70;
const TRAIL_FLOOR_BPS = 55;
const TRAIL_CEIL_BPS = 120;
const LOCK_GAIN_BPS = 180;
const LOCK_TRAIL_BPS = 40;
const HOLD_CAP = 240;
const COOLDOWN = 10;

const BUY_SLIP_BPS = 60;
const SELL_SLIP_BPS = 150;
const BREAKER_BPS = 400;

interface Book {
  closes: number[];
  legs: number;
  openedAt: number;
  high: number;
  restUntil: number;
}

const books = new Map<string, Book>();
let startEquity = 0;

function bookFor(symbol: string): Book {
  let b = books.get(symbol);
  if (!b) {
    b = { closes: [], legs: 0, openedAt: -1, high: 0, restUntil: -1 };
    books.set(symbol, b);
  }
  return b;
}

function emaOf(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let acc = values[0] as number;
  for (let i = 1; i < values.length; i++) {
    acc += k * ((values[i] as number) - acc);
  }
  return acc;
}

function volBps(values: number[], window: number): number {
  const rets: number[] = [];
  const start = Math.max(1, values.length - window);
  for (let i = start; i < values.length; i++) {
    const prev = values[i - 1] as number;
    if (prev > 0) rets.push(((values[i] as number) / prev - 1) * 10_000);
  }
  if (rets.length < 10) return 0;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

function between(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

function decide(state: BarsState, batch: Batch): OrderInput[] {
  if (state.warmingUp) return [];
  if (startEquity === 0) startEquity = Number(state.hello.capital.quote_units);
  const orders: OrderInput[] = [];

  for (const symbol of SYMBOLS) {
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (!bar) continue;
    const sym = state.symbols.get(symbol);
    if (!sym) continue;
    const close = Number(BigInt(bar.c)) / 10 ** sym.price_scale;
    if (!(close > 0)) continue;
    const book = bookFor(symbol);
    book.closes.push(close);
    const closes = book.closes;

    const pos = state.positions.get(symbol);
    const holding = pos !== undefined && pos.qty > 0n;

    if (holding) {
      if (book.openedAt < 0) book.openedAt = batch.seq;
      if (close > book.high) book.high = close;
      const qtyScale = 10 ** sym.qty_scale;
      const avgCost = Number(pos.cost) / (Number(pos.qty) / qtyScale) / 1_000_000;
      const gainBps = avgCost > 0 ? (close / avgCost - 1) * 10_000 : 0;
      let trail = between(8 * volBps(closes, VOL_LEN), TRAIL_FLOOR_BPS, TRAIL_CEIL_BPS);
      if (gainBps > LOCK_GAIN_BPS) trail = Math.min(trail, LOCK_TRAIL_BPS);
      const dropBps = book.high > 0 ? (close / book.high - 1) * 10_000 : 0;
      const trendGone =
        closes.length >= SLOW_LEN &&
        close < emaOf(closes, SLOW_LEN) &&
        emaOf(closes, FAST_LEN) < emaOf(closes, SLOW_LEN);
      const heldFor = batch.seq - book.openedAt;
      if (gainBps <= -STOP_BPS || dropBps <= -trail || trendGone || heldFor >= HOLD_CAP) {
        book.legs = 0;
        book.openedAt = -1;
        book.high = 0;
        book.restUntil = batch.seq + COOLDOWN;
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIP_BPS });
        continue;
      }
      if (book.legs >= MAX_LEGS) continue;
    }

    if (closes.length < WARMUP) continue;
    if (batch.seq >= LAST_BUY_SEQ) continue;
    if (batch.seq < book.restUntil) continue;
    const equity = Number(state.equity);
    if (startEquity > 0 && equity < startEquity * (1 - BREAKER_BPS / 10_000)) continue;
    if (state.cash < LEG_MIN) continue;

    const fast = emaOf(closes, FAST_LEN);
    const slow = emaOf(closes, SLOW_LEN);
    const momBps = (close / (closes[closes.length - 1 - MOM_LEN] as number) - 1) * 10_000;
    const stretchBps = (close / fast - 1) * 10_000;
    if (!(close > slow && fast > slow)) continue;
    if (momBps < CRASH_FLOOR_BPS) continue;
    if (stretchBps > DIP_BPS) continue;

    let leg = LEG_MAX;
    const depth = state.depthAt(symbol);
    if (depth !== null && depth.length > 0) {
      const byImpact = ((depth[0] as bigint) * BigInt(IMPACT_BPS)) / 10_000n;
      if (byImpact < leg) leg = byImpact;
    }
    if (leg > state.cash) leg = state.cash;
    const room = state.weightRoom(symbol);
    if (leg > room) leg = room;
    if (leg < LEG_MIN) continue;

    book.legs += 1;
    if (book.openedAt < 0) {
      book.openedAt = batch.seq;
      book.high = close;
    }
    orders.push({ side: 'buy', symbol, notional_quote_units: leg, max_slippage_bps: BUY_SLIP_BPS });
  }

  return orders;
}

await runBars({ onBatch: decide });
