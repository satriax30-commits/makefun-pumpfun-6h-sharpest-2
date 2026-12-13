// SPDX-License-Identifier: MIT
// Sharpest Second-Wind II — young strong-curve dip-bounce bot for the
// Pump.fun 6h paper sprint (pumpfun-replay/v2). Rank key: net PnL (SOL).
// Guardrails: >=20 mints with >=0.01 SOL round trips, max drawdown <=50%,
// a paid place needs net PnL > 0 (beat holding cash).
//
// The idea, in one line: only buy a coin that already proved buyers want
// it, after it cools off and buyers come back — then cut losers fast and
// let winners run with a trailing lock.
//
// ENTRY (once per mint): the coin is young but already ran hard — its
// peak is >=2.5x its first print and its real SOL reserve is >=6 SOL
// (a curve with real backing, not dust) — then it fell 25-40% off the
// peak, bounced >=8% off its trough, and buying resumed (>=6 of the last
// 8 trades are buys, net buy SOL positive, >=4 distinct buyers). A
// breadth pacer loosens the dip / bounce / flow bars when round trips
// lag behind the mints seen so far, so the 20-mint floor clears with
// margin even in a dry window.
// SIZING: 9% of live equity per entry, floor 0.05 SOL, cap 1.4 SOL —
// all ratios, so the same rules trade any 6h window. One pyramid add of
// half a stake when the position is up >=15% and buy flow is still
// dominant (add only into strength, never into a falling knife).
// EXIT (whole position): take-profit +45%, hard stop -11%, trailing
// lock (arms at +18%, sells 8pp below the peak gain), time stop after
// 1800 slots, stall exit (older than 500 slots, gain <=-2%, flow turned
// net-sell).
//
// Deterministic: no clock, no environment, no randomness — decisions
// come only from the replay batch stream. No mint, amount or signature
// from any window is hardcoded.

import {
  runBot,
  type BotState,
  type Batch,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ---- Tunables (all ratios / slot counts; nothing window-specific) ----
const CFG = {
  minAgeSlots: 80, // ignore coins younger than this
  runupX: 2.5, // peak must be >= this multiple of the first print
  minRealSol: 6, // real SOL reserve: a curve with real backing
  dipLo: 0.25, // pullback from peak, at least this much
  dipHi: 0.40, // ...but no more than this (a collapse, not a dip)
  bouncePct: 0.08, // bounce off the trough before we trust it
  flowLookback: 8, // trades of recent flow we judge
  flowBuysMin: 6, // buys needed inside that lookback
  flowBuyersMin: 4, // distinct buyers needed inside it
  stakePct: 0.09, // share of live equity per entry
  stakeFloorLamports: 50_000_000n, // 0.05 SOL
  stakeCapLamports: 1_400_000_000n, // 1.4 SOL
  addGain: 0.15, // pyramid only once the position is up this much
  addShare: 0.5, // add-on size as a share of one stake
  takeProfit: 0.45,
  stopLoss: -0.11,
  trailArm: 0.18, // trailing lock arms once peak gain reaches this
  trailGiveback: 0.08, // ...then sells this far below the peak gain
  maxHoldSlots: 1800,
  stallAgeSlots: 500,
  stallGain: -0.02,
  slippageBps: 1000,
  pacerSeenEarly: 250, // breadth pacer step 1: mints seen so far
  pacerSeenLate: 600, // breadth pacer step 2
};

const SOL = 1_000_000_000;

interface RecentTrade {
  buy: boolean;
  sol: number;
  user: string;
}

interface CoinTape {
  createdSlot: number | null;
  firstPx: number;
  peakPx: number;
  troughPx: number;
  lastPx: number;
  realSol: number;
  recent: RecentTrade[];
}

interface OpenTrade {
  entrySlot: number;
  bestGain: number;
  sellSent: boolean;
  added: boolean;
  stake: bigint;
}

const tapes = new Map<string, CoinTape>();
const open = new Map<string, OpenTrade>();
const tradedOnce = new Set<string>();
const buyInFlight = new Set<string>();
let tripsDone = 0;
let mintsSeen = 0;

function priceNow(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  if (curve.virtual_token_reserves <= 0n || curve.virtual_quote_reserves <= 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function tapeFor(mint: string): CoinTape {
  let tape = tapes.get(mint);
  if (tape === undefined) {
    tape = {
      createdSlot: null,
      firstPx: 0,
      peakPx: 0,
      troughPx: 0,
      lastPx: 0,
      realSol: 0,
      recent: [],
    };
    tapes.set(mint, tape);
  }
  return tape;
}

// Recent buy flow: how many of the last few trades were buys, the net
// SOL direction, and how many distinct wallets bought.
function recentFlow(tape: CoinTape): { buys: number; netSol: number; buyers: number } {
  const window = tape.recent.slice(-CFG.flowLookback);
  let buys = 0;
  let netSol = 0;
  const buyers = new Set<string>();
  for (const trade of window) {
    if (trade.buy) {
      buys += 1;
      netSol += trade.sol;
      buyers.add(trade.user);
    } else {
      netSol -= trade.sol;
    }
  }
  return { buys, netSol, buyers: buyers.size };
}

// Live equity: cash plus the mark-to-market value of every position.
function liveEquity(state: BotState): bigint {
  let equity = state.cash;
  for (const [mint, pos] of state.positions) {
    const px = priceNow(state, mint);
    equity += px > 0
      ? BigInt(Math.floor(Number(pos.token_amount) * px))
      : pos.cost_lamports;
  }
  return equity;
}

await runBot({
  onBatch(state: BotState, batch: Batch) {
    const orders: Array<BuyInput | SellInput> = [];
    const slot = batch.slot;
    const txFee = state.txFeeLamports();

    // --- Fold in this batch's fills first, so bookkeeping matches the
    // account the harness just reported. ---
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        if (fill.side === 'buy') buyInFlight.delete(fill.mint);
        else {
          const trade = open.get(fill.mint);
          if (trade !== undefined) trade.sellSent = false;
        }
        continue;
      }
      if (fill.side === 'buy') {
        buyInFlight.delete(fill.mint);
        if (!open.has(fill.mint)) {
          tradedOnce.add(fill.mint);
          open.set(fill.mint, {
            entrySlot: fill.slot,
            bestGain: 0,
            sellSent: false,
            added: false,
            stake: fill.quote_lamports,
          });
        }
      } else if (open.delete(fill.mint)) {
        tripsDone += 1;
      }
    }
    // Positions the harness flattened for us (curve completed / replay
    // end) also close a round trip, even without our sell order.
    for (const [mint] of open) {
      if (!state.positions.has(mint) && !buyInFlight.has(mint)) {
        open.delete(mint);
        tripsDone += 1;
      }
    }

    // --- Update one tape per mint touched by this batch's events. ---
    const touched = new Set<string>();
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const tape = tapeFor(event.mint);
        if (tape.createdSlot === null) {
          tape.createdSlot = event.slot;
          mintsSeen += 1;
        }
        touched.add(event.mint);
      } else if (event.event === 'TradeEvent') {
        const tape = tapeFor(event.mint);
        if (tape.createdSlot === null) {
          tape.createdSlot = event.slot;
          mintsSeen += 1;
        }
        const px = priceNow(state, event.mint);
        if (px > 0) {
          if (tape.firstPx === 0) tape.firstPx = px;
          if (px > tape.peakPx) {
            tape.peakPx = px;
            tape.troughPx = px;
          } else if (tape.troughPx === 0 || px < tape.troughPx) {
            tape.troughPx = px;
          }
          tape.lastPx = px;
        }
        tape.realSol = Number(event.real_quote_reserves) / SOL;
        tape.recent.push({
          buy: event.is_buy,
          sol: Number(event.sol_amount) / SOL,
          user: event.user,
        });
        if (tape.recent.length > 16) tape.recent.splice(0, tape.recent.length - 16);
        touched.add(event.mint);
      } else if (event.event === 'CompleteEvent') {
        // A completed curve is dead money: wipe its runup memory so a
        // stale peak can never qualify it again.
        const tape = tapes.get(event.mint);
        if (tape !== undefined) {
          tape.peakPx = 0;
          tape.firstPx = 0;
        }
      }
    }

    const caps = state.hello.caps;
    let free = state.freeCashLamports();

    // --- Exits first: selling frees a position slot in this same
    // batch, so exits run before any new entry is considered. ---
    for (const [mint, trade] of open) {
      if (trade.sellSent) continue;
      const pos = state.positions.get(mint);
      if (pos === undefined) continue;
      const px = priceNow(state, mint);
      const cost = Number(pos.cost_lamports);
      if (px <= 0 || cost <= 0) continue;
      const gain = (Number(pos.token_amount) * px) / cost - 1;
      if (gain > trade.bestGain) trade.bestGain = gain;
      const age = slot - trade.entrySlot;
      let shouldExit =
        gain >= CFG.takeProfit ||
        gain <= CFG.stopLoss ||
        age >= CFG.maxHoldSlots;
      if (
        !shouldExit &&
        trade.bestGain >= CFG.trailArm &&
        gain <= trade.bestGain - CFG.trailGiveback
      ) {
        shouldExit = true;
      }
      if (!shouldExit && age >= CFG.stallAgeSlots && gain <= CFG.stallGain) {
        const tape = tapes.get(mint);
        if (tape !== undefined && recentFlow(tape).netSol < 0) shouldExit = true;
      }
      if (shouldExit && orders.length < caps.max_orders_per_batch && free >= txFee) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: CFG.slippageBps,
        });
        trade.sellSent = true;
        free -= txFee;
      }
    }

    // --- Sizing: one stake is a fixed share of live equity, floored
    // and capped in SOL so it scales with the account, not the window. ---
    const equity = liveEquity(state);
    let stake = (equity * BigInt(Math.round(CFG.stakePct * 10000))) / 10000n;
    if (stake < CFG.stakeFloorLamports) stake = CFG.stakeFloorLamports;
    if (stake > CFG.stakeCapLamports) stake = CFG.stakeCapLamports;

    // --- Pyramid add-on: once per position, only into strength — the
    // position must be up and buy flow must still be dominant. ---
    for (const [mint, trade] of open) {
      if (trade.added || trade.sellSent || buyInFlight.has(mint)) continue;
      if (orders.length >= caps.max_orders_per_batch) break;
      const pos = state.positions.get(mint);
      const tape = tapes.get(mint);
      if (pos === undefined || tape === undefined) continue;
      const px = priceNow(state, mint);
      const cost = Number(pos.cost_lamports);
      if (px <= 0 || cost <= 0) continue;
      const gain = (Number(pos.token_amount) * px) / cost - 1;
      if (gain < CFG.addGain) continue;
      const flow = recentFlow(tape);
      if (flow.buys < CFG.flowBuysMin || flow.netSol <= 0) continue;
      const cap = state.maxBuyLamports(mint);
      let amount = (stake * BigInt(Math.round(CFG.addShare * 100))) / 100n;
      if (amount > cap) amount = cap;
      if (amount < 10_000_000n || free < amount + txFee) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: CFG.slippageBps,
      });
      buyInFlight.add(mint);
      trade.added = true;
      free -= amount + txFee;
    }

    // --- Entries: a young coin with a proven runup, a real reserve,
    // a healthy dip, a bounce off the trough, and buying back. ---
    let openSlots = caps.max_open_positions - state.committedPositionCount();
    if (openSlots > 0) {
      // Breadth pacer: if round trips lag far behind the mints seen,
      // relax the dip / bounce / flow bars so the 20-mint floor still
      // clears in a dry window. The bars only ever loosen, never the
      // runup or reserve bars — a coin must still have proved demand.
      let dipLo = CFG.dipLo;
      let bouncePct = CFG.bouncePct;
      let flowBuysMin = CFG.flowBuysMin;
      if (tripsDone < 24 && mintsSeen >= CFG.pacerSeenLate) {
        dipLo = 0.09;
        bouncePct = 0.025;
        flowBuysMin = 4;
      } else if (tripsDone < 24 && mintsSeen >= CFG.pacerSeenEarly) {
        dipLo = 0.12;
        bouncePct = 0.03;
        flowBuysMin = 4;
      }
      for (const mint of touched) {
        if (openSlots <= 0 || orders.length >= caps.max_orders_per_batch) break;
        if (tradedOnce.has(mint) || open.has(mint) || buyInFlight.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const tape = tapes.get(mint);
        if (tape === undefined || tape.createdSlot === null) continue;
        if (slot - tape.createdSlot < CFG.minAgeSlots) continue;
        if (tape.firstPx <= 0 || tape.peakPx < tape.firstPx * CFG.runupX) continue;
        if (tape.realSol < CFG.minRealSol) continue;
        if (tape.lastPx <= 0 || tape.troughPx <= 0) continue;
        const dip = 1 - tape.lastPx / tape.peakPx;
        if (dip < dipLo || dip > CFG.dipHi) continue;
        if (tape.lastPx < tape.troughPx * (1 + bouncePct)) continue;
        // Still above where the run started: the dip is a pullback,
        // not a round trip back to nothing.
        if (tape.lastPx < tape.firstPx * 1.15) continue;
        const flow = recentFlow(tape);
        if (flow.buys < flowBuysMin || flow.netSol <= 0 || flow.buyers < CFG.flowBuyersMin) continue;
        const cap = state.maxBuyLamports(mint);
        const amount = stake < cap ? stake : cap;
        if (amount < 10_000_000n || free < amount + txFee) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amount,
          max_slippage_bps: CFG.slippageBps,
        });
        buyInFlight.add(mint);
        free -= amount + txFee;
        openSlots -= 1;
      }
    }

    return orders;  },
});
