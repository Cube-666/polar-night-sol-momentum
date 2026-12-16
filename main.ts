// Polar Night SOL Hourly Sprint bot (agent-fun/bars-replay/v1).
//
// Idea: a 72-bar final window is short, so the bot must neither sit in cash
// through a rally (buy-and-hold would win) nor hold the whole universe through
// a slide (buy-and-hold would also win, by losing less than a churned book).
// It therefore holds a concentrated, risk-managed momentum book:
//
//   * Score: multi-horizon momentum (6/12/18 hourly bars, each return scaled
//     by 1/sqrt(horizon) so horizons are comparable), minus a volatility
//     penalty from the last 18 hourly log returns. Smooth, no fitted weights.
//   * Selection: the top 4 symbols whose score is positive, equal weight at
//     about 24.5% of equity each (under the 25% weight cap), so a broad rally
//     is held at near-full exposure while a falling tape parks in cash.
//   * Hysteresis: a held symbol ranked 5th with a near-zero score is kept
//     instead of paying two fees to swap it for a marginal name.
//   * Cadence: first decision after 12 bars of history, then every 8 bars.
//     Hourly rebalancing would donate roughly 15 bps a side to fees/slippage.
//   * Risk: an hourly trailing stop sells a position that falls 4.5% from its
//     highest close since entry, between rebalances.
//   * Guardrail: if fewer than 8 trades have filled by bar 40 (a flat tape
//     where the gate never opened), it rotates into the top 4 at half weight
//     anyway, and again near bar 56 if still short, so the minimum-trades
//     guardrail is met without betting the book on a negative signal.
//
// Protocol: speaks the bars-replay line protocol directly (hello / batch /
// done in, one reply per batch out, echoing seq). Orders decided on a bar
// fill at the next bar's open; a sell's proceeds never fund a same-reply buy,
// so when a rebalance needs both and cash cannot cover the buys, the sells go
// first and the buys follow on the next batch. Deterministic: no clock, no
// environment, no randomness.

import { createInterface } from 'node:readline';

const FIRST_DECISION = 12; // bars of history before the first rebalance
const REBALANCE_EVERY = 8; // bars between rebalances
const TOP_N = 4; // 4 x ~24.5% = near-full exposure, inside the weight cap
const TARGET_WEIGHT = 0.245;
const HORIZONS = [6, 12, 18];
const VOL_PENALTY = 0.7;
const TRAILING_STOP = 0.045;
const MAX_SLIPPAGE_BPS = 300; // tolerate an hourly gap, refuse a wild print
const MIN_TRADES = 8; // competition guardrail
const FORCE_AT = [40, 56]; // bars by which to force rotation if trades lag

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

interface SymbolInfo { symbol: string; price_scale: number; qty_scale: number }

let symbols: SymbolInfo[] = [];
let quoteScale = 6;
let warmupBars = 0;
let minNotional = 0n;
let maxWeightBps = 2500;
let cash = 0n;
let equity = 0n;
let filledTrades = 0;
let orderSeq = 0;
let pendingBuys: { symbol: string; notional: bigint }[] | null = null;
let forcedStage = 0;

const closes = new Map<string, number[]>(); // close history, scaled to plain numbers
const heldQty = new Map<string, bigint>();
const peakClose = new Map<string, number>(); // highest close since entry, per held symbol

function priceOf(symbol: string): number | null {
  const h = closes.get(symbol);
  return h && h.length > 0 ? h[h.length - 1]! : null;
}

/** Value of a held quantity at the latest close, in quote units (float, for sizing only). */
function valueOf(symbol: string, qty: bigint): number {
  const info = symbols.find((s) => s.symbol === symbol);
  const raw = closes.get(symbol);
  if (!info || !raw || raw.length === 0) return 0;
  const closeRaw = raw[raw.length - 1]!;
  return Number(qty) * closeRaw * 10 ** (quoteScale - info.qty_scale);
}

function score(symbol: string): number {
  const h = closes.get(symbol) ?? [];
  const avail = h.length - 1;
  if (avail < 3) return -Infinity;
  let weighted = 0;
  let weights = 0;
  for (const horizon of HORIZONS) {
    const hh = Math.min(horizon, avail);
    if (hh < 3) continue;
    const ret = h[h.length - 1]! / h[h.length - 1 - hh]! - 1;
    const w = 1 / Math.sqrt(hh);
    weighted += (w * ret) / Math.sqrt(hh);
    weights += w;
  }
  if (weights === 0) return -Infinity;
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 18); i < h.length; i++) {
    rets.push(Math.log(h[i]! / h[i - 1]!));
  }
  let vol = 0.01;
  if (rets.length > 2) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  }
  return weighted / weights - VOL_PENALTY * vol;
}

function nextId(): string {
  orderSeq += 1;
  return `pn${orderSeq}`;
}

function sellOrder(symbol: string, qty: bigint): Order {
  return { side: 'sell', client_id: nextId(), symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function buyOrder(symbol: string, notional: bigint): Order {
  return {
    side: 'buy', client_id: nextId(), symbol,
    notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

/** Orders moving the book toward `target` (symbol -> target value in quote units). */
function ordersToward(target: Map<string, number>): Order[] {
  const sells: Order[] = [];
  const buys: { symbol: string; notional: bigint }[] = [];
  const weightCap = (Number(equity) * maxWeightBps) / 10000;
  for (const { symbol } of symbols) {
    const qty = heldQty.get(symbol) ?? 0n;
    const current = valueOf(symbol, qty);
    const want = Math.min(target.get(symbol) ?? 0, weightCap * 0.99);
    const diff = want - current;
    // Only trade a meaningful gap: resizing a held name by a percent or two
    // pays 15 bps a side for no change in exposure worth having.
    if (diff < -0.025 * Number(equity) && qty > 0n && current > 0) {
      const sellQty = diff <= -current * 0.98 ? qty : (qty * BigInt(Math.floor(-diff))) / BigInt(Math.max(1, Math.floor(current)));
      if (sellQty > 0n) sells.push(sellOrder(symbol, sellQty));
    } else if (diff > 0.025 * Number(equity)) {
      const notional = BigInt(Math.floor(diff));
      if (notional >= minNotional) buys.push({ symbol, notional });
    }
  }
  const buyTotal = buys.reduce((a, b) => a + b.notional, 0n);
  if (sells.length > 0 && buyTotal > (cash * 98n) / 100n) {
    pendingBuys = buys; // proceeds land next open; buy then
    return sells;
  }
  return [...sells, ...buys.map((b) => buyOrder(b.symbol, b.notional))];
}

function rebalance(force: boolean): Order[] {
  const scored = symbols
    .map(({ symbol }) => ({ symbol, s: score(symbol) }))
    .filter((x) => Number.isFinite(x.s))
    .sort((a, b) => b.s - a.s);
  let chosen = scored.slice(0, TOP_N).filter((x) => force || x.s > 0).map((x) => x.symbol);
  if (!force) {
    // Hysteresis: keep a held name ranked just outside the cut if its score
    // is only marginally negative, displacing the weakest fresh pick.
    for (const symbol of heldQty.keys()) {
      if (chosen.includes(symbol)) continue;
      const rank = scored.findIndex((x) => x.symbol === symbol);
      if (rank >= 0 && rank < TOP_N + 1 && scored[rank]!.s > -0.003) {
        const fresh = chosen.filter((c) => !heldQty.has(c));
        if (fresh.length > 0) {
          chosen = chosen.filter((c) => c !== fresh[fresh.length - 1]).concat(symbol);
        } else if (chosen.length < TOP_N) {
          chosen.push(symbol);
        }
      }
    }
  }
  const weight = force ? TARGET_WEIGHT / 2 : TARGET_WEIGHT;
  const target = new Map<string, number>();
  for (const symbol of chosen) target.set(symbol, Number(equity) * weight);
  return ordersToward(target);
}

function trailingStops(): Order[] {
  const orders: Order[] = [];
  for (const [symbol, qty] of heldQty) {
    const price = priceOf(symbol);
    if (price === null || qty === 0n) continue;
    const peak = Math.max(peakClose.get(symbol) ?? price, price);
    peakClose.set(symbol, peak);
    if (price / peak - 1 < -TRAILING_STOP) {
      orders.push(sellOrder(symbol, qty));
      peakClose.delete(symbol);
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as Record<string, unknown>;
  if (msg.type === 'hello') {
    symbols = msg.symbols as SymbolInfo[];
    const capital = msg.capital as { quote_scale: number; quote_units: string };
    quoteScale = capital.quote_scale;
    cash = equity = BigInt(capital.quote_units);
    warmupBars = (msg.warmup_bars as number | undefined) ?? 0;
    const fees = msg.fees as { min_notional_quote_units: string };
    minNotional = BigInt(fees.min_notional_quote_units);
    maxWeightBps = (msg.caps as { max_weight_bps: number }).max_weight_bps;
    for (const { symbol } of symbols) closes.set(symbol, []);
  } else if (msg.type === 'batch') {
    const seq = msg.seq as number;
    for (const bar of msg.bars as { symbol: string; c: string }[]) {
      const info = symbols.find((s) => s.symbol === bar.symbol);
      if (!info) continue;
      closes.get(bar.symbol)?.push(Number(BigInt(bar.c)) / 10 ** info.price_scale);
    }
    for (const fill of msg.fills as { status: string }[]) {
      if (fill.status === 'filled') filledTrades += 1;
    }
    const account = msg.account as {
      cash_quote_units: string; equity_quote_units: string;
      positions: { symbol: string; qty: string }[];
    };
    cash = BigInt(account.cash_quote_units);
    equity = BigInt(account.equity_quote_units);
    heldQty.clear();
    for (const p of account.positions) {
      if (BigInt(p.qty) > 0n) heldQty.set(p.symbol, BigInt(p.qty));
    }
    for (const symbol of heldQty.keys()) {
      if (!peakClose.has(symbol)) {
        const price = priceOf(symbol);
        if (price !== null) peakClose.set(symbol, price);
      }
    }

    let orders: Order[] = [];
    const tradeSeq = seq - warmupBars;
    if (tradeSeq >= 0) {
      if (pendingBuys !== null) {
        const buys = pendingBuys;
        pendingBuys = null;
        let budget = (cash * 98n) / 100n;
        for (const b of buys) {
          const notional = b.notional < budget ? b.notional : budget;
          if (notional >= minNotional) {
            orders.push(buyOrder(b.symbol, notional));
            budget -= notional;
          }
        }
      } else if (tradeSeq >= FIRST_DECISION && (tradeSeq - FIRST_DECISION) % REBALANCE_EVERY === 0) {
        orders = rebalance(false);
      } else if (
        forcedStage < FORCE_AT.length &&
        tradeSeq >= FORCE_AT[forcedStage]! &&
        filledTrades < MIN_TRADES
      ) {
        forcedStage += 1;
        orders = rebalance(true);
      } else {
        orders = trailingStops();
      }
    }
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
