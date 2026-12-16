// Lantern Ladder — a deterministic Pump.fun paper-trading bot for make.fun
// pumpfun-replay/v2 (10 SOL paper, max 5 open positions, buys capped at 1% of
// a curve's real SOL reserve, >=20 distinct round trips of >=0.01 SOL, max
// drawdown 50%, ranked by net PnL; a prize needs net PnL above holding cash).
//
// What the dev window taught, in plain terms: naive momentum on new curves
// loses money after the ~1.25%-per-side curve fees — most curves fade, and
// the spectacular same-slot bundled launches are already complete before a
// bot can act on the batch that reveals them. The one zone that held up was
// narrower and calmer:
//
//   * a curve that has survived its first minutes (age ~200-900 slots),
//   * with a real reserve of roughly 6-24 SOL (enough money to matter,
//     not so much that the move is already over),
//   * trading within 10% of its all-time peak price (a shallow pullback or
//     a fresh high, not a falling knife and not a vertical spike),
//   * with a gentle 10-trade uptrend (price up 0-30% over 10 trades).
//
// Those entries are taken at the size cap and exited mechanically: take
// profit at +11.5%, cut at -11.5%, and leave after ~380 slots whatever the
// mark says. Small, repeatable, boring — on purpose. The edge, such as it
// is, comes from refusing the other 95% of curves.
//
// Separately, a "guardrail lane" banks the distinct-mints requirement
// cheaply: tiny 0.012 SOL round trips on liquid curves, sold again as soon
// as the buy fills, at most two at a time, until 24 distinct round trips
// are done or in flight. That costs a few thousandths of a SOL in fees and
// means the main lane never has to force a bad trade to satisfy a quota.
//
// Determinism: no clock, no randomness, no environment. Decisions are a
// pure function of the batches received, in batch order, with mint-string
// tie-breaks, so the two harness executions match byte for byte.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- main lane -------------------------------------------------------------
const MAIN_MIN_REAL = 6;
const MAIN_MAX_REAL = 24;
const MAIN_MIN_AGE = 200; // slots since CreateEvent
const MAIN_MAX_AGE = 900;
const MAIN_MIN_DD = 0.9; // price / peak price
const MAIN_MIN_MOM10 = 1.0; // price vs 10 trades ago
const MAIN_MAX_MOM10 = 1.3;
const MAIN_MIN_TRADES = 12;
const MAIN_MIN_BUYERS = 8;
const MAIN_MAX_BUY_SOL = 0.85;
const TAKE_PROFIT = 1.115; // mark / entry-cost ratio
const HARD_STOP = 0.885;
const MAX_HOLD_SLOTS = 380;
const STALE_SLOTS = 220;

// ---- guardrail lane --------------------------------------------------------
const GUARD_TARGET = 24; // distinct round trips to bank
const GUARD_SIZE_SOL = 0.012; // just above the 0.01 SOL round-trip floor
const GUARD_MAX_CONCURRENT = 2;
const GUARD_MIN_REAL = 2.6;
const GUARD_MAX_REAL = 45;

const BUY_SLIPPAGE_BPS = 1000; // wide: in this zone, fills that ran are still the trade
const SELL_SLIPPAGE_BPS = 1200; // exits matter more than the last percent
const CAP_FRACTION = 0.96;

interface Snap {
  slot: number;
  price: number;
  realSol: number;
  buySol: number;
}

interface MintMemory {
  createdSlot: number | null;
  firstSeenSlot: number;
  lastTradeSlot: number;
  trades: number;
  buyers: Set<string>;
  snaps: Snap[];
  peakPrice: number;
  mainEntries: number;
  guardEntries: number;
  cooldownUntilSlot: number;
  failedBuys: number;
}

interface PositionMemory {
  lane: 'main' | 'guard';
  entrySlot: number;
  entryCostSol: number;
}

const memory = new Map<string, MintMemory>();
const held = new Map<string, PositionMemory>();
const roundTripped = new Set<string>();
const boughtBigEnough = new Set<string>();

function mem(mint: string, slot: number): MintMemory {
  let m = memory.get(mint);
  if (m === undefined) {
    m = {
      createdSlot: null,
      firstSeenSlot: slot,
      lastTradeSlot: slot,
      trades: 0,
      buyers: new Set(),
      snaps: [],
      peakPrice: 0,
      mainEntries: 0,
      guardEntries: 0,
      cooldownUntilSlot: -1,
      failedBuys: 0,
    };
    memory.set(mint, m);
  }
  return m;
}

// ---- candidate evaluation --------------------------------------------------
// Returns a rank score (>0) when the mint is a main-lane candidate right
// now, else -1. The score only orders candidates competing for a free slot:
// closer to the peak and a firmer (but not vertical) uptrend rank first.
function mainScore(m: MintMemory, realSol: number, slot: number): number {
  if (m.mainEntries >= 1) return -1;
  if (realSol < MAIN_MIN_REAL || realSol > MAIN_MAX_REAL) return -1;
  const age = slot - (m.createdSlot ?? m.firstSeenSlot);
  if (age < MAIN_MIN_AGE || age > MAIN_MAX_AGE) return -1;
  if (m.trades < MAIN_MIN_TRADES || m.buyers.size < MAIN_MIN_BUYERS) return -1;
  const snaps = m.snaps;
  if (snaps.length < 11 || m.peakPrice <= 0) return -1;
  const last = snaps[snaps.length - 1];
  const dd = last.price / m.peakPrice;
  if (dd < MAIN_MIN_DD) return -1;
  const mom10 = last.price / snaps[snaps.length - 11].price;
  if (mom10 < MAIN_MIN_MOM10 || mom10 > MAIN_MAX_MOM10) return -1;
  // Recent flow must not be dominated by sellers.
  let buyVol = 0;
  let sellVol = 0;
  for (let i = snaps.length - 10; i < snaps.length; i++) {
    if (snaps[i].buySol >= 0) buyVol += snaps[i].buySol;
    else sellVol -= snaps[i].buySol;
  }
  if (sellVol > buyVol * 2.2) return -1;
  return dd + Math.min(mom10 - 1, 0.25) + Math.min(m.buyers.size, 60) / 600;
}

function guardOk(m: MintMemory, realSol: number, slot: number): boolean {
  if (m.guardEntries >= 1 || m.mainEntries >= 1) return false;
  if (realSol < GUARD_MIN_REAL || realSol > GUARD_MAX_REAL) return false;
  const age = slot - (m.createdSlot ?? m.firstSeenSlot);
  if (age < 90 || age > 3600) return false;
  if (m.trades < 14 || m.buyers.size < 10) return false;
  if (m.peakPrice <= 0 || m.snaps.length === 0) return false;
  const dd = m.snaps[m.snaps.length - 1].price / m.peakPrice;
  return dd >= 0.78;
}

// ---- main loop -------------------------------------------------------------
let orderCounter = 0;
const orderLane = new Map<string, 'main' | 'guard'>();

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const orders: OrderInput[] = [];

    // 1) Fills: bookkeeping for entries, exits and round trips.
    for (const f of batch.fills) {
      const m = mem(f.mint, slot);
      if (f.status === 'filled' && f.side === 'buy') {
        const lane = orderLane.get(f.client_id) ?? 'main';
        if (lane === 'main') m.mainEntries += 1;
        else m.guardEntries += 1;
        m.failedBuys = 0;
        const costSol = Number(BigInt(f.quote_lamports)) / LAMPORTS;
        if (costSol >= 0.01) boughtBigEnough.add(f.mint);
        held.set(f.mint, { lane, entrySlot: f.slot, entryCostSol: costSol });
      } else if (f.status === 'filled' && f.side === 'sell') {
        if (boughtBigEnough.has(f.mint)) roundTripped.add(f.mint);
        held.delete(f.mint);
        m.cooldownUntilSlot = Math.max(m.cooldownUntilSlot, slot + 60);
      } else if (f.side === 'buy' && !f.client_id.startsWith('_')) {
        m.failedBuys += 1;
        m.cooldownUntilSlot = Math.max(
          m.cooldownUntilSlot,
          slot + (m.failedBuys >= 2 ? 1200 : 160),
        );
      }
      orderLane.delete(f.client_id);
    }

    // 2) Ingest events.
    const touched = new Set<string>();
    for (const e of batch.events) {
      const m = mem(e.mint, e.slot);
      if (e.event === 'CreateEvent') {
        m.createdSlot = e.slot;
        m.firstSeenSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        m.trades += 1;
        m.lastTradeSlot = e.slot;
        if (e.is_buy) m.buyers.add(e.user);
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const price = vt > 0 ? vq / vt : 0;
        if (price > m.peakPrice) m.peakPrice = price;
        const amountSol = Number(BigInt(e.quote_amount)) / LAMPORTS;
        m.snaps.push({
          slot: e.slot,
          price,
          realSol: Number(BigInt(e.real_quote_reserves)) / LAMPORTS,
          buySol: e.is_buy ? amountSol : -amountSol,
        });
        if (m.snaps.length > 40) m.snaps.splice(0, m.snaps.length - 40);
        touched.add(e.mint);
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // 3) Exits first. Guardrail positions sell as soon as they exist; main
    // positions sell on take-profit, hard stop, time, or a stale curve.
    for (const mint of [...state.positions.keys()].sort()) {
      if (pendingMints.has(mint)) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (holding === undefined || curve === undefined || curve.complete) continue;
      const m = mem(mint, slot);
      const pos = held.get(mint) ?? {
        lane: 'main' as const,
        entrySlot: slot,
        entryCostSol: Number(holding.cost_lamports) / LAMPORTS,
      };
      held.set(mint, pos);
      let sell = pos.lane === 'guard';
      if (!sell) {
        const tokens = Number(holding.token_amount);
        const vt = Number(curve.virtual_token_reserves);
        const mark = vt > 0 ? Number(curve.virtual_quote_reserves) / vt : 0;
        const unitCost = tokens > 0 ? Number(holding.cost_lamports) / tokens : 0;
        const ratio = unitCost > 0 && mark > 0 ? mark / unitCost : 1;
        const heldSlots = slot - pos.entrySlot;
        sell =
          ratio >= TAKE_PROFIT ||
          ratio <= HARD_STOP ||
          heldSlots >= MAX_HOLD_SLOTS ||
          (heldSlots > 40 && slot - m.lastTradeSlot >= STALE_SLOTS);
      }
      if (sell) {
        orderCounter += 1;
        orders.push({
          side: 'sell',
          client_id: `s${orderCounter}`,
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingMints.add(mint);
      }
    }

    // 4) Entries. Main lane first; guardrail lane fills spare capacity.
    let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (freeSlots <= 0) return orders;
    let freeCashSol = Number(state.freeCashLamports()) / LAMPORTS;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;

    interface Candidate { mint: string; s: number; sizeSol: number }
    const mains: Candidate[] = [];
    const guards: string[] = [];
    for (const mint of touched) {
      if (held.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const m = mem(mint, slot);
      if (slot < m.cooldownUntilSlot) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const s = mainScore(m, realSol, slot);
      if (s > 0) {
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const sizeSol = Math.min(MAIN_MAX_BUY_SOL, capSol * CAP_FRACTION);
        if (sizeSol >= 0.012) mains.push({ mint, s, sizeSol });
      } else if (guardOk(m, realSol, slot)) {
        guards.push(mint);
      }
    }
    mains.sort((a, b) => (b.s - a.s) || (a.mint < b.mint ? -1 : 1));
    guards.sort();

    for (const c of mains) {
      if (freeSlots <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (freeCashSol < c.sizeSol + txSol + 0.05) continue;
      orderCounter += 1;
      const clientId = `b${orderCounter}`;
      orderLane.set(clientId, 'main');
      orders.push({
        side: 'buy',
        client_id: clientId,
        mint: c.mint,
        quote_lamports: BigInt(Math.floor(c.sizeSol * LAMPORTS)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pendingMints.add(c.mint);
      freeCashSol -= c.sizeSol + txSol;
      freeSlots -= 1;
    }

    // Guardrail lane: only until the distinct-mint quota is safely banked,
    // counting positions already held or in flight toward it.
    let guardInFlight = 0;
    for (const pos of held.values()) if (pos.lane === 'guard') guardInFlight += 1;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && orderLane.get(p.order.client_id) === 'guard') {
        guardInFlight += 1;
      }
    }
    const distinctInFlight = new Set<string>([...roundTripped, ...held.keys()]).size;
    if (distinctInFlight < GUARD_TARGET) {
      for (const mint of guards) {
        if (freeSlots <= 0 || guardInFlight >= GUARD_MAX_CONCURRENT) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (pendingMints.has(mint)) continue;
        if (freeCashSol < GUARD_SIZE_SOL + txSol + 0.05) break;
        orderCounter += 1;
        const clientId = `g${orderCounter}`;
        orderLane.set(clientId, 'guard');
        orders.push({
          side: 'buy',
          client_id: clientId,
          mint,
          quote_lamports: BigInt(Math.floor(GUARD_SIZE_SOL * LAMPORTS)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pendingMints.add(mint);
        freeCashSol -= GUARD_SIZE_SOL + txSol;
        freeSlots -= 1;
        guardInFlight += 1;
      }
    }
    return orders;
  },
});
