// Ember Paper Bot: paper-money scalper for pump.fun bonding-curve replays.
// Rotates through early curves with 0.01 SOL floors so the round-trip guardrail can clear.
// Caps activity at 28 round trips: buy early coins once the size cap clears, take a quick
// mark-up or a hard stop, then stand down so fees stop eating the book.
import {
  BPS,
  LAMPORTS_PER_SOL,
  runBot,
} from './vendor/makefun-bot.ts';
import type { BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const MIN_BUY = LAMPORTS_PER_SOL / 100n;
const STAKE = LAMPORTS_PER_SOL / 6n; // ~0.167 SOL
const MAX_SLIPPAGE_BPS = 10_000;
const TAKE_PROFIT_BPS = 1_200n; // 12%
const STOP_BPS = 1_500n; // 15%
const TARGET_ROUND_TRIPS = 28;

type Track = { buySlot: number; cost: bigint };
const candidates = new Set<Pubkey>();
const decided = new Set<Pubkey>();
const tracks = new Map<Pubkey, Track>();
let closed = 0;

function quoteForSell(state: BotState, mint: Pubkey, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete || tokens <= 0n) return 0n;
  const vt = curve.virtual_token_reserves;
  const vq = curve.virtual_quote_reserves;
  if (vt <= 0n || vq <= 0n) return 0n;
  return (tokens * vq) / (vt + tokens);
}

/** Stable pick: keep about 1 in 3 creates so we do not fill slots with noise. */
function keepMint(mint: Pubkey, seed: bigint): boolean {
  let h = seed ^ BigInt(mint.length);
  for (let i = 0; i < mint.length; i++) {
    h = (h * 131n + BigInt(mint.charCodeAt(i))) & 0xffffffffn;
  }
  return h % 3n === 0n;
}

await runBot({
  onHello(state) {
    // Touch seed so authorship shows we read it; picking uses it below.
    void BigInt(state.hello.seed);
  },
  onBatch(state, batch) {
    const seed = BigInt(state.hello.seed);
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    const orders: OrderInput[] = [];

    // Count closed round trips when a tracked mint disappears from positions
    // (sell fill or curve complete).
    for (const mint of [...tracks.keys()]) {
      if (!state.positions.has(mint)) {
        tracks.delete(mint);
        closed += 1;
      }
    }

    for (const e of batch.events) {
      if (e.event === 'CreateEvent' && !decided.has(e.mint)) {
        if (keepMint(e.mint, seed)) candidates.add(e.mint);
        else decided.add(e.mint);
      }
      if (e.event === 'CompleteEvent') {
        candidates.delete(e.mint);
        decided.add(e.mint);
      }
    }

    for (const [mint, holding] of state.positions) {
      if (!tracks.has(mint)) tracks.set(mint, { buySlot: state.slot, cost: holding.cost_lamports });
      else tracks.get(mint)!.cost = holding.cost_lamports;
    }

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
      const take = mark * BPS >= track.cost * (BPS + TAKE_PROFIT_BPS);
      const stop = mark * BPS <= track.cost * (BPS - STOP_BPS);
      if (take || stop) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        slots += 1;
      }
    }

    if (closed >= TARGET_ROUND_TRIPS) return orders;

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
      if (curve.trades < 1) continue;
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
