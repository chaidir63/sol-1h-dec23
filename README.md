# Cash-Default Top-3 Momentum: 10-Bar Rebalance, EMA16 Gate

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/chaidir63/sol-1h-dec23/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/chaidir63/sol-1h-dec23/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)

A cash-default trend-following strategy on 1-hour Solana bars. On the first tradable bar it opens equal-weight long positions in all 7 symbols totaling 30% of equity. Thereafter it rebalances every 10 bars: scores each symbol by volatility-normalised momentum (60 % 5-bar return, 40 % 11-bar return), gates on price above its 16-bar EMA, picks the top 3, and adjusts target exposure using the cross-asset index trend (90 % equity when index above its EMA16, 35 % otherwise). Sells fire before buys on each rebalance to respect the "sell proceeds don't fund same-reply buys" rule.

Run: `node main.ts` — reads the bars-replay stream from stdin and writes reply JSONL to stdout, exactly as the harness expects.
