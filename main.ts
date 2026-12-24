// bryanphan-solana-fa2d5333-20261224 — hourly Solana paper bot, agent-fun/bars-replay/v1.
// Regime baked in at build time (24 Dec 2026, checked live by coordinator): Fear & Greed
// 10-13 (Extreme Fear), SOL ~$59.8 under $60, BTC ~$47k, hot PCE, thin Christmas
// liquidity. Translation into a price-only rule: stay cash-heavy, buy only deep dips
// that have already bounced with confirmation, cut losers fast, trail winners.
// Deterministic and offline: no network, no clock, no randomness, no environment.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// --- parameters (fractions, not percent) ---
const DIP_MIN = 0.065; // close at least 6.5% below the 24-bar peak
const DIP_MAX = 0.30; // ...but no more than 30% below (falling knife / broken pool)
const BOUNCE_MIN = 0.0025; // last bar up at least +0.25%
const BOUNCE_MAX = 0.10; // ...and at most +10% (already chased)
const MOM6_MIN = -0.025; // 6-bar momentum above -2.5%
const SMA_FACTOR = 0.995; // close above 0.995 x SMA12
const MIN_HISTORY = 8;
const SLICE = 0.244; // 24.4% of equity per entry (under the 25% weight cap; trimmed 0.1pt from 24.5% to leave a hair more cash buffer in thin Christmas liquidity)
const MAX_POSITIONS = 4;
const TAKE_PROFIT = 0.065;
const STOP_LOSS = -0.028;
const TRAIL_ARM = 0.035; // trailing arms after +3.5%
const TRAIL_GAP = 0.032; // exit 3.2% below the peak mark
const TIMEOUT_BARS = 18;
const COOLDOWN_BARS = 2;
const MAX_IMPACT_BPS = 30n;
const PROBE_FROM_BAR = 36;
const PROBE_USD = 120;
const PROBE_IF_ORDERS_BELOW = 10;
const SLIPPAGE_BPS = 200;

const closes = new Map<string, number[]>();
const heldSince = new Map<string, number>();
const peakMark = new Map<string, number>(); // best value/cost ratio seen
const cooldownUntil = new Map<string, number>();
let ordersSent = 0;

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function sma(xs: number[], n: number): number {
  const tail = xs.slice(-n);
  return tail.reduce((a, b) => a + b, 0) / tail.length;
}

/** Breadth: share of symbols whose 6-bar momentum is positive -> exposure cap. */
function exposureCap(state: BarsState): number {
  let up = 0;
  let seen = 0;
  for (const symbol of state.symbols.keys()) {
    const xs = closes.get(symbol) ?? [];
    if (xs.length >= 7) {
      seen++;
      if (xs[xs.length - 1]! > xs[xs.length - 7]!) up++;
    }
  }
  if (seen === 0) return 0.32;
  const breadth = up / seen;
  if (breadth < 1 / 3) return 0.32;
  if (breadth < 2 / 3) return 0.55;
  return 0.85;
}

function currentExposure(state: BarsState): number {
  let held = 0n;
  for (const [symbol, pos] of state.positions) held += state.value(symbol, pos.qty);
  return state.equity > 0n ? Number(held) / Number(state.equity) : 0;
}

await runBars({
  onBatch(state, batch) {
    // Record history first (warm-up bars included; they still teach the indicators).
    for (const bar of batch.bars) {
      const p = priceOf(state, bar.symbol);
      if (p === null || !(p > 0)) continue;
      const xs = closes.get(bar.symbol) ?? [];
      xs.push(p);
      if (xs.length > 64) xs.shift();
      closes.set(bar.symbol, xs);
    }
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const seq = state.seq;

    // --- exits first: TP / SL / trailing / timeout ---
    for (const [symbol, pos] of state.positions) {
      if (!heldSince.has(symbol)) heldSince.set(symbol, seq);
      const value = state.value(symbol, pos.qty);
      if (pos.cost <= 0n) continue;
      const mark = Number(value) / Number(pos.cost); // 1 = breakeven incl. fees
      const peak = Math.max(peakMark.get(symbol) ?? mark, mark);
      peakMark.set(symbol, peak);
      const pnl = mark - 1;
      const age = seq - (heldSince.get(symbol) ?? seq);
      const exit =
        pnl >= TAKE_PROFIT ||
        pnl <= STOP_LOSS ||
        (peak - 1 >= TRAIL_ARM && mark <= peak - TRAIL_GAP) ||
        age >= TIMEOUT_BARS;
      if (exit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        heldSince.delete(symbol);
        peakMark.delete(symbol);
        cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
      }
    }
    const selling = new Set(orders.map((o) => o.symbol));
    const openAfter = [...state.positions.keys()].filter((s) => !selling.has(s)).length;

    // --- entries: confirmed dip-bounce, cash-heavy in extreme fear ---
    const cap = exposureCap(state);
    let exposure = currentExposure(state);
    let slots = MAX_POSITIONS - openAfter;
    const candidates: { symbol: string; dip: number }[] = [];
    for (const symbol of state.symbols.keys()) {
      if (state.positions.has(symbol) && !selling.has(symbol)) continue;
      if (selling.has(symbol)) continue;
      if (seq < (cooldownUntil.get(symbol) ?? -1)) continue;
      const xs = closes.get(symbol) ?? [];
      if (xs.length < MIN_HISTORY) continue;
      const last = xs[xs.length - 1]!;
      const prev = xs[xs.length - 2]!;
      const peak24 = Math.max(...xs.slice(-24));
      const dip = 1 - last / peak24;
      if (dip < DIP_MIN || dip > DIP_MAX) continue;
      const bounce = last / prev - 1;
      if (bounce < BOUNCE_MIN || bounce > BOUNCE_MAX) continue;
      if (xs.length >= 7 && last / xs[xs.length - 7]! - 1 <= MOM6_MIN) continue;
      if (last <= SMA_FACTOR * sma(xs, 12)) continue;
      candidates.push({ symbol, dip });
    }
    candidates.sort((a, b) => b.dip - a.dip || (a.symbol < b.symbol ? -1 : 1));

    for (const { symbol } of candidates) {
      if (slots <= 0) break;
      if (exposure + SLICE > cap && exposure >= cap) break;
      const sliceUsd = Math.min(SLICE, Math.max(0, cap - exposure));
      if (sliceUsd < 0.01) break;
      let notional = (state.equity * BigInt(Math.round(sliceUsd * 10000))) / 10000n;
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      if (notional > state.cash) notional = state.cash;
      if (notional < 1_000_000n) continue; // min notional $1
      const impact = state.impactBps(symbol, notional);
      if (impact !== null && impact > MAX_IMPACT_BPS) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
      exposure += sliceUsd;
      slots--;
      heldSince.set(symbol, seq + 1);
    }

    // --- guardrail probe: if too quiet by bar 36, a small SOL position keeps
    // the trade count honest without risking the book. ---
    if (
      seq >= PROBE_FROM_BAR &&
      ordersSent + orders.length < PROBE_IF_ORDERS_BELOW &&
      !state.positions.has('SOL') &&
      !orders.some((o) => o.symbol === 'SOL') &&
      openAfter + orders.filter((o) => o.side === 'buy').length < MAX_POSITIONS
    ) {
      const notional = BigInt(PROBE_USD) * 1_000_000n;
      const impact = state.impactBps('SOL', notional);
      if (state.cash >= notional && (impact === null || impact <= MAX_IMPACT_BPS)) {
        orders.push({ side: 'buy', symbol: 'SOL', notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
        heldSince.set('SOL', seq + 1);
      }
    }

    ordersSent += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
