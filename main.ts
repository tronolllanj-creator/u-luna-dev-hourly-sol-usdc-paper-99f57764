// Twelve-hour tide, dip net causal rotation strategy
import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const ROT = 12;
const TOP = 4;
const DIP_EVERY = 3;
const DIP_BPS = -250;
const SLIPPAGE_BPS: number = 150;
const PROBE_START = 54;
const PROBE_NOTIONAL = 300000000n;

const history = new Map<string, number[]>();
const dipEntry = new Map<string, number>();
let barIndex = -1;
let queued: string[] = [];
let ordersSent = 0;
let probe: string | null = null;

function scoreBps(sym: string, look: number): number | null {
  const h = history.get(sym);
  if (!h || h.length <= look) return null;
  return Math.round(10000 * Math.log(h[h.length - 1] / h[h.length - 1 - look]));
}

function sizeBuy(state: BarsState, sym: string, count: number, spent: bigint): bigint {
  const eq = state.equity;
  const maxC1 = (eq * 95n) / 100n / BigInt(count);
  const maxC2 = (eq * 25n) / 100n;
  const maxC3 = state.weightRoom(sym);
  const maxC4 = state.cash > spent ? state.cash - spent : 0n;
  const maxC5 = (maxC4 * 98n) / 100n;

  let amount = maxC1;
  if (maxC2 < amount) amount = maxC2;
  if (maxC3 < amount) amount = maxC3;
  if (maxC5 < amount) amount = maxC5;

  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  return amount >= minNotional ? amount : 0n;
}

await runBars({
  onBatch(state, batch) {
    barIndex++;
    for (const b of batch.bars) {
      let h = history.get(b.symbol);
      if (!h) {
        h = [];
        history.set(b.symbol, h);
      }
      h.push(Number(BigInt(b.c)));
    }

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const sellingSyms = new Set<string>();

    // 2. Exits
    for (const [sym, pos] of state.positions) {
      const val = state.value(sym, pos.qty);
      const dip = dipEntry.has(sym);
      const entryBar = dipEntry.get(sym);
      const heldTime = entryBar !== undefined ? barIndex - entryBar : 0;

      const shouldSell =
        val * 100n <= pos.cost * 94n ||
        (dip && (val * 100n >= pos.cost * 102n || val * 100n <= pos.cost * 96n || heldTime >= 18));

      if (shouldSell) {
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        sellingSyms.add(sym);
        dipEntry.delete(sym);
      }
    }

    let spentThisReply = 0n;

    // 3. Queued buys
    if (queued.length > 0 && orders.length === 0) {
      const buys = queued.filter((sym) => !state.positions.has(sym));
      queued = [];
      if (buys.length > 0) {
        const count = buys.length;
        for (const sym of buys) {
          const notional = sizeBuy(state, sym, count, spentThisReply);
          if (notional > 0n) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
            spentThisReply += notional;
          }
        }
      }
    }

    // 4. Rotation
    if (barIndex >= ROT && barIndex % ROT === 0 && orders.length === 0) {
      const symbols = state.hello.symbols.map((s) => s.symbol);
      const ranked = symbols
        .map((sym) => ({ sym, score: scoreBps(sym, 12) }))
        .filter((x): x is { sym: string; score: number } => x.score !== null && x.score > 0)
        .sort((a, b) => b.score - a.score || a.sym.localeCompare(b.sym));

      const target = ranked.slice(0, TOP).map((x) => x.sym);

      for (const [sym] of state.positions) {
        if (!target.includes(sym) && !dipEntry.has(sym) && !sellingSyms.has(sym)) {
          const pos = state.positions.get(sym);
          if (pos) {
            orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
            sellingSyms.add(sym);
          }
        }
      }

      if (orders.length === 0) {
        const buys = target.filter((sym) => !state.positions.has(sym));
        if (buys.length > 0) {
          const count = buys.length;
          for (const sym of buys) {
            const notional = sizeBuy(state, sym, count, spentThisReply);
            if (notional > 0n) {
              orders.push({ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
              spentThisReply += notional;
            }
          }
        }
      } else {
        queued = target.filter((sym) => !state.positions.has(sym));
      }

      return finalizeOrders(orders);
    }

    // 5. Dip
    if (barIndex >= 6 && barIndex % DIP_EVERY === 0 && orders.length === 0) {
      const symbols = state.hello.symbols.map((s) => s.symbol);
      const cand = symbols
        .map((sym) => ({ sym, score: scoreBps(sym, 6) }))
        .filter((x): x is { sym: string; score: number } => x.score !== null && x.score < DIP_BPS && !state.positions.has(x.sym))
        .sort((a, b) => a.score - b.score || a.sym.localeCompare(b.sym));

      const slots = TOP - state.positions.size;
      if (slots > 0 && cand.length > 0) {
        const selected = cand.slice(0, slots);
        for (const item of selected) {
          const notional = sizeBuy(state, item.sym, TOP, spentThisReply);
          if (notional > 0n) {
            orders.push({ side: 'buy', symbol: item.sym, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
            spentThisReply += notional;
            dipEntry.set(item.sym, barIndex);
          }
        }
        if (orders.length > 0) return finalizeOrders(orders);
      }
    }

    // 6. Probe
    if (orders.length === 0 && barIndex >= PROBE_START && barIndex <= 66 && ordersSent < 10) {
      if (probe && state.positions.has(probe)) {
        const pos = state.positions.get(probe);
        if (pos && !sellingSyms.has(probe)) {
          orders.push({ side: 'sell', symbol: probe, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
          probe = null;
        }
      } else if (!probe) {
        const symbols = state.hello.symbols.map((s) => s.symbol);
        const ranked = symbols
          .map((sym) => ({ sym, score: scoreBps(sym, 12) }))
          .filter((x): x is { sym: string; score: number } => x.score !== null && !state.positions.has(sym))
          .sort((a, b) => b.score - a.score || a.sym.localeCompare(b.sym));

        const symToBuy = ranked.length > 0 ? ranked[0].sym : symbols.filter((s) => !state.positions.has(s))[0];
        if (symToBuy) {
          const notional = PROBE_NOTIONAL;
          if (state.cash - spentThisReply >= notional) {
            orders.push({ side: 'buy', symbol: symToBuy, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
            spentThisReply += notional;
            probe = symToBuy;
          }
        }
      }
    }

    return finalizeOrders(orders);

    function finalizeords(o: OrderInput[]) {
      const maxC = state.hello.caps.max_orders_per_bar;
      const sliced = o.slice(0, maxC);
      ordersSent += sliced.length;
      return sliced;
    }
    function finalizeOrders(o: OrderInput[]) {
      const maxC = state.hello.caps.max_orders_per_bar;
      const sliced = o.slice(0, maxC);
      ordersSent += sliced.length;
      return sliced;
    }
  },
});
