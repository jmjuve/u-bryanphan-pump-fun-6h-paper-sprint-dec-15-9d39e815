# Lantern Ladder — Pump.fun 6H Paper Sprint bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) [![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/jmjuve/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) [![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/jmjuve/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness:
10 SOL of paper money, at most 5 open positions, buys capped at 1% of a
curve's real SOL reserve, ranked by net PnL, with guardrails of at least 20
distinct round trips of at least 0.01 SOL and at most 50% drawdown. A prize
needs net PnL above holding cash. No real funds are traded.

## Strategy: trade the calm middle, refuse everything else

Analysis of the kit's dev window showed naive momentum on new curves loses
money after the ~1.25%-per-side curve fees: most curves fade within
minutes, and the spectacular same-slot bundled launches are already
complete before a bot can act on the batch that reveals them. The zone
that held up was narrower and calmer. The main lane only buys a curve that:

- has survived its first minutes (age 200–900 slots since creation),
- holds a real reserve of 6–24 SOL — enough money to matter, not so much
  that the move is already over,
- trades within 10% of its all-time peak price (a shallow pullback or a
  fresh high, not a falling knife, not a vertical spike),
- shows a gentle uptrend: price up 0–30% over the last 10 trades, with at
  least 12 trades from at least 8 distinct buyers, and recent flow not
  dominated by sellers.

Entries are sized at 96% of the 1%-of-reserve order cap (at most 0.85 SOL),
one main entry per mint, ranked by closeness to peak plus trend firmness
when candidates compete for a free slot. Exits are mechanical: take profit
at +11.5%, cut at −11.5%, leave after 380 slots whatever the mark says, or
leave a curve that has stopped trading. Failed buys back off; a mint whose
buys keep failing is dropped for a long while.

Separately, a **guardrail lane** banks the distinct-mints requirement
cheaply: tiny 0.012 SOL round trips on liquid curves (2.6–45 SOL reserve),
sold again as soon as the buy fills, at most two at a time, until 24
distinct round trips are done or in flight. That costs a few thousandths
of a SOL in fees and means the main lane never forces a bad trade to
satisfy a quota — important because the final window is only 6 hours and
main-lane setups alone might not reach 20 distinct mints in time.

## Determinism

No clock, no randomness, no environment, no network. Decisions are a pure
function of the batches received, in order, with mint-string tie-breaks, so
the harness's two executions produce byte-identical action logs.

## Layout

- `main.ts` — the whole strategy (entrypoint, Node 22, zero dependencies).
- `vendor/makefun-bot.ts` — the kit's SDK shim, copied unchanged.
- `LICENSE` — MIT.

## Local grading

Graded locally against the kit's dev window with
`makefun grade-local --driver process --worktree`: **net PnL +0.138 SOL**
(return +1.38%, 90% interval −0.246 … +0.541 SOL), 106 round trips over 99
coins, win rate 39.6%, max drawdown 2.0%, guardrails met. The dev window
is one 24-hour sample and the interval crosses zero, so this is evidence
the bot behaves as designed — not a promise about the fresh 6-hour final
window, which does not exist yet when entries close.
