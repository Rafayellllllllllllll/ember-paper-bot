// Ember Paper Bot: paper-money scalper for pump.fun bonding-curve replays.
// Rotates through early curves with 0.01 SOL floors so the round-trip guardrail can clear.
// Buys early coins once the size cap clears 0.01 SOL and recent flow is buy-led,
// then sells on a modest mark-up, a stall, or sell-led flow so it can rotate
// through many mints. Deterministic: no clock, no env, no Math.random.
import {
  BPS,
  LAMPORTS_PER_SOL,
  runBot,
} from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const MIN_BUY = LAMPORTS_PER_SOL / 100n; // 0.01 SOL — round-trip floor
const STAKE = LAMPORTS_PER_SOL / 20n; // 0.05 SOL per buy when the cap allows
const MAX_SLIPPAGE_BPS = 2_500;
const TAKE_PROFIT_BPS = 600n; // ~6% above cost before fees
const STOP_BPS = 1_200n; // cut if mark falls ~12% under cost
const MAX_HOLD_SLOTS = 2_400; // rotate if a hold goes cold
const MIN_TRADES_BEFORE_BUY = 2;

type Track = {
  buySlot: number;
  cost: bigint;
  tokens: bigint;
  peak: bigint;
};

const candidates = new Set<Pubkey>();
const tracks = new Map<Pubkey, Track>();
const decided = new Set<Pubkey>(); // bought or skipped forever

function quoteForSell(state: BotState, mint: Pubkey, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete || tokens <= 0n) return 0n;
  // Constant-product sell against virtual reserves (pre-fee estimate).
  const vt = curve.virtual_token_reserves;
  const vq = curve.virtual_quote_reserves;
  if (vt <= 0n || vq <= 0n) return 0n;
  return (tokens * vq) / (vt + tokens);
}

function buyPressure(batch: Batch, mint: Pubkey): { buys: number; sells: number; buySol: bigint; sellSol: bigint } {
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

    // Refresh tracks from fills / positions.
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

    // Discover new curves.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent' && !decided.has(e.mint)) candidates.add(e.mint);
      if (e.event === 'CompleteEvent') {
        candidates.delete(e.mint);
        decided.add(e.mint);
      }
    }

    // Sells first: free slots and cash.
    for (const [mint, track] of tracks) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (holding === undefined || holding.token_amount <= 0n) continue;
      if (curve === undefined || curve.complete) continue;
      // Skip if a sell is already pending.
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
      const stalled = held >= MAX_HOLD_SLOTS && mark <= track.peak;
      const flowOut = sells > 0 && sellSol > buySol;
      if (takeProfit || stop || stalled || flowOut) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        free += 0n; // cash returns on fill; do not double-count
        slots += 1;
      }
    }

    // Buys: rotate into fresh curves with buy-led flow.
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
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

      const { buys, buySol, sellSol } = buyPressure(batch, mint);
      // Prefer coins that are still being bought in this batch.
      if (buys === 0 && e.event !== 'TradeEvent') continue;
      if (sellSol > buySol && buys === 0) {
        candidates.delete(mint);
        decided.add(mint);
        continue;
      }

      candidates.delete(mint);
      decided.add(mint);
      let amount = STAKE < cap ? STAKE : cap;
      if (amount < MIN_BUY) continue;
      if (slots <= 0 || free < amount + tx) continue;
      // Leave a little cash for fees on the exit.
      if (free - amount - tx < tx) continue;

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
