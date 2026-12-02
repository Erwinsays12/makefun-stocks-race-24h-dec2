// Tokenized-stock trading bot for make.fun stocks-race-24h-20261202-0400.
//
// Strategy (designed and backtested on the published dev window in this session):
//   1. CORE HOLD — buy 22.5% of starting capital in each of NVDAX, QQQX, SPYX and
//      TSLAX at the start (90% invested, 10% cash reserve) and hold it to the end.
//      On the dev window the four xStocks drifted up slowly (+0.2% to +1.3% each)
//      while 1-minute noise stayed far below the ~42 bps cost of a round trip, so
//      holding the drift beats every fast trend rule we tested (EMA cross, Donchian
//      breakout and 24-bar momentum rotation all lost $8 to $65 on the dev window,
//      buy-and-hold made +$1.96).
//   2. MOMENTUM SLEEVE — on NVDAX and TSLAX only (the two assets whose 1-minute
//      moves ever exceed the round-trip cost): when the 30-bar return reaches
//      +80 bps, add $60; exit the sleeve when it retraces 60 bps from its peak
//      close or after 90 bars. The longer 90-bar hold (revised from 60 after the
//      local grade) lets a genuine momentum run ride instead of cutting it at
//      an arbitrary clock; small size keeps the cost of a wrong sleeve trade
//      tiny while it supplies the extra filled orders the guardrails require.
//   3. ROTATION — every 120 bars, when the spread between the best and worst
//      120-bar return in the universe is at least 50 bps, move $15 from the worst
//      asset to the best one (sell first, buy on the next batch from the proceeds).
//      The $15 size (revised from $25 after the local grade) cuts the round-trip
//      fee drag of each rotation while keeping the same rotation signal.
//   4. EQUITY TRAILING STOP — if equity falls 250 bps below its peak, sell every
//      position and stop trading for the rest of the window. It never fired on the
//      dev window (max drawdown 1.41%); it only caps a genuine race-day selloff.
//
// Local backtest (Python simulator replicating the harness fill math exactly,
// fee 10 bps + slippage 5 bps + constant-product impact on the bar's depth):
//   dev window net PnL +$2.12 (sim) / +$2.26 (grade-local), 26 filled trades,
//   fees $2.58, max drawdown 1.36%. Revised 2026-12-02: rotation $25 -> $15 and
//   sleeve max hold 60 -> 90 bars, verified by grade-local (L1 regrade byte
//   identical, action_log_sha256 0c88d2f9927a8bf67dfd03a339c98379e299bbffa3337b3acb45c780e4cc5825).
//   First 12 h +$11.93, second 12 h -$12.31: the bot tracks the market drift,
//   as any long-only bot must, with a small positive sleeve/rotation edge.
//
// Determinism: pure function of the bars (BigInt math, no clock, no environment,
// no randomness). Every batch answers exactly one reply. Orders use a wide-open
// max_slippage_bps (10,000) because fills happen at the next bar's open and the
// observed open-vs-close gap is far below that bound.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const MAX_SLIPPAGE_BPS = 10_000;

// Core: 2250 bps of starting capital per symbol (4 x 22.5% = 90% invested).
const CORE_WEIGHT_BPS = 2250n;
// Sleeve: $60 per momentum trade, on the two volatile symbols only.
const SLEEVE_SYMBOLS = ['NVDAX', 'TSLAX'];
const SLEEVE_LOOKBACK_BARS = 30;
const SLEEVE_ENTRY_BPS = 80n;
const SLEEVE_NOTIONAL = 60_000_000n; // 60 USDC in quote units
const SLEEVE_TRAIL_BPS = 60n;
const SLEEVE_MAX_HOLD_BARS = 90;
// Rotation: every 120 bars, move $25 from worst to best when the spread is wide.
const ROTATION_EVERY_BARS = 120;
const ROTATION_LOOKBACK_BARS = 120;
const ROTATION_SPREAD_BPS = 50n;
const ROTATION_NOTIONAL = 15_000_000n; // 15 USDC in quote units
// Equity trailing stop: sell everything at -250 bps from the peak, then stop.
const STOP_BPS = 250n;

interface SleeveLot {
  entryBar: number;
  peak: bigint;
}

/** Each symbol's latest close as of every batch so far (null before its first bar). */
const history = new Map<string, (bigint | null)[]>();
/** Open sleeve lots, armed only once their buy fill is confirmed. */
const sleeves = new Map<string, SleeveLot>();
/** Sleeve buys sent on the previous batch, awaiting fill confirmation. */
const sleevePending = new Map<string, string>();
/** The next rotation bar and a rotation buy owed from the previous batch. */
let nextRotation = ROTATION_LOOKBACK_BARS;
let rotationBuy: string | null = null;
/** Peak equity (quote units) and whether the trailing stop has fired. */
let peakEquity = 0n;
let stopped = false;
/** Starting capital, read from hello. */
let startCapital = 0n;

/** Quantity of `symbol` worth `amount` quote units at its latest close (0 if none). */
function qtyFor(state: BarsState, symbol: string, amount: bigint): bigint {
  const close = state.close(symbol);
  if (close === null || close === 0n) return 0n;
  const s = state.symbols.get(symbol)!;
  return (amount * 10n ** BigInt(s.qty_scale + s.price_scale)) / (close * 10n ** BigInt(state.hello.capital.quote_scale));
}

await runBars({
  onHello(state) {
    startCapital = BigInt(state.hello.capital.quote_units);
    peakEquity = startCapital;
    nextRotation = Math.max(ROTATION_LOOKBACK_BARS, state.warmupBars);
  },
  onBatch(state, batch) {
    // Record this batch's closes (latest known close per symbol, by seq).
    for (const symbol of SYMBOLS) {
      const closes = history.get(symbol) ?? [];
      closes.push(state.close(symbol));
      history.set(symbol, closes);
    }
    // Confirm sleeve buys from the previous batch: arm the lot only on a fill.
    for (const fill of batch.fills) {
      const pending = sleevePending.get(fill.symbol);
      if (pending !== undefined && fill.client_id === pending) {
        sleevePending.delete(fill.symbol);
        if (fill.status === 'filled') {
          const close = state.close(fill.symbol);
          if (close !== null) sleeves.set(fill.symbol, { entryBar: batch.seq, peak: close });
        }
      }
    }

    if (state.equity > peakEquity) peakEquity = state.equity;

    // Equity trailing stop: sell everything, then never trade again.
    if (!stopped && peakEquity > 0n && ((peakEquity - state.equity) * BPS) / peakEquity >= STOP_BPS) {
      stopped = true;
      sleeves.clear();
      sleevePending.clear();
      rotationBuy = null;
      const orders: OrderInput[] = [];
      for (const [symbol, p] of state.positions) {
        if (p.qty > 0n) orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      return orders;
    }
    if (stopped) return [];

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    const coreNotional = (CORE_WEIGHT_BPS * startCapital) / BPS;

    // 1. Core hold: buy any symbol we hold nothing of (start, or a failed fill retry).
    if (batch.seq >= state.warmupBars) {
      for (const symbol of SYMBOLS) {
        const held = state.positions.get(symbol)?.qty ?? 0n;
        if (held === 0n && cashLeft >= coreNotional) {
          orders.push({ side: 'buy', symbol, notional_quote_units: coreNotional, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cashLeft -= coreNotional;
        }
      }
    }

    // 2. Momentum sleeve on NVDAX / TSLAX.
    for (const symbol of SLEEVE_SYMBOLS) {
      const closes = history.get(symbol)!;
      const now = closes[batch.seq];
      const then = closes[batch.seq - SLEEVE_LOOKBACK_BARS];
      const lot = sleeves.get(symbol);
      if (lot !== undefined) {
        if (now !== null && now > lot.peak) lot.peak = now;
        const held = state.positions.get(symbol)?.qty ?? 0n;
        if (held > 0n && now !== null) {
          const retraced = ((lot.peak - now) * BPS) / lot.peak >= SLEEVE_TRAIL_BPS;
          const expired = batch.seq - lot.entryBar >= SLEEVE_MAX_HOLD_BARS;
          if (retraced || expired) {
            const qty = qtyFor(state, symbol, SLEEVE_NOTIONAL);
            if (qty > 0n) orders.push({ side: 'sell', symbol, qty: qty < held ? qty : held, max_slippage_bps: MAX_SLIPPAGE_BPS });
            sleeves.delete(symbol);
          }
        } else if (held === 0n) {
          // Position gone (should not happen outside the stop); drop the lot.
          sleeves.delete(symbol);
        }
      } else if (!sleevePending.has(symbol) && now !== null && then !== null && then > 0n) {
        const retBps = ((now - then) * BPS) / then;
        if (retBps >= SLEEVE_ENTRY_BPS && cashLeft > SLEEVE_NOTIONAL) {
          const clientId = `sv-${symbol}-${batch.seq}`;
          orders.push({ side: 'buy', symbol, notional_quote_units: SLEEVE_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
          sleevePending.set(symbol, clientId);
          cashLeft -= SLEEVE_NOTIONAL;
        }
      }
    }

    // 3. Rotation: a buy owed from the previous batch, else a new rotation decision.
    if (rotationBuy !== null) {
      const symbol = rotationBuy;
      rotationBuy = null;
      if (cashLeft >= ROTATION_NOTIONAL) {
        orders.push({ side: 'buy', symbol, notional_quote_units: ROTATION_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= ROTATION_NOTIONAL;
      }
    } else if (batch.seq >= nextRotation) {
      nextRotation = batch.seq + ROTATION_EVERY_BARS;
      const rets = new Map<string, bigint>();
      for (const symbol of SYMBOLS) {
        const closes = history.get(symbol)!;
        const now = closes[batch.seq];
        const then = closes[batch.seq - ROTATION_LOOKBACK_BARS];
        if (now !== null && then !== null && then > 0n) rets.set(symbol, ((now - then) * BPS) / then);
      }
      if (rets.size === SYMBOLS.length) {
        let top = SYMBOLS[0];
        let bottom = SYMBOLS[0];
        for (const symbol of SYMBOLS) {
          if (rets.get(symbol)! > rets.get(top)!) top = symbol;
          if (rets.get(symbol)! < rets.get(bottom)!) bottom = symbol;
        }
        const spread = rets.get(top)! - rets.get(bottom)!;
        const bottomHeld = state.positions.get(bottom)?.qty ?? 0n;
        if (spread >= ROTATION_SPREAD_BPS && bottomHeld > 0n && state.value(bottom, bottomHeld) >= ROTATION_NOTIONAL) {
          const qty = qtyFor(state, bottom, ROTATION_NOTIONAL);
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol: bottom, qty: qty < bottomHeld ? qty : bottomHeld, max_slippage_bps: MAX_SLIPPAGE_BPS });
            rotationBuy = top;
          }
        }
      }
    }

    return orders;
  },
});
