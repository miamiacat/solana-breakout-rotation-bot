/**
 * Breakout Rotation (b2) — Aggressive Momentum Rotation Bot
 * Protocol: agent-fun/bars-replay/v1
 *
 * Strategy:
 *   Concentrates capital into the fastest-moving `topN = 4` leaders using a
 *   front-weighted 6/12/24-bar momentum score with light volatility dampening
 *   (`volPenalty = 2`), a permissive selection floor (`scoreFloor = -0.005`),
 *   and rank hysteresis (`topN + 1` buffer when score > 0) to stay with trends.
 *
 * Regime-Gated Exposure:
 *   Beats passive buy-and-hold by throttling gross exposure to market breadth
 *   (`med12`, median 12-bar return): `clamp(0.30 + 15 * med12, 0.15, 1)`. It
 *   reduces risk to a 15% foothold in downtrends while ramping swiftly to full
 *   concentration in the top 4 leaders (up to 25% each) during breakouts.
 *
 * Fee & Impact Awareness:
 *   Controls fees and constant-product pool impact via infrequent rebalancing
 *   (every 12 bars from bar 12, letting 24-bar momentum form first), a 6% of equity no-trade band, rank hysteresis,
 *   two-phase sell-then-buy execution, strict `weightRoom`/cash/min-notional
 *   caps (`max_slippage_bps = 500`), and per-bar stop-loss / crash exits.
 *
 * Determinism:
 *   Erasable TypeScript using only the vendor shim. No Date, Math.random,
 *   process.env, fs, or network; all tie-breaks use ascending ASCII symbol order.
 */

import { runBars, BPS, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const CONFIG = {
  name: 'Breakout Rotation',
  topN: 4,
  w6: 0.5,
  w12: 0.3,
  w24: 0.2,
  volPenalty: 2,
  expoBase: 0.3,
  expoK: 15,
  expoFloor: 0.15,
  scoreFloor: -0.005,
  stopPct: 0.05,
  crashRet: -0.055,
  probeUsd: 50,
  firstRebalance: 12,
  rebalanceEvery: 12,
  bandFrac: 0.06,
  maxWeight: 0.25,
  volWindow: 12,
  maxSlippageBps: 500,
  minTradesLiveSeq: 60,
  minTradesTarget: 8,
  minTradesCooldown: 3,
} as const;

interface SymbolScore {
  readonly symbol: string;
  readonly score: number;
  readonly ret1: number;
  readonly ret12: number;
}

interface PlannedBuy {
  readonly symbol: string;
  readonly notional: bigint;
  readonly isNew: boolean;
  readonly rank: number;
}

const mem = {
  universe: [] as string[],
  history: new Map<string, number[]>(),
  entryPrices: new Map<string, number>(),
  filledTrades: 0,
  starterProbeSent: false,
  lastProbeSeq: -1000,
  pendingTargets: null as Map<string, number> | null,
};

// ---------------------------------------------------------------------------
// Deterministic Math & Indicators
// ---------------------------------------------------------------------------

const cmpSym = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const clamp = (v: number, lo: number, hi: number): number => (!Number.isFinite(v) || v < lo ? lo : v > hi ? hi : v);
const minBig = (a: bigint, b: bigint): bigint => (a < b ? a : b);

function scaleBig(base: bigint, frac: number): bigint {
  if (base <= 0n || !Number.isFinite(frac) || frac <= 0) return 0n;
  const scaled = Math.floor(frac * 1_000_000);
  return scaled > 0 ? (base * BigInt(scaled)) / 1_000_000n : 0n;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function toFloatPrice(state: BarsState, sym: string, raw: bigint): number | null {
  const info = state.symbols.get(sym);
  if (info === undefined || raw <= 0n) return null;
  const p = Number(raw) / 10 ** info.price_scale;
  return Number.isFinite(p) && p > 0 ? p : null;
}

function ret(hist: readonly number[] | undefined, h: number): number {
  if (hist === undefined || hist.length < 2) return 0;
  const step = Math.min(h, hist.length - 1);
  const curr = hist[hist.length - 1]!;
  const prev = hist[hist.length - 1 - step]!;
  return prev > 0 && curr > 0 ? curr / prev - 1 : 0;
}

function realizedVol(hist: readonly number[] | undefined, win: number): number {
  if (hist === undefined || hist.length < 3) return 0;
  const start = hist.length - Math.min(win, hist.length - 1);
  const lr: number[] = [];
  for (let i = start; i < hist.length; i++) {
    if (hist[i - 1]! > 0 && hist[i]! > 0) lr.push(Math.log(hist[i]! / hist[i - 1]!));
  }
  if (lr.length < 2) return 0;
  const mean = lr.reduce((s, x) => s + x, 0) / lr.length;
  const variance = lr.reduce((s, x) => s + (x - mean) * (x - mean), 0) / lr.length;
  return Math.sqrt(variance);
}

function rankUniverse(state: BarsState): SymbolScore[] {
  const out: SymbolScore[] = [];
  for (const sym of mem.universe) {
    const raw = state.close(sym);
    if (raw === null || raw <= 0n) continue;
    const hist = mem.history.get(sym);
    const r6 = ret(hist, 6);
    const r12 = ret(hist, 12);
    const r24 = ret(hist, 24);
    const vol = realizedVol(hist, CONFIG.volWindow);
    const rawScore = CONFIG.w6 * r6 + CONFIG.w12 * r12 + CONFIG.w24 * r24;
    const score = CONFIG.volPenalty > 0 ? rawScore / (1 + CONFIG.volPenalty * vol) : rawScore;
    out.push({ symbol: sym, score, ret1: ret(hist, 1), ret12: r12 });
  }
  return out.sort((a, b) => (b.score !== a.score ? b.score - a.score : cmpSym(a.symbol, b.symbol)));
}

// ---------------------------------------------------------------------------
// State Ingestion: Close History, Fills & Entry Prices
// ---------------------------------------------------------------------------

function ingestBatch(state: BarsState, batch: Batch): void {
  // Append latest float close per symbol; repeat last known price if close is null.
  for (const sym of mem.universe) {
    const raw = state.close(sym);
    const price = raw !== null ? toFloatPrice(state, sym, raw) : null;
    let hist = mem.history.get(sym);
    if (price !== null) {
      if (hist === undefined) {
        hist = [];
        mem.history.set(sym, hist);
      }
      hist.push(price);
    } else if (hist !== undefined && hist.length > 0) {
      hist.push(hist[hist.length - 1]!);
    }
  }

  // Count executed fills and maintain cost-weighted entry prices on buy fills.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    mem.filledTrades += 1;
    if (fill.side !== 'buy') continue;

    const fillPrice = toFloatPrice(state, fill.symbol, BigInt(fill.price));
    if (fillPrice === null) continue;
    const pos = state.positions.get(fill.symbol);
    const fillQty = BigInt(fill.qty);
    const prevEntry = mem.entryPrices.get(fill.symbol);
    if (pos !== undefined && pos.qty > fillQty && fillQty > 0n && prevEntry !== undefined) {
      const blended = (Number(pos.qty - fillQty) * prevEntry + Number(fillQty) * fillPrice) / Number(pos.qty);
      mem.entryPrices.set(fill.symbol, Number.isFinite(blended) && blended > 0 ? blended : fillPrice);
    } else {
      mem.entryPrices.set(fill.symbol, fillPrice);
    }
  }

  // Remove closed positions and approximate any unrecorded holding from latest close.
  for (const sym of [...mem.entryPrices.keys()]) {
    if ((state.positions.get(sym)?.qty ?? 0n) <= 0n) mem.entryPrices.delete(sym);
  }
  for (const [sym, pos] of state.positions) {
    if (pos.qty <= 0n || mem.entryPrices.has(sym)) continue;
    const raw = state.close(sym);
    const approx = raw !== null ? toFloatPrice(state, sym, raw) : null;
    if (approx !== null) mem.entryPrices.set(sym, approx);
  }
}

function heldSymbols(state: BarsState): string[] {
  const out: string[] = [];
  for (const [sym, pos] of state.positions) if (pos.qty > 0n) out.push(sym);
  return out.sort(cmpSym);
}

// ---------------------------------------------------------------------------
// Target Portfolio Selection & Order Builders
// ---------------------------------------------------------------------------

function selectTargets(ranked: readonly SymbolScore[], state: BarsState): Map<string, number> {
  const targets = new Map<string, number>();
  const topN = Math.min(CONFIG.topN, state.hello.caps.max_open_positions);
  if (topN <= 0 || ranked.length === 0) return targets;

  const med12 = median(ranked.map((s) => s.ret12));
  const exposure = clamp(CONFIG.expoBase + CONFIG.expoK * med12, CONFIG.expoFloor, 1);
  if (exposure <= 0) return targets;

  const chosen: string[] = [];
  const chosenSet = new Set<string>();

  // Hysteresis: retain held symbols within topN + 1 (score > 0 at rank topN + 1).
  for (let i = 0; i < Math.min(topN + 1, ranked.length) && chosen.length < topN; i++) {
    const item = ranked[i]!;
    if ((state.positions.get(item.symbol)?.qty ?? 0n) <= 0n) continue;
    if (item.score > (i < topN ? CONFIG.scoreFloor : 0)) {
      chosen.push(item.symbol);
      chosenSet.add(item.symbol);
    }
  }
  // Fill remaining slots from topN symbols clearing scoreFloor.
  for (let i = 0; i < Math.min(topN, ranked.length) && chosen.length < topN; i++) {
    const item = ranked[i]!;
    if (!chosenSet.has(item.symbol) && item.score > CONFIG.scoreFloor) {
      chosen.push(item.symbol);
      chosenSet.add(item.symbol);
    }
  }
  if (chosen.length === 0) return targets;

  const capW = Number(state.hello.caps.max_weight_bps) / Number(BPS);
  const w = Math.min(CONFIG.maxWeight, capW, exposure / chosen.length);
  if (w > 0) for (const sym of chosen) targets.set(sym, w);
  return targets;
}

function checkEmergencyExits(state: BarsState): OrderInput[] {
  const sells: OrderInput[] = [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const sym of heldSymbols(state)) {
    const qty = state.positions.get(sym)!.qty;
    const raw = state.close(sym);
    const price = raw !== null ? toFloatPrice(state, sym, raw) : null;
    if (price === null) continue;
    const entry = mem.entryPrices.get(sym);
    const hitStop = entry !== undefined && entry > 0 && price / entry - 1 < -CONFIG.stopPct;
    const hitCrash = ret(mem.history.get(sym), 6) < CONFIG.crashRet;
    if ((hitStop || hitCrash) && qty > 0n && state.value(sym, qty) >= minNotional) {
      sells.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: CONFIG.maxSlippageBps });
    }
  }
  return sells;
}

function planBuys(
  targets: Map<string, number>,
  ranked: readonly SymbolScore[],
  state: BarsState,
  skip: ReadonlySet<string>,
): PlannedBuy[] {
  if (state.equity <= 0n) return [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const bandQuote = scaleBig(state.equity, CONFIG.bandFrac);
  const rankMap = new Map<string, number>(ranked.map((r, i) => [r.symbol, i]));

  const buys: PlannedBuy[] = [];
  for (const sym of [...targets.keys()].sort(cmpSym)) {
    if (skip.has(sym) || (state.close(sym) ?? 0n) <= 0n) continue;
    const w = targets.get(sym) ?? 0;
    if (w <= 0) continue;
    const curQty = state.positions.get(sym)?.qty ?? 0n;
    const curVal = curQty > 0n ? state.value(sym, curQty) : 0n;
    const targetVal = scaleBig(state.equity, w);
    if (targetVal <= curVal || targetVal - curVal <= bandQuote) continue;
    const notional = minBig(targetVal - curVal, state.weightRoom(sym));
    if (notional >= minNotional && notional > 0n) {
      buys.push({ symbol: sym, notional, isNew: curQty <= 0n, rank: rankMap.get(sym) ?? 9999 });
    }
  }
  return buys.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : cmpSym(a.symbol, b.symbol)));
}

function allocateBuys(buys: readonly PlannedBuy[], state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  let slotsLeft = state.hello.caps.max_open_positions - heldSymbols(state).length;
  for (const b of buys) {
    if (b.isNew && slotsLeft <= 0) continue;
    const spend = minBig(b.notional, cashLeft);
    if (spend < minNotional || spend <= 0n) continue;
    orders.push({ side: 'buy', symbol: b.symbol, notional_quote_units: spend, max_slippage_bps: CONFIG.maxSlippageBps });
    cashLeft -= spend;
    if (b.isNew) slotsLeft -= 1;
  }
  return orders;
}

function buildRebalanceOrders(
  targets: Map<string, number>,
  ranked: readonly SymbolScore[],
  state: BarsState,
  skip: ReadonlySet<string>,
  allowBuys: boolean,
): OrderInput[] {
  if (state.equity <= 0n) return [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const bandQuote = scaleBig(state.equity, CONFIG.bandFrac);
  const sells: OrderInput[] = [];

  for (const sym of heldSymbols(state)) {
    if (skip.has(sym) || (state.close(sym) ?? 0n) <= 0n) continue;
    const qty = state.positions.get(sym)!.qty;
    const curVal = state.value(sym, qty);
    const w = targets.get(sym) ?? 0;

    if (w <= 0) {
      // Full liquidation of unchosen holdings (also clears starter probes).
      if (qty > 0n && curVal >= minNotional) {
        sells.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: CONFIG.maxSlippageBps });
      }
      continue;
    }
    const targetVal = scaleBig(state.equity, w);
    if (curVal > targetVal && curVal - targetVal > bandQuote && curVal > 0n) {
      const sellQty = minBig((qty * (curVal - targetVal)) / curVal, qty);
      if (sellQty > 0n && state.value(sym, sellQty) >= minNotional) {
        sells.push({ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: CONFIG.maxSlippageBps });
      }
    }
  }

  if (!allowBuys) return sells;
  const buys = planBuys(targets, ranked, state, skip);
  if (buys.length === 0) return sells;

  // Two-phase: sell first if proceeds, open-position slots, or order cap are needed.
  const totalBuy = buys.reduce((s, b) => s + b.notional, 0n);
  const newCount = buys.reduce((n, b) => n + (b.isNew ? 1 : 0), 0);
  const needsTwoPhase =
    sells.length > 0 &&
    (totalBuy > state.cash ||
      heldSymbols(state).length + newCount > state.hello.caps.max_open_positions ||
      sells.length + buys.length > state.hello.caps.max_orders_per_bar);

  if (needsTwoPhase) {
    mem.pendingTargets = new Map<string, number>(targets);
    return sells;
  }
  return [...sells, ...allocateBuys(buys, state)];
}

function buildStarterProbe(state: BarsState): OrderInput[] {
  const byRet1 = rankUniverse(state).sort((a, b) => (b.ret1 !== a.ret1 ? b.ret1 - a.ret1 : cmpSym(a.symbol, b.symbol)));
  const count = Math.min(CONFIG.topN, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar, byRet1.length);
  const probeQuote = BigInt(CONFIG.probeUsd) * 10n ** BigInt(state.hello.capital.quote_scale);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;

  for (let i = 0; i < count; i++) {
    const sym = byRet1[i]!.symbol;
    const spend = minBig(minBig(probeQuote, state.weightRoom(sym)), cashLeft);
    if (spend < minNotional || spend <= 0n) continue;
    orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: CONFIG.maxSlippageBps });
    cashLeft -= spend;
  }
  return orders;
}

function buildMinTradesProbe(ranked: readonly SymbolScore[], state: BarsState): OrderInput[] {
  const probeQuote = BigInt(CONFIG.probeUsd) * 10n ** BigInt(state.hello.capital.quote_scale);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

  if (heldSymbols(state).length < state.hello.caps.max_open_positions && state.cash >= minNotional) {
    for (const item of ranked) {
      if ((state.positions.get(item.symbol)?.qty ?? 0n) > 0n) continue;
      const spend = minBig(minBig(probeQuote, state.weightRoom(item.symbol)), state.cash);
      if (spend >= minNotional && spend > 0n) {
        return [{ side: 'buy', symbol: item.symbol, notional_quote_units: spend, max_slippage_bps: CONFIG.maxSlippageBps }];
      }
    }
  }
  for (let i = ranked.length - 1; i >= 0; i--) {
    const sym = ranked[i]!.symbol;
    const pos = state.positions.get(sym);
    if (pos === undefined || pos.qty <= 0n) continue;
    const val = state.value(sym, pos.qty);
    if (val < minNotional || val <= 0n) continue;
    const qty = val <= probeQuote ? pos.qty : minBig((pos.qty * probeQuote) / val, pos.qty);
    if (qty > 0n && state.value(sym, qty) >= minNotional) {
      return [{ side: 'sell', symbol: sym, qty, max_slippage_bps: CONFIG.maxSlippageBps }];
    }
  }
  return [];
}

function finalizeOrders(orders: readonly OrderInput[], state: BarsState): OrderInput[] {
  const sells = orders.filter((o) => o.side === 'sell');
  const buys = orders.filter((o) => o.side === 'buy');
  return [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
}

// ---------------------------------------------------------------------------
// Main Replay Loop
// ---------------------------------------------------------------------------

await runBars({
  onHello(state) {
    mem.universe = state.hello.symbols.map((s) => s.symbol).sort(cmpSym);
  },

  onBatch(state, batch) {
    ingestBatch(state, batch);
    if (state.warmingUp) return [];

    const seq = batch.seq;
    const liveSeq = seq - state.warmupBars;
    const isRebalance = seq >= CONFIG.firstRebalance && (seq - CONFIG.firstRebalance) % CONFIG.rebalanceEvery === 0;

    // 1. Emergency stop-loss / crash exits take priority; skip buys this bar.
    const emergencySells = checkEmergencyExits(state);
    if (emergencySells.length > 0) {
      mem.pendingTargets = null;
      if (isRebalance) {
        const ranked = rankUniverse(state);
        const selling = new Set(emergencySells.map((o) => o.symbol));
        const extraSells = buildRebalanceOrders(selectTargets(ranked, state), ranked, state, selling, false);
        return finalizeOrders([...emergencySells, ...extraSells], state);
      }
      return finalizeOrders(emergencySells, state);
    }

    // 2. Starter probe at seq === 1 (or first live bar after warmup) when flat.
    if (!mem.starterProbeSent && seq === Math.max(1, state.warmupBars) && heldSymbols(state).length === 0) {
      mem.starterProbeSent = true;
      return finalizeOrders(buildStarterProbe(state), state);
    }

    // 3. Scheduled rebalance bar.
    if (isRebalance) {
      mem.pendingTargets = null;
      const ranked = rankUniverse(state);
      return finalizeOrders(buildRebalanceOrders(selectTargets(ranked, state), ranked, state, new Set(), true), state);
    }

    // 4. Phase-2 buys deferred from previous bar's sells.
    if (mem.pendingTargets !== null) {
      const pending = mem.pendingTargets;
      mem.pendingTargets = null;
      const buys = planBuys(pending, rankUniverse(state), state, new Set());
      return finalizeOrders(allocateBuys(buys, state), state);
    }

    // 5. Min-trades guardrail late in the run if trade count is still below target.
    if (
      liveSeq >= CONFIG.minTradesLiveSeq &&
      mem.filledTrades < CONFIG.minTradesTarget &&
      seq - mem.lastProbeSeq >= CONFIG.minTradesCooldown
    ) {
      const probe = buildMinTradesProbe(rankUniverse(state), state);
      if (probe.length > 0) {
        mem.lastProbeSeq = seq;
        return finalizeOrders(probe, state);
      }
    }

    return [];
  },
});
