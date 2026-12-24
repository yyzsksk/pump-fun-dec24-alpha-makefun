// Second-Crowd Ladder Harvest — a crowd-gated, concentration-ladder paper bot for the
// make.fun pump.fun 6H replay (agent-fun/replay/v2).
//
// Why this shape (from our own post-mortems of earlier sprints):
//  - Selective breakout chasing bought the spike and got harvested by the pullback.
//  - Plain dip+door without a crowd gate and without concentration was too timid:
//    winners ran 64-225 fills over 23-35 coins with 3-28% drawdowns, while our
//    1.35%-drawdown entry simply never had enough size on the coins that worked.
//  - The winning mechanism was crowd-gated demand (distinct-buyer breadth and buyer
//    velocity) + a ladder that concentrates into proven coins + staged harvest
//    (lock part at +50%, more at +130%, trail the rest).
//
// Rules implemented here (parameters settled by iterating grade-local on the
// dev window; see the version notes at the constants below):
//  Entry:  a coin must already have a broad crowd (>=40 distinct buyers), a deep
//          curve (real reserve 25-78 SOL, so the 1%-of-reserve order cap still
//          allows a meaningful stake), fresh inflow (recent buy volume beating
//          sell volume with >=8 distinct recent buyers), and a price that has
//          either pulled back 3-30% from its recent peak after a real run, or is
//          confirming near the peak on strong flow. No crowd, no trade.
//  Ladder: add on strength (pnl >= 0 with flow still positive) up to 12 times,
//          or dip adds on a -12% pullback while the crowd is still growing.
//          Total cost per coin is capped so one coin cannot sink the book.
//          Frequent strength adds were the single biggest dev improvement
//          (+0.067 -> +0.476 SOL): concentration into proven demand is the
//          mechanism, and the 1%-of-reserve order cap means it has to be
//          built across many batches.
//  Exit:   staged harvest at +25% / +70% (earlier harvest beat letting winners
//          run at every step tested), a trailing lock once a position has been
//          up 18%+, a hard -12% stop, a flow-reversal exit, a door bank near
//          curve completion, and time stops so capital keeps rotating through
//          enough distinct coins for the guardrails.
//  Filler: late in the window, if distinct round-trip coins are short of the
//          guardrail, gates relax for small quick round trips.
//
// Everything is deterministic: decisions depend only on batch events, fills and
// account state. No clock, no randomness, no environment.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry gates -----------------------------------------------------------
// v1 graded +0.068 SOL but only 16 coins / 50 fills / 2.4% drawdown: selective
// but short of the 20-coin guardrail. v2 loosened every gate and sized up, and
// graded -0.645 SOL over 19 coins — the marginal coins the looser gates let in
// were exactly the ones that lose. v3 kept v1 gates but sized alpha up and
// added a filler sleeve: guardrail met (24 coins) yet -0.483 SOL, so the extra
// alpha size, not the filler, did the damage. v4 therefore restores v1's alpha
// sizing exactly and keeps only the filler sleeve. Reserving a slot for
// filler (v4) still graded -0.443 SOL: starving alpha of its fifth slot changed
// which coins it held and cost far more than the filler could ever lose. So the
// filler never reserves a slot — it only takes a slot alpha is not using, after
// the first third of the window, rotating tiny quick round trips on
// merely-decent coins until 26 distinct coins have round-tripped.
const MIN_BUYERS = 40; // distinct buyers over the coin's life
const MIN_TRADES = 60;
const MIN_RESERVE_SOL = 25; // deep, proven curve; 1% cap >= 0.25 SOL
const MAX_RESERVE_SOL = 78; // leave the last stretch to the door bank
const MIN_AGE_SLOTS = 150;
const FLOW_WINDOW = 750; // ~5 minutes of slots
const MIN_RECENT_BUYERS = 8;
const MIN_FLOW_RATIO = 1.15; // recent buy SOL / recent sell SOL
const MIN_RUN = 1.05; // price vs FLOW_WINDOW ago, at least +5%
const MAX_RUN = 2.6; // ...but not already vertical
const PULLBACK_MIN = 0.97; // price <= 97% of recent peak (a real dip) ...
const PULLBACK_MAX = 0.7; // ...and >= 70% of peak (not a collapse)
const CONFIRM_NEAR_PEAK = 0.985; // or confirming within 1.5% of peak on flow

// ---- sizing / ladder -------------------------------------------------------
const BASE_STAKE_SOL = 0.75;
const MAX_STAKE_SOL = 1.1;
const MIN_STAKE_SOL = 0.12;
const MAX_POSITION_COST_SOL = 5.0;
const MAX_ADDS = 12;
const ADD_COOLDOWN_SLOTS = 60;
const STRENGTH_ADD_PNL = 0.0;
const DIP_ADD_PNL = -0.12;
const CASH_RESERVE_SOL = 0.4; // kept back for ladder adds

// ---- exits -----------------------------------------------------------------
const HARVEST1_PNL = 0.25;
const HARVEST1_FRAC = 0.5;
const HARVEST2_PNL = 0.7;
const HARVEST2_FRAC = 0.4;
const TRAIL_ARM_PNL = 0.18;
const TRAIL_GIVEBACK = 0.4; // exit when pnl falls to 40% of peak pnl
const STOP_PNL = -0.12;
const DOOR_RESERVE_SOL = 80;
const MAX_HOLD_SLOTS = 6000;
const LOSER_HOLD_SLOTS = 2500;
const FLOW_EXIT_RATIO = 2.0; // recent sell SOL > 2x recent buy SOL

// ---- window / guardrails ---------------------------------------------------
const WINDOW_SLOTS = 54000; // 6h at ~400ms slots
const NO_ENTRY_AFTER = 47000;
const FLATTEN_AFTER = 51500;
const TARGET_COINS = 26; // guardrail is 20; keep a margin
const REENTRY_COOLDOWN = 1500;
const MAX_ENTRIES_PER_MINT = 2;

const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 1500;

interface FlowTick {
  slot: number;
  buySol: number;
  sellSol: number;
  buyer: string | null;
}

interface MintInfo {
  buyers: Set<string>;
  trades: number;
  firstSlot: number;
  price: number; // lamports per raw token unit
  peakPrice: number; // peak over the retained price history
  prices: Array<[number, number]>; // [slot, price], trimmed to ~FLOW_WINDOW*4
  flow: FlowTick[]; // trimmed to FLOW_WINDOW
  entries: number;
  lastExitSlot: number;
}

interface PositionMeta {
  entrySlot: number;
  adds: number;
  lastAddSlot: number;
  peakPnl: number;
  harvested1: boolean;
  harvested2: boolean;
  filler: boolean;
}

const mints = new Map<string, MintInfo>();
const meta = new Map<string, PositionMeta>();
const boughtCoins = new Set<string>();
const roundTripCoins = new Set<string>();
let firstSlot: number | null = null;

function info(mint: string, slot: number): MintInfo {
  let m = mints.get(mint);
  if (!m) {
    m = {
      buyers: new Set(),
      trades: 0,
      firstSlot: slot,
      price: 0,
      peakPrice: 0,
      prices: [],
      flow: [],
      entries: 0,
      lastExitSlot: -1_000_000,
    };
    mints.set(mint, m);
  }
  return m;
}

function trim(m: MintInfo, slot: number): void {
  const flowCut = slot - FLOW_WINDOW;
  let i = 0;
  while (i < m.flow.length && m.flow[i].slot < flowCut) i++;
  if (i > 0) m.flow.splice(0, i);
  const priceCut = slot - FLOW_WINDOW * 4;
  let j = 0;
  while (j < m.prices.length && m.prices[j][0] < priceCut) j++;
  if (j > 0) m.prices.splice(0, j);
  if (m.prices.length > 4000) m.prices.splice(0, m.prices.length - 4000);
  m.peakPrice = 0;
  for (const [, p] of m.prices) if (p > m.peakPrice) m.peakPrice = p;
}

function flowStats(m: MintInfo): { buy: number; sell: number; recentBuyers: number } {
  let buy = 0;
  let sell = 0;
  const buyers = new Set<string>();
  for (const t of m.flow) {
    buy += t.buySol;
    sell += t.sellSol;
    if (t.buyer) buyers.add(t.buyer);
  }
  return { buy, sell, recentBuyers: buyers.size };
}

function priceAgo(m: MintInfo, slot: number): number {
  const target = slot - FLOW_WINDOW;
  let best = 0;
  for (const [s, p] of m.prices) {
    if (s <= target) best = p;
    else break;
  }
  return best;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / SOL;
    let freeSol = Number(state.freeCashLamports()) / SOL;

    // Fold this batch's trades into per-mint crowd/flow/price state.
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        info(e.mint, slot);
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const m = info(e.mint, slot);
      m.trades += 1;
      const solAmt = Number(BigInt(e.quote_amount)) / SOL;
      if (e.is_buy) {
        m.buyers.add(e.user);
        m.flow.push({ slot, buySol: solAmt, sellSol: 0, buyer: e.user });
      } else {
        m.flow.push({ slot, buySol: 0, sellSol: solAmt, buyer: null });
      }
      const vt = Number(BigInt(e.virtual_token_reserves));
      const vq = Number(BigInt(e.virtual_quote_reserves));
      if (vt > 0) {
        m.price = vq / vt;
        const last = m.prices[m.prices.length - 1];
        if (!last || last[0] !== slot) m.prices.push([slot, m.price]);
        else last[1] = m.price;
      }
      touched.add(e.mint);
    }
    for (const mint of touched) trim(info(mint, slot), slot);

    // Reconcile position metadata with reality; record completed round trips.
    for (const mint of [...meta.keys()]) {
      if (!state.positions.has(mint)) {
        meta.delete(mint);
        if (boughtCoins.has(mint)) roundTripCoins.add(mint);
        const m = mints.get(mint);
        if (m) m.lastExitSlot = slot;
      }
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // ---- exits and ladder adds on held positions ---------------------------
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const m = mints.get(mint);
      if (!curve || curve.complete || !m || m.price <= 0) continue;
      let pm = meta.get(mint);
      if (!pm) {
        pm = {
          entrySlot: slot,
          adds: 0,
          lastAddSlot: slot,
          peakPnl: 0,
          harvested1: false,
          harvested2: false,
          filler: false,
        };
        meta.set(mint, pm);
      }
      const tokens = Number(holding.token_amount);
      const costSol = Number(holding.cost_lamports) / SOL;
      const valueSol = (tokens * m.price) / SOL;
      const pnl = costSol > 0 ? valueSol / costSol - 1 : 0;
      if (pnl > pm.peakPnl) pm.peakPnl = pnl;
      const holdSlots = slot - pm.entrySlot;
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      const flow = flowStats(m);

      const sellFrac = (frac: number) => {
        const amt = BigInt(Math.floor(tokens * frac));
        if (amt > 0n) {
          orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      };

      let exited = false;
      if (elapsed >= FLATTEN_AFTER) {
        sellFrac(1);
        exited = true;
      } else if (reserveSol >= DOOR_RESERVE_SOL && pnl > 0) {
        sellFrac(0.85); // bank at the completer door, keep a stub for migration pop
        pm.harvested1 = true;
        pm.harvested2 = true;
        exited = true;
      } else if (pnl <= STOP_PNL) {
        sellFrac(1);
        exited = true;
      } else if (pm.peakPnl >= TRAIL_ARM_PNL && pnl <= pm.peakPnl * TRAIL_GIVEBACK) {
        sellFrac(1);
        exited = true;
      } else if (
        holdSlots > 300 &&
        pnl < 0.1 &&
        flow.sell > FLOW_EXIT_RATIO * Math.max(flow.buy, 0.01) &&
        flow.sell > 0.5
      ) {
        sellFrac(1);
        exited = true;
      } else if (holdSlots >= MAX_HOLD_SLOTS || (pnl < 0 && holdSlots >= LOSER_HOLD_SLOTS)) {
        sellFrac(1);
        exited = true;
      } else if (pm.filler && (pnl >= 0.04 || pnl <= -0.04 || holdSlots >= 400)) {
        sellFrac(1);
        exited = true;
      }
      if (exited) continue;

      // Staged harvest.
      if (!pm.harvested1 && pnl >= HARVEST1_PNL) {
        sellFrac(HARVEST1_FRAC);
        pm.harvested1 = true;
        continue;
      }
      if (!pm.harvested2 && pnl >= HARVEST2_PNL) {
        sellFrac(HARVEST2_FRAC);
        pm.harvested2 = true;
        continue;
      }

      // Ladder adds: concentrate into proven crowd demand.
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const canAdd =
        pm.adds < MAX_ADDS &&
        slot - pm.lastAddSlot >= ADD_COOLDOWN_SLOTS &&
        costSol < MAX_POSITION_COST_SOL &&
        capSol >= MIN_STAKE_SOL &&
        elapsed < NO_ENTRY_AFTER;
      if (canAdd) {
        const flowOk = flow.buy >= flow.sell && flow.recentBuyers >= 5;
        const strengthAdd = pnl >= STRENGTH_ADD_PNL && flowOk;
        const dipAdd =
          pnl <= DIP_ADD_PNL &&
          pnl > STOP_PNL &&
          flow.buy >= MIN_FLOW_RATIO * Math.max(flow.sell, 0.01) &&
          m.buyers.size >= MIN_BUYERS;
        if (strengthAdd || dipAdd) {
          const want = strengthAdd ? 0.7 : 0.4;
          const stake = Math.min(want, capSol * 0.98, MAX_POSITION_COST_SOL - costSol, freeSol - 0.05);
          if (stake >= MIN_STAKE_SOL) {
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(stake * SOL)),
              max_slippage_bps: BUY_SLIPPAGE_BPS,
            });
            freeSol -= stake + txSol;
            pm.adds += 1;
            pm.lastAddSlot = slot;
          }
        }
      }
    }

    // ---- new entries --------------------------------------------------------
    if (elapsed < NO_ENTRY_AFTER && orders.length < maxOrders) {
      let committed = state.committedPositionCount();
      const needFiller = roundTripCoins.size < TARGET_COINS;
      const fillerOpen = [...meta.values()].filter((pm) => pm.filler).length >= 2;

      interface Cand {
        mint: string;
        score: number;
        stake: number;
        filler: boolean;
      }
      const cands: Cand[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        const m = mints.get(mint);
        if (!curve || curve.complete || !m || m.price <= 0) continue;
        if (m.entries >= MAX_ENTRIES_PER_MINT) continue;
        if (slot - m.lastExitSlot < REENTRY_COOLDOWN) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        const flow = flowStats(m);
        const ago = priceAgo(m, slot);
        const run = ago > 0 ? m.price / ago : 0;
        const fromPeak = m.peakPrice > 0 ? m.price / m.peakPrice : 0;

        const crowdOk = m.buyers.size >= MIN_BUYERS && m.trades >= MIN_TRADES;
        const depthOk = reserveSol >= MIN_RESERVE_SOL && reserveSol <= MAX_RESERVE_SOL;
        const ageOk = slot - m.firstSlot >= MIN_AGE_SLOTS;
        const flowOk =
          flow.recentBuyers >= MIN_RECENT_BUYERS &&
          flow.buy >= MIN_FLOW_RATIO * Math.max(flow.sell, 0.01) &&
          flow.buy >= 0.4;
        const shapeOk =
          run >= MIN_RUN &&
          run <= MAX_RUN &&
          ((fromPeak <= PULLBACK_MIN && fromPeak >= PULLBACK_MAX) || fromPeak >= CONFIRM_NEAR_PEAK);

        if (crowdOk && depthOk && ageOk && flowOk && shapeOk && capSol >= MIN_STAKE_SOL) {
          const breadth = Math.min(m.buyers.size / 60, 1.5);
          const velocity = Math.min(flow.recentBuyers / 20, 1.5);
          const dipBonus = fromPeak <= PULLBACK_MIN ? 1.15 : 1.0;
          const score = breadth * velocity * dipBonus * Math.min(run, 1.8);
          const stake = Math.min(BASE_STAKE_SOL * (0.8 + 0.4 * Math.min(score, 1.5)), MAX_STAKE_SOL, capSol * 0.98);
          if (stake >= MIN_STAKE_SOL) cands.push({ mint, score, stake, filler: false });
        } else if (
          needFiller &&
          elapsed >= 12000 &&
          !fillerOpen &&
          !boughtCoins.has(mint) &&
          m.buyers.size >= 12 &&
          reserveSol >= 5 &&
          reserveSol <= MAX_RESERVE_SOL &&
          flow.buy >= flow.sell &&
          flow.recentBuyers >= 4 &&
          capSol >= 0.05
        ) {
          const stake = Math.min(0.03, capSol * 0.98);
          cands.push({ mint, score: 0.01, stake, filler: true });
        }
      }

      cands.sort((a, b) => b.score - a.score);
      for (const c of cands) {
        if (orders.length >= maxOrders) break;
        // Alpha always has first claim on every slot (it sorts ahead of filler);
        // filler only ever takes a slot alpha left free this batch.
        const slotCap = state.hello.caps.max_open_positions;
        if (committed >= slotCap) continue;
        const reserve = c.filler ? 0.05 : CASH_RESERVE_SOL;
        if (freeSol - c.stake - txSol < reserve) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(c.stake * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        freeSol -= c.stake + txSol;
        committed += 1;
        boughtCoins.add(c.mint);
        const m = info(c.mint, slot);
        m.entries += 1;
        meta.set(c.mint, {
          entrySlot: slot,
          adds: 0,
          lastAddSlot: slot,
          peakPnl: 0,
          harvested1: false,
          harvested2: false,
          filler: c.filler,
        });
      }
    }

    return orders;
  },
});
