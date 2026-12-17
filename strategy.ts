// Momentum sniper for the 6-hour Pump.fun paper replay.
//
// The bot watches every curve's trade flow and only buys coins showing
// broad, persistent buy pressure: several distinct buyers, buy volume
// well ahead of sell volume, a real SOL reserve deep enough that the
// per-order size cap allows a meaningful stake, and a price that has
// climbed steadily rather than in one vertical candle. Positions are
// small (a fraction of the 10 SOL bankroll, always inside the size cap),
// at most five at once, and every position has a hard exit: take-profit,
// stop-loss, sell-pressure flip, or a slot-based time stop. The entry
// bar relaxes late in the window if fewer than 20 distinct coins have
// been traded, so the distinct-mints guardrail is met without forcing
// bad trades early. Pure function of the event stream: deterministic.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

const MAX_STAKE = LAMPORTS_PER_SOL / 8n; // 0.125 SOL per coin at most
const MIN_STAKE = LAMPORTS_PER_SOL / 100n; // 0.01 SOL: below this, fees eat the edge
const TAKE_PROFIT = 0.28;
const STOP_LOSS = 0.16;
const TIME_STOP_SLOTS = 1800; // roughly twelve minutes of slots
const MAX_SLIPPAGE_BPS = 1200;
const DISTINCT_TARGET = 20;

interface Flow {
  buys: number;
  sells: number;
  buyLamports: bigint;
  sellLamports: bigint;
  buyers: Set<string>;
  firstPrice: number;
  lastPrice: number;
  peakPrice: number;
  createdSlot: number;
  lastSlot: number;
  traded: boolean;
}

const flows = new Map<string, Flow>();
const attempted = new Set<string>(); // one entry attempt per coin, ever
const entrySlot = new Map<string, number>();
const entryPrice = new Map<string, number>();
let distinctTraded = 0;
let batchesSeen = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // Scale both sides down before the float division to stay precise.
  return Number(virtualQuote / 1000n) / Number(virtualToken / 1000n + 1n);
}

function flow(mint: string, slot: number): Flow {
  let f = flows.get(mint);
  if (f === undefined) {
    f = {
      buys: 0,
      sells: 0,
      buyLamports: 0n,
      sellLamports: 0n,
      buyers: new Set(),
      firstPrice: 0,
      lastPrice: 0,
      peakPrice: 0,
      createdSlot: slot,
      lastSlot: slot,
      traded: false,
    };
    flows.set(mint, f);
  }
  return f;
}

export async function run(): Promise<void> {
  await runBot({
    onBatch(state, batch) {
      batchesSeen++;
      const touched = new Set<string>();
      for (const e of batch.events) {
        const f = flow(e.mint, e.slot);
        f.lastSlot = e.slot;
        touched.add(e.mint);
        if (e.event === 'TradeEvent') {
          const amount = BigInt(e.quote_amount || e.sol_amount || '0');
          if (e.is_buy) {
            f.buys++;
            f.buyLamports += amount;
            f.buyers.add(e.user);
          } else {
            f.sells++;
            f.sellLamports += amount;
          }
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          if (p > 0) {
            if (f.firstPrice === 0) f.firstPrice = p;
            f.lastPrice = p;
            if (p > f.peakPrice) f.peakPrice = p;
          }
        }
      }

      const orders: OrderInput[] = [];
      const tx = state.txFeeLamports();

      // Exits first: mark every holding against its curve reserves.
      for (const [mint, holding] of state.positions) {
        const curve = state.curves.get(mint);
        const f = flows.get(mint);
        if (curve === undefined || curve.complete) continue;
        const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const entry = entryPrice.get(mint);
        const since = entrySlot.get(mint) ?? batch.slot;
        let exit = false;
        if (entry !== undefined && entry > 0 && p > 0) {
          const gain = p / entry - 1;
          if (gain >= TAKE_PROFIT || gain <= -STOP_LOSS) exit = true;
          if (f !== undefined && f.peakPrice > entry * 1.15 && p < f.peakPrice * 0.82) exit = true;
        }
        if (batch.slot - since >= TIME_STOP_SLOTS) exit = true;
        if (f !== undefined && f.sells > f.buys && f.sellLamports > f.buyLamports) exit = true;
        if (exit && holding.token_amount > 0n) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          } satisfies SellInput);
          entrySlot.delete(mint);
          entryPrice.delete(mint);
        }
      }
      if (orders.length > 0) return orders.slice(0, state.hello.caps.max_orders_per_batch);

      // Entries: rank freshly touched curves by buy-pressure quality.
      const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (slotsFree <= 0) return [];
      // Late-window relaxation keeps the 20-distinct-coins guardrail in
      // reach; early on, only the clean setup trades.
      const relaxed = distinctTraded < DISTINCT_TARGET && batchesSeen > 4000;
      const minBuyers = relaxed ? 3 : 5;
      const minRatio = relaxed ? 1.6 : 2.2;

      const candidates: { mint: string; quality: number }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || attempted.has(mint)) continue;
        const f = flows.get(mint);
        const curve = state.curves.get(mint);
        if (f === undefined || curve === undefined || curve.complete) continue;
        if (f.buyers.size < minBuyers) continue;
        if (f.buyLamports < LAMPORTS_PER_SOL / 2n) continue; // real money must be flowing
        const ratio =
          f.sellLamports === 0n ? 99 : Number(f.buyLamports) / Number(f.sellLamports);
        if (ratio < minRatio) continue;
        if (f.firstPrice <= 0 || f.lastPrice <= 0) continue;
        const climb = f.lastPrice / f.firstPrice;
        if (climb < 1.15 || climb > 4.5) continue; // steady climb, not a vertical spike
        if (f.lastPrice < f.peakPrice * 0.85) continue; // already rolling over
        const cap = state.maxBuyLamports(mint);
        if (cap < MIN_STAKE) continue;
        const quality =
          Math.log1p(Number(f.buyLamports) / 1e9) * Math.min(ratio, 6) * f.buyers.size;
        candidates.push({ mint, quality });
      }
      candidates.sort((a, b) => b.quality - a.quality);

      let free = state.freeCashLamports();
      const buys: BuyInput[] = [];
      for (const c of candidates) {
        if (buys.length >= Math.min(slotsFree, state.hello.caps.max_orders_per_batch)) break;
        const cap = state.maxBuyLamports(c.mint);
        let stake = cap < MAX_STAKE ? cap : MAX_STAKE;
        // Keep at least half the bankroll in reserve for later setups.
        const reserve = LAMPORTS_PER_SOL * 4n;
        if (free - stake - tx < reserve && distinctTraded >= DISTINCT_TARGET) continue;
        if (stake < MIN_STAKE || free < stake + tx) continue;
        attempted.add(c.mint);
        buys.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: stake,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        free -= stake + tx;
        const f = flows.get(c.mint);
        if (f !== undefined && !f.traded) {
          f.traded = true;
          distinctTraded++;
        }
        entrySlot.set(c.mint, batch.slot);
        if (f !== undefined) entryPrice.set(c.mint, f.lastPrice);
      }
      return buys;
    },
  });
}
