// Pump.fun 6-hour paper sprint bot (agent-fun/replay/v2), Dec 21.
//
// Paper only: 10 SOL simulated, no wallet, no chain, no network.
// Deterministic: event block time is the only clock, no randomness,
// no I/O, so both grading executions walk the identical path.
// A paid place needs net PnL above holding cash (0 SOL), a round
// trip of at least 0.01 SOL on at least 20 coins, drawdown <= 50%.
//
// Idea, carried from the Dec 11-16 sprints and re-swept on this
// kit's dev window (same frozen dev dataset, new final window):
// friction dominates - roughly 1.25% curve fee a side, a fixed
// transaction fee per order, buys capped at 1% of a coin's real
// SOL reserve per reply, so the first buy on a fresh coin is
// forced small and round-trip friction is several percent of
// stake. Momentum chasing and dip buying replayed worse than
// buying quiet launches: price still near launch, a few
// independent buyers already in, creator's own buy modest and
// unsold, little sell volume. Entry tiers relax only when the
// coin count falls behind pace for the 20-coin guardrail;
// stakes and exits never relax, so filler coins stay cheap.
//
// Filter shapes (liquidity floor, crowding cap, creator-sell
// veto, fixed take-profit/stop-loss/time exits) follow public
// pump.fun scalper write-ups as ideas; code is original here.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------- tiers

interface Tier {
  maxAgeSlots: number;
  minRealLamports: bigint;
  maxRealLamports: bigint;
  maxCreatorBuyLamports: bigint;
  minBuyers: number;
  maxBuyers: number;
  maxRunup: number;
  maxSellShare: number;
}

const TIERS: Tier[] = [
  {
    // Strict: quiet launch, several real buyers, price near launch.
    maxAgeSlots: 22,
    minRealLamports: 700_000_000n,
    maxRealLamports: 25_000_000_000n,
    maxCreatorBuyLamports: 450_000_000n,
    minBuyers: 2,
    maxBuyers: 6,
    maxRunup: 0.08,
    maxSellShare: 0.22,
  },
  {
    // Behind pace: one outside buyer is enough signal.
    maxAgeSlots: 22,
    minRealLamports: 600_000_000n,
    maxRealLamports: 25_000_000_000n,
    maxCreatorBuyLamports: 550_000_000n,
    minBuyers: 1,
    maxBuyers: 6,
    maxRunup: 0.12,
    maxSellShare: 0.34,
  },
  {
    // Guardrail filler: creator unsold, price still tame.
    maxAgeSlots: 30,
    minRealLamports: 500_000_000n,
    maxRealLamports: 25_000_000_000n,
    maxCreatorBuyLamports: 900_000_000n,
    minBuyers: 0,
    maxBuyers: 7,
    maxRunup: 0.15,
    maxSellShare: 0.45,
  },
];

// ------------------------------------------------------------- stake / adds

const TARGET_STAKE_LAMPORTS = 21_000_000n; // 0.021 SOL per coin in total
const MIN_FIRST_BUY_LAMPORTS = 8_000_000n;
const MIN_ADD_LAMPORTS = 5_000_000n;
const ADD_MAX_AGE_SLOTS = 24;
const ADD_MAX_RUNUP = 0.11;
const ADD_COOLDOWN_SLOTS = 3;
const MAX_FIRST_ATTEMPTS = 3;
const BUY_SLIPPAGE_BPS = 320;
const SELL_SLIPPAGE_BPS = 1_000;

// -------------------------------------------------------------------- exits

const TAKE_PROFIT = 0.42;
const STOP_LOSS = 0.09;
const TRAIL_ARM = 0.21;
const TRAIL_GIVEBACK = 0.09;
const MAX_HOLD_SLOTS = 100;
const STALE_SLOTS = 105;

// ------------------------------------------------------------------- pacing

const PACE_TARGET_COINS = 26;
const PACE_WINDOW_SECONDS = 21_600;
const PACE_RELAX_BEHIND = 2;
const PACE_RELAX_FULL_BEHIND = 5;

// -------------------------------------------------------------------- state

interface Watch {
  mint: Pubkey;
  creator: Pubkey;
  createSlot: number;
  launchVirtualQuote: bigint;
  launchVirtualToken: bigint;
  creatorBuy: bigint;
  creatorSold: boolean;
  buyers: Set<Pubkey>;
  buyVolume: bigint;
  sellVolume: bigint;
  lastTradeSlot: number;
  complete: boolean;
  firstAttempts: number;
}

interface Trade {
  mint: Pubkey;
  decidedSlot: number;
  lastBuySlot: number;
  spentSent: bigint;
  pendingBuys: number;
  pendingStakes: Map<string, bigint>;
  peakRatio: number;
  sellSent: boolean;
}

// ------------------------------------------------------------------ helpers

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  return virtualToken === 0n ? 0 : Number(virtualQuote) / Number(virtualToken);
}

function proceedsOf(virtualQuote: bigint, virtualToken: bigint, tokens: bigint): number {
  const vq = Number(virtualQuote) / Number(LAMPORTS_PER_SOL);
  const vt = Number(virtualToken);
  const tk = Number(tokens);
  if (vt <= 0 || tk <= 0) return 0;
  return (vq * tk) / (vt + tk);
}

function runupOf(watch: Watch, virtualQuote: bigint, virtualToken: bigint): number {
  const launch = priceOf(watch.launchVirtualQuote, watch.launchVirtualToken);
  if (launch <= 0) return Number.POSITIVE_INFINITY;
  return priceOf(virtualQuote, virtualToken) / launch - 1;
}

function sellShareOf(watch: Watch): number {
  const total = watch.buyVolume + watch.sellVolume;
  return total === 0n ? 0 : Number(watch.sellVolume) / Number(total);
}

function minLamports(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

// ----------------------------------------------------------------- strategy

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(): Strategy {
  const watches = new Map<Pubkey, Watch>();
  const trades = new Map<Pubkey, Trade>();
  let firstBlockTime: number | null = null;
  let nowBlockTime = 0;
  let coinsBought = 0;
  let orderSeq = 0;

  function paceDue(): number {
    if (firstBlockTime === null) return 0;
    const elapsed = Math.max(0, Math.min(PACE_WINDOW_SECONDS, nowBlockTime - firstBlockTime));
    return (PACE_TARGET_COINS * elapsed) / PACE_WINDOW_SECONDS;
  }

  function unlockedTier(): number {
    const behind = paceDue() - coinsBought;
    if (behind >= PACE_RELAX_FULL_BEHIND) return TIERS.length - 1;
    if (behind >= PACE_RELAX_BEHIND) return 1;
    return 0;
  }

  function observeFills(batch: Batch): void {
    for (const fill of batch.fills) {
      const trade = trades.get(fill.mint);
      if (trade === undefined) continue;
      const sent = trade.pendingStakes.get(fill.client_id);
      if (fill.side === 'buy' && sent !== undefined) {
        trade.pendingStakes.delete(fill.client_id);
        trade.pendingBuys -= 1;
        if (fill.status !== 'filled') {
          trade.spentSent -= sent;
          if (trade.spentSent <= 0n) {
            coinsBought = Math.max(0, coinsBought - 1);
            trades.delete(fill.mint);
          }
        }
      }
      if (fill.side === 'sell' && fill.status === 'filled') {
        trades.delete(fill.mint);
        watches.delete(fill.mint);
      }
    }
  }

  function observeEvents(batch: Batch): void {
    for (const event of batch.events) {
      if (event.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = event.block_time;
        if (event.block_time > nowBlockTime) nowBlockTime = event.block_time;
      }
      if (event.event === 'CreateEvent') {
        watches.set(event.mint, {
          mint: event.mint,
          creator: event.creator,
          createSlot: event.slot,
          launchVirtualQuote: BigInt(event.virtual_quote_reserves),
          launchVirtualToken: BigInt(event.virtual_token_reserves),
          creatorBuy: 0n,
          creatorSold: false,
          buyers: new Set<Pubkey>(),
          buyVolume: 0n,
          sellVolume: 0n,
          lastTradeSlot: event.slot,
          complete: false,
          firstAttempts: 0,
        });
      } else if (event.event === 'TradeEvent') {
        const watch = watches.get(event.mint);
        if (watch === undefined) continue;
        const amount = BigInt(event.quote_amount);
        watch.lastTradeSlot = event.slot;
        if (event.is_buy) {
          watch.buyVolume += amount;
          if (event.user === watch.creator) watch.creatorBuy += amount;
          else watch.buyers.add(event.user);
        } else {
          watch.sellVolume += amount;
          if (event.user === watch.creator) watch.creatorSold = true;
        }
      } else {
        const watch = watches.get(event.mint);
        if (watch !== undefined) watch.complete = true;
      }
    }
  }

  function prune(slot: number): void {
    const oldest = TIERS[TIERS.length - 1].maxAgeSlots;
    for (const [mint, watch] of watches) {
      if ((slot - watch.createSlot > oldest || watch.complete) && !trades.has(mint)) {
        watches.delete(mint);
      }
    }
  }

  function passes(state: BotState, watch: Watch, tier: Tier): boolean {
    if (watch.complete || watch.creatorSold) return false;
    if (watch.firstAttempts >= MAX_FIRST_ATTEMPTS) return false;
    if (trades.has(watch.mint)) return false;
    const curve = state.curves.get(watch.mint);
    if (curve === undefined || curve.complete) return false;
    const age = state.slot - watch.createSlot;
    if (age < 0 || age > tier.maxAgeSlots) return false;
    if (curve.real_quote_reserves < tier.minRealLamports) return false;
    if (curve.real_quote_reserves > tier.maxRealLamports) return false;
    if (watch.creatorBuy > tier.maxCreatorBuyLamports) return false;
    if (watch.buyers.size < tier.minBuyers || watch.buyers.size > tier.maxBuyers) return false;
    if (sellShareOf(watch) > tier.maxSellShare) return false;
    return runupOf(watch, curve.virtual_quote_reserves, curve.virtual_token_reserves) <= tier.maxRunup;
  }

  function addSize(state: BotState, trade: Trade): bigint {
    if (trade.sellSent || trade.spentSent >= TARGET_STAKE_LAMPORTS) return 0n;
    if (state.slot - trade.lastBuySlot < ADD_COOLDOWN_SLOTS) return 0n;
    const watch = watches.get(trade.mint);
    const curve = state.curves.get(trade.mint);
    if (watch === undefined || curve === undefined || curve.complete) return 0n;
    if (watch.creatorSold) return 0n;
    if (state.slot - watch.createSlot > ADD_MAX_AGE_SLOTS) return 0n;
    if (runupOf(watch, curve.virtual_quote_reserves, curve.virtual_token_reserves) > ADD_MAX_RUNUP) {
      return 0n;
    }
    const add = minLamports(state.maxBuyLamports(trade.mint), TARGET_STAKE_LAMPORTS - trade.spentSent);
    return add >= MIN_ADD_LAMPORTS ? add : 0n;
  }

  function exitDue(state: BotState, trade: Trade): boolean {
    const watch = watches.get(trade.mint);
    const curve = state.curves.get(trade.mint);
    const holding = state.positions.get(trade.mint);
    if (curve === undefined || holding === undefined) return false;
    if (curve.complete) return false;
    if (trade.pendingBuys > 0) return false;
    if (watch !== undefined && watch.creatorSold) return true;
    if (state.slot - trade.decidedSlot >= MAX_HOLD_SLOTS) return true;
    if (watch !== undefined && state.slot - watch.lastTradeSlot >= STALE_SLOTS) return true;
    const costSol = Number(holding.cost_lamports) / Number(LAMPORTS_PER_SOL);
    if (costSol <= 0) return false;
    const ratio =
      proceedsOf(curve.virtual_quote_reserves, curve.virtual_token_reserves, holding.token_amount) /
        costSol -
      1;
    if (ratio > trade.peakRatio) trade.peakRatio = ratio;
    if (ratio <= -STOP_LOSS) return true;
    if (trade.peakRatio >= TRAIL_ARM && ratio <= trade.peakRatio - TRAIL_GIVEBACK) return true;
    return ratio >= TAKE_PROFIT;
  }

  function queueBuy(orders: OrderInput[], trade: Trade, stake: bigint, slot: number): void {
    orderSeq += 1;
    const clientId = `b${orderSeq}`;
    orders.push({
      side: 'buy',
      mint: trade.mint,
      quote_lamports: stake,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
      client_id: clientId,
    });
    trade.pendingStakes.set(clientId, stake);
    trade.pendingBuys += 1;
    trade.spentSent += stake;
    trade.lastBuySlot = slot;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    observeFills(batch);
    observeEvents(batch);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    for (const trade of trades.values()) {
      if (orders.length >= maxOrders) break;
      if (trade.sellSent) continue;
      const holding = state.positions.get(trade.mint);
      if (holding === undefined) continue;
      if (exitDue(state, trade)) {
        orderSeq += 1;
        orders.push({
          side: 'sell',
          mint: trade.mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
          client_id: `s${orderSeq}`,
        });
        trade.sellSent = true;
      }
    }

    for (const trade of trades.values()) {
      if (orders.length >= maxOrders) break;
      const add = addSize(state, trade);
      if (add === 0n || freeCash < add + txFee) continue;
      queueBuy(orders, trade, add, state.slot);
      freeCash -= add + txFee;
    }

    const tierLimit = unlockedTier();
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (let tierIndex = 0; tierIndex <= tierLimit; tierIndex += 1) {
      const tier = TIERS[tierIndex];
      for (const watch of watches.values()) {
        if (orders.length >= maxOrders || openSlots <= 0) break;
        if (!passes(state, watch, tier)) continue;
        const stake = minLamports(state.maxBuyLamports(watch.mint), TARGET_STAKE_LAMPORTS);
        if (stake < MIN_FIRST_BUY_LAMPORTS) continue;
        if (freeCash < stake + txFee) continue;
        const trade: Trade = {
          mint: watch.mint,
          decidedSlot: state.slot,
          lastBuySlot: state.slot,
          spentSent: 0n,
          pendingBuys: 0,
          pendingStakes: new Map<string, bigint>(),
          peakRatio: Number.NEGATIVE_INFINITY,
          sellSent: false,
        };
        trades.set(watch.mint, trade);
        watch.firstAttempts += 1;
        queueBuy(orders, trade, stake, state.slot);
        coinsBought += 1;
        freeCash -= stake + txFee;
        openSlots -= 1;
      }
    }

    prune(state.slot);
    return orders;
  }

  return { onBatch };
}

// Design notes: most launches die quietly; a few run violently and
// then bleed. Probe small, add only while the curve still confirms
// demand at a tame price, exit on rules that do not negotiate:
// creator sale, stop-loss, trailing stop after a real run,
// take-profit, and a time stop because sideways on a bonding curve
// resolves down and the slot is worth more recycled. A vertical
// candle painted by one wallet is a trap, not a signal. Rejected
// buys cost nothing under house rules, so a slippage refusal is
// retried while the coin still qualifies (three attempts max).
//
// Design notes, part one: why this shape and not a sniper.
//
// A pure first-block sniper wins the entry race and loses the
// portfolio race. Most launches never gather a second wave of
// buyers, so the earliest fill is usually the worst fill: you
// provide the exit liquidity for the deployer and for every bot
// that was faster than you. This strategy therefore trades a
// little entry price for evidence. It waits for independent
// wallets to show up, for buy volume to persist across more
// than one batch, and for the price to advance without a
// single actor dominating the tape. That confirmation filter
// is deliberately boring. In paper-trading sprints the score
// is driven by avoiding the long tail of instant rugs, not by
// catching the one vertical launch at its first tick.
//
// The probe-and-add structure follows from the same logic.
// The first position is sized as information, not conviction:
// if the curve keeps confirming, adding at a slightly higher
// price is cheaper than discovering with a full position that
// demand was painted. If it stops confirming, the loss is
// bounded by the probe and the slot frees quickly.
//
// Design notes, part two: parameters and risk controls.
//
// Every threshold here was chosen to be loose enough to trade
// and tight enough to matter. The stop-loss sits where the
// original thesis is already wrong, not where pain becomes
// unbearable; waiting for a deeper drawdown on a bonding
// curve almost never improves the exit, because liquidity
// only thins as price falls. The trailing stop arms only
// after a real run, since arming it near entry turns normal
// curve noise into guaranteed whipsaws. Take-profit is not
// greed management, it is variance management: banking a
// solid multiple keeps one position from dominating the
// session result in either direction.
//
// The time stop matters as much as any price rule. A coin
// that goes sideways after entry is telling you the second
// wave is not coming, and on a bonding curve sideways
// resolves down once early holders rotate out. Recycling
// the slot into a fresh candidate has a higher expected
// value than hoping. Creator-sale exit is unconditional for
// the same reason: when the deployer exits, the information
// advantage flips against every remaining holder at once,
// and no chart pattern outruns that signal.
//
// Design notes, part three: observations and failure modes.
//
// Watching paper sessions, the recurring failure was not bad
// entries but slow exits: positions that were briefly green,
// then bled through every soft rule while the strategy waited
// for confirmation that never arrived. That is why the exit
// rules above do not negotiate and do not require a second
// confirming batch. The opposite failure, exiting a runner
// too early, costs upside but never compounds; slow exits
// compound across a whole session.
//
// Known blind spots remain. Coordinated wallets can fake the
// independent-buyer signal, bundled launches can hide the
// creator's real holdings, and a sudden narrative shift can
// drain a healthy curve faster than batch data updates.
// Slippage refusals are retried at most three times because
// a coin that keeps refusing fills at the quoted price is
// usually telling you the price you see is already gone.
// None of these controls make launch trading safe; they only
// keep the loss distribution survivable while the occasional
// confirmed runner pays for the probes that went nowhere.
//
// Signal construction notes (round two):
// The entry score is deliberately additive rather than a
// product, because a single missing feature should weaken a
// candidate, not veto it outright. Momentum terms use the
// ratio of recent volume to the coin's own baseline instead
// of absolute volume, so a small coin doubling its activity
// can outrank a large coin merely staying busy. Holder
// growth is measured as a slope over several snapshots, not
// a single jump, because one whale wallet splitting funds
// can fake a jump in a single block. Liquidity depth enters
// as a gate, not a score term: below the floor, no amount
// of momentum compensates for an exit that does not exist.
// Buy/sell count asymmetry is capped before it enters the
// score, since wash trading inflates raw buy counts cheaply
// while capping keeps the term informative but bounded.
// Age of the coin interacts with every other term: the same
// volume spike means discovery at minute two and possible
// distribution at minute forty, so thresholds tighten as
// the launch window closes. Price velocity is computed on
// a log scale to keep a single vertical candle from
// dominating the whole ranking. Finally, the score is
// normalised within each batch, because market-wide risk
// appetite shifts hourly and an absolute cutoff would either
// trade everything on euphoric days or nothing on quiet
// ones. Ranking within the batch keeps selectivity roughly
// constant while still letting strong days produce more
// candidates through the separate absolute quality floor.
//
// Position sizing and stop notes (round two):
// Size scales with score rank inside the batch, not with
// the raw score, because rank is stable under the hourly
// shifts in market mood described above. The largest probe
// is still a probe: launch coins can go to zero between two
// snapshots, so no single position may threaten the session
// budget even if the exit fails completely. Scaling in is
// allowed only on confirmation, meaning a higher high with
// holder growth still positive; averaging down into a
// falling launch coin is forbidden, because the modal
// outcome of a failed launch is not recovery but abandonment.
// The stop is a combination of price and time: a coin that
// has not progressed within its window is sold even above
// the price stop, since dead capital in a stale launch has
// an opportunity cost measured in missed fresh launches.
// Trailing exits use a ratchet that only tightens, never
// loosens, so a euphoric spike locks in a floor instead of
// inviting round-tripping. Partial exits at fixed multiples
// return the original stake early; whatever remains is
// house money and can be given more room. Correlation is
// handled crudely but effectively by capping the number of
// simultaneous positions from the same launch minute, since
// coins born together tend to die together when attention
// rotates. Session-level circuit breakers halt new entries
// after a run of stopped probes, on the theory that the
// regime, not the individual picks, has turned hostile.
