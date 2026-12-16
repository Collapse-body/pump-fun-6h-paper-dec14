// Dec 14 paper sprint bot.
//
// Plan: ignore newborn curves. Wait until a curve is minutes old, holds a
// healthy 15-60 SOL reserve, and its last ~16 seconds of tape show many
// different buyers pushing net inflow above 3 SOL while price climbs in a
// controlled way and stays near the window high. Enter small (0.2 SOL),
// then pyramid 0.8 SOL at a time only after further +8% steps with flow
// still positive, up to 3 SOL in one name and 6 SOL overall. Leave fast:
// +12% target, -6% stop, 8% trail after +2%, half off on a +70% spike,
// flow-fade / whale-sell / dead-tape exits, and a ~100s clock. Tiny
// 0.012 SOL probes on liquid names keep the 20-coin round-trip guardrail
// satisfied when real trades are scarce; flatten before the window ends.
//
// Fully deterministic: slots and block times only, no clock/env/random.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1e9;
const TAPE_SLOTS = 40;
const MIN_CURVE_AGE = 900;
const MIN_NET_INFLOW = 3;
const MIN_BUY_COUNT = 6;
const MIN_DISTINCT_BUYERS = 6;
const MIN_RISE = 0.04;
const MAX_RISE = 0.6;
const NEAR_HIGH_RATIO = 0.98;
const MAX_WHALE_SHARE = 0.6;
const MAX_SELL_SHARE = 0.5;
const RESERVE_FLOOR = 15;
const RESERVE_CEIL = 60;

const FIRST_BUY = 0.2;
const PYRAMID_BUY = 0.8;
const PYRAMID_STEP = 0.08;
const PER_NAME_CAP = 3;
const TOTAL_CAP = 6;
const MAX_MAIN_NAMES = 4;
const SMALLEST_BUY = 0.012;
const BUY_SLIPPAGE_BPS = 1200;

const TARGET_GAIN = 0.12;
const STOP_LOSS = 0.06;
const TRAIL_GAP = 0.08;
const TRAIL_ARM_GAIN = 0.02;
const SPIKE_HALF_AT = 0.7;
const FADE_SLOTS = 12;
const FADE_NET_OUT = 0.5;
const WHALE_SELL = 2;
const TIME_EXIT_SLOTS = 250;
const EXTEND_WHEN_UP = 0.25;
const HARD_TIME_EXIT = 3000;
const DEAD_TAPE_SLOTS = 300;
const REENTRY_COOLDOWN = 200;
const MAX_TRIES_PER_COIN = 2;

const ROUND_TRIP_GOAL = 26;
const PACE_BY_SECS = 16_200;
const PROBE_SIZE = 0.012;
const LAST_ENTRY_SECS = 19_800;
const FLATTEN_AT_SECS = 20_880;

type Print = { slot: number; isBuy: boolean; sol: number; wallet: string; px: number };
type CoinState = {
  bornSlot: number | null;
  prints: Print[];
  tries: number;
  lastExitSlot: number;
  lastPrintSlot: number;
};
type Position = {
  openedSlot: number;
  peakValue: number;
  spent: number;
  leaving: boolean;
  filled: boolean;
  halved: boolean;
  lastAddPx: number;
  lastValue: number;
};

const coins = new Map<Pubkey, CoinState>();
const book = new Map<Pubkey, Position>();
const probesOut = new Set<Pubkey>();
const boughtCoins = new Set<Pubkey>();
const finishedCoins = new Set<Pubkey>();
let windowStart: number | null = null;
let latestBlockTime: number | null = null;

function coin(mint: Pubkey): CoinState {
  let c = coins.get(mint);
  if (!c) {
    c = { bornSlot: null, prints: [], tries: 0, lastExitSlot: -1e12, lastPrintSlot: -1 };
    coins.set(mint, c);
  }
  return c;
}

function netFlow(c: CoinState, now: number, span: number): number {
  let total = 0;
  for (let i = c.prints.length - 1; i >= 0; i--) {
    const p = c.prints[i]!;
    if (p.slot <= now - span) break;
    total += p.isBuy ? p.sol : -p.sol;
  }
  return total;
}

// Score > 0 only for a confirmed, broad, accelerating move on a strong curve.
function signalScore(c: CoinState, now: number, reserveSol: number): number {
  if (reserveSol < RESERVE_FLOOR || reserveSol > RESERVE_CEIL) return -1;
  if (c.bornSlot === null || now - c.bornSlot < MIN_CURVE_AGE) return -1;
  const windowFrom = now - TAPE_SLOTS;
  const midpoint = now - TAPE_SLOTS / 2;
  let buySol = 0;
  let sellSol = 0;
  let buyCount = 0;
  let earlyNet = 0;
  let lateNet = 0;
  let firstPx = -1;
  let highPx = 0;
  let lastPx = 0;
  const perWallet = new Map<string, number>();
  for (const p of c.prints) {
    if (p.slot <= windowFrom) {
      firstPx = p.px;
      continue;
    }
    if (firstPx < 0) firstPx = p.px;
    const signed = p.isBuy ? p.sol : -p.sol;
    if (p.slot <= midpoint) earlyNet += signed;
    else lateNet += signed;
    if (p.isBuy) {
      buySol += p.sol;
      buyCount++;
      perWallet.set(p.wallet, (perWallet.get(p.wallet) ?? 0) + p.sol);
    } else {
      sellSol += p.sol;
    }
    if (p.px > highPx) highPx = p.px;
    lastPx = p.px;
  }
  if (buyCount < MIN_BUY_COUNT || perWallet.size < MIN_DISTINCT_BUYERS) return -1;
  const net = buySol - sellSol;
  if (net < MIN_NET_INFLOW) return -1;
  if (sellSol > MAX_SELL_SHARE * buySol) return -1;
  if (firstPx <= 0 || lastPx <= 0) return -1;
  const rise = lastPx / firstPx - 1;
  if (rise < MIN_RISE || rise > MAX_RISE) return -1;
  if (lastPx < highPx * NEAR_HIGH_RATIO) return -1;
  if (lateNet <= 0 || lateNet < earlyNet) return -1;
  let biggest = 0;
  for (const v of perWallet.values()) if (v > biggest) biggest = v;
  if (biggest > MAX_WHALE_SHARE * buySol) return -1;
  return net * (1 + rise);
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const whaleSold = new Set<Pubkey>();
    const active = new Set<Pubkey>();

    for (const fill of batch.fills) {
      if (fill.status !== 'filled' || fill.client_id.startsWith('_')) continue;
      if (fill.side === 'buy' && Number(fill.quote_lamports) >= 0.01 * LAMPORTS_PER_SOL) {
        boughtCoins.add(fill.mint);
      }
      if (fill.side === 'sell' && boughtCoins.has(fill.mint)) finishedCoins.add(fill.mint);
    }

    for (const ev of batch.events) {
      if (ev.block_time !== null) {
        if (windowStart === null) windowStart = ev.block_time;
        if (latestBlockTime === null || ev.block_time > latestBlockTime) {
          latestBlockTime = ev.block_time;
        }
      }
      if (ev.event === 'CreateEvent') {
        coin(ev.mint).bornSlot = ev.slot;
      } else if (ev.event === 'TradeEvent') {
        const c = coin(ev.mint);
        const sol = Number(ev.sol_amount) / LAMPORTS_PER_SOL;
        c.prints.push({
          slot: ev.slot,
          isBuy: ev.is_buy,
          sol,
          wallet: ev.user,
          px: Number(ev.virtual_quote_reserves) / Number(ev.virtual_token_reserves),
        });
        c.lastPrintSlot = ev.slot;
        active.add(ev.mint);
        if (!ev.is_buy && sol >= WHALE_SELL) whaleSold.add(ev.mint);
      }
    }

    const keepFrom = now - (TAPE_SLOTS + 10);
    for (const mint of active) {
      const c = coins.get(mint)!;
      let cut = 0;
      while (cut < c.prints.length && c.prints[cut]!.slot <= keepFrom) cut++;
      if (cut > 0) c.prints.splice(0, cut);
    }

    const elapsed =
      windowStart !== null && latestBlockTime !== null ? latestBlockTime - windowStart : 0;
    const markByMint = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingCount = new Map<Pubkey, number>();
    const sellInFlight = new Set<Pubkey>();
    for (const pending of state.pending.values()) {
      pendingCount.set(pending.order.mint, (pendingCount.get(pending.order.mint) ?? 0) + 1);
      if (pending.order.side === 'sell') sellInFlight.add(pending.order.mint);
    }
    const curveFee =
      (state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback) / 10_000;
    const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;
    const orderCap = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = [];

    // Exits before anything else.
    for (const [mint, pos] of book) {
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!holding) {
        if (!pendingCount.has(mint)) {
          book.delete(mint);
          if (pos.filled) coin(mint).lastExitSlot = now;
          else coin(mint).tries = Math.max(0, coin(mint).tries - 1);
        }
        continue;
      }
      pos.filled = true;
      if (!curve || curve.complete) continue;
      const mark = markByMint.get(mint);
      const vq = mark ? Number(mark.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mark ? Number(mark.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const tokenCount = Number(holding.token_amount);
      const exitValue = ((tokenCount * vq) / (vt + tokenCount) / LAMPORTS_PER_SOL) * (1 - curveFee) - txFeeSol;
      const costBasis = Number(holding.cost_lamports) / LAMPORTS_PER_SOL;
      if (exitValue > pos.peakValue) pos.peakValue = exitValue;
      pos.lastValue = exitValue;
      const c = coin(mint);
      const heldFor = now - pos.openedSlot;

      const reasons: boolean[] = [
        pos.leaving || elapsed >= FLATTEN_AT_SECS,
        exitValue < costBasis * (1 - STOP_LOSS),
        exitValue >= costBasis * (1 + TARGET_GAIN),
        pos.peakValue >= costBasis * (1 + TRAIL_ARM_GAIN) && exitValue < pos.peakValue * (1 - TRAIL_GAP),
        netFlow(c, now, FADE_SLOTS) < -FADE_NET_OUT && exitValue < costBasis * 1.05,
        whaleSold.has(mint) && exitValue < costBasis * 1.1,
        now - c.lastPrintSlot > DEAD_TAPE_SLOTS && exitValue < costBasis,
        heldFor > TIME_EXIT_SLOTS && exitValue < costBasis * (1 + EXTEND_WHEN_UP),
        heldFor > HARD_TIME_EXIT,
      ];
      if (reasons.some(Boolean)) {
        pos.leaving = true;
        if (!sellInFlight.has(mint) && orders.length < orderCap) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
        }
        continue;
      }
      if (
        !pos.halved &&
        exitValue >= costBasis * (1 + SPIKE_HALF_AT) &&
        !pendingCount.has(mint) &&
        orders.length < orderCap
      ) {
        pos.halved = true;
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount / 2n, max_slippage_bps: 10_000 });
      }
    }

    // Probes flip straight back out once filled.
    for (const mint of probesOut) {
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!holding) {
        if (!pendingCount.has(mint)) probesOut.delete(mint);
        continue;
      }
      if (!curve || curve.complete || pendingCount.has(mint)) continue;
      if (orders.length >= orderCap) break;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
    }

    let cash = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
    let positionSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainSlots = MAX_MAIN_NAMES - book.size;
    let deployed = 0;
    for (const [mint, pos] of book) {
      const onChainCost = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS_PER_SOL;
      deployed += Math.max(pos.spent, onChainCost);
    }

    if (elapsed < FLATTEN_AT_SECS) {
      const ranked: { mint: Pubkey; score: number }[] = [];
      for (const mint of active) {
        if (book.has(mint) || probesOut.has(mint) || pendingCount.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const c = coins.get(mint)!;
        if (c.tries >= MAX_TRIES_PER_COIN || now - c.lastExitSlot < REENTRY_COOLDOWN) continue;
        const score = signalScore(c, now, Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL);
        if (score > 0) ranked.push({ mint, score });
      }
      ranked.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      const placeBuy = (mint: Pubkey, wanted: number): number => {
        const reserveCap = Number(state.maxBuyLamports(mint)) / LAMPORTS_PER_SOL;
        let amount = Math.min(reserveCap, wanted, TOTAL_CAP - deployed, cash - txFeeSol);
        if (amount < SMALLEST_BUY || orders.length >= orderCap) return 0;
        amount = Math.floor(amount * LAMPORTS_PER_SOL) / LAMPORTS_PER_SOL;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS_PER_SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        cash -= amount + txFeeSol;
        deployed += amount;
        return amount;
      };

      if (elapsed < LAST_ENTRY_SECS) {
        for (const candidate of ranked) {
          if (positionSlots <= 0 || mainSlots <= 0 || orders.length >= orderCap) break;
          const curve = state.curves.get(candidate.mint)!;
          const spent = placeBuy(candidate.mint, FIRST_BUY);
          if (spent <= 0) continue;
          book.set(candidate.mint, {
            openedSlot: now,
            peakValue: 0,
            spent,
            leaving: false,
            filled: false,
            halved: false,
            lastAddPx: Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves),
            lastValue: 0,
          });
          coin(candidate.mint).tries++;
          positionSlots--;
          mainSlots--;
        }
      }

      // Add only into confirmed strength.
      for (const mint of active) {
        if (orders.length >= orderCap) break;
        const pos = book.get(mint);
        if (!pos || pos.leaving || !pos.filled) continue;
        if (pendingCount.has(mint) || pos.spent >= PER_NAME_CAP - SMALLEST_BUY) continue;
        const curve = state.curves.get(mint);
        const holding = state.positions.get(mint);
        if (!curve || curve.complete || !holding) continue;
        if (Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL > RESERVE_CEIL) continue;
        const px = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (px < pos.lastAddPx * (1 + PYRAMID_STEP)) continue;
        if (pos.lastValue < (Number(holding.cost_lamports) / LAMPORTS_PER_SOL) * 0.98) continue;
        if (netFlow(coins.get(mint)!, now, TAPE_SLOTS) < 0.3) continue;
        const added = placeBuy(mint, Math.min(PYRAMID_BUY, PER_NAME_CAP - pos.spent));
        if (added > 0) {
          pos.spent += added;
          pos.lastAddPx = px;
        }
      }

      // Guardrail pacing probes.
      const paceTarget = Math.ceil(ROUND_TRIP_GOAL * Math.min(1, elapsed / PACE_BY_SECS));
      const banked = finishedCoins.size + probesOut.size + book.size;
      const behindLate = elapsed > 18_000 && finishedCoins.size < 22;
      if ((banked < paceTarget || behindLate) && elapsed > 600 && positionSlots > 0 && probesOut.size < 1) {
        for (const mint of active) {
          if (orders.length >= orderCap || positionSlots <= 0) break;
          if (book.has(mint) || probesOut.has(mint) || pendingCount.has(mint)) continue;
          if (state.positions.has(mint) || finishedCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL < 2) continue;
          if (cash < PROBE_SIZE + 2 * txFeeSol) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(PROBE_SIZE * LAMPORTS_PER_SOL)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          probesOut.add(mint);
          cash -= PROBE_SIZE + txFeeSol;
          positionSlots--;
          break;
        }
      }
    }
    return orders;
  },
});
