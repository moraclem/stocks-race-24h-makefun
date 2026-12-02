[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/moraclem/stocks-race-24h-makefun/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/moraclem/stocks-race-24h-makefun/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# Trend Rider — tokenized-stock trading bot

A causal breakout-and-trail bot for the make.fun stocks race. It trades the
four tokenized US stocks/ETFs (NVDAX, QQQX, SPYX, TSLAX) against USDC on
1-minute on-chain prices, starting from $1,000 of paper money.

## How it trades

Tokenized-stock pools move in bursts: long flat stretches broken by sharp
directional runs, mostly in NVDAX and TSLAX. The bot waits for a genuine
breakout — the close above its 120-bar high, with the last 30 minutes moving
efficiently in one direction (efficiency ≥ 0.40) and the 30-minute return
clear of noise (above 0.5× its recent standard deviation) — then rides the
run:

- **Staged entry:** 40 / 30 / 20 / 10 percent of the allocation across four
  confirming bars, so a false breakout only costs the first tranche.
- **Ranked sizing:** up to three names at once, sized 50 / 30 / 20 percent
  of equity by 30-minute return.
- **Staged exit:** a third of the position off at +2.5%, a third at +4.5%,
  everything at +6%; a hard stop at −2% and a 100 bp trailing stop under
  the running peak.
- **No re-entry below the last peak**, so a faded breakout cannot suck it
  back in.
- **Drawdown brake:** no new entries while equity sits more than 5% under
  its peak.

A full-size round trip pays roughly 42 bp in fee, slippage and pool impact,
so the bot only trades moves big enough to clear that. Everything is decided
from bars already received — no clock, no network, no randomness — so two
runs on the same data produce identical orders.

## Dev-window result (local grade, kit `grade-local --driver process`)

- Net PnL: **+$17.78** on the $1,000 start (gate: above $0)
- Fees paid: $3.66 — net PnL at 2× fees: **+$14.11**
- Trades: **20** (bar: at least 20), 0 rejected orders
- Max drawdown: **1.27%** (bar: at most 25%)
- Win rate 75%; per symbol — NVDAX +$15.56 (7 trades), TSLAX +$4.15 (5),
  QQQX +$0.12 (4), SPYX −$2.06 (4). The PnL is concentrated in NVDAX's
  one clean trend; the 90% bootstrap interval runs −$2.03 to +$39.44.
- Held-out slices (local simulator, fresh $1,000 each): first 12 h +$21.97,
  second 12 h −$9.39 — the edge is concentrated in the window's clean
  trend, and the choppy half loses money on false breakouts. That is the
  honest limit of a trend strategy on this window; the parameters were kept
  few and broad (neighbouring settings score within a few dollars) rather
  than fitted to the day's exact turns.

## Files

- `main.ts` — the bot (Node 22, standard library only)
- `vendor/makefun-bars.ts` — the kit's bars-replay protocol shim, copied
  byte for byte as the kit instructs
- `.makefun/owner.json` — claim file naming the account wallet
