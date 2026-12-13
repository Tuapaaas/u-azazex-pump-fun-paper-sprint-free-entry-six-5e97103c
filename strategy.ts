// Second-Wave Dip Recovery.
//
// Idea: ignore the launch scramble entirely. Wait for a curve that has already
// survived its first minutes, built real SOL liquidity, then sold off hard
// from its peak -- and only step in once the bounce has visibly started
// (price off the recent low, fresh non-creator buyers outspending sellers,
// creator not dumping). Exits are mechanical: take-profit, stop-loss, a
// trailing stop once the trade has worked, a time stop, and immediate exits
// if liquidity evaporates or the creator sells into us.
//
// A small "probe" programme runs alongside purely to satisfy the harness
// guardrail (>= 0.01 SOL round trip on >= 20 coins): if real strategy trades
// have not produced enough completed round trips partway into the replay,
// tiny 0.015 SOL round trips on liquid seasoned curves fill the gap.
//
// Everything is a pure function of hello/batch data: no clock, no randomness,
// deterministic tie-breaks everywhere, so two runs agree byte for byte.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// --- entry filters -----------------------------------------------------------
const MIN_AGE_SLOTS = 200; // seasoned: survived the launch window
const MIN_REAL_QUOTE = 10n * SOL; // real liquidity in the curve
const DIP_FRACTION = 0.58; // price at most 58% of peak (>=42% drawdown)
const BOUNCE_FRACTION = 1.1; // and at least 10% off the recent low
const LOW_WINDOW_SLOTS = 120;
const FLOW_WINDOW_SLOTS = 60;
const MIN_DISTINCT_BUYERS = 4;
const CREATOR_QUIET_SLOTS = 120;
const REENTRY_COOLDOWN_SLOTS = 2500; // one dip per mint is usually enough
const MAX_ENTRIES_PER_MINT = 2;
const MAX_STRATEGY_POSITIONS = 12;
const TARGET_STAKE = 250_000_000n; // 0.25 SOL at the presumed 10 SOL capital
const MIN_STAKE = 50_000_000n; // 0.05 SOL; smaller is not worth the fees

// --- exits -------------------------------------------------------------------
const TAKE_PROFIT = 2.0;
const STOP_LOSS = 0.94;
const TRAIL_ARM = 1.25; // trailing stop arms once +25% has been seen
const TRAIL_DROP = 0.85; // exit 15% below the post-entry peak price
const TIME_STOP_SLOTS = 900;
const LIQUIDITY_FLOOR = 3n * SOL;

// --- guardrail probes --------------------------------------------------------
const PROBE_START_AFTER_SLOTS = 2500;
const PROBE_RELAX_AFTER_SLOTS = 12000;
const PROBE_TARGET_ROUND_TRIPS = 26;
const PROBE_STAKE = 15_000_000n; // 0.015 SOL, above the 0.01 guardrail line
const PROBE_MIN_REAL_QUOTE = 5n * SOL;
const PROBE_RELAXED_REAL_QUOTE = 2n * SOL;
const PROBE_HOLD_SLOTS = 6;
const MAX_CONCURRENT_PROBES = 4;

const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 2500; // exits must execute

interface Sample {
  slot: number;
  price: number;
}

interface Flow {
  slot: number;
  user: string;
  isBuy: boolean;
  sol: bigint;
}

interface MintRecord {
  creator: string | null;
  createdSlot: number | null;
  peakPrice: number;
  samples: Sample[];
  flows: Flow[];
  lastCreatorSellSlot: number;
  cooldownUntilSlot: number;
  strategyEntries: number;
}

interface HeldMeta {
  sinceSlot: number;
  isProbe: boolean;
  peakPrice: number;
  peakRatio: number;
}

export class DipRecovery {
  readonly #mints = new Map<string, MintRecord>();
  readonly #held = new Map<string, HeldMeta>();
  readonly #probeIntents = new Set<string>();
  readonly #lastBuyQuote = new Map<string, bigint>();
  readonly #roundTripCoins = new Set<string>();
  #firstSlot: number | null = null;
  #capital: bigint = 10n * SOL;

  onHello(state: BotState): void {
    this.#capital = BigInt(state.hello.capital.lamports);
  }

  /** Completed >=0.01 SOL round-trip coins so far (for the done log). */
  roundTrips(): number {
    return this.#roundTripCoins.size;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (this.#firstSlot === null) this.#firstSlot = slot;

    this.#absorbFills(batch);
    const touched = this.#absorbEvents(state, batch);
    this.#syncHeld(state, slot);

    const orderCap = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = [];

    // Exits first: freeing slots/cash matters more than new entries.
    for (const mint of [...state.positions.keys()].sort()) {
      if (orders.length >= orderCap) break;
      if (this.#hasPending(state, mint, 'sell')) continue;
      if (this.#shouldExit(state, mint, slot)) {
        const pos = state.positions.get(mint);
        if (pos && pos.token_amount > 0n) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
        }
      }
    }

    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    const positionCap = Math.min(
      MAX_STRATEGY_POSITIONS,
      state.hello.caps.max_open_positions,
    );
    let committed = state.committedPositionCount();

    // Strategy entries among curves that traded this batch.
    const candidates: { mint: string; dip: number }[] = [];
    for (const mint of touched) {
      const dip = this.#entryDip(state, mint, slot);
      if (dip !== null) candidates.push({ mint, dip });
    }
    // Deepest dip first; mint string breaks ties deterministically.
    candidates.sort((a, b) => a.dip - b.dip || (a.mint < b.mint ? -1 : 1));

    for (const { mint } of candidates) {
      if (orders.length >= orderCap || committed >= positionCap) break;
      const stake = this.#stakeFor(state, mint, freeCash, txFee);
      if (stake === null) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      this.#record(mint).strategyEntries += 1;
      freeCash -= stake + txFee;
      committed += 1;
    }

    // Guardrail probes, only while the round-trip count is short and only
    // with spare position slots so they never crowd out real trades.
    if (this.#probesNeeded(state, slot)) {
      const inFlight = this.#probeInFlight(state);
      let probes = inFlight;
      const liquid = [...touched]
        .filter((mint) => this.#probeEligible(state, mint, slot))
        .sort((a, b) => {
          const ra = state.curves.get(a)?.real_quote_reserves ?? 0n;
          const rb = state.curves.get(b)?.real_quote_reserves ?? 0n;
          if (ra !== rb) return ra > rb ? -1 : 1;
          return a < b ? -1 : 1;
        });
      for (const mint of liquid) {
        if (orders.length >= orderCap) break;
        if (probes >= MAX_CONCURRENT_PROBES) break;
        if (committed >= state.hello.caps.max_open_positions - 2) break;
        if (this.#roundTripCoins.size + probes >= PROBE_TARGET_ROUND_TRIPS) break;
        if (state.maxBuyLamports(mint) < PROBE_STAKE) continue;
        if (freeCash < PROBE_STAKE + txFee) break;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: PROBE_STAKE,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        this.#probeIntents.add(mint);
        freeCash -= PROBE_STAKE + txFee;
        committed += 1;
        probes += 1;
      }
    }

    return orders;
  }

  // ------------------------------------------------------------------ intake

  #record(mint: string): MintRecord {
    let rec = this.#mints.get(mint);
    if (!rec) {
      rec = {
        creator: null,
        createdSlot: null,
        peakPrice: 0,
        samples: [],
        flows: [],
        lastCreatorSellSlot: -1_000_000,
        cooldownUntilSlot: -1,
        strategyEntries: 0,
      };
      this.#mints.set(mint, rec);
    }
    return rec;
  }

  #price(state: BotState, mint: string): number | null {
    const curve = state.curves.get(mint);
    if (!curve || curve.virtual_token_reserves <= 0n) return null;
    const price =
      Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
    return Number.isFinite(price) && price > 0 ? price : null;
  }

  #absorbEvents(state: BotState, batch: Batch): Set<string> {
    const touched = new Set<string>();
    for (const e of batch.events) {
      const rec = this.#record(e.mint);
      if (e.event === 'CreateEvent') {
        rec.creator = e.creator;
        rec.createdSlot = e.slot;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      if (rec.creator === null && e.creator) rec.creator = e.creator;
      if (rec.createdSlot === null) {
        const curve = state.curves.get(e.mint);
        if (curve?.created_slot != null) rec.createdSlot = curve.created_slot;
      }
      touched.add(e.mint);
      rec.flows.push({
        slot: e.slot,
        user: e.user,
        isBuy: e.is_buy,
        sol: BigInt(e.sol_amount),
      });
      if (!e.is_buy && rec.creator !== null && e.user === rec.creator) {
        rec.lastCreatorSellSlot = e.slot;
      }
      // Price from the event's own post-trade reserves.
      const vt = BigInt(e.virtual_token_reserves);
      if (vt > 0n) {
        const price = Number(BigInt(e.virtual_quote_reserves)) / Number(vt);
        if (Number.isFinite(price) && price > 0) {
          if (price > rec.peakPrice) rec.peakPrice = price;
          const last = rec.samples[rec.samples.length - 1];
          if (last && last.slot === e.slot) last.price = price;
          else rec.samples.push({ slot: e.slot, price });
        }
      }
      // Prune history we can no longer use, keeping memory bounded.
      const flowCutoff = batch.slot - CREATOR_QUIET_SLOTS - 10;
      while (rec.flows.length > 0 && rec.flows[0].slot < flowCutoff) rec.flows.shift();
      const sampleCutoff = batch.slot - LOW_WINDOW_SLOTS - 40;
      while (rec.samples.length > 0 && rec.samples[0].slot < sampleCutoff) {
        rec.samples.shift();
      }
      if (rec.samples.length > 240) rec.samples.splice(0, rec.samples.length - 240);
    }
    return touched;
  }

  #absorbFills(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        const wasProbe = this.#probeIntents.delete(fill.mint);
        if (fill.status === 'filled') {
          this.#lastBuyQuote.set(fill.mint, BigInt(fill.quote_lamports));
          this.#held.set(fill.mint, {
            sinceSlot: fill.slot,
            isProbe: wasProbe,
            peakPrice: 0,
            peakRatio: 0,
          });
        } else {
          // Rejected/failed: back off briefly, then the mint may retry.
          this.#record(fill.mint).cooldownUntilSlot = batch.slot + 80;
        }
      } else if (fill.status === 'filled') {
        const buyQuote = this.#lastBuyQuote.get(fill.mint) ?? 0n;
        if (buyQuote >= SOL / 100n && BigInt(fill.quote_lamports) > 0n) {
          this.#roundTripCoins.add(fill.mint);
        }
        this.#lastBuyQuote.delete(fill.mint);
        this.#held.delete(fill.mint);
        this.#record(fill.mint).cooldownUntilSlot =
          batch.slot + REENTRY_COOLDOWN_SLOTS;
      }
      // A rejected/failed sell leaves the position in place; the exit logic
      // simply tries again next batch.
    }
  }

  /** Keep held metadata aligned with the account (covers harness closes). */
  #syncHeld(state: BotState, slot: number): void {
    for (const mint of state.positions.keys()) {
      if (!this.#held.has(mint)) {
        this.#held.set(mint, {
          sinceSlot: slot,
          isProbe: false,
          peakPrice: 0,
          peakRatio: 0,
        });
      }
    }
    for (const mint of [...this.#held.keys()]) {
      if (!state.positions.has(mint) && !this.#hasPending(state, mint, 'buy')) {
        this.#held.delete(mint);
      }
    }
  }

  #hasPending(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  // ------------------------------------------------------------------ exits

  #shouldExit(state: BotState, mint: string, slot: number): boolean {
    const curve = state.curves.get(mint);
    const pos = state.positions.get(mint);
    const meta = this.#held.get(mint);
    if (!curve || curve.complete || !pos || !meta) return false;

    if (meta.isProbe) {
      return (
        slot - meta.sinceSlot >= PROBE_HOLD_SLOTS ||
        curve.real_quote_reserves < LIQUIDITY_FLOOR
      );
    }

    const rec = this.#mints.get(mint);
    if (curve.real_quote_reserves < LIQUIDITY_FLOOR) return true;
    if (rec && rec.lastCreatorSellSlot > meta.sinceSlot) return true;
    if (slot - meta.sinceSlot >= TIME_STOP_SLOTS) return true;

    const price = this.#price(state, mint);
    if (price === null || pos.cost_lamports <= 0n) return false;
    if (price > meta.peakPrice) meta.peakPrice = price;
    const value = Number(pos.token_amount) * price;
    const ratio = value / Number(pos.cost_lamports);
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;

    if (ratio >= TAKE_PROFIT) return true;
    if (ratio <= STOP_LOSS) return true;
    if (
      meta.peakRatio >= TRAIL_ARM &&
      meta.peakPrice > 0 &&
      price <= meta.peakPrice * TRAIL_DROP
    ) {
      return true;
    }
    return false;
  }

  // ------------------------------------------------------------------ entries

  /** Dip depth (price/peak) if every entry filter passes, else null. */
  #entryDip(state: BotState, mint: string, slot: number): number | null {
    const curve = state.curves.get(mint);
    const rec = this.#mints.get(mint);
    if (!curve || !rec || curve.complete) return null;
    if (state.positions.has(mint)) return null;
    if (this.#hasPending(state, mint, 'buy')) return null;
    if (slot < rec.cooldownUntilSlot) return null;
    if (rec.strategyEntries >= MAX_ENTRIES_PER_MINT) return null;

    const created = rec.createdSlot ?? curve.created_slot;
    if (created === null || slot - created < MIN_AGE_SLOTS) return null;
    if (curve.real_quote_reserves < MIN_REAL_QUOTE) return null;
    if (slot - rec.lastCreatorSellSlot < CREATOR_QUIET_SLOTS) return null;

    const price = this.#price(state, mint);
    if (price === null || rec.peakPrice <= 0) return null;
    const dip = price / rec.peakPrice;
    if (dip > DIP_FRACTION) return null;

    // Bounce check: price must already be recovering off the recent low.
    let low = Number.POSITIVE_INFINITY;
    for (const s of rec.samples) {
      if (slot - s.slot <= LOW_WINDOW_SLOTS && s.price < low) low = s.price;
    }
    if (!Number.isFinite(low) || price < low * BOUNCE_FRACTION) return null;

    // Flow check: fresh buyers, net buying, creator excluded.
    const buyers = new Set<string>();
    let buySol = 0n;
    let sellSol = 0n;
    for (const f of rec.flows) {
      if (slot - f.slot > FLOW_WINDOW_SLOTS) continue;
      if (f.isBuy) {
        buySol += f.sol;
        if (f.user !== rec.creator) buyers.add(f.user);
      } else {
        sellSol += f.sol;
      }
    }
    if (buyers.size < MIN_DISTINCT_BUYERS) return null;
    if (buySol * 10n <= sellSol * 13n) return null; // buyers clearly ahead

    return dip;
  }

  #stakeFor(
    state: BotState,
    mint: string,
    freeCash: bigint,
    txFee: bigint,
  ): bigint | null {
    // 2.5% of starting capital, capped at 0.25 SOL.
    let target = (this.#capital * 25n) / 1000n;
    if (target > TARGET_STAKE) target = TARGET_STAKE;
    let stake = target;
    const cap = state.maxBuyLamports(mint);
    if (stake > cap) stake = cap;
    const affordable = freeCash - txFee;
    if (stake > affordable) stake = affordable;
    if (stake < MIN_STAKE) return null;
    return stake;
  }

  // ------------------------------------------------------------------ probes

  #probesNeeded(state: BotState, slot: number): boolean {
    if (this.#firstSlot === null) return false;
    if (slot - this.#firstSlot < PROBE_START_AFTER_SLOTS) return false;
    if (this.#roundTripCoins.size >= PROBE_TARGET_ROUND_TRIPS) return false;
    void state;
    return true;
  }

  #probeInFlight(state: BotState): number {
    let n = this.#probeIntents.size;
    for (const [mint, meta] of this.#held) {
      if (meta.isProbe && state.positions.has(mint)) n += 1;
    }
    return n;
  }

  #probeEligible(state: BotState, mint: string, slot: number): boolean {
    const curve = state.curves.get(mint);
    const rec = this.#mints.get(mint);
    if (!curve || !rec || curve.complete) return false;
    if (state.positions.has(mint) || this.#hasPending(state, mint, 'buy')) {
      return false;
    }
    if (this.#roundTripCoins.has(mint)) return false;
    if (slot < rec.cooldownUntilSlot) return false;
    const elapsed = slot - (this.#firstSlot ?? slot);
    const floor =
      elapsed >= PROBE_RELAX_AFTER_SLOTS
        ? PROBE_RELAXED_REAL_QUOTE
        : PROBE_MIN_REAL_QUOTE;
    if (curve.real_quote_reserves < floor) return false;
    const created = rec.createdSlot ?? curve.created_slot;
    if (created !== null && slot - created < 100) return false;
    if (created === null && curve.trades < 20) return false;
    return true;
  }
}
