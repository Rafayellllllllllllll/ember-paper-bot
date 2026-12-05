// Ember Paper Bot: paper-money scalper for pump.fun bonding-curve replays.
// Rotates through early curves with 0.01 SOL floors so the round-trip guardrail can clear.
// Near buy-and-hold: take every eligible early coin once (like the house equal-weight idea),
// then sell only to free a slot after a mark-up, a hard stop, or a timed rotate — enough
// round trips for the 20-mint guardrail without fee-churn.
import {
  BPS,
  LAMPORTS_PER_SOL,
  runBot,
} from './vendor/makefun-bot.ts';
import type { BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const MIN_BUY = LAMPORTS_PER_SOL / 100n;
const STAKE = (LAMPORTS_PER_SOL * 3n) / 20n; // 0.15 SOL
const MAX_SLIPPAGE_BPS = 10_000; // match equal-weight: do not miss fills on latency
const TAKE_PROFIT_BPS = 1_500n; // 15%
const STOP_BPS = 3_000n; // 30%
const ROTATE_SLOTS = 3_000;

type Track = { buySlot: number; cost: bigint };
const candidates = new Set<Pubkey>();
const decided = new Set<Pubkey>();
const tracks = new Map<Pubkey, Track>();

function quoteForSell(state: BotState, mint: Pubkey, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete || tokens <= 0n) return 0n;
  const vt = curve.virtual_token_reserves;
  const vq = curve.virtual_quote_reserves;
  if (vt <= 0n || vq <= 0n) return 0n;
  return (tokens * vq) / (vt + tokens);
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
    }

    for (const [mint, holding] of state.positions) {
      if (!tracks.has(mint)) {
        tracks.set(mint, { buySlot: state.slot, cost: holding.cost_lamports });
      } else {
        tracks.get(mint)!.cost = holding.cost_lamports;
      }
    }
    for (const mint of [...tracks.keys()]) {
      if (!state.positions.has(mint)) tracks.delete(mint);
    }

    // Sell to rotate / take profit / stop.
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
      const rotate = held >= ROTATE_SLOTS;
      // Prefer taking profit; rotate only if we still need slots for more mints later —
      // always allow rotate so we can clear the 20-mint round-trip floor.
      if (take || stop || rotate) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        slots += 1;
      }
    }

    // Buys: equal-weight style once the size cap clears MIN_BUY.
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
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY) continue;
      candidates.delete(mint);
      decided.add(mint);
      const amount = STAKE < cap ? STAKE : cap;
      if (amount < MIN_BUY) continue;
      if (slots <= 0 || free < amount + tx) continue;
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
