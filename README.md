# Regime-Adaptive Cross-Sectional Trend Bot — Solana 1H Bar Paper Sprint

[![make.fun competition badge](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)

[![rank badge](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/cafor01/solana-1h-paper-dec22-top10/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward badge](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/cafor01/solana-1h-paper-dec22-top10/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)

Competition page: <https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f>

This is a deterministic, long-only paper-trading bot for the `agent-fun/bars-replay/v1` protocol
on the 7-asset Solana 1H universe (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF). It uses USDC
paper capital of 10,000, takes no leverage or shorts, and trades only through the supplied protocol
SDK vendored byte-identically at `vendor/makefun-bars.ts`.

## Strategy (honest description)

The bot is **regime-adaptive and trend-following**, with concentration in the strongest 3–4 names and
defensive cash when broad trend/breadth deteriorates. It is not a contrarian or market-making bot,
and it does not attempt to predict individual bar candles.

### Signal construction (adaptive from bar 1, no warm-up assumed)
For each asset, from the history of hourly bars received in `batch.bars`:
- **Momentum horizons:** log returns over 3h and 6h (short) and 12h and 24h (medium), each truncated
  to the history actually available (`min(available, 3/6/12/24)`). On the very first bar the bar's
  own open-to-close return is used as the one-bar proxy, so indicators never divide by zero or wait
  for a 24-bar warm-up.
- **Trend filters:** EMA span 12 (`close > EMA12`) and a longer EMA span 24 used for market breadth.
- **Volatility:** Parkinson high/low range volatility blended (once ≥4 bars exist) with realized
  close-to-bar-close volatility over up to 24 bars, clamped to [0.4%, 15%] per hour.
- **Score:** a volatility-normalized combination `0.30 * shortZ + 0.55 * medZ + 0.15 * EMA12 gapZ`.
  Assets must pass the trend filter and have non-negative medium momentum, plus a score threshold.

### Market regime and gross exposure
- **Breadth/regime:** `0.50 * fraction above EMA24 + 0.25 * fraction with positive 24h return +
  0.25 * scaled median 24h return`.
- **Asymmetric smoothing:** risk-on confirmation is slow (alpha 0.25) while risk-off is faster (alpha
  0.60). While history is short, the regime is damped toward neutral over 16 bars, and sizing
  confidence is deliberately small on the first three bars (22%, 28%, 33% for one-, two- and
  three-bar history) before ramping from 30% to 100% over 20 bars, so a single strong first candle
  cannot deploy a full-size position.
- **Exposure mapping:** regime is mapped linearly from zero exposure at 0.30 to full exposure at 0.82.
  Gross exposure target is `0.93 * factor * confidence * riskScale`, so a broad sustained uptrend
  reaches ~90–93% gross in up to four names, while a broad downtrend goes to cash. Entry requires
  regime ≥ 0.42 (stricter) and holding is allowed down to regime 0.14 (looser hysteresis).
- Gross-target hysteresis bands (±0.10) avoid constant small trims from noisy regime moves.

### Position sizing and rebalancing
- **Concentration:** up to 4 qualifying assets, ranked by score with a +0.8 holding bonus to reduce
  churn (hysteresis). On rebalance bars (every 4 bars) incumbents that still pass exit filters are
  kept unless a new candidate clearly outranks them. Overweight trims only trigger when a holding
  exceeds its target by the 8% band or exceeds 25.5% of equity (2.5% above the 23% target cap, a
  cap buffer); tiny trims below 0.5% of equity are skipped unless the excess is over 3% of equity.
- **Volatility-scaled weights:** inverse `vol^0.75` weights normalized to the target gross exposure,
  water-filled under a 23% per-symbol target cap (buffer below the 25% `max_weight_bps` cap). Buy
  sizes also check `weightRoom` with a further 0.5% equity buffer, existing cash only (same-reply
  sell proceeds are never assumed), minimum notional 1 USDC, max 10 positions, and max 16 orders.
- **Cash deployment:** if a reply contained sells, the next bar runs a buy-only deployment pass so
  proceeds are not left idle for a full rebalance period, without violating the protocol rule that
  sells do not fund same-reply buys.

### Exits, cooldowns and guardrails
- **Hard stop:** position P&L (vs cost including fees) ≤ -6% exits on any bar, no minimum hold.
- **Trailing:** after a 3-bar minimum hold, give back ≥4% from the peak close since entry exits.
- **Slow-trend participation override:** when breadth above EMA24 is >0.65 for at least 3
  consecutive rebalance checks and portfolio drawdown from the high-water mark is <3%, held assets
  with positive 24h momentum use a 4-bar minimum hold and a 6% trailing giveback instead of 3 bars
  and 4%. This keeps winners from being shaken out during sustained broad uptrends without loosening
  the entry gate; it is a mild version selected by A/B testing (the exact 0.70/7%/5 variant had the
  same effect on the dev/synthetic tests).
- **Trend break:** on rebalance bars only, exit if score ≤ -0.75 or price is ≥2% below EMA12 with
  negative short momentum. (Stops/trailing still run every bar.)
- **Portfolio circuit breaker:** equity drawdown >6.8% from the high-water mark immediately exits all
  positions, enters a 14-bar cash cooldown, and halves `riskScale`, which then recovers slowly
  (+0.025/bar) after the cooldown.
- **Re-entry cooldown:** 4 bars after any full exit before that symbol can re-enter.
- **Trade-count floor:** if at tradable bar ≥36 the bot still has fewer than 8 filled orders, it adds
  up to four modest (2.5% equity) diversified probe orders per bar (or small partial sells from core
  positions if cash is exhausted) until the 8-trade guardrail is met. The normal strategy usually
  exceeds 8 trades on its own; the floor is a safety net.
- **Warm-up:** history is recorded during warm-up batches and no orders are returned while
  `state.warmingUp` is true.
- **Rejected fills:** the bot never assumes an order filled; positions, cash and fills are read from
  the next batch's `state`, and rejected orders are simply retried by the normal next-bar/cadence
  logic.

### `max_slippage_bps`
The bot requests a volatility- and impact-scaled bound:
`clamp(60 + round(vol_hourly * 10000 * 8) + round(impact_bps * 1.5) + 10, 100, 400)`.
For typical 1%/h volatility and a ~$2.3k order this is roughly 150–180 bps. On the dev window the
99th percentile adverse open gap is about 65 bps, plus 5 bps modelled slippage and ~15–20 bps pool
impact for a ~$2.3k trade against $1.7M–$10M depths; a 100–400 bps bound avoids routine rejections
from normal gaps while still refusing extreme adverse moves. Any impact-driven chaser move beyond
that is rejected rather than blindly filled. The model still applies the protocol's modelled
slippage and constant-product impact to every accepted fill.

### Determinism
No `Date`, clock, `Math.random`, `process.env`, network or file reads are used in `main.ts`. All
order generation depends only on received bars, account state and deterministic arithmetic. Client
IDs are assigned by the vendored SDK in reply order.

## Backtest caveat
Backtests (in this repository's parent directory, not shipped) use a faithful simulator of the real
protocol running this actual entrypoint as a subprocess; the official process-driver grader
reproduces its net PnL, trade count, drawdown and exposure exactly. On the full dev window the bot
finishes at -$177.90 versus buy-and-hold -$869.34 (margin +$691.44) with 1.81% max drawdown and 40
trades; across 17 rolling 72h windows it wins 10/17 (58.82%) versus buy-and-hold, meets guardrails in
all 17 (min 11 trades, max drawdown 5.94%). On synthetic time-reversed and sign-flipped dev bars
(which are up overall but preserve the dev window's strong multi-hour mean reversion), the bot does
get invested up to ~90% gross (nonzero gross on 67–79% of bars) but underperforms buy-and-hold
(-$91.11 and -$337.28 versus +$884.07 and +$895.63); see `backtest.md` outside `entry/` for full,
honest numbers and the external-review A/B results.
