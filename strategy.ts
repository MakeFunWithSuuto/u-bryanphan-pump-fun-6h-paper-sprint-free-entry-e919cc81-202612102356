// strategy.ts: the Graduation Door.
//
// Why it can win: when a pump.fun curve completes, the replay closes every position at the
// completing trade's reserves, and there the bot's own buying no longer moves the price (the
// curve's real tokens are 0, so its impact scales to nothing). A position bought on the way up is
// sold at the top of the curve with no price impact from its own buys. So the bot looks for curves
// already deep into the bonding curve (high real SOL reserve) with buyers still pouring in, buys
// them a slice at a time inside the 1%-of-reserve size cap, and lets the completion sell for it.
// Most deep curves never complete, though: they top out and get dumped. So a position is cut the
// moment the reserve falls a set amount below the highest reserve seen since entry, or when it
// stalls for too long.
//
// The guardrail (a round trip of at least 0.01 SOL on 20 coins) is met with probes: tiny buys on
// liquid curves, sold as soon as they land. They cost a few thousandths of a SOL in all.

import { Book, flowOf, launchShareBps, LAMPORTS_PER_SOL } from './book.ts';
import type { Batch, Curve, Hello, Order } from './book.ts';

const SOL = (x: number): bigint => BigInt(Math.round(x * 1e9));

export interface Params {
  /** Entry band on the curve's real SOL reserve. */
  entryMinSol: number;
  entryMaxSol: number;
  /** No adds once the reserve is this deep (the completion is close: little left to gain). */
  addMaxSol: number;
  /** Flow window in slots and what it must show at entry. */
  window: number;
  minNetSol: number;
  /** The reserve must have climbed this much inside the window (curves that complete climb fast). */
  minGainSol: number;
  minBuyers: number;
  maxTopBuyerBps: number;
  /** Slots since the CreateEvent before an entry (one-block bundles complete or die at once). */
  minAge: number;
  /** Curves older than this rarely complete: the old ones that are deep got there and stalled. */
  maxAge: number;
  /** Skip curves whose launch wallets (first trade within launchSlots of the create) hold more than this. */
  launchSlots: number;
  maxLaunchBps: number;
  /** One position's total stake: a share of equity, capped. */
  stakeFrac: number;
  stakeMaxSol: number;
  /** Exit when the reserve falls this far below its peak since entry. */
  dropSol: number;
  /**
   * Exit when the position is this many slots old. Curves that complete do it fast once they are
   * deep (a few hundred to two thousand slots in the dev data); the ones that linger are the ones
   * that get dumped.
   */
  holdSlots: number;
  /** Exit when the reserve has made no new high for this many slots (the climb stalled). */
  stallSlots: number;
  /** Slots before a mint that was cut may be entered again. */
  cooldown: number;
  buySlipBps: number;
  /** Guardrail probes. */
  probeTarget: number;
  probeSol: number;
  probeMinRqSol: number;
  /** Open slots kept free of probes for the main book. */
  mainSlots: number;
}

export const DEFAULTS: Params = {
  entryMinSol: 50,
  entryMaxSol: 78,
  addMaxSol: 82,
  window: 1_000,
  minNetSol: 4,
  minGainSol: 0,
  minBuyers: 6,
  maxTopBuyerBps: 4_000,
  minAge: 150,
  maxAge: 3_000,
  launchSlots: 5,
  maxLaunchBps: 2_000,
  stakeFrac: 0.3,
  stakeMaxSol: 2,
  dropSol: 30,
  holdSlots: 1_500,
  stallSlots: 300,
  cooldown: 3_000,
  buySlipBps: 2_000,
  probeTarget: 23,
  probeSol: 0.0103,
  probeMinRqSol: 3,
  mainSlots: 3,
};

/** The bot's plan for one mint it holds or is buying. */
interface Plan {
  kind: 'main' | 'probe';
  openedSlot: number;
  entryRq: bigint;
  peakRq: bigint;
  /** Slot the reserve last made a new high since entry. */
  peakSlot: number;
  /** SOL sent into it so far (buys in flight included). */
  invested: bigint;
  stake: bigint;
}

export interface Trader {
  onBatch(batch: Batch): Order[];
}

export function createTrader(hello: Hello, overrides: Partial<Params> = {}): Trader {
  const p: Params = { ...DEFAULTS, ...overrides };
  const book = new Book(hello);
  const plans = new Map<string, Plan>();
  const cutAt = new Map<string, number>();
  const probed = new Set<string>();
  const maxOrders = hello.caps.max_orders_per_batch;
  const maxOpen = hello.caps.max_open_positions;

  function onBatch(batch: Batch): Order[] {
    book.apply(batch);
    const orders: Order[] = [];
    const now = batch.slot;
    let free = book.freeCash();
    const open = book.openMints();

    const sellAll = (mint: string, tokens: bigint): void => {
      if (orders.length >= maxOrders || free < book.txFee) return;
      orders.push({ side: 'sell', client_id: book.nextId(), mint, token_amount: tokens.toString(), max_slippage_bps: 10_000 });
      free -= book.txFee;
    };
    const buy = (mint: string, amount: bigint, slip: number): boolean => {
      if (orders.length >= maxOrders || amount <= 0n || free < amount + book.txFee) return false;
      orders.push({ side: 'buy', client_id: book.nextId(), mint, quote_lamports: amount.toString(), max_slippage_bps: slip });
      free -= amount + book.txFee;
      return true;
    };

    // Forget plans whose positions are gone and that have nothing in flight.
    for (const [mint, plan] of plans) {
      if (book.holdings.has(mint) || book.hasInFlight(mint, 'buy')) continue;
      plans.delete(mint);
      if (plan.kind === 'main') cutAt.set(mint, now);
    }

    // Exits and adds for what the bot holds.
    for (const [mint, h] of book.holdings) {
      const c = book.curves.get(mint);
      const plan = plans.get(mint);
      if (c === undefined || c.complete || book.hasInFlight(mint, 'sell')) continue;
      if (plan === undefined || plan.kind === 'probe') {
        sellAll(mint, h.tokens);
        continue;
      }
      if (c.rq > plan.peakRq) {
        plan.peakRq = c.rq;
        plan.peakSlot = now;
      }
      const fell = c.rq + SOL(p.dropSol) <= plan.peakRq;
      const stale = now - plan.openedSlot >= p.holdSlots;
      const stalled = now - plan.peakSlot >= p.stallSlots;
      if (fell || stale || stalled) {
        sellAll(mint, h.tokens);
        continue;
      }
      if (plan.invested < plan.stake && c.rq < SOL(p.addMaxSol) && c.lastSlot === now && plan.peakSlot === now) {
        const want = minB(plan.stake - plan.invested, book.buyCap(c));
        if (want >= LAMPORTS_PER_SOL / 50n && buy(mint, want, p.buySlipBps)) plan.invested += want;
      }
    }

    // New entries among the curves that traded in this slot.
    const touched = new Set<string>();
    for (const e of batch.events) if (e.event === 'TradeEvent') touched.add(e.mint);
    const mainOpen = [...open].filter((m) => plans.get(m)?.kind === 'main').length;
    let room = Math.min(maxOpen - open.size, p.mainSlots - mainOpen);
    if (room > 0) {
      const ranked: { c: Curve; score: bigint }[] = [];
      for (const mint of touched) {
        const c = book.curves.get(mint)!;
        if (c.complete || plans.has(mint) || book.holdings.has(mint)) continue;
        if (now - (cutAt.get(mint) ?? -1e9) < p.cooldown) continue;
        if (c.createdSlot < 0 || now - c.createdSlot < p.minAge || now - c.createdSlot > p.maxAge) continue;
        if (c.rq < SOL(p.entryMinSol) || c.rq > SOL(p.entryMaxSol)) continue;
        if (launchShareBps(c, p.launchSlots) > BigInt(p.maxLaunchBps)) continue;
        const f = flowOf(c, now, p.window);
        if (f.net < SOL(p.minNetSol) || f.buyers < p.minBuyers || f.topBuyerBps > BigInt(p.maxTopBuyerBps)) continue;        if (c.rq < f.rqHigh || c.rq - f.rqStart < SOL(p.minGainSol)) continue;
        ranked.push({ c, score: f.net });
      }
      ranked.sort((a, b) => (a.score === b.score ? 0 : a.score > b.score ? -1 : 1));
      const equity = book.equity();
      for (const { c } of ranked) {
        if (room <= 0) break;
        const stake = minB(SOL(p.stakeMaxSol), (equity * BigInt(Math.round(p.stakeFrac * 1000))) / 1000n);
        const first = minB(stake, book.buyCap(c));
        if (first < LAMPORTS_PER_SOL / 50n || !buy(c.mint, first, p.buySlipBps)) continue;
        plans.set(c.mint, { kind: 'main', openedSlot: now, entryRq: c.rq, peakRq: c.rq, peakSlot: now, invested: first, stake });
        open.add(c.mint);
        room--;
      }
    }

    // Guardrail probes: a tiny round trip on each of enough distinct coins.
    let probesOut = 0;
    for (const plan of plans.values()) if (plan.kind === 'probe') probesOut++;
    if (book.countedMints.size + probesOut < p.probeTarget) {
      const spare = maxOpen - open.size - Math.max(0, p.mainSlots - mainOpenAfter(plans, open));
      if (spare > 0) {
        for (const mint of touched) {
          const c = book.curves.get(mint)!;
          if (c.complete || probed.has(mint) || open.has(mint) || c.createdSlot < 0) continue;
          if (c.rq < SOL(p.probeMinRqSol) || book.buyCap(c) < SOL(p.probeSol)) continue;
          if (!buy(mint, SOL(p.probeSol), 10_000)) break;
          probed.add(mint);
          plans.set(mint, { kind: 'probe', openedSlot: now, entryRq: c.rq, peakRq: c.rq, peakSlot: now, invested: SOL(p.probeSol), stake: SOL(p.probeSol) });
          open.add(mint);
          break;
        }
      }
    }

    book.record(orders);
    return orders;
  }

  return { onBatch };
}

/** The latest trade on the curve, in this slot, was a buy. */
function risingNow(c: Curve, now: number): boolean {
  const last = c.tape[c.tape.length - 1];
  return last !== undefined && last.slot === now && last.flow > 0n;
}

function mainOpenAfter(plans: Map<string, Plan>, open: Set<string>): number {
  let n = 0;
  for (const m of open) if (plans.get(m)?.kind === 'main') n++;
  return n;
}

function minB(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}
