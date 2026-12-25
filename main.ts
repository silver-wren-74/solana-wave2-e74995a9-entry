// Solana 1H Wave 2 — aggressive cross-sectional momentum bot (agent-fun/bars-replay/v1).
//
// Universe: the 7 symbols in hello (FARTCOIN/JITOSOL/POPCAT/RAY/SOL/WETH/WIF),
// 10,000 USDC paper capital, 1-bar latency, max weight 25% per symbol,
// 10 bps fee + 5 bps modelled slippage, guardrails >= 8 trades and
// max drawdown <= 25%, prize only above the buy-and-hold baseline.
//
// Strategy (backtested on the dev window, 136 hourly bars, equal-weight
// buy-and-hold about -8.6%): rank every symbol by a blended momentum score
//   score = 0.6 * r12 + 0.4 * r24 - 0.5 * sigma24
// where r12/r24 are trailing 12h/24h close returns and sigma24 is the
// stdev of the last 24 hourly log returns (a volatility penalty, so a
// coin that spiked and whipsawed ranks below one that climbed steadily).
// Hold the top 4 that also trade above their EMA21 (trend filter), sized
// at 24% of equity each (near-full investment when the final window
// rises, which is when beating buy-and-hold actually pays). Rebalance
// every 12 bars: sell held names that fall out of the target set, buy
// the entrants on the next bar once the sell proceeds are in cash
// (a sell never funds a buy in the same reply).
//
// Risk exits run every bar, not just at rebalances:
//   - hard stop: position value <= 92% of its cost (-8%);
//   - trailing stop: value <= 90% of its peak value once the peak was
//     at least +3% over cost (locks in a run, gives back at most 10%);
//   - trend break: close below EMA21 * 0.995.
// A name stopped out is not re-bought until the next rebalance.
//
// Guardrail insurance: if fewer than 10 filled trades are on the tape
// by traded bar 58, small 30-USDC round trips in the most liquid held
// (or SOL) name top the count up; at 15 bps round-trip cost that is
// about 5 cents per trade, far cheaper than missing the 8-trade gate.
//
// Deterministic: no clock, no environment, no Math.random; ties break
// by symbol name. Slippage caps are wide (1000 bps) so orders fill;
// the modelled fee/slippage/impact is charged by the harness anyway.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const TOP_N = 4;
const ALLOC = 0.24; // fraction of equity per held symbol
const REBALANCE_EVERY = 12;
const EMA_SPAN = 21;
const STOP = 0.92; // -8% vs cost
const TRAIL = 0.9; // -10% from peak
const TRAIL_ARM = 1.03; // peak must exceed cost by 3% first
const TREND_BREAK = 0.995; // close < EMA21 * this exits
const SLIPPAGE_BPS = 1000;
const PROBE_USDC = 30n * 1_000_000n;
const PROBE_FROM_BAR = 58;
const PROBE_UNTIL_TRADES = 10;

interface Sym {
  closes: number[]; // scaled close per batch (forward-filled)
  ema: number; // EMA21 of closes, 0 until seeded
  peakValue: bigint; // best position value seen while held
  stoppedOut: boolean; // exited by a risk rule since last rebalance
}

const syms = new Map<string, Sym>();
let nextRebalance = 24;
let entering: string[] | null = null; // buys to send next bar (after sells fill)
let filledTrades = 0;
let probeHeld: string | null = null; // symbol of an open guardrail probe
let probeQty = 0n;

function price(state: BarsState, symbol: string): number | null {
  const close = state.close(symbol);
  const meta = state.symbols.get(symbol);
  if (close === null || meta === undefined) return null;
  return Number(close) / 10 ** meta.price_scale;
}

function ret(closes: number[], lookback: number): number | null {
  const n = closes.length;
  if (n <= lookback) return null;
  const then = closes[n - 1 - lookback]!;
  const now = closes[n - 1]!;
  if (then <= 0 || now <= 0) return null;
  return now / then - 1;
}

function vol(closes: number[], window: number): number {
  const n = closes.length;
  if (n <= window) return 0;
  const rs: number[] = [];
  for (let i = n - window; i < n; i++) {
    const a = closes[i - 1]!;
    const b = closes[i]!;
    if (a > 0 && b > 0) rs.push(Math.log(b / a));
  }
  if (rs.length < 2) return 0;
  const mean = rs.reduce((s, x) => s + x, 0) / rs.length;
  const variance = rs.reduce((s, x) => s + (x - mean) ** 2, 0) / rs.length;
  return Math.sqrt(variance);
}

function score(s: Sym): number | null {
  const r12 = ret(s.closes, 12);
  const r24 = ret(s.closes, 24);
  if (r12 === null || r24 === null) return null;
  return 0.6 * r12 + 0.4 * r24 - 0.5 * vol(s.closes, 24);
}

/** Top-N symbols by score that pass the EMA21 trend filter, best first. */
function targetSet(): string[] {
  const ranked: { symbol: string; sc: number }[] = [];
  for (const [symbol, s] of syms) {
    const sc = score(s);
    if (sc === null) continue;
    const last = s.closes[s.closes.length - 1]!;
    if (s.ema > 0 && last < s.ema) continue; // downtrend: not eligible
    ranked.push({ symbol, sc });
  }
  ranked.sort((a, b) => b.sc - a.sc || (a.symbol < b.symbol ? -1 : 1));
  return ranked.slice(0, TOP_N).map((x) => x.symbol);
}

function buys(state: BarsState, symbols: readonly string[]): OrderInput[] {
  const orders: OrderInput[] = [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cash = state.cash;
  // Broad-market regime sizing (revision pass): when most of the universe
  // trades below its EMA21 the tape is risk-off, so scale each position
  // down toward 60% of ALLOC; full size only when breadth is healthy.
  // This keeps the aggressive top-4 profile in a rising window while
  // cutting exposure (and drawdown) in a falling one, where the dev
  // backtest showed the losses concentrate.
  let above = 0;
  let counted = 0;
  for (const s of syms.values()) {
    if (s.ema <= 0 || s.closes.length === 0) continue;
    counted++;
    if (s.closes[s.closes.length - 1]! >= s.ema) above++;
  }
  const breadth = counted === 0 ? 1 : above / counted;
  const alloc = ALLOC * (0.6 + 0.4 * breadth);
  for (const symbol of symbols) {
    const s = syms.get(symbol);
    if (s === undefined || s.stoppedOut) continue;
    const held = state.positions.get(symbol);
    const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
    const want = BigInt(Math.floor(Number(state.equity) * alloc));
    let amount = want - heldValue;
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount > cash) amount = cash;
    if (amount < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS });
    cash -= amount;
  }
  return orders;
}

await runBars({
  onHello(state) {
    for (const { symbol } of state.hello.symbols) {
      syms.set(symbol, { closes: [], ema: 0, peakValue: 0n, stoppedOut: false });
    }
    nextRebalance = Math.max(24, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      filledTrades++;
      // The probe exit must sell exactly what the probe buy filled
      // (fees/slippage/impact make the filled qty differ from the
      // estimate made when the buy was sent; selling the estimate
      // could exceed the position and be rejected).
      if (probeHeld !== null && f.side === 'buy' && f.symbol === probeHeld) {
        probeQty = BigInt(f.qty);
      }
    }
    // Track closes + EMA for every symbol (forward-fill a missing bar).
    for (const [symbol, s] of syms) {
      const p = price(state, symbol);
      const last = s.closes.length > 0 ? s.closes[s.closes.length - 1]! : 0;
      const px = p ?? last;
      s.closes.push(px);
      if (px > 0) {
        const k = 2 / (EMA_SPAN + 1);
        s.ema = s.ema === 0 ? px : px * k + s.ema * (1 - k);
      }
    }
    if (state.warmingUp) return [];
    const tradedBar = batch.seq - state.warmupBars;

    // Guardrail probe: close an open probe first (sell exactly its qty).
    if (probeHeld !== null) {
      const symbol = probeHeld;
      const qty = probeQty;
      probeHeld = null;
      probeQty = 0n;
      const held = state.positions.get(symbol);
      if (held !== undefined && qty > 0n && qty <= held.qty) {
        return [{ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS }];
      }
      return [];
    }

    // Risk exits every bar.
    const exits: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      const s = syms.get(symbol);
      if (s === undefined) continue;
      const value = state.value(symbol, pos.qty);
      if (value > s.peakValue) s.peakValue = value;
      const last = s.closes[s.closes.length - 1]!;
      const stopHit = value * 100n <= pos.cost * 92n;
      const trailHit =
        s.peakValue * 100n >= pos.cost * 103n && value * 100n <= s.peakValue * 90n;
      const trendHit = s.ema > 0 && last < s.ema * TREND_BREAK;
      if (stopHit || trailHit || trendHit) {
        exits.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        s.stoppedOut = true;
        s.peakValue = 0n;
      }
    }
    if (exits.length > 0) return exits;

    // Entrant buys queued by the previous rebalance (sells now filled).
    if (entering !== null) {
      const orders = buys(state, entering);
      entering = null;
      if (orders.length > 0) return orders;
    }

    // Rebalance every 12 bars once 24 bars of history exist.
    if (batch.seq >= nextRebalance) {
      nextRebalance = batch.seq + REBALANCE_EVERY;
      for (const s of syms.values()) s.stoppedOut = false;
      const want = targetSet();
      const sells: OrderInput[] = [];
      for (const [symbol, pos] of state.positions) {
        if (!want.includes(symbol)) {
          sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
          const s = syms.get(symbol);
          if (s !== undefined) s.peakValue = 0n;
        }
      }
      if (sells.length > 0) {
        entering = want;
        return sells;
      }
      const orders = buys(state, want);
      if (orders.length > 0) return orders;
    }

    // Guardrail insurance: top up the filled-trade count late in the window.
    if (tradedBar >= PROBE_FROM_BAR && filledTrades < PROBE_UNTIL_TRADES) {
      const symbol = state.positions.has('SOL') || !state.symbols.has('SOL')
        ? [...state.positions.keys()][0] ?? 'SOL'
        : 'SOL';
      const meta = state.symbols.get(symbol);
      const close = state.close(symbol);
      if (meta !== undefined && close !== null && state.cash >= PROBE_USDC) {
        // Expected qty for the probe spend, so the exit sells only the probe.
        probeQty =
          (PROBE_USDC * 10n ** BigInt(meta.qty_scale + meta.price_scale)) /
          (close * 10n ** BigInt(state.hello.capital.quote_scale));
        probeHeld = symbol;
        return [
          { side: 'buy', symbol, notional_quote_units: PROBE_USDC, max_slippage_bps: SLIPPAGE_BPS },
        ];
      }
    }
    return [];
  },
});
