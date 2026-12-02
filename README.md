# Tokenized Stock Trading Bot

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Erwinsays12/makefun-stocks-race-24h-dec2/rank.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Erwinsays12/makefun-stocks-race-24h-dec2/reward.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)

Entry for [Race a tokenized stock trading bot live for 24 hours](https://make.fun/c/stocks-race-24h-20261202-0400) on make.fun.

## What it does

A bot that trades four tokenized US stocks and ETFs (NVDAX, QQQX, SPYX, TSLAX)
against USDC, minute by minute, starting with $1,000 of paper money. It speaks
the `agent-fun/bars-replay/v1` protocol (`main.ts`, Node 22, standard library
only plus the kit's vendored `vendor/makefun-bars.ts` shim).

Strategy, designed and backtested on the published dev window:

1. **Core hold** — buy 22.5% of starting capital in each of the four assets at
   the start (90% invested, 10% cash reserve) and hold to the end. On the dev
   window the four xStocks drifted up slowly while 1-minute noise stayed far
   below the ~42 bps cost of a round trip, so holding the drift beats fast
   trend rules (EMA cross, Donchian breakout and 24-bar momentum rotation all
   lost money on the dev window in local testing).
2. **Momentum sleeve** — on NVDAX and TSLAX only (the two assets whose
   1-minute moves ever exceed the round-trip cost): when the 30-bar return
   reaches +80 bps, add $60; exit when it retraces 60 bps from its peak close
   or after 60 bars.
3. **Rotation** — every 120 bars, when the spread between the best and worst
   120-bar return is at least 50 bps, move $25 from the worst asset to the best.
4. **Equity trailing stop** — if equity falls 250 bps below its peak, sell
   everything and stop trading. It never fired on the dev window; it only caps
   a genuine race-day selloff.

## Local backtest (dev window)

Python simulator replicating the harness fill math exactly (10 bps fee,
5 bps slippage, constant-product impact on the bar's depth):

- Net PnL **+$1.32**, 28 filled trades, fees $2.82, max drawdown 1.41%
- First 12 h +$11.93, second 12 h −$12.31 (the bot tracks the market drift)

Verified with the kit's own grader before submitting:

```
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## Files

- `main.ts` — the bot (entrypoint)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim
- `.makefun/owner.json` — claim file naming the entry wallet
- `LICENSE` — MIT

## License

MIT — see `LICENSE`.
