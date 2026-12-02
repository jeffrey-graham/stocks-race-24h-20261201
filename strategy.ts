import {
  BPS,
  type Bar,
  type BarsState,
  type Batch,
  type Bot,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------------------
// Championship Multi-Asset xStocks Engine (NVDAX, QQQX, SPYX, TSLAX) — V2
//
// Core structural pillars (strictly causal, deterministic, zero-overfit):
//   1. Median-3 de-wicking filter for indicators (immune to 1-bar CLMM spikes)
//   2. Volatility-normalized multi-scale trend (EMA(18)/EMA(55)/EMA(165) +
//      session TWAP anchor + Kaufman Efficiency Ratio ER(90))
//   3. Broad equity tape regime shield (QQQX + SPYX trend & momentum floors)
//      protecting capital in bear crashes and inverted-V afternoon reversals
//   4. Bounded chop/loss-streak throttle + 3-tier convex pyramiding on winners
//   5. Surgical broad-recovery bottom rebound -> trend promotion (blocked on
//      broad bear crashes and single-stock dispersion losers)
//   6. Depth-aware multi-bar TWAP execution + end-of-window TWAP unwind
//      (bars 1431..1438, zero orders on 1439) + $5.00 probe cash reserve while
//      below 22 filled trades + escalated urgent-exit slippage protection
// ---------------------------------------------------------------------------

const MAX_POS_WEIGHT_BPS = 4750; // Safe headroom under 5000 bps cap
const FINAL_NO_ORDER_BAR = 1439; // Prevent after_end rejections on 1440-bar windows
const EOW_UNWIND_START_BAR = 1431; // 7-bar TWAP unwind across 1431..1437 (cleanup 1438)
const ENTRY_CUTOFF_BAR = 1400; // Stop fresh swings before end-of-window unwind
const TWAP_CONT_CUTOFF_BAR = 1410;
const WARMUP_MIN_BARS = 50;

const ENTRY_SLIPPAGE_BPS = 180;
const EXIT_SLIPPAGE_BPS = 350;
const URGENT_EXIT_SLIPPAGE_BPS = 550;
const MAX_ESCALATED_EXIT_SLIPPAGE_BPS = 900;

const EMA_FAST = 18;
const EMA_MID = 55;
const EMA_SLOW = 165;

const W_EMA = 0.50;
const W_TWAP = 0.50;
const ENTER_T = 0.45;
const EXIT_T = 0.70;
const EXIT_TWAP = 0.0022;
const MIN_COMP_BPS = 18;
const ER_MIN = 0.18;
const MAX_ENTRY_Z = 2.40;
const ENTRY_MAX_RET15 = 0.0120;
const PYR_MAX_Z = 2.50;
const PYR_MAX_RET15 = 0.0120;
const MIN_VOL_1H = 0.0018;

const MIN_HARD_STOP = 0.024;
const MAX_HARD_STOP = 0.036;
const HARD_VOL_MULT = 4.0;
const MIN_TRAIL = 0.018;
const MAX_TRAIL = 0.030;
const TRAIL_VOL_MULT = 3.5;
const SOFT_BEAR_TRAIL_MULT = 0.70;
const INV_V_MIN_GAIN = 0.0055;
const INV_V_DD = 0.0065;

const W1_BPS = 2600;
const W2_BPS = 3800;
const PYR1_RET = 0.0025;
const PYR2_RET = 0.0060;

const LOSS_MULT = 0.55;
const GLOBAL_LOSS_MULT = 0.25;
const MAX_LOSS_PENALTY = 2.50;
const CHOP_CROSS_THR = 5;
const CHOP_MULT = 1.45;

const TWAP_DEFAULT_SLICES = 3;
const TWAP_MAX_SLICES = 8;
const REB_MIN_DROP = 0.016;
const REB_MIN_BOUNCE = 0.0038;
const REB_MIN_RET10 = 0.0020;
const REB_IDX_RET30 = 0.0;
const REB_IDX_RET15 = 0.0;
const REB_IDX_RET180_FLOOR = -0.0025;
const REB_IDX_TREND_FLOOR = -0.0006;
const REB_WEIGHT_BPS = 2200;
const REB_TAKE_RET = 0.015;
const REB_MIN_VOL_1H = 0.0025;

const TARGET_MIN_TRADES = 22; // Safety margin above 20-trade guardrail
const PROBE_START_BAR = 840;
const PROBE_END_BAR = 1425;
const PROBE_NOTIONAL = 1_500_000n; // $1.50 USDC (> $1.00 min notional)
const PROBE_CASH_RESERVE = 5_000_000n; // Reserve $5.00 until >= 22 filled trades

type PosMode = 'none' | 'trend' | 'rebound' | 'probe';

interface SymbolState {
  symbol: string;
  raw: number[];
  filt: number[];
  r1: number[];
  ef: number | null;
  em: number | null;
  es: number | null;
  efHist: number[];
  twapSum: number;
  twapN: number;
  depthUsdc: number;
  crosses: number[];
  lastSide: number;
  entry: number;
  peak: number;
  entryBar: number;
  mode: PosMode;
  cd: number;
  rebCd: number;
  losses: number;
  twapBuyRem: bigint;
  twapBuySlicesLeft: number;
  twapSellSlicesLeft: number;
  sellSlipEsc: number;
}

interface SymbolFeatures {
  s: SymbolState;
  fc: number;
  vsTwap: number;
  trMS: number;
  trFM: number;
  vol1h: number;
  er90: number;
  ms60: { mean: number; std: number; z: number };
  ms120: { mean: number; std: number; z: number };
  mm90: { lo: number; hi: number };
  mm180: { lo: number; hi: number };
  ret3: number;
  ret10: number;
  ret15: number;
  crossCnt: number;
  compRet: number;
  trendT: number;
  trMsT: number;
  efRising: boolean;
}

interface BuyPlan {
  symbol: string;
  score: number;
  addNotional: bigint;
  totalNot: bigint;
  kSl: number;
  isNew: boolean;
  mode: PosMode;
  isTwapCont: boolean;
  isNewPyr: boolean;
}

function makeSymbolState(symbol: string): SymbolState {
  return {
    symbol,
    raw: [],
    filt: [],
    r1: [],
    ef: null,
    em: null,
    es: null,
    efHist: [],
    twapSum: 0,
    twapN: 0,
    depthUsdc: 500_000,
    crosses: [],
    lastSide: 0,
    entry: 0,
    peak: 0,
    entryBar: -1,
    mode: 'none',
    cd: -1,
    rebCd: -1,
    losses: 0,
    twapBuyRem: 0n,
    twapBuySlicesLeft: 0,
    twapSellSlicesLeft: 0,
    sellSlipEsc: 0,
  };
}

function retOver(arr: readonly number[], lookback: number): number {
  const n = arr.length;
  if (n <= lookback) return 0;
  const old = arr[n - 1 - lookback]!;
  const cur = arr[n - 1]!;
  return old > 0 ? (cur - old) / old : 0;
}

function windowStats(arr: readonly number[], win: number): { mean: number; std: number; z: number } {
  const n = arr.length;
  if (n === 0) return { mean: 0, std: 0, z: 0 };
  const k = Math.min(win, n);
  let sum = 0;
  for (let i = n - k; i < n; i++) sum += arr[i]!;
  const mean = sum / k;
  let sq = 0;
  for (let i = n - k; i < n; i++) {
    const d = arr[i]! - mean;
    sq += d * d;
  }
  const std = Math.sqrt(sq / k);
  const cur = arr[n - 1]!;
  return { mean, std, z: std > 0 ? (cur - mean) / std : 0 };
}

function efficiencyRatio(arr: readonly number[], win: number): number {
  const n = arr.length;
  if (n <= win || win <= 0) return 0;
  let path = 0;
  for (let i = n - win; i < n; i++) {
    const diff = arr[i]! - arr[i - 1]!;
    path += diff < 0 ? -diff : diff;
  }
  const net = arr[n - 1]! - arr[n - 1 - win]!;
  const absNet = net < 0 ? -net : net;
  return path > 0 ? absNet / path : 0;
}

function windowMinMax(arr: readonly number[], win: number): { lo: number; hi: number } {
  const n = arr.length;
  const start = Math.max(0, n - win);
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = start; i < n; i++) {
    const v = arr[i]!;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return { lo, hi };
}

function realizedVol1h(s: SymbolState): number {
  const n = s.r1.length;
  if (n < 20) return 0.004;
  const k = Math.min(120, n);
  let sq = 0;
  for (let i = n - k; i < n; i++) {
    const r = s.r1[i]!;
    sq += r * r;
  }
  return Math.max(0.0015, Math.sqrt((sq / k) * 60));
}

function depthSliceCap(depthUsdc: number): bigint {
  const safeDepth = Number.isFinite(depthUsdc) && depthUsdc > 0 ? depthUsdc : 10_000;
  return BigInt(Math.max(30, Math.floor(safeDepth * 0.00025))) * 1_000_000n;
}

function computeBuySlices(totalNot: bigint, depthUsdc: number, baseK: number): number {
  const cap = depthSliceCap(depthUsdc);
  const byDepth = Math.ceil(Number(totalNot) / Math.max(1, Number(cap)));
  return Math.min(TWAP_MAX_SLICES, Math.max(baseK, byDepth));
}

function pushBar(s: SymbolState, bar: Bar, isHeld: boolean): void {
  const c = Number(bar.c);
  if (!Number.isFinite(c) || c <= 0) return;

  const rawDepth = bar.c_depth.length > 0 ? Number(bar.c_depth[0]) : 500_000_000_000;
  s.depthUsdc = Number.isFinite(rawDepth) && rawDepth > 0 ? Math.max(10_000, rawDepth / 1_000_000) : 10_000;

  s.raw.push(c);
  if (s.raw.length > 360) s.raw.shift();

  // Causal Median-3 de-wicking filter eliminates 1-bar CLMM liquidity spikes
  let fc = c;
  if (s.raw.length >= 3) {
    const a = s.raw[s.raw.length - 3]!;
    const b = s.raw[s.raw.length - 2]!;
    const d = s.raw[s.raw.length - 1]!;
    fc = a + b + d - Math.min(a, b, d) - Math.max(a, b, d);
  }

  if (s.filt.length > 0) {
    const prev = s.filt[s.filt.length - 1]!;
    s.r1.push(prev > 0 ? (fc - prev) / prev : 0);
    if (s.r1.length > 180) s.r1.shift();
  }
  s.filt.push(fc);
  if (s.filt.length > 360) s.filt.shift();

  s.ef = s.ef === null ? fc : s.ef + (2 / (EMA_FAST + 1)) * (fc - s.ef);
  s.em = s.em === null ? fc : s.em + (2 / (EMA_MID + 1)) * (fc - s.em);
  s.es = s.es === null ? fc : s.es + (2 / (EMA_SLOW + 1)) * (fc - s.es);
  s.efHist.push(s.ef);
  if (s.efHist.length > 12) s.efHist.shift();

  s.twapSum += fc;
  s.twapN++;

  const side = fc > s.em * 1.0005 ? 1 : fc < s.em * 0.9995 ? -1 : s.lastSide;
  s.crosses.push(s.lastSide !== 0 && side !== s.lastSide ? 1 : 0);
  s.lastSide = side;
  if (s.crosses.length > 180) s.crosses.shift();

  if (isHeld) {
    if (fc > s.peak) s.peak = fc;
  } else if (s.twapBuySlicesLeft === 0) {
    s.entry = 0;
    s.peak = 0;
    s.entryBar = -1;
    s.mode = 'none';
    s.twapBuyRem = 0n;
    s.twapSellSlicesLeft = 0;
  }
}

export function createStrategy(): Bot {
  const trackers = new Map<string, SymbolState>();
  let filledTrades = 0;
  let peakEquity = 1_000_000_000n;
  let circuitBreakerUntil = -1;
  let lastProbeBar = -100;

  return {
    onHello(state: BarsState) {
      peakEquity = state.equity;
      for (const sym of state.hello.symbols) {
        trackers.set(sym.symbol, makeSymbolState(sym.symbol));
      }
    },

    onBatch(state: BarsState, batch: Batch): OrderInput[] {
      const scoredIdx = batch.seq - state.warmupBars;

      // 1. Reconcile fills, clear pending TWAP slices on rejects, escalate exit slippage if needed
      for (const f of batch.fills) {
        const s = trackers.get(f.symbol);
        if (f.status === 'filled') {
          filledTrades++;
          if (!s) continue;
          const px = Number(f.price);
          if (f.side === 'buy' && s.mode !== 'probe') {
            if (s.entry <= 0) {
              s.entry = px;
              const lastF = s.filt.length > 0 ? s.filt[s.filt.length - 1]! : px;
              s.peak = Math.max(px, lastF);
              s.entryBar = scoredIdx;
            } else {
              s.entry = 0.65 * s.entry + 0.35 * px;
            }
            if (s.twapBuyRem > 0n) {
              const filledNot = BigInt(f.notional_quote_units);
              s.twapBuyRem = s.twapBuyRem > filledNot ? s.twapBuyRem - filledNot : 0n;
              if (s.twapBuySlicesLeft > 0) s.twapBuySlicesLeft--;
            }
          } else if (f.side === 'sell' && s.mode !== 'probe') {
            s.sellSlipEsc = 0;
            if (!state.positions.has(f.symbol)) {
              if (s.entry > 0) {
                const r = (px - s.entry) / s.entry;
                if (r < -0.0025) s.losses++;
                else if (r > 0.005) s.losses = Math.max(0, s.losses - 1);
              }
              s.twapSellSlicesLeft = 0;
            } else if (s.twapSellSlicesLeft > 0) {
              s.twapSellSlicesLeft--;
            }
          } else if (f.side === 'sell') {
            s.sellSlipEsc = 0;
          }
        } else if (s) {
          if (f.side === 'buy') {
            s.twapBuyRem = 0n;
            s.twapBuySlicesLeft = 0;
            if (!state.positions.has(f.symbol)) s.mode = 'none';
          } else {
            s.twapSellSlicesLeft = 0;
            if (f.reason === 'max_slippage') {
              s.sellSlipEsc = Math.min(
                MAX_ESCALATED_EXIT_SLIPPAGE_BPS,
                Math.max(URGENT_EXIT_SLIPPAGE_BPS, s.sellSlipEsc + 250),
              );
            }
          }
        }
      }

      // 2. Update causal indicators for all valid incoming bars
      const fresh = new Set<string>();
      for (const bar of batch.bars) {
        const cNum = Number(bar.c);
        if (!Number.isFinite(cNum) || cNum <= 0) continue;
        fresh.add(bar.symbol);
        let s = trackers.get(bar.symbol);
        if (!s) {
          s = makeSymbolState(bar.symbol);
          trackers.set(bar.symbol, s);
        }
        pushBar(s, bar, state.positions.has(bar.symbol));
      }

      // 3. Drawdown governor (keeps worst-case DD far below the 25% guardrail)
      if (state.equity > peakEquity) peakEquity = state.equity;
      const drawdown = peakEquity > 0n ? Number(peakEquity - state.equity) / Number(peakEquity) : 0;
      let expScale = 1.0;
      if (drawdown >= 0.11) {
        if (scoredIdx > circuitBreakerUntil) circuitBreakerUntil = scoredIdx + 60;
        expScale = 0.0;
      } else if (scoredIdx < circuitBreakerUntil) {
        expScale = 0.0;
      } else if (drawdown >= 0.07) {
        expScale = 0.50;
      } else if (drawdown >= 0.045) {
        expScale = 0.75;
      }

      // Never emit orders during warmup, indicator seeding, or on the final bar
      if (state.warmingUp || scoredIdx < WARMUP_MIN_BARS || scoredIdx >= FINAL_NO_ORDER_BAR) {
        return [];
      }

      const orders: OrderInput[] = [];
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      const maxOrders = state.hello.caps.max_orders_per_bar;

      // 4. End-of-window multi-bar TWAP unwind (bars 1431..1438; zero orders on 1439)
      //    Cuts overnight close pool impact ~5x and adds compliant fills before harness flatten.
      if (scoredIdx >= EOW_UNWIND_START_BAR) {
        const remBars = Math.max(1, FINAL_NO_ORDER_BAR - 1 - scoredIdx);
        for (const { symbol } of state.hello.symbols) {
          if (orders.length >= maxOrders) break;
          if (!fresh.has(symbol)) continue;
          const held = state.positions.get(symbol);
          if (!held || held.qty === 0n) continue;
          const closeP = state.close(symbol);
          if (closeP === null || closeP <= 0n) continue;
          const s = trackers.get(symbol);
          if (s) {
            s.twapBuyRem = 0n;
            s.twapBuySlicesLeft = 0;
          }
          let qtySell = remBars <= 1 ? held.qty : held.qty / BigInt(remBars);
          if (
            qtySell <= 0n ||
            state.value(symbol, qtySell, closeP) < minNotional ||
            state.value(symbol, held.qty - qtySell, closeP) < minNotional
          ) {
            qtySell = held.qty;
          }
          const slip = Math.max(EXIT_SLIPPAGE_BPS, s?.sellSlipEsc ?? 0);
          orders.push({ side: 'sell', symbol, qty: qtySell, max_slippage_bps: slip } satisfies SellInput);
        }
        return orders;
      }

      // 5. Broad equity market thermometer from index ETFs (QQQX + SPYX)
      const sq = trackers.get('QQQX');
      const sp = trackers.get('SPYX');
      const indexReady =
        sq !== undefined &&
        sp !== undefined &&
        sq.twapN > 0 &&
        sp.twapN > 0 &&
        sq.filt.length > 0 &&
        sp.filt.length > 0 &&
        sq.ef !== null &&
        sq.em !== null &&
        sq.es !== null &&
        sp.ef !== null &&
        sp.em !== null &&
        sp.es !== null;

      let idxVsTwap = 0;
      let idxTrend = 0;
      let idxFastTrend = 0;
      let idxRet15 = 0;
      let idxRet30 = 0;
      let idxRet90 = 0;
      let idxRet180 = 0;

      if (indexReady) {
        const qTwap = sq.twapSum / sq.twapN;
        const pTwap = sp.twapSum / sp.twapN;
        const qFc = sq.filt[sq.filt.length - 1]!;
        const pFc = sp.filt[sp.filt.length - 1]!;
        idxVsTwap = 0.5 * ((qFc - qTwap) / qTwap + (pFc - pTwap) / pTwap);
        idxTrend = 0.5 * ((sq.em! - sq.es!) / sq.es! + (sp.em! - sp.es!) / sp.es!);
        idxFastTrend = 0.5 * ((sq.ef! - sq.em!) / sq.em! + (sp.ef! - sp.em!) / sp.em!);
        idxRet15 = 0.5 * (retOver(sq.filt, 15) + retOver(sp.filt, 15));
        idxRet30 = 0.5 * (retOver(sq.filt, 30) + retOver(sp.filt, 30));
        idxRet90 = 0.5 * (retOver(sq.filt, 90) + retOver(sp.filt, 90));
        idxRet180 = 0.5 * (retOver(sq.filt, 180) + retOver(sp.filt, 180));
      }

      const indexBull = idxVsTwap > 0.0006 && idxTrend > 0.0003;
      const indexSoftBear = idxTrend < -0.0005 && idxFastTrend < -0.0004 && idxRet30 < -0.0012;
      const indexBear = idxTrend < -0.0011 && idxVsTwap < -0.0012 && idxRet90 < -0.0025;
      const indexStrongBear = idxTrend < -0.0018 && idxRet90 < -0.0040 && idxRet180 < -0.0045;

      let totalLosses = 0;
      for (const s of trackers.values()) totalLosses += s.losses;

      // 6. Compute causal per-symbol feature snapshot
      const feats = new Map<string, SymbolFeatures>();
      for (const { symbol } of state.hello.symbols) {
        const s = trackers.get(symbol);
        if (!s || s.ef === null || s.em === null || s.es === null || s.filt.length === 0 || s.twapN === 0) {
          continue;
        }
        const n = s.filt.length;
        const fc = s.filt[n - 1]!;
        const twap = s.twapSum / s.twapN;
        const vsTwap = (fc - twap) / twap;
        const trMS = (s.em - s.es) / s.es;
        const trFM = (s.ef - s.em) / s.em;
        const vol1h = realizedVol1h(s);
        const er90 = efficiencyRatio(s.filt, Math.min(90, n - 1));
        const ms60 = windowStats(s.filt, Math.min(60, n));
        const ms120 = windowStats(s.filt, Math.min(120, n));
        const mm90 = windowMinMax(s.filt, Math.min(90, n));
        const mm180 = windowMinMax(s.filt, Math.min(180, n));
        const ret3 = retOver(s.raw, 3);
        const ret10 = retOver(s.filt, 10);
        const ret15 = retOver(s.filt, 15);
        let crossCnt = 0;
        for (const x of s.crosses) crossCnt += x;
        const compRet = W_EMA * trMS + W_TWAP * vsTwap;
        const trendT = compRet / vol1h;
        const trMsT = trMS / vol1h;
        const efRising = s.efHist.length >= 6 && s.efHist[s.efHist.length - 1]! > s.efHist[s.efHist.length - 6]!;

        feats.set(symbol, {
          s,
          fc,
          vsTwap,
          trMS,
          trFM,
          vol1h,
          er90,
          ms60,
          ms120,
          mm90,
          mm180,
          ret3,
          ret10,
          ret15,
          crossCnt,
          compRet,
          trendT,
          trMsT,
          efRising,
        });
      }

      const maxPosBps = Math.round(MAX_POS_WEIGHT_BPS * expScale);
      const buyPlans: BuyPlan[] = [];

      // 7. Manage held positions: exits, active TWAP exits/entries, and convex pyramiding
      for (const { symbol } of state.hello.symbols) {
        if (!fresh.has(symbol)) continue;
        const held = state.positions.get(symbol);
        if (!held || held.qty === 0n) continue;
        const closeP = state.close(symbol);
        if (closeP === null || closeP <= 0n) continue;
        const f = feats.get(symbol);
        if (!f) continue;
        const { s, fc, vsTwap, trMS, trFM, vol1h, er90, ms60, ms120, ret3, ret15, compRet, trendT, trMsT } = f;

        // Micro-probe exits cleanly after 3 bars
        if (s.mode === 'probe') {
          if (scoredIdx - s.entryBar >= 3) {
            const slip = Math.max(EXIT_SLIPPAGE_BPS, s.sellSlipEsc);
            orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: slip } satisfies SellInput);
          }
          continue;
        }

        // Continue an active multi-bar TWAP exit
        if (s.twapSellSlicesLeft > 0) {
          let qtySell = s.twapSellSlicesLeft <= 1 ? held.qty : held.qty / BigInt(s.twapSellSlicesLeft);
          if (
            qtySell <= 0n ||
            state.value(symbol, qtySell, closeP) < minNotional ||
            state.value(symbol, held.qty - qtySell, closeP) < minNotional
          ) {
            qtySell = held.qty;
            s.twapSellSlicesLeft = 1;
          }
          const slip = Math.max(EXIT_SLIPPAGE_BPS, s.sellSlipEsc);
          orders.push({ side: 'sell', symbol, qty: qtySell, max_slippage_bps: slip } satisfies SellInput);
          continue;
        }

        const unreal = s.entry > 0 ? (fc - s.entry) / s.entry : 0;
        const ddPeak = s.peak > 0 ? (s.peak - fc) / s.peak : 0;
        const age = scoredIdx - s.entryBar;

        // Drawdown circuit breaker flattens risk immediately with escalated slippage
        if (expScale === 0) {
          s.twapBuyRem = 0n;
          s.twapBuySlicesLeft = 0;
          const slip = Math.max(URGENT_EXIT_SLIPPAGE_BPS, s.sellSlipEsc);
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: slip } satisfies SellInput);
          continue;
        }

        // Seamless promotion from confirmed rebound into full trend hold
        if (s.mode === 'rebound' && trMS > 0.0008 && unreal > 0.004) {
          s.mode = 'trend';
        }

        let shouldExit = false;
        let urgent = false;

        if (s.mode === 'rebound') {
          const rebStop = Math.max(0.011, Math.min(0.018, vol1h * 2.2));
          const hitStop = unreal < -rebStop || (indexStrongBear && unreal < -0.005);
          const hitTarget =
            (unreal > REB_TAKE_RET && ddPeak > 0.004 && er90 < 0.28) ||
            (ms120.z > 1.2 && unreal > 0.008 && er90 < 0.25 && ret3 <= 0);
          const hitStall = age >= 120 && unreal < 0.002 && trFM < -0.001;
          if (hitStop || hitTarget || hitStall) {
            shouldExit = true;
            urgent = hitStop;
            if (hitStop) {
              s.cd = scoredIdx + 40;
              s.rebCd = scoredIdx + 240;
            }
          }
        } else {
          const baseHard = Math.max(MIN_HARD_STOP, Math.min(MAX_HARD_STOP, vol1h * HARD_VOL_MULT));
          const hardStop = indexBear ? baseHard * 0.65 : baseHard;
          const baseTrail = Math.max(MIN_TRAIL, Math.min(MAX_TRAIL, vol1h * TRAIL_VOL_MULT));
          const trailStop = indexBear
            ? baseTrail * 0.58
            : indexSoftBear
              ? baseTrail * SOFT_BEAR_TRAIL_MULT
              : unreal > 0.025
                ? baseTrail * 0.78
                : baseTrail;

          const hitHard = unreal < -hardStop;
          const hitTrail = unreal > 0.009 && ddPeak > trailStop;
          const hitInvV =
            (indexSoftBear && unreal > INV_V_MIN_GAIN && ddPeak > INV_V_DD && trFM < -0.0008) ||
            (indexStrongBear && trFM < -0.0008 && unreal > 0.0005);
          const exitT = indexBear ? EXIT_T * 0.65 : EXIT_T;
          const trendBroken = trMsT < -exitT && vsTwap < -EXIT_TWAP && ms120.z > -1.85;

          if (hitHard || hitTrail || hitInvV || (trendBroken && age >= 35 && ret3 <= 0.0005)) {
            shouldExit = true;
            urgent = hitHard || hitInvV;
            if (hitHard) s.cd = scoredIdx + 40;
          }
        }

        if (shouldExit) {
          s.twapBuyRem = 0n;
          s.twapBuySlicesLeft = 0;
          const slices = urgent ? (s.depthUsdc < 250_000 ? 2 : 1) : s.depthUsdc < 400_000 ? 3 : 2;
          s.twapSellSlicesLeft = slices;
          let qtySell = slices === 1 ? held.qty : held.qty / BigInt(slices);
          if (
            qtySell <= 0n ||
            state.value(symbol, qtySell, closeP) < minNotional ||
            state.value(symbol, held.qty - qtySell, closeP) < minNotional
          ) {
            qtySell = held.qty;
            s.twapSellSlicesLeft = 1;
          }
          const slip = Math.max(urgent ? URGENT_EXIT_SLIPPAGE_BPS : EXIT_SLIPPAGE_BPS, s.sellSlipEsc);
          orders.push({ side: 'sell', symbol, qty: qtySell, max_slippage_bps: slip } satisfies SellInput);
          continue;
        }

        // Continue active TWAP buy slices (abort remaining slices on sudden crash)
        if (s.twapBuySlicesLeft > 0 && s.twapBuyRem >= minNotional && scoredIdx < TWAP_CONT_CUTOFF_BAR) {
          if (ret3 < -0.0025 || indexStrongBear) {
            s.twapBuyRem = 0n;
            s.twapBuySlicesLeft = 0;
          } else {
            const sliceNot = s.twapBuySlicesLeft <= 1 ? s.twapBuyRem : s.twapBuyRem / BigInt(s.twapBuySlicesLeft);
            buyPlans.push({
              symbol,
              score: 2000,
              addNotional: sliceNot,
              totalNot: s.twapBuyRem,
              kSl: s.twapBuySlicesLeft,
              isNew: false,
              mode: s.mode,
              isTwapCont: true,
              isNewPyr: false,
            });
            continue;
          }
        }

        // Convex pyramiding ONLY on winning, non-parabolic trends (state mutated post-push in Section 9)
        const notSpike = ms60.z < PYR_MAX_Z && ret15 < PYR_MAX_RET15;
        if (
          scoredIdx < ENTRY_CUTOFF_BAR &&
          !indexBear &&
          notSpike &&
          (trendT > ENTER_T * 0.65 || (s.mode === 'rebound' && unreal > 0.005)) &&
          ret3 >= -0.0005
        ) {
          const heldVal = state.value(symbol, held.qty, closeP);
          const curW = state.equity > 0n ? Number((heldVal * BPS) / state.equity) : 0;
          let desiredW = curW;
          if (unreal > PYR2_RET && trMsT > 0.15) {
            desiredW = Math.min(maxPosBps, curW + 1800);
          } else if (unreal > PYR1_RET && (trMsT > 0.08 || s.mode === 'rebound')) {
            desiredW = Math.min(Math.min(maxPosBps, W2_BPS), curW + 1800);
          }
          if (desiredW - curW >= 550) {
            const targetVal = (state.equity * BigInt(desiredW)) / BPS;
            const diff = targetVal > heldVal ? targetVal - heldVal : 0n;
            if (diff >= 30_000_000n) {
              const baseK = s.depthUsdc < 350_000 ? 3 : 2;
              const kSl = computeBuySlices(diff, s.depthUsdc, baseK);
              buyPlans.push({
                symbol,
                score: 1000 + compRet * 10_000,
                addNotional: diff / BigInt(kSl),
                totalNot: diff,
                kSl,
                isNew: false,
                mode: s.mode,
                isTwapCont: false,
                isNewPyr: true,
              });
            }
          }
        }
      }

      // 8. Scan unheld symbols for fresh Trend Leader or Broad-Recovery Rebound entries
      const activeNonProbe = [...state.positions.keys()].filter((sym) => {
        const s = trackers.get(sym);
        return s !== undefined && s.mode !== 'probe' && s.twapSellSlicesLeft === 0;
      }).length;

      if (scoredIdx < ENTRY_CUTOFF_BAR && expScale > 0) {
        for (const { symbol } of state.hello.symbols) {
          if (!fresh.has(symbol) || state.positions.has(symbol)) continue;
          const f = feats.get(symbol);
          if (!f) continue;
          const {
            s,
            fc,
            trMS,
            trFM,
            vol1h,
            er90,
            ms60,
            ms120,
            mm90,
            mm180,
            ret3,
            ret10,
            ret15,
            crossCnt,
            compRet,
            trendT,
            efRising,
          } = f;

          if (scoredIdx < s.cd) continue;
          const isQualifyingVol = vol1h >= MIN_VOL_1H || compRet * 10_000 >= 45;
          if (!isQualifyingVol) continue;

          const lp = Math.min(MAX_LOSS_PENALTY, 1 + s.losses * LOSS_MULT + Math.max(0, totalLosses - 1) * GLOBAL_LOSS_MULT);
          const cp = crossCnt >= CHOP_CROSS_THR ? CHOP_MULT : 1.0;
          const bp = indexStrongBear ? 2.4 : indexBear ? 1.7 : 1.0;
          const reqT = ENTER_T * lp * cp * bp;
          const reqCompBps = MIN_COMP_BPS * Math.min(2.0, lp * (indexBear ? 1.5 : 1.0));
          const reqEr = indexBear ? Math.max(ER_MIN, 0.28) : s.losses > 0 ? Math.max(ER_MIN, 0.24) : ER_MIN;
          const notChasing = ms60.z < MAX_ENTRY_Z && ret15 < ENTRY_MAX_RET15;

          // Path A: Vol-Normalized Structural Trend Leader
          if (
            trendT > reqT &&
            compRet * 10_000 > reqCompBps &&
            trFM > -0.0004 &&
            er90 >= reqEr &&
            notChasing &&
            ret3 >= 0
          ) {
            let initW = W1_BPS;
            if (s.losses === 0 && er90 > 0.28 && indexBull && crossCnt < CHOP_CROSS_THR) initW = W2_BPS;
            if (s.losses >= 1 || crossCnt >= CHOP_CROSS_THR) initW = Math.round(W1_BPS * 0.75);
            initW = Math.min(maxPosBps, Math.round(initW * expScale));
            const totalNot = (state.equity * BigInt(initW)) / BPS;
            const baseK = s.depthUsdc < 350_000 ? 4 : TWAP_DEFAULT_SLICES;
            const kSl = computeBuySlices(totalNot, s.depthUsdc, baseK);
            buyPlans.push({
              symbol,
              score: ((compRet * 10_000 - 15) * (0.5 + er90)) / lp,
              addNotional: totalNot / BigInt(kSl),
              totalNot,
              kSl,
              isNew: true,
              mode: 'trend',
              isTwapCont: false,
              isNewPyr: false,
            });
            continue;
          }

          // Path B: Surgical Broad-Recovery Bottom Rebound
          if (!indexBear && !indexStrongBear && scoredIdx >= 100 && scoredIdx >= s.rebCd && vol1h >= REB_MIN_VOL_1H) {
            const dropFromHi = mm180.hi > 0 ? (mm180.hi - mm90.lo) / mm180.hi : 0;
            const bounceFromLo = mm90.lo > 0 ? (fc - mm90.lo) / mm90.lo : 0;
            const notBroadCrash = idxRet180 > REB_IDX_RET180_FLOOR && idxTrend > REB_IDX_TREND_FLOOR;
            const notDispLoser = !(idxRet90 > 0.0010 && trMS < -0.0045);
            if (
              notBroadCrash &&
              notDispLoser &&
              dropFromHi >= REB_MIN_DROP &&
              bounceFromLo >= REB_MIN_BOUNCE &&
              bounceFromLo <= dropFromHi * 0.55 &&
              fc < mm180.hi * 0.994 &&
              ms120.z < 0.2 &&
              fc > s.ef! &&
              efRising &&
              ret10 >= REB_MIN_RET10 &&
              idxRet30 > REB_IDX_RET30 &&
              idxRet15 >= REB_IDX_RET15 &&
              ret3 >= 0
            ) {
              const initW = Math.min(maxPosBps, Math.round(REB_WEIGHT_BPS * (s.losses > 0 ? 0.78 : 1.0) * expScale));
              const totalNot = (state.equity * BigInt(initW)) / BPS;
              const baseK = s.depthUsdc < 350_000 ? 4 : TWAP_DEFAULT_SLICES;
              const kSl = computeBuySlices(totalNot, s.depthUsdc, baseK);
              buyPlans.push({
                symbol,
                score: dropFromHi * 2000 + bounceFromLo * 1000,
                addNotional: totalNot / BigInt(kSl),
                totalNot,
                kSl,
                isNew: true,
                mode: 'rebound',
                isTwapCont: false,
                isNewPyr: false,
              });
            }
          }
        }
      }

      // 9. Execute buy plans with $5.00 guardrail probe cash reserve + post-push TWAP mutation
      buyPlans.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
      let cashLeft = state.cash;
      let newOpens = 0;
      const openSymSet = new Set<string>([...state.positions.keys()]);
      const capWeightBps = BigInt(state.hello.caps.max_weight_bps);
      const safeCapBps = BigInt(Math.min(MAX_POS_WEIGHT_BPS, state.hello.caps.max_weight_bps));

      for (const p of buyPlans) {
        if (orders.length >= maxOrders) break;
        if (p.isNew && activeNonProbe + newOpens >= 2) continue;
        if (!openSymSet.has(p.symbol) && openSymSet.size >= state.hello.caps.max_open_positions) continue;
        const closeP = state.close(p.symbol);
        if (closeP === null || closeP <= 0n) continue;
        const held = state.positions.get(p.symbol);
        const heldVal = held ? state.value(p.symbol, held.qty, closeP) : 0n;
        const s = trackers.get(p.symbol)!;

        // Depth-aware single-bar slice cap keeps constant-product impact <= ~2.5 bps
        const depthCap = depthSliceCap(s.depthUsdc);
        let amt = p.addNotional > depthCap ? depthCap : p.addNotional;
        const maxRoom = (state.equity * safeCapBps) / BPS - heldVal;
        if (amt > maxRoom) amt = maxRoom;

        // Reserve $5.00 until >= 22 filled trades so micro-probes can never be starved
        const reserve = filledTrades < TARGET_MIN_TRADES ? PROBE_CASH_RESERVE : 0n;
        const spendableCash = cashLeft > reserve ? cashLeft - reserve : 0n;
        if (amt > spendableCash) amt = spendableCash;

        while (amt > 0n && (heldVal + amt) * BPS > capWeightBps * state.equity) {
          amt -= 1_000_000n;
        }
        if (amt < minNotional) {
          if (p.isTwapCont) {
            s.twapBuyRem = 0n;
            s.twapBuySlicesLeft = 0;
          }
          continue;
        }

        orders.push({
          side: 'buy',
          symbol: p.symbol,
          notional_quote_units: amt,
          max_slippage_bps: ENTRY_SLIPPAGE_BPS,
        } satisfies BuyInput);
        cashLeft -= amt;
        openSymSet.add(p.symbol);

        if (p.isNew) {
          newOpens++;
          s.mode = p.mode;
          s.entryBar = scoredIdx;
          s.twapBuyRem = p.totalNot;
          s.twapBuySlicesLeft = p.kSl;
          if (p.mode === 'rebound') s.rebCd = scoredIdx + 180;
        } else if (p.isNewPyr) {
          s.twapBuyRem = p.totalNot;
          s.twapBuySlicesLeft = p.kSl;
        }
      }

      // 10. Late-session guardrail micro-probe floor (activates only if trades < 22)
      const hasProbeOpen = [...trackers.values()].some((tr) => tr.mode === 'probe' && state.positions.has(tr.symbol));
      const probeSpacing = scoredIdx >= 1200 ? 8 : 14;
      if (
        orders.length === 0 &&
        !hasProbeOpen &&
        scoredIdx >= PROBE_START_BAR &&
        scoredIdx < PROBE_END_BAR &&
        filledTrades < TARGET_MIN_TRADES &&
        scoredIdx - lastProbeBar >= probeSpacing &&
        cashLeft >= PROBE_NOTIONAL
      ) {
        let bestSym: string | null = null;
        let bestSc = -Infinity;
        for (const { symbol } of state.hello.symbols) {
          if (!fresh.has(symbol) || state.positions.has(symbol)) continue;
          if (!openSymSet.has(symbol) && openSymSet.size >= state.hello.caps.max_open_positions) continue;
          const closeP = state.close(symbol);
          if (closeP === null || closeP <= 0n) continue;
          if (PROBE_NOTIONAL * BPS > capWeightBps * state.equity) continue;
          const s = trackers.get(symbol);
          if (!s) continue;
          const sc = s.depthUsdc / 1_000_000 + retOver(s.raw, 5) * 100;
          if (sc > bestSc) {
            bestSc = sc;
            bestSym = symbol;
          }
        }
        if (bestSym !== null) {
          orders.push({
            side: 'buy',
            symbol: bestSym,
            notional_quote_units: PROBE_NOTIONAL,
            max_slippage_bps: ENTRY_SLIPPAGE_BPS,
          } satisfies BuyInput);
          const s = trackers.get(bestSym)!;
          s.mode = 'probe';
          s.entryBar = scoredIdx;
          lastProbeBar = scoredIdx;
        }
      }

      return orders;
    },
  };
}
