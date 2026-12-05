// Ember Paper Bot: paper-money scalper for pump.fun bonding-curve replays.
// Rotates through early curves with 0.01 SOL floors so the round-trip guardrail can clear.
// Quiet momentum hold: few buys of 0.2 SOL on buy-led early curves, sell only on a clear
// mark-up, a hard dump, or a long stall — fees dominate if you churn.
import {
  BPS,
  LAMPORTS_PER_SOL,
  runBot,
} from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const MIN_BUY = LAMPORTS_PER_SOL / 100n;
const STAKE = LAMPORTS_PER_SOL / 5n; // 0.2 SOL
const MAX_SLIPPAGE_BPS = 1_500;
const TAKE_PROFIT_BPS = 2_500n; // 25%
const STOP_BPS = 2_500n; // 25%
const MAX_HOLD_SLOTS = 12_000;
const MIN_TRADES_BEFORE_BUY = 3;
const MIN_BATCH_BUY_SOL = LAMPORTS_PER_SOL / 20n; // 0.05 SOL buys in this batch

type Track = { buySlot: number; cost: bigint; peak: bigint };
type Flow = { buys: number; sells: number; buySol: bigint; sellSol: bigint };

const candidates = new Set<Pubkey>();
const decided = new Set<Pubkey>();
const tracks = new Map<Pubkey, Track>();
const flow = new Map<Pubkey, Flow>();

function quoteForSell(state: BotState, mint: Pubkey, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete || tokens <= 0n) return 0n;
  const vt = curve.virtual_token_reserves;
  const vq = curve.virtual_quote_reserves;
  if (vt <= 0n || vq <= 0n) return 0n;
  return (tokens * vq) / (vt + tokens);
}

function addFlow(mint: Pubkey, isBuy: boolean, sol: bigint) {
  let f = flow.get(mint);
  if (f === undefined) {
    f = { buys: 0, sells: 0, buySol: 0n, sellSol: 0n };
    flow.set(mint, f);
  }
  if (isBuy) {
    f.buys += 1;
    f.buySol += sol;
  } else {
    f.sells += 1;
    f.sellSol += sol;
  }
}

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    const orders: OrderInput[] = [];

    for (const e of batch.events) {
      if (e.event === 'CreateEvent' && !decided.has(e.mint)) candidates.add(e.mint);
      if (e.event === 'CompleteEvent') {
        candidates.delete(e.mint);
        decided.add(e.mint);
      }
      if (e.event === 'TradeEvent') addFlow(e.mint, e.is_buy, BigInt(e.sol_amount));
    }

    for (const [mint, holding] of state.positions) {
      const mark = quoteForSell(state, mint, holding.token_amount);
      const prior = tracks.get(mint);
      if (prior === undefined) {
        tracks.set(mint, { buySlot: state.slot, cost: holding.cost_lamports, peak: mark });
      } else {
        prior.cost = holding.cost_lamports;
        if (mark > prior.peak) prior.peak = mark;
      }
    }
    for (const mint of [...tracks.keys()]) {
      if (!state.positions.has(mint)) tracks.delete(mint);
    }

    // Exits
    for (const [mint, track] of tracks) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (holding === undefined || curve === undefined || curve.complete) continue;
      let pendingSell = false;
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell' && p.order.mint === mint) pendingSell = true;
      }
      if (pendingSell) continue;
      const mark = quoteForSell(state, mint, holding.token_amount);
      const held = state.slot - track.buySlot;
      const take = mark * BPS >= track.cost * (BPS + TAKE_PROFIT_BPS);
      const stop = mark * BPS <= track.cost * (BPS - STOP_BPS);
      const stall = held >= MAX_HOLD_SLOTS;
      const f = flow.get(mint);
      const dump = f !== undefined && f.sellSol > f.buySol && f.sells >= f.buys + 3;
      if (take || stop || stall || dump) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        slots += 1;
      }
    }

    // Entries: only on a buy-heavy batch for a young curve.
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (e.event !== 'TradeEvent' || !e.is_buy) continue;
      const mint = e.mint;
      if (!candidates.has(mint) || decided.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) {
        candidates.delete(mint);
        decided.add(mint);
        continue;
      }
      if (curve.trades < MIN_TRADES_BEFORE_BUY) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY) continue;
      const f = flow.get(mint);
      if (f === undefined || f.buySol < f.sellSol * 2n || f.buys < 3) continue;

      // Require this batch itself to show real buy interest.
      let batchBuy = 0n;
      let batchSell = 0n;
      for (const ev of batch.events) {
        if (ev.event !== 'TradeEvent' || ev.mint !== mint) continue;
        const sol = BigInt(ev.sol_amount);
        if (ev.is_buy) batchBuy += sol;
        else batchSell += sol;
      }
      if (batchBuy < MIN_BATCH_BUY_SOL || batchSell >= batchBuy) continue;

      candidates.delete(mint);
      decided.add(mint);
      const amount = STAKE < cap ? STAKE : cap;
      if (amount < MIN_BUY) continue;
      if (slots <= 0 || free < amount + tx * 2n) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      free -= amount + tx;
      slots -= 1;
    }

    return orders;
  },
});
