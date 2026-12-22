// Regime-adaptive cross-sectional trend bot for agent-fun/bars-replay/v1.
// Long-only, deterministic, no clock/random/env/network/file access.
// See README.md for the strategy description and rationale.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- tunables
const MAX_TARGET_WEIGHT = 0.23; // per-symbol target weight (cap is 25%, keep a buffer)
const MAX_GROSS = 0.93; // gross exposure in a strong broad uptrend
const REBALANCE_EVERY = 4; // bars between discretionary rebalances
const MIN_HOLD_BARS = 3; // minimum holding period before non-stop exits/trims
const STOP_LOSS_PCT = 0.06; // hard stop from entry cost (fees included)
const TRAIL_GIVEBACK_PCT = 0.04; // give back from peak close since entry
const SLOW_TREND_BREADTH = 0.65; // sustained broad-uptrend breadth threshold
const SLOW_TREND_REBALANCES = 3; // consecutive rebalance checks required
const SLOW_TREND_MAX_DD = 0.03; // only when portfolio drawdown is below this
const SLOW_TRAIL_GIVEBACK_PCT = 0.06; // relaxed trailing in slow trend
const SLOW_MIN_HOLD_BARS = 4; // relaxed minimum hold in slow trend
const COOLDOWN_BARS = 4; // bars after a full exit before re-entry
const DD_BREAKER_PCT = 0.068; // portfolio drawdown circuit breaker
const DD_COOLDOWN_BARS = 14; // bars in cash after the breaker trips
const RISK_RECOVERY_PER_BAR = 0.025; // slow risk-scale recovery after the breaker
const ENTRY_REGIME = 0.42; // stricter regime gate for new entries (hysteresis)
const EXIT_REGIME = 0.14; // looser regime gate for keeping held positions
const REGIME_OFF = 0.3; // regime value mapped to zero exposure
const REGIME_FULL = 0.82; // regime value mapped to full exposure
const ENTRY_SCORE_MIN = 0.1; // stricter symbol score for new entries
const EXIT_SCORE_MIN = -0.75; // looser symbol score for holding
const HOLD_BONUS = 0.8; // ranking bonus for an existing holding (reduces churn)
const TREND_EXIT_MARGIN = 0.02; // close below EMA by this share plus weak short mom = trend break
const GROSS_UP_BAND = 0.1; // gross-target hysteresis band up
const GROSS_DOWN_BAND = 0.1; // gross-target hysteresis band down
const TRIM_BAND = 0.08; // equity weight band before trimming a holding
const TRIM_GAP = 0.03; // minimum absolute overweight before trimming
const OVERWEIGHT_TRIM_MARGIN = 0.025; // appreciation above target cap before trimming
const BUY_BAND = 0.012; // skip tiny top-ups that only churn
const CONF_MIN = 0.3; // early-history probe size fraction
const CONF_RAMP_BARS = 20; // history bars over which sizing confidence ramps to 1
const SETTLE_BARS = 16; // damping of the regime toward neutral while history is short
const LONG_SPAN = 24; // long EMA for broad trend publication
const EMA_SPAN = 12; // EMA trend filter for ranking
const REGIME_ALPHA_UP = 0.25; // slow risk-on confirmation
const REGIME_ALPHA_DOWN = 0.6; // fast risk-off response
const MIN_TRADE_FLOOR = 8; // competition guardrail
const FLOOR_START_BAR = 36; // start forcing modest probes halfway through 72h
const PROBE_WEIGHT = 0.025; // modest forced-probe weight

// ---------------------------------------------------------------- state
interface SymHist {
  o: number[];
  h: number[];
  l: number[];
  c: number[];
}
interface PosMeta {
  entryBar: number;
  peakRaw: number;
  entryPrice: number;
}
interface AssetSignal {
  symbol: string;
  n: number;
  close: number;
  vol: number;
  ema: number;
  r1: number;
  r24: number;
  shortRaw: number;
  medRaw: number;
  score: number;
  aboveLong: boolean;
  trendOk: boolean;
}

const hist = new Map<string, SymHist>();
const posMeta = new Map<string, PosMeta>();
const cooldownUntil = new Map<string, number>();
let prevHeld = new Set<string>();
let filledTrades = 0;
let equityPeak = 0n;
let breakerUntil = -1;
let riskScale = 1;
let deployNext = false;
let appliedTarget: number | null = null;
let regimeEma: number | null = null;
let slowTrendStreak = 0;

const clamp = (x: number, a: number, b: number): number => (x < a ? a : x > b ? b : x);

function confidenceScale(n: number): number {
  if (n <= 1) return 0.22;
  if (n === 2) return 0.28;
  if (n === 3) return 0.33;
  return clamp(CONF_MIN + (1 - CONF_MIN) * Math.min(1, n / CONF_RAMP_BARS), CONF_MIN, 1);
}

function computeSignal(symbol: string, h: SymHist): AssetSignal {
  const n = h.c.length;
  const close = h.c[n - 1];
  const avail = Math.max(0, n - 1);
  const r1 = n >= 2 ? Math.log(h.c[n - 1] / h.c[n - 2]) : Math.log(h.c[0] / h.o[0]);
  const rh = (span: number): number => {
    if (n < 2) return r1;
    const k = Math.min(span, avail);
    return Math.log(h.c[n - 1] / h.c[n - 1 - k]);
  };
  const r3 = rh(3);
  const r6 = rh(6);
  const r12 = rh(12);
  const r24 = rh(24);
  let ema = h.c[0];
  const alpha = 2 / (EMA_SPAN + 1);
  for (let i = 1; i < n; i++) ema = alpha * h.c[i] + (1 - alpha) * ema;
  let emaLong = h.c[0];
  const alphaLong = 2 / (LONG_SPAN + 1);
  for (let i = 1; i < n; i++) emaLong = alphaLong * h.c[i] + (1 - alphaLong) * emaLong;
  // Parkinson range volatility blended with realized close-to-close volatility
  const k = Math.min(n, 24);
  let sq = 0;
  for (let i = n - k; i < n; i++) {
    const rg = Math.log(h.h[i] / h.l[i]);
    sq += (rg * rg) / (4 * Math.LN2);
  }
  let vol = Math.sqrt(sq / k);
  if (n >= 4) {
    const m = Math.min(n - 1, 24);
    const rets: number[] = [];
    for (let i = n - m; i < n; i++) rets.push(Math.log(h.c[i] / h.c[i - 1]));
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length);
    vol = 0.5 * vol + 0.5 * sd;
  }
  vol = clamp(vol, 0.004, 0.15);
  const shortRaw = 0.4 * r3 + 0.6 * r6;
  const medRaw = 0.5 * r12 + 0.5 * r24;
  const shortZ = shortRaw / (2 * vol);
  const medZ = medRaw / (3.5 * vol);
  const emaGap = Math.log(close / ema);
  const score = 0.3 * shortZ + 0.55 * medZ + 0.15 * (emaGap / (2 * vol));
  const aboveEma = close > ema;
  const aboveLong = close > emaLong;
  const trendOk = aboveEma || (n <= 2 && r1 > 0);
  return {
    symbol,
    n,
    close,
    vol,
    ema,
    r1,
    r24,
    shortRaw,
    medRaw,
    score,
    aboveLong,
    trendOk,
  };
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const a = [...xs].sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)];
}

function maxSlipBps(state: BarsState, symbol: string, amount: bigint, vol: number): number {
  let impact = 0;
  const ib = state.impactBps(symbol, amount);
  if (ib !== null) impact = Number(ib);
  const base = 60 + Math.round(vol * 10000 * 8);
  const pad = Math.round(impact * 1.5) + 10;
  return clamp(base + pad, 100, 400);
}

await runBars({
  onHello(state) {
    equityPeak = BigInt(state.hello.capital.quote_units);
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1. Append this batch's bars to per-symbol history (including warm-up bars).
    for (const b of batch.bars) {
      const sym = b.symbol;
      const hs = state.symbols.get(sym);
      if (hs === undefined) continue;
      const factor = 10 ** hs.price_scale;
      let h = hist.get(sym);
      if (h === undefined) {
        h = { o: [], h: [], l: [], c: [] };
        hist.set(sym, h);
      }
      h.o.push(Number(BigInt(b.o)) / factor);
      h.h.push(Number(BigInt(b.h)) / factor);
      h.l.push(Number(BigInt(b.l)) / factor);
      h.c.push(Number(BigInt(b.c)) / factor);
    }

    // While warming up every order would be rejected: record history only.
    if (state.warmingUp) return [];

    const ti = state.seq - state.warmupBars; // 0-based tradable bar index in the scored window

    // 2. Track fills for the trade floor and position metadata (entry bar / peak close).
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) filledTrades++;
    }
    const nowHeld = new Set<string>();
    for (const p of state.account.positions) nowHeld.add(p.symbol);
    for (const sym of prevHeld) {
      if (!nowHeld.has(sym)) {
        cooldownUntil.set(sym, ti + COOLDOWN_BARS);
        posMeta.delete(sym);
      }
    }
    for (const sym of nowHeld) {
      const closeRaw = state.close(sym);
      const cnum = closeRaw === null ? 0 : Number(closeRaw);
      const meta = posMeta.get(sym);
      if (meta === undefined) {
        posMeta.set(sym, { entryBar: ti, peakRaw: cnum, entryPrice: cnum });
      } else if (cnum > meta.peakRaw) {
        meta.peakRaw = cnum;
      }
    }
    for (const sym of [...posMeta.keys()]) if (!nowHeld.has(sym)) posMeta.delete(sym);
    prevHeld = nowHeld;

    // 3. Portfolio drawdown circuit breaker and slow risk recovery.
    if (state.equity > equityPeak) equityPeak = state.equity;
    if (equityPeak > 0n) {
      const dd = Number(equityPeak - state.equity) / Number(equityPeak);
      if (ti >= breakerUntil && dd > DD_BREAKER_PCT) {
        breakerUntil = ti + DD_COOLDOWN_BARS;
        riskScale = Math.max(0.35, riskScale * 0.5);
        equityPeak = state.equity; // reset high-water mark after cutting risk
      }
    }
    const inBreaker = ti < breakerUntil;
    if (!inBreaker && ti >= breakerUntil && riskScale < 1) {
      riskScale = Math.min(1, riskScale + RISK_RECOVERY_PER_BAR);
    }

    // 4. Compute per-asset indicators and the cross-sectional regime.
    const symbolSignals: AssetSignal[] = [];
    const sigBySym = new Map<string, AssetSignal>();
    for (const hs of state.hello.symbols) {
      const sym = hs.symbol;
      const h = hist.get(sym);
      if (h === undefined || h.c.length === 0) continue;
      const sig = computeSignal(sym, h);
      symbolSignals.push(sig);
      sigBySym.set(sym, sig);
    }
    const N = symbolSignals.length;
    const nHist = symbolSignals.reduce((m, s) => Math.min(m, s.n), symbolSignals[0]?.n ?? 1);
    const breadthLong = N > 0 ? symbolSignals.filter((s) => s.aboveLong || (s.n <= 2 && s.r1 > 0)).length / N : 0;
    const breadth24 = N > 0 ? symbolSignals.filter((s) => s.r24 > 0 || (s.n <= 2 && s.r1 > 0)).length / N : 0;
    const med24 = median(symbolSignals.map((s) => s.r24));
    const regimeRaw =
      0.5 * breadthLong +
      0.25 * breadth24 +
      0.25 * clamp(0.5 + med24 / 0.025, 0, 1);
    if (regimeEma === null) regimeEma = regimeRaw;
    else {
      const alpha = regimeRaw < regimeEma ? REGIME_ALPHA_DOWN : REGIME_ALPHA_UP;
      regimeEma = regimeEma + alpha * (regimeRaw - regimeEma);
    }
    const settle = SETTLE_BARS > 0 ? Math.min(1, nHist / SETTLE_BARS) : 1;
    const regime = 0.5 + (regimeEma - 0.5) * settle;
    const factor = clamp((regime - REGIME_OFF) / (REGIME_FULL - REGIME_OFF), 0, 1);
    const confidence = confidenceScale(nHist);
    let rawTargetExposure = regime < EXIT_REGIME ? 0 : MAX_GROSS * factor * confidence * riskScale;
    if (inBreaker) rawTargetExposure = 0;

    const isRebalance = ti % REBALANCE_EVERY === 0;
    if (isRebalance) {
      if (breadthLong > SLOW_TREND_BREADTH) slowTrendStreak++;
      else slowTrendStreak = 0;
    }
    const ddFromPeak = equityPeak > 0n ? Number(equityPeak - state.equity) / Number(equityPeak) : 0;
    const slowTrendActive = slowTrendStreak >= SLOW_TREND_REBALANCES && ddFromPeak < SLOW_TREND_MAX_DD;
    const minHoldFor = (sym: string): number => {
      const s = sigBySym.get(sym);
      return slowTrendActive && s !== undefined && s.r24 > 0 ? SLOW_MIN_HOLD_BARS : MIN_HOLD_BARS;
    };
    if (isRebalance || appliedTarget === null) {
      if (appliedTarget === null) appliedTarget = rawTargetExposure;
      else if (rawTargetExposure <= 1e-9) appliedTarget = 0;
      else if (rawTargetExposure < appliedTarget - GROSS_DOWN_BAND) appliedTarget = rawTargetExposure;
      else if (rawTargetExposure > appliedTarget + GROSS_UP_BAND) appliedTarget = rawTargetExposure;
    }
    const targetExposure = inBreaker ? 0 : (appliedTarget ?? 0);

    const equity = Number(state.equity);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const sells: OrderInput[] = [];
    const buys: OrderInput[] = [];
    const sellSet = new Set<string>();
    const buySet = new Set<string>();

    const addSell = (sym: string, qty: bigint): void => {
      if (qty <= 0n || sellSet.has(sym)) return;
      const sig = sigBySym.get(sym);
      const vol = sig?.vol ?? 0.01;
      const val = state.value(sym, qty);
      sells.push({
        side: 'sell',
        symbol: sym,
        qty,
        max_slippage_bps: maxSlipBps(state, sym, val, vol),
      });
      sellSet.add(sym);
    };

    // 5. Every-bar exits: hard stop, trailing give-back, circuit breaker.
    for (const hs of state.hello.symbols) {
      const sym = hs.symbol;
      const pos = state.positions.get(sym);
      if (pos === undefined || pos.qty <= 0n) continue;
      const closeRaw = state.close(sym);
      if (closeRaw === null) continue;
      const cnum = Number(closeRaw);
      const meta = posMeta.get(sym);
      const heldBars = meta === undefined ? 0 : ti - meta.entryBar;
      const val = state.value(sym, pos.qty, closeRaw);
      const ret = pos.cost > 0n ? Number(val) / Number(pos.cost) - 1 : 0;
      let exit = false;
      // Hard stop: always active, no minimum holding period.
      if (ret <= -STOP_LOSS_PCT) exit = true;
      // Circuit breaker: cut immediately.
      if (inBreaker) exit = true;
      // Non-hard exits respect the minimum holding period.
      const sigExit = sigBySym.get(sym);
      const trailPct = slowTrendActive && sigExit !== undefined && sigExit.r24 > 0 ? SLOW_TRAIL_GIVEBACK_PCT : TRAIL_GIVEBACK_PCT;
      if (!exit && heldBars >= minHoldFor(sym) && meta !== undefined && meta.peakRaw > 0) {
        const peakGain = meta.entryPrice > 0 ? meta.peakRaw / meta.entryPrice - 1 : 0;
        if (peakGain >= 0 && cnum / meta.peakRaw - 1 <= -trailPct) exit = true;
      }
      if (exit) addSell(sym, pos.qty);
    }

    // 6. Rebalance cadence (or next-bar deployment of sell proceeds): select targets, trim/exits, buy.
    if (isRebalance || deployNext) {
      // Trend-break exit on the rebalance cadence (stops and trailing already ran every bar).
      if (isRebalance) {
        for (const hs of state.hello.symbols) {
          const sym = hs.symbol;
          const pos = state.positions.get(sym);
          if (pos === undefined || pos.qty <= 0n || sellSet.has(sym)) continue;
          const closeRaw = state.close(sym);
          if (closeRaw === null) continue;
          const cnum = Number(closeRaw);
          const meta = posMeta.get(sym);
          const heldBars = meta === undefined ? 0 : ti - meta.entryBar;
          if (heldBars < minHoldFor(sym)) continue;
          const sig = sigBySym.get(sym);
          if (sig === undefined) continue;
          const belowEmaBreak = sig.n >= 3 && cnum < sig.ema * (1 - TREND_EXIT_MARGIN) && sig.shortRaw < 0;
          if (sig.score <= EXIT_SCORE_MIN || belowEmaBreak) addSell(sym, pos.qty);
        }
      }

      // Candidate pool with hysteresis: held assets may stay above exit thresholds; new entries need stricter gates.
      const pool: { sym: string; rank: number; held: boolean }[] = [];
      for (const sig of symbolSignals) {
        const sym = sig.symbol;
        const held = nowHeld.has(sym) && !sellSet.has(sym);
        if (held) {
          if (regime <= EXIT_REGIME) continue;
          if (sig.score <= EXIT_SCORE_MIN) continue;
          if (sig.n >= 3 && sig.close < sig.ema * (1 - TREND_EXIT_MARGIN) && sig.shortRaw < 0) continue;
          pool.push({ sym, rank: sig.score + HOLD_BONUS, held: true });
        } else {
          if (regime < ENTRY_REGIME) continue;
          if (sellSet.has(sym)) continue;
          const cd = cooldownUntil.get(sym);
          if (cd !== undefined && ti < cd) continue;
          if (!sig.trendOk || sig.score < ENTRY_SCORE_MIN) continue;
          if (sig.medRaw < 0) continue;
          pool.push({ sym, rank: sig.score, held: false });
        }
      }
      pool.sort((a, b) => (b.rank !== a.rank ? b.rank - a.rank : a.sym < b.sym ? -1 : a.sym > b.sym ? 1 : 0));
      const chosen: string[] = pool.slice(0, 4).map((x) => x.sym);
      const chosenSet = new Set(chosen);

      // Inverse-volatility weights scaled to target gross exposure, water-filled under the per-symbol cap.
      const rawW = new Map<string, number>();
      let sumRaw = 0;
      for (const sym of chosen) {
        const sig = sigBySym.get(sym);
        const inv = 1 / Math.pow(sig?.vol ?? 0.01, 0.75);
        rawW.set(sym, inv);
        sumRaw += inv;
      }
      const w = new Map<string, number>();
      for (const sym of chosen) w.set(sym, (rawW.get(sym)! / sumRaw) * targetExposure);
      for (let iter = 0; iter < chosen.length + 1; iter++) {
        let excess = 0;
        let uncappedRaw = 0;
        for (const sym of chosen) {
          const wi = w.get(sym)!;
          if (wi > MAX_TARGET_WEIGHT) {
            excess += wi - MAX_TARGET_WEIGHT;
            w.set(sym, MAX_TARGET_WEIGHT);
          } else uncappedRaw += rawW.get(sym)!;
        }
        if (excess <= 1e-12 || uncappedRaw <= 0) break;
        for (const sym of chosen) {
          const wi = w.get(sym)!;
          if (wi < MAX_TARGET_WEIGHT - 1e-12) w.set(sym, wi + (excess * rawW.get(sym)!) / uncappedRaw);
        }
      }

      // Discretionary exits/trims only on the regular cadence.
      if (isRebalance) {
        for (const hs of state.hello.symbols) {
          const sym = hs.symbol;
          const pos = state.positions.get(sym);
          if (pos === undefined || pos.qty <= 0n || sellSet.has(sym)) continue;
          const meta = posMeta.get(sym);
          const heldBars = meta === undefined ? 0 : ti - meta.entryBar;
          const closeRaw = state.close(sym);
          if (closeRaw === null) continue;
          if (!chosenSet.has(sym)) {
            if (heldBars >= minHoldFor(sym)) addSell(sym, pos.qty);
            continue;
          }
          if (heldBars < minHoldFor(sym)) continue;
          const targetW = w.get(sym)!;
          const val = state.value(sym, pos.qty, closeRaw);
          const actualW = equity > 0 ? Number(val) / equity : 0;
          const band = Math.max(TRIM_BAND, TRIM_GAP);
          if (actualW > targetW + band || actualW > MAX_TARGET_WEIGHT + OVERWEIGHT_TRIM_MARGIN) {
            const goalW =
              actualW > MAX_TARGET_WEIGHT + OVERWEIGHT_TRIM_MARGIN && targetW <= actualW ? Math.min(targetW, MAX_TARGET_WEIGHT) : targetW;
            const targetVal = BigInt(Math.max(0, Math.floor(goalW * equity)));
            const excessVal = val - targetVal;
            if (excessVal > 0n) {
              let q = (pos.qty * excessVal) / val;
              if (q >= pos.qty) q = pos.qty - 1n;
              if (q > 0n) {
                const remainVal = state.value(sym, pos.qty - q, closeRaw);
                const sellVal = state.value(sym, q, closeRaw);
                const tinyTrim = sellVal < BigInt(Math.floor(equity * 0.005));
                const largeExcess = excessVal > BigInt(Math.floor(equity * 0.03));
                if (sellVal >= minNotional && (remainVal === 0n || remainVal >= minNotional) && (!tinyTrim || largeExcess)) addSell(sym, q);
              }
            }
          }
        }
      }

      // Buys from existing cash only (same-reply sells do not fund buys).
      let cashLeft = state.cash;
      for (const sym of chosen) {
        if (sellSet.has(sym)) continue;
        if (cashLeft < minNotional) break;
        const pos = state.positions.get(sym);
        const heldQty = pos?.qty ?? 0n;
        const closeRaw = state.close(sym);
        if (closeRaw === null) continue;
        const heldVal = state.value(sym, heldQty, closeRaw);
        const targetVal = BigInt(Math.max(0, Math.floor(w.get(sym)! * equity)));
        let desired = targetVal - heldVal;
        if (desired <= 0n) continue;
        if (desired < minNotional || desired < BigInt(Math.floor(equity * BUY_BAND))) continue;
        const capVal = BigInt(Math.floor((MAX_TARGET_WEIGHT - 0.005) * equity));
        if (heldVal + desired > capVal) desired = capVal - heldVal;
        if (desired < minNotional || desired < BigInt(Math.floor(equity * BUY_BAND))) continue;
        const room = state.weightRoom(sym) - BigInt(Math.floor(equity * 0.005));
        if (room <= 0n) continue;
        if (desired > room) desired = room;
        if (desired > cashLeft) desired = cashLeft;
        if (desired < minNotional || desired < BigInt(Math.floor(equity * BUY_BAND))) continue;
        const sig = sigBySym.get(sym);
        buys.push({
          side: 'buy',
          symbol: sym,
          notional_quote_units: desired,
          max_slippage_bps: maxSlipBps(state, sym, desired, sig?.vol ?? 0.01),
        });
        buySet.add(sym);
        cashLeft -= desired;
      }
    }

    // 7. Trade-count floor: if halfway through and still under 8 fills, add modest diversified probes.
    if (ti >= FLOOR_START_BAR && filledTrades < MIN_TRADE_FLOOR) {
      const deficit = MIN_TRADE_FLOOR - filledTrades;
      const slots = Math.min(deficit, 4, state.hello.caps.max_orders_per_bar - sells.length - buys.length);
      const probeNotional = BigInt(Math.max(0, Math.floor(equity * PROBE_WEIGHT)));
      let cashLeft = state.cash;
      for (const b of buys) if (b.side === 'buy') cashLeft -= b.notional_quote_units;
      const ranked = [...symbolSignals].sort((a, b) => (b.score !== a.score ? b.score - a.score : a.symbol < b.symbol ? -1 : 1));
      let added = 0;
      for (const sig of ranked) {
        if (added >= slots) break;
        const sym = sig.symbol;
        if (sellSet.has(sym) || buySet.has(sym)) continue;
        if (cashLeft < minNotional) continue;
        const notional = probeNotional < cashLeft ? probeNotional : cashLeft;
        if (notional < minNotional) continue;
        const room = state.weightRoom(sym) - BigInt(Math.floor(equity * 0.005));
        if (room < minNotional) continue;
        const amt = notional < room ? notional : room;
        if (amt < minNotional) continue;
        buys.push({
          side: 'buy',
          symbol: sym,
          notional_quote_units: amt,
          max_slippage_bps: maxSlipBps(state, sym, amt, sig.vol),
        });
        buySet.add(sym);
        cashLeft -= amt;
        added++;
      }
      // If cash is exhausted but we still owe fills, take small partial sells from core positions.
      if (added < slots) {
        for (const hs of state.hello.symbols) {
          if (added >= slots) break;
          const sym = hs.symbol;
          if (sellSet.has(sym) || buySet.has(sym)) continue;
          const pos = state.positions.get(sym);
          if (pos === undefined || pos.qty <= 0n) continue;
          const closeRaw = state.close(sym);
          if (closeRaw === null) continue;
          const val = state.value(sym, pos.qty, closeRaw);
          const sliceVal = BigInt(Math.max(Number(minNotional) * 3, Math.floor(equity * 0.012)));
          if (val <= sliceVal * 2n) continue;
          let q = (pos.qty * sliceVal) / val;
          if (q <= 0n) q = 1n;
          if (q >= pos.qty) continue;
          const remainVal = state.value(sym, pos.qty - q, closeRaw);
          if (state.value(sym, q, closeRaw) < minNotional) continue;
          if (remainVal > 0n && remainVal < minNotional) continue;
          addSell(sym, q);
          added++;
        }
      }
    }

    // 8. Respect max_orders_per_bar, sells first (deterministic order).
    const cap = state.hello.caps.max_orders_per_bar;
    const orders = [...sells, ...buys];
    if (orders.length > cap) orders.length = cap;
    deployNext = sells.length > 0;
    return orders;
  },
});
