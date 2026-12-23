/** Cash-Default Top-3 Momentum: 10-bar Rebalance, EMA16 Gate */
import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

// ── helpers ──────────────────────────────────────────────────────────
// Clamp a fractional bps value to [0, 10000], returning integer basis points.
function clampBps(frac: number): number {
  return frac < 0 ? 0 : frac > 10000 ? 10000 : Math.round(frac);
}

// Scale down amount so impact doesn't exceed maxBps.
function scaleByImpact(amount: bigint, impBps: bigint | null, maxBps = 80): bigint | null {
  if (impBps === null) return amount;
  if (impBps <= BigInt(maxBps)) return amount;
  const s = (amount * BigInt(maxBps)) / impBps;
  return s > 0n ? s : null;
}

// ── EMA ──────────────────────────────────────────────────────────────
function emaArr(data: number[], period: number): number {
  if (data.length === 0) return 0;
  if (data.length < period) return data.reduce((s, v) => s + v, 0) / data.length;
  const k = 2 / (period + 1);
  let prev = data[0];
  for (let i = 1; i < data.length; i++) prev = data[i] * k + prev * (1 - k);
  return prev;
}

// ── strategy state (module-level closure) ───────────────────────────
const closeHistory: Map<string, number[]> = new Map();
const indexHistory: number[] = [];  // time series: mean(price/firstPrice) per bar
let lastRebalSeq = -999;
let firstTradableDone = false;
// Pending target buys for next bar after sells
let pendingBuys: OrderInput[] = [];

await runBars({
  onBatch(state, batch) {
    const hello = state.hello;
    const caps = hello.caps;
    const fees = hello.fees;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: OrderInput[] = [];

    // 1. Accumulate close prices every batch
    for (const symDef of hello.symbols) {
      const sym = symDef.symbol;
      const cl = state.close(sym);
      if (cl !== null) {
        const arr = closeHistory.get(sym) ?? [];
        arr.push(Number(cl) / 10 ** symDef.price_scale);
        closeHistory.set(sym, arr);
      }
    }

    // Build index time-series: push mean over symbols of price/firstPrice
    const barIdxVals: number[] = [];
    for (const symDef of hello.symbols) {
      const c = closeHistory.get(symDef.symbol);
      if (c && c.length > 0) {
        barIdxVals.push(c[c.length - 1] / c[0]);
      }
    }
    if (barIdxVals.length > 0) {
      indexHistory.push(barIdxVals.reduce((a, b) => a + b, 0) / barIdxVals.length);
    }

    // If warming up, no orders
    if (state.warmingUp) return orders;

    const seq = state.seq;

    // ── FIRST PRIORITY: clear pending buys from a previous sell-batch ─
    // Send on the very next bar unconditionally, recomputing each buy
    // capped at 98% of current cash split across pending, with weightRoom & impact.
    if (pendingBuys.length > 0) {
      const nPending = pendingBuys.length;
      if (nPending > 0) {
        const cashShare = (98n * state.cash) / (100n * BigInt(nPending));
        const buys: OrderInput[] = [];
        for (const pBuy of pendingBuys) {
          const sym = pBuy.symbol;
          let spend = cashShare;
          const wr = state.weightRoom(sym);
          if (spend > wr) spend = wr;
          // also cap at the pending buy's notional
          const pAmount = 'notional_quote_units' in pBuy
          ? BigInt(pBuy.notional_quote_units)
          : 0n;
          if (spend > pAmount) spend = pAmount;
          const imp = state.impactBps(sym, spend);
          const adjusted = scaleByImpact(spend, imp);
          if (adjusted === null || adjusted < minNotional) continue;
          buys.push({ side: 'buy', symbol: sym, notional_quote_units: adjusted, max_slippage_bps: 600 });
        }
        pendingBuys = [];
        return buys.slice(0, caps.max_orders_per_bar);
      }
    }

    // ── First tradable bar: equal-weight buy 30% across all symbols ─
    if (!firstTradableDone && seq >= state.warmupBars && seq < 10) {
      firstTradableDone = true;
      const allSyms = hello.symbols.map(s => s.symbol);
      const exposure = (3000n * state.equity) / 10000n;  // FIX: 30% not 0.3%
      const perSym = exposure / BigInt(allSyms.length);
      for (const sym of allSyms) {
        let spend = perSym;
        const wr = state.weightRoom(sym);
        if (spend > wr) spend = wr;
        if (spend < minNotional) continue;
        const imp = state.impactBps(sym, spend);
        const adjusted = scaleByImpact(spend, imp);
        if (adjusted === null || adjusted < minNotional) continue;
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: adjusted, max_slippage_bps: 600 });
      }
      return orders.slice(0, caps.max_orders_per_bar);
    }

    // ── Rebalance every 10 bars after seq >= 10 ────────────────────
    const isRebal = seq >= 10 && (seq - lastRebalSeq) >= 10;
    if (!isRebal) return orders;
    lastRebalSeq = seq;

    // ── Scoring ──────────────────────────────────────────────────────
    interface SC { sym: string; score: number; eligible: boolean }
    const scored: SC[] = [];

    for (const symDef of hello.symbols) {
      const sym = symDef.symbol;
      const closes = closeHistory.get(sym);
      if (!closes || closes.length < 12) {
        scored.push({ sym, score: -Infinity, eligible: false });
        continue;
      }
      const n = closes.length;
      const price = closes[n - 1];
      const ret5 = n >= 6 ? price / closes[n - 6] - 1 : 0;
      const ret11 = n >= 12 ? price / closes[n - 12] - 1 : 0;

      // stdev of last 11 log returns
      const logRets: number[] = [];
      for (let i = Math.max(0, n - 11); i < n - 1; i++) {
        logRets.push(Math.log(closes[i + 1] / closes[i]));
      }
      const m = logRets.reduce((s, v) => s + v, 0) / (logRets.length || 1);
      const sv = Math.sqrt(logRets.reduce((s, v) => s + (v - m) ** 2, 0) / (logRets.length || 1));
      const score = (0.6 * ret5 + 0.4 * ret11) / (sv + 0.002);
      const eligible = price > emaArr(closes, 16) && score > 0;
      scored.push({ sym, score, eligible });
    }

    const eligible = scored.filter(s => s.eligible).sort((a, b) => b.score - a.score);
    const top3 = eligible.slice(0, 3).map(s => s.sym);

    // ── Index trend (FIX #5: time-series of mean ratios vs EMA16) ───
    const idxCur = indexHistory.length > 0 ? indexHistory[indexHistory.length - 1] : 1;
    const idxEma = emaArr(indexHistory.length > 0 ? indexHistory : [1], 16);
    const exposureBps = clampBps(idxCur > idxEma ? 9000 : 3500);

    // ── Target allocation ────────────────────────────────────────────
    const equity = state.equity;
    if (top3.length === 0) {
      // Sell all positions
      for (const [sym, pos] of state.positions) {
        if (pos.qty > 0n) {
          orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: 600 });
        }
      }
      return orders.slice(0, caps.max_orders_per_bar);
    }

    const targetPerRaw = (equity * BigInt(exposureBps)) / 10000n / BigInt(top3.length);
    const perSymMax = (2400n * equity) / 10000n;  // FIX: 24% not 0.24%
    const targetPer = targetPerRaw < perSymMax ? targetPerRaw : perSymMax;
    const noTradeBand = (400n * equity) / 10000n;   // FIX: 4% not 0.04%

    // ── Phase 1: Sells ──────────────────────────────────────────────
    const sells: OrderInput[] = [];
    for (const [sym, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      if (!top3.includes(sym)) {
        // Not in top3: sell entire position
        sells.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: 600 });
        continue;
      }
      const curVal = state.value(sym, pos.qty);
      if (curVal > 0n) {
        const diff = curVal > targetPer ? curVal - targetPer : targetPer - curVal;
        if (diff > noTradeBand && curVal > targetPer) {
          sells.push({ side: 'sell', symbol: sym, qty: (pos.qty * diff) / curVal, max_slippage_bps: 600 });
        }
      }
    }

    // If we have sells, store pending buys and return only sells
    if (sells.length > 0) {
      // Compute target buys for each top3 symbol
      const buys: OrderInput[] = [];
      for (const sym of top3) {
        const pos = state.positions.get(sym);
        const curVal = pos ? state.value(sym, pos.qty) : 0n;
        const need = curVal < targetPer ? targetPer - curVal : 0n;
        if (need <= 0n) continue;
        // 98% of cash, weight room guard
        let spend = (98n * state.cash) / 100n;
        const wr = state.weightRoom(sym);
        if (spend > wr) spend = wr;
        if (spend > need) spend = need;
        if (spend < minNotional) continue;
        const imp = state.impactBps(sym, spend);
        const adjusted = scaleByImpact(spend, imp);
        if (adjusted === null || adjusted < minNotional) continue;
        buys.push({ side: 'buy', symbol: sym, notional_quote_units: adjusted, max_slippage_bps: 600 });
      }
      // Store buys for next bar, return sells now
      pendingBuys = buys.slice(0, caps.max_orders_per_bar);
      return sells.slice(0, caps.max_orders_per_bar);
    }

    // No sells needed — do buys + adjustments directly
    for (const sym of top3) {
      const pos = state.positions.get(sym);
      const curVal = pos ? state.value(sym, pos.qty) : 0n;
      const need = curVal < targetPer ? targetPer - curVal : 0n;
      if (need <= 0n) continue;
      if (need <= noTradeBand) continue;
      let spend = (98n * state.cash) / 100n;
      const wr = state.weightRoom(sym);
      if (spend > wr) spend = wr;
      if (spend > need) spend = need;
      if (spend < minNotional) continue;
      const imp = state.impactBps(sym, spend);
      const adjusted = scaleByImpact(spend, imp);
      if (adjusted === null || adjusted < minNotional) continue;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: adjusted, max_slippage_bps: 600 });
    }

    return orders.slice(0, caps.max_orders_per_bar);
  },
});
