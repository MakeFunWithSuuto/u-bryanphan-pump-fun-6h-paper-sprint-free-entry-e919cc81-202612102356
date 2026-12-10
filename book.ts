// book.ts: everything the bot knows, folded in from the harness's batches (agent-fun/replay/v2).
//
// The bot ships no SDK: this file holds the few protocol types it reads and keeps, per curve, the
// latest recorded reserves, the peak real SOL reserve and a short tape of recent trades; per order,
// what is still in flight; per position, what the latest account says. Everything is BigInt for
// lamports and tokens, and every map is iterated in insertion order, so two runs on the same input
// answer byte for byte alike.

export const LAMPORTS_PER_SOL = 1_000_000_000n;
export const BPS = 10_000n;

export interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  capital: { lamports: string };
  caps: { max_open_positions: number; max_order_bps_of_real_reserve: number; max_orders_per_batch: number };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: string;
    priority_fee_lamports: string;
    failed_tx_bps: number;
  };
}

export interface ChainEvent {
  event: 'TradeEvent' | 'CreateEvent' | 'CompleteEvent';
  mint: string;
  slot: number;
  user: string;
  creator?: string;
  is_buy?: boolean;
  quote_amount?: string;
  token_amount?: string;
  virtual_quote_reserves?: string;
  virtual_token_reserves?: string;
  real_quote_reserves?: string;
  real_token_reserves?: string;
  fee_basis_points?: string;
  creator_fee_basis_points?: string;
}

export interface Fill {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  quote_lamports: string;
  token_amount: string;
}

export interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  fills: Fill[];
  account: { cash_lamports: string; positions: { mint: string; token_amount: string; cost_lamports: string }[] };
}

export interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

/** One recorded trade on a curve's tape. */
export interface Tick {
  slot: number;
  /** Signed SOL into the curve: + for a buy, - for a sell. */
  flow: bigint;
  user: string;
  /** Real SOL reserve right after the trade. */
  rq: bigint;
}

export interface Curve {
  mint: string;
  /** Slot of its CreateEvent; -1 when the bot met the mint first through a trade. */
  createdSlot: number;
  creator: string;
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
  /** Highest real SOL reserve recorded so far. */
  peakRq: bigint;
  complete: boolean;
  trades: number;
  lastSlot: number;
  /** Curve fee (protocol + creator) of the latest trade, in bps. */
  feeBps: bigint;
  tape: Tick[];
  /** The cap table: every wallet's net tokens from the recorded trades, and the slot of its first trade. */
  holders: Map<string, { tokens: bigint; firstSlot: number }>;
}

export interface Holding {
  tokens: bigint;
  cost: bigint;
}

export interface InFlight {
  mint: string;
  side: 'buy' | 'sell';
  quote: bigint;
}

/** How long a curve's tape reaches back, in slots. */
const TAPE_SLOTS = 4_000;

export class Book {
  readonly hello: Hello;
  readonly txFee: bigint;
  readonly curves = new Map<string, Curve>();
  readonly holdings = new Map<string, Holding>();
  readonly inFlight = new Map<string, InFlight>();
  /** Mints holding a finished round trip whose buys spent at least the guardrail's floor. */
  readonly countedMints = new Set<string>();
  /** SOL each mint's open buys spent since it was last flat (for the round-trip count). */
  readonly boughtSinceFlat = new Map<string, bigint>();
  cash: bigint;
  slot = -1;
  seq = -1;
  #nextId = 1;

  constructor(hello: Hello) {
    this.hello = hello;
    this.txFee = BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
    this.cash = BigInt(hello.capital.lamports);
  }

  /** Fold a batch in: fills first, then the account, then the slot's events. */
  apply(batch: Batch): void {
    this.seq = batch.seq;
    this.slot = batch.slot;
    for (const f of batch.fills) this.#applyFill(f);
    this.cash = BigInt(batch.account.cash_lamports);
    const seen = new Set<string>();
    for (const p of batch.account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens === 0n) continue;
      seen.add(p.mint);
      this.holdings.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
    }
    for (const mint of [...this.holdings.keys()]) if (!seen.has(mint)) this.#flat(mint);
    for (const e of batch.events) this.#applyEvent(e);
  }

  #applyFill(f: Fill): void {
    if (!f.client_id.startsWith('_')) this.inFlight.delete(f.client_id);
    if (f.status === 'filled' && f.side === 'buy') {
      this.boughtSinceFlat.set(f.mint, (this.boughtSinceFlat.get(f.mint) ?? 0n) + BigInt(f.quote_lamports));
    }
  }

  /** A position went flat: a round trip closed. */
  #flat(mint: string): void {
    this.holdings.delete(mint);
    const floor = LAMPORTS_PER_SOL / 100n;
    if ((this.boughtSinceFlat.get(mint) ?? 0n) >= floor) this.countedMints.add(mint);
    this.boughtSinceFlat.delete(mint);
  }

  #applyEvent(e: ChainEvent): void {
    let c = this.curves.get(e.mint);
    if (e.event === 'CreateEvent') {
      if (c !== undefined) return;
      c = {
        mint: e.mint,
        createdSlot: e.slot,
        creator: e.creator ?? e.user,
        vq: BigInt(e.virtual_quote_reserves ?? '0'),
        vt: BigInt(e.virtual_token_reserves ?? '0'),
        rq: 0n,
        rt: BigInt(e.real_token_reserves ?? '0'),
        peakRq: 0n,
        complete: false,
        trades: 0,
        lastSlot: e.slot,
        feeBps: 125n,
        tape: [],
        holders: new Map(),
      };
      this.curves.set(e.mint, c);
      return;
    }
    if (c === undefined) {
      c = { mint: e.mint, createdSlot: -1, creator: '', vq: 0n, vt: 0n, rq: 0n, rt: 0n, peakRq: 0n, complete: false, trades: 0, lastSlot: e.slot, feeBps: 125n, tape: [], holders: new Map() };
      this.curves.set(e.mint, c);
    }
    if (e.event === 'CompleteEvent') {
      c.complete = true;
      c.tape = [];
      return;
    }
    c.vq = BigInt(e.virtual_quote_reserves!);
    c.vt = BigInt(e.virtual_token_reserves!);
    c.rq = BigInt(e.real_quote_reserves!);
    c.rt = BigInt(e.real_token_reserves!);
    if (c.rq > c.peakRq) c.peakRq = c.rq;
    c.trades++;
    c.lastSlot = e.slot;
    c.feeBps = BigInt(e.fee_basis_points ?? '95') + BigInt(e.creator_fee_basis_points ?? '30');
    const amount = BigInt(e.quote_amount ?? '0');
    const tokens = BigInt(e.token_amount ?? '0');
    const h = c.holders.get(e.user);
    if (h === undefined) c.holders.set(e.user, { tokens: e.is_buy ? tokens : -tokens, firstSlot: e.slot });
    else h.tokens += e.is_buy ? tokens : -tokens;
    c.tape.push({ slot: e.slot, flow: e.is_buy ? amount : -amount, user: e.user, rq: c.rq });
    const cut = e.slot - TAPE_SLOTS;
    let drop = 0;
    while (drop < c.tape.length && c.tape[drop]!.slot <= cut) drop++;
    if (drop > 0) c.tape.splice(0, drop);
  }

  /** A fresh client id, unique in the run and never starting with `_`. */
  nextId(): string {
    return `g${this.#nextId++}`;
  }

  /** Remember orders sent so their cash and slots stay reserved until their fills come back. */
  record(orders: Order[]): void {
    for (const o of orders) this.inFlight.set(o.client_id, { mint: o.mint, side: o.side, quote: o.side === 'buy' ? BigInt(o.quote_lamports!) : 0n });
  }

  /** Cash less what in-flight orders will take (buy amounts and every tx fee). */
  freeCash(): bigint {
    let free = this.cash;
    for (const o of this.inFlight.values()) free -= this.txFee + o.quote;
    return free;
  }

  /** Mints held plus mints with a buy in flight: what counts against max_open_positions. */
  openMints(): Set<string> {
    const s = new Set<string>(this.holdings.keys());
    for (const o of this.inFlight.values()) if (o.side === 'buy') s.add(o.mint);
    return s;
  }

  hasInFlight(mint: string, side: 'buy' | 'sell'): boolean {
    for (const o of this.inFlight.values()) if (o.mint === mint && o.side === side) return true;
    return false;
  }

  /** The most this reply's buys on the mint may spend together. */
  buyCap(c: Curve): bigint {
    return (c.rq * BigInt(this.hello.caps.max_order_bps_of_real_reserve)) / BPS;
  }

  /** SOL a full sell of `tokens` would bring at the curve's recorded reserves, curve fees off. */
  sellValue(c: Curve, tokens: bigint): bigint {
    if (c.vq === 0n || tokens === 0n) return 0n;
    const gross = (c.vq * tokens) / (c.vt + tokens);
    return gross - (gross * c.feeBps) / BPS;
  }

  /** Cash plus every holding at its sell value. */
  equity(): bigint {
    let e = this.cash;
    for (const [mint, h] of this.holdings) {
      const c = this.curves.get(mint);
      if (c !== undefined) e += this.sellValue(c, h.tokens);
    }
    return e;
  }
}

/**
 * Share (bps) of the tokens held by wallets that first traded within `launchSlots` of the
 * CreateEvent: the launch bundle and its snipers. When they still sit on most of the supply deep
 * into the curve, they can dump it all in one slot, faster than an order can get out.
 */
export function launchShareBps(c: Curve, launchSlots: number): bigint {
  let all = 0n;
  let early = 0n;
  for (const h of c.holders.values()) {
    if (h.tokens <= 0n) continue;
    all += h.tokens;
    if (h.firstSlot - c.createdSlot <= launchSlots) early += h.tokens;
  }
  return all === 0n ? BPS : (early * BPS) / all;
}

/** The tape over the last `window` slots, summarised. */
export interface Flow {
  net: bigint;
  buys: number;
  sells: number;
  buyers: number;
  /** Largest single wallet's share of the window's buy SOL, in bps. */
  topBuyerBps: bigint;
  /** Real SOL reserve at the start of the window (before its first trade). */
  rqStart: bigint;
  /** Highest real SOL reserve inside the window. */
  rqHigh: bigint;
  /** Largest single sell and all sells in the window, in lamports. */
  maxSell: bigint;
  sellVol: bigint;
}

export function flowOf(c: Curve, now: number, window: number): Flow {
  const from = now - window;
  let net = 0n;
  let buys = 0;
  let sells = 0;
  let buyVol = 0n;
  let rqStart = -1n;
  let rqHigh = 0n;
  let maxSell = 0n;
  let sellVol = 0n;
  const byBuyer = new Map<string, bigint>();
  for (let i = 0; i < c.tape.length; i++) {
    const t = c.tape[i]!;
    if (t.slot <= from) continue;
    if (rqStart < 0n) rqStart = i > 0 ? c.tape[i - 1]!.rq : t.rq - t.flow;
    net += t.flow;
    if (t.rq > rqHigh) rqHigh = t.rq;
    if (t.flow > 0n) {
      buys++;
      buyVol += t.flow;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0n) + t.flow);
    } else {
      sells++;
      sellVol -= t.flow;
      if (-t.flow > maxSell) maxSell = -t.flow;
    }
  }
  let top = 0n;
  for (const v of byBuyer.values()) if (v > top) top = v;
  return {
    net,
    buys,
    sells,
    buyers: byBuyer.size,
    topBuyerBps: buyVol === 0n ? BPS : (top * BPS) / buyVol,
    rqStart: rqStart < 0n ? c.rq : rqStart,
    rqHigh,
    maxSell,
    sellVol,
  };
}
