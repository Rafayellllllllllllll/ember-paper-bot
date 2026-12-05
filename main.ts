// Ember Paper Bot: paper-money scalper for pump.fun bonding-curve replays.
// Rotates through early curves with 0.01 SOL floors so the round-trip guardrail can clear.
// Selective entries: wait for buy-led flow, stake larger, sell on a clearer mark-up or washout.
import {
  BPS,
  LAMPORTS_PER_SOL,
  runBot,
} from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const MIN_BUY = LAMPORTS_PER_SOL / 100n; // 0.01 SOL
const STAKE = LAMPORTS_PER_SOL / 10n; // 0.1 SOL
const MAX_SLIPPAGE_BPS = 2_000;
const TAKE_PROFIT_BPS = 1_200n; // ~12%
const STOP_BPS = 1_800n; // ~18%
const MAX_HOLD_SLOTS = 4_000;
const MIN_TRADES_BEFORE_BUY = 4;
const MIN_BATCH_BUY_SOL = LAMPORTS_PER_SOL / 50n; // 0.02 SOL of buys in-batch

type Track = {
  buySlot: number;
  cost: bigint;
  tokens: bigint;
  peak: bigint;
};

const candidates = new Set<Pubkey>();
const tracks = new Map<Pubkey, Track>();
const decided = new Set<Pubkey>();

function quoteForSell(state: BotState, mint: Pubkey, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete || tokens <= 0n) return 0n;
  const vt = curve.virtual_token_reserves;
  const vq = curve.virtual_quote_reserves;
  if (vt <= 0n || vq <= 0n) return 0n;
  return (tokens * vq) / (vt + tokens);
}

function buyPressure(batch: Batch, mint: Pubkey) {
  let buys = 0;
  let sells = 0;
  let buySol = 0n;
  let sellSol = 0n;
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent' || e.mint !== mint) continue;
    const sol = BigInt(e.sol_amount);
    if (e.is_buy) {
      buys += 1;
      buySol += sol;
    } else {
      sells += 1;
      sellSol += sol;
    }
  }
  return { buys, sells, buySol, sellSol };
}

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    const orders: OrderInput[] = [];

    for (const [mint, holding] of state.positions) {
      const prior = tracks.get(mint);
      if (prior === undefined) {
        tracks.set(mint, {
          buySlot: state.slot,
          cost: holding.cost_lamports,
          tokens: holding.token_amount,
          peak: quoteForSell(state, mint, holding.token_amount),
        });
      } else {
        prior.tokens = holding.token_amount;
        prior.cost = holding.cost_lamports;
        const mark = quoteForSell(state, mint, holding.token_amount);
        if (mark > prior.peak) prior.peak = mark;
      }
    }
    for (const mint of [...tracks.keys()]) {
      if (!state.positions.has(mint)) tracks.delete(mint);
    }

    for (const e of batch.events) {
      if (e.event === 'CreateEvent' && !decided.has(e.mint)) candidates.add(e.mint);
      if (e.event === 'CompleteEvent') {
        candidates.delete(e.mint);
        decided.add(e.mint);
      }
    }

    for (const [mint, track] of tracks) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (holding === undefined || holding.token_amount <= 0n) continue;
      if (curve === undefined || curve.complete) continue;
      let pendingSell = false;
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell' && p.order.mint === mint) pendingSell = true;
      }
      if (pendingSell) continue;

      const mark = quoteForSell(state, mint, holding.token_amount);
      const held = state.slot - track.buySlot;
      const { sells, buySol, sellSol } = buyPressure(batch, mint);
      const takeProfit = mark * BPS >= track.cost * (BPS + TAKE_PROFIT_BPS);
      const stop = mark * BPS <= track.cost * (BPS - STOP_BPS);
      const stalled = held >= MAX_HOLD_SLOTS;
      const washout = sells >= 2 && sellSol > buySol * 2n;
      if (takeProfit || stop || stalled || washout) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        slots += 1;
      }
    }

    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const mint = e.mint;
      if (!candidates.has(mint) || decided.has(mint)) continue;
      if (e.event !== 'TradeEvent' || !e.is_buy) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) {
        candidates.delete(mint);
        decided.add(mint);
        continue;
      }
      if (curve.trades < MIN_TRADES_BEFORE_BUY) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY) continue;

      const { buys, buySol, sellSol } = buyPressure(batch, mint);
      if (buys < 2 || buySol < MIN_BATCH_BUY_SOL || sellSol >= buySol) continue;

      candidates.delete(mint);
      decided.add(mint);
      let amount = STAKE < cap ? STAKE : cap;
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
