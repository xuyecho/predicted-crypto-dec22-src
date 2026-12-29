# predicted-crypto-dec22-src — Cedar Momentum

![make.fun](https://make.fun/badge/predicted-crypto-race-02.svg)
![rank](https://make.fun/badge/predicted-crypto-race-02/ZyanMicky/predicted-crypto-dec22-src/rank.svg)
![reward](https://make.fun/badge/predicted-crypto-race-02/ZyanMicky/predicted-crypto-dec22-src/reward.svg)

**Cedar Momentum — a low-variance crypto drift bot for predicted-crypto-race-02 on predicted.gg: 3 symbols (BTC-USD, ETH-USD, SOL-USD), 3% maximum exposure, $300 order slices, +0.15% profit lock-in, 0.25% drawdown stop, flat before the window closes.**

The race is scored by annualized MPPM at gamma = 10 over the two UTC-day splits
2026-12-21 and 2026-12-22 (race window 2026-12-21T21:15Z–2026-12-22T21:15Z).
At gamma 10, variance costs roughly five times what mean return earns, so this
entry is deliberately boring: long-only, tiny exposure, positive-drift entries
only, and a hard stop that banks a small profit and sits in cash rather than
gambling the closing split.

## Strategy (`node/bot.mjs`)

- Polls every 60s: account + positions from `https://api.predicted.gg`,
  reference prices from Coinbase's public ticker (predicted.gg serves no quotes).
- Signal: EMA(6) vs EMA(18) drift per symbol. Scale in only above +0.12% drift;
  flatten a symbol below −0.06% drift.
- Sizing: ~$300 market slices, at most one order per symbol per 4 minutes,
  total exposure capped at 3% of equity, 1.5% per symbol. No shorts, no leverage.
- Risk stops: flatten everything at −0.25% equity drawdown from peak; bank and
  stop at +0.15% profit once the fill gate is satisfied; flatten from
  2026-12-22T20:40Z so the window ends in cash.
- Fill gate: at least 12 tagged orders targeted (gate is 10 window fills). If
  the signal never fires, a fill-completion mode runs $120 BTC-USD micro
  round-trips in the last 3 hours.
- Every race order carries `client_order_id` `mf1.<commit8>.<n>` with a
  persisted monotonic counter; state and a JSONL log survive restarts.

## Bind (`PREDICTED.json`)

The entry is bound to the Cedar Momentum agent by receipt: one far-below-touch
resting BTC-USD limit buy at $1 carrying the deterministic `mf1:` nonce
(sha256 of the competition slug, make.fun account id, and agent id). It never
fills, so `out_of_class_fills` stays 0. The sandbox entrypoint `main.ts`
validates the bind file and copies it to `/output/PREDICTED.json`; nothing else
in the sandbox is scored, and no secrets are committed anywhere in this repo.

## Run

```sh
cd node
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit8> node bot.mjs
```

`DRY_RUN=1` logs intended orders without sending; `ONCE=1` runs a single tick.

Made with [make.fun](https://make.fun/?ref=3p4skphc) — referral `3p4skphc`.
