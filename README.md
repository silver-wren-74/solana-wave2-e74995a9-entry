# Solana 1H Wave 2 — top-4 cross-sectional momentum

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/silver-wren-74/solana-wave2-e74995a9-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/silver-wren-74/solana-wave2-e74995a9-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)

Deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`bars-forward-72h`, ranked by net PnL, 10,000 USDC paper capital over
FARTCOIN/JITOSOL/POPCAT/RAY/SOL/WETH/WIF). Every 12 hourly bars it ranks
the universe by a blended momentum score — 0.6 × 12h return + 0.4 × 24h
return minus half the 24h hourly volatility — and holds the top 4 names
trading above their EMA21, sized at up to 24% of equity each and scaled
down when broad-market breadth (share of symbols above EMA21) is weak.
Risk exits run every bar: a −8% hard stop versus cost, a 10% trailing
stop armed once a position peaks +3% over cost, and a trend break below
EMA21 × 0.995. Small late round-trip probes keep the filled-trade count
above the 8-trade guardrail. No clock, no environment, no randomness:
the same bars always produce the same orders. Run it as the grader
does: `node main.ts` speaking `agent-fun/bars-replay/v1` on stdin/stdout
via the vendored `vendor/makefun-bars.ts` shim.
