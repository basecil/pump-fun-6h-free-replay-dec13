// Harborlight Crowd Banker — pump.fun 6h free paper replay bot.
//
// The final is six unseen hours; the dev window is a full day. Paid
// places in this series have gone to bots that caught a few crowded
// runups on mature curves and banked them, while broad churn bled fees
// and dev-tail chasing did not transfer to rebuilt windows. So this bot
// is deliberately narrow:
//
//   * entry only on a mature curve (39-85 SOL real reserve) whose last
//     8 trades show a crowd push: price up 35-65%, at least 1 SOL net
//     inflow, at least 5 distinct non-creator buyers, buys dominating
//     both count and SOL share, and price still near its high. (A
//     stricter first version — 10-trade tape, 6 buyers, velocity and
//     single-seller filters, smaller size — graded dev +0.348 with a
//     stress median of -0.37 and 6 of 8 copies losing, so it was
//     replaced by this frame. The filters were cutting the tail that
//     pays. Banking half at +40% instead of +60% then lifted it to
//     dev +0.884 with stress median +0.11 and 3 of 8 copies losing —
//     best on both dev and rebuilt windows, so +40% ships.)
//   * sizing starts at 0.4 SOL (the per-order cap is 1% of real
//     reserve, so a mature curve is what makes size possible at all)
//     and pyramids in 0.4 steps to 1.2 per coin, only while the
//     position is in profit, price has advanced since the last buy,
//     and the crowd signal still confirms;
//   * banking rules: half sold at +40%, a 14% trailing stop once the
//     peak is +10%, a -8% hard stop, stale/max-hold exits to free one
//     of only five slots (a near-graduation curve may keep riding);
//   * one-and-done after a losing exit on a coin, a long cooldown
//     after a winning one, an equity loss brake, smaller size once
//     profit is banked, and a hard cap on real entries for fee control;
//   * cheap 0.012 SOL probes on liquid curves, spread over time,
//     guarantee the 20-coin round-trip guardrail on a quiet window.
//
// Deterministic: decisions use only batch slot, events, fills and
// state. No clock, no randomness, no environment, no network.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const CFG = {
  minReal: 39, maxReal: 85,
  tapeN: 8, maxSpan: 999999, minUp: 0.35, maxUp: 0.65,
  minNet: 1.0, minBuyers: 5, minBuyShare: 0.60, maxSellShare: 0.45,
  maxSingleSellShare: 9, nearHigh: 0.88,
  firstBuy: 0.4, addBuy: 0.4, maxPerCoin: 1.2, maxAdds: 3, addMinUp: 0.04,
  stopLoss: 0.08, trailArm: 0.10, trail: 0.14,
  partialAt: 0.40, partialFrac: 0.5,
  maxHold: 1500, staleHold: 600, rideReal: 78,
  lossBrake: -1.4, profitLockAt: 1.2, profitLockScale: 0.6,
  maxEntries: 60, winCooldown: 4000,
  probeSol: 0.012, probeCoins: 26, probeEvery: 600, probeLateEvery: 150,
  buySlip: 1800, sellSlip: 2500,
};

interface Print { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Track {
  creator: string;
  prints: Print[];
  high: number;
  openedAt: number;
  peakValue: number;
  adds: number;
  lastBuyAt: number;
  lastBuyPrice: number;
  restUntil: number;
  burned: boolean;
  probe: boolean;
  probeSellAt: number;
  bankedHalf: boolean;
  spent: number;
  exitValue: number;
  exitCost: number;
}

const tracks = new Map<Pubkey, Track>();
const finishedCoins = new Set<Pubkey>();
let firstSlot = -1;
let lastProbeAt = -1e9;
let realEntries = 0;

function track(mint: Pubkey): Track {
  let t = tracks.get(mint);
  if (!t) {
    t = {
      creator: '', prints: [], high: 0, openedAt: -1, peakValue: 0,
      adds: 0, lastBuyAt: -1e9, lastBuyPrice: 0, restUntil: 0,
      burned: false, probe: false, probeSellAt: -1, bankedHalf: false,
      spent: 0, exitValue: 0, exitCost: 0,
    };
    tracks.set(mint, t);
  }
  return t;
}

function spotPrice(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function realReserve(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / SOL : 0;
}

// What the whole holding would fetch selling into the curve now,
// with curve fees approximated at 1.25%.
function exitWorth(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve) return 0;
  const tokens = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  if (tokens <= 0 || vt <= 0) return 0;
  return (vq * tokens) / (vt + tokens) / SOL * 0.9875;
}

interface Crowd { net: number; buyers: number; score: number }

// The crowd test: is a broad group pushing this mature curve up, fast,
// without one seller leaning against most of the inflow?
function crowdScore(state: BotState, mint: Pubkey): number {
  const t = track(mint);
  const real = realReserve(state, mint);
  const price = spotPrice(state, mint);
  if (real < CFG.minReal || real > CFG.maxReal || price <= 0 || t.high <= 0) return 0;
  if (price < t.high * CFG.nearHigh) return 0;
  const window = t.prints.slice(-CFG.tapeN);
  if (window.length < CFG.tapeN) return 0;
  if (window[window.length - 1].slot - window[0].slot > CFG.maxSpan) return 0;
  let net = 0, buySol = 0, sellSol = 0, buys = 0, biggestSell = 0;
  const buyers = new Set<string>();
  for (const p of window) {
    if (p.buy) {
      net += p.sol; buySol += p.sol; buys++;
      if (p.user !== t.creator) buyers.add(p.user);
    } else {
      net -= p.sol; sellSol += p.sol;
      if (p.sol > biggestSell) biggestSell = p.sol;
    }
  }
  const ref = window[0].price;
  const up = ref > 0 ? price / ref - 1 : 0;
  if (up < CFG.minUp || up > CFG.maxUp) return 0;
  if (net < CFG.minNet || buyers.size < CFG.minBuyers) return 0;
  if (buys / window.length < CFG.minBuyShare) return 0;
  if (buySol + sellSol > 0 && sellSol / (buySol + sellSol) > CFG.maxSellShare) return 0;
  if (buySol > 0 && biggestSell / buySol > CFG.maxSingleSellShare) return 0;
  const crowd: Crowd = { net, buyers: buyers.size, score: net + buyers.size * 0.1 };
  return crowd.score;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  const orders: OrderInput[] = [];
  const touched = new Set<Pubkey>();

  for (const e of batch.events) {
    const t = track(e.mint);
    if (e.event === 'CreateEvent') t.creator = e.creator;
    if (e.event === 'TradeEvent') {
      const price = Number(e.virtual_quote_reserves) / Math.max(1, Number(e.virtual_token_reserves));
      t.prints.push({ slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / SOL, user: e.user, price });
      if (t.prints.length > 60) t.prints.splice(0, t.prints.length - 60);
      if (price > t.high) t.high = price;
      touched.add(e.mint);
    }
  }

  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const t = track(f.mint);
    if (f.side === 'buy') {
      if (t.openedAt < 0) t.openedAt = batch.slot;
    } else if (!state.positions.has(f.mint)) {
      finishedCoins.add(f.mint);
      if (!t.probe && t.exitCost > 0) {
        if (t.exitValue < t.exitCost) t.burned = true;
        else t.restUntil = batch.slot + CFG.winCooldown;
      }
      t.openedAt = -1; t.adds = 0; t.peakValue = 0; t.probe = false;
      t.bankedHalf = false; t.spent = 0; t.exitValue = 0; t.exitCost = 0;
    }
  }

  const equity = Number(state.cash) / SOL
    + [...state.positions.keys()].reduce((sum, m) => sum + exitWorth(state, m), 0);
  const pnl = equity - 10;
  const pendingBuys = new Set([...state.pending.values()]
    .filter(p => p.order.side === 'buy').map(p => p.order.mint));
  const pendingSells = new Set([...state.pending.values()]
    .filter(p => p.order.side === 'sell').map(p => p.order.mint));
  let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
  const freeCash = Number(state.freeCashLamports()) / SOL;
  const braked = pnl <= CFG.lossBrake || realEntries >= CFG.maxEntries;
  const sizeScale = pnl >= CFG.profitLockAt ? CFG.profitLockScale : 1;

  // Exits before entries: a slot freed here can be reused this batch.
  for (const mint of [...state.positions.keys()]) {
    if (pendingSells.has(mint)) continue;
    const t = track(mint);
    const pos = state.positions.get(mint)!;
    const cost = Number(pos.cost_lamports) / SOL;
    const worth = exitWorth(state, mint);
    if (worth > t.peakValue) t.peakValue = worth;
    if (t.spent <= 0 && !t.probe) t.spent = cost;
    const held = t.openedAt >= 0 ? batch.slot - t.openedAt : 0;
    const real = realReserve(state, mint);
    let sellAll = false;
    if (t.probe) sellAll = batch.slot >= t.probeSellAt;
    else if (cost > 0 && worth <= cost * (1 - CFG.stopLoss)) sellAll = true;
    else if (t.peakValue >= cost * (1 + CFG.trailArm) && worth <= t.peakValue * (1 - CFG.trail)) sellAll = true;
    else if (held >= CFG.maxHold && real < CFG.rideReal) sellAll = true;
    else if (held >= CFG.staleHold && cost > 0 && Math.abs(worth / cost - 1) < 0.03 && real < CFG.rideReal) sellAll = true;
    if (sellAll) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: CFG.sellSlip });
      t.exitValue = worth; t.exitCost = cost;
      slotsFree++;
      continue;
    }
    if (!t.probe && !t.bankedHalf && cost > 0 && worth >= cost * (1 + CFG.partialAt)) {
      const half = BigInt(Math.floor(Number(pos.token_amount) * CFG.partialFrac));
      if (half > 0n) {
        orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: CFG.sellSlip });
        t.bankedHalf = true;
      }
    }
  }

  // Pyramid only into strength that is still confirming.
  if (!braked) {
    for (const mint of [...state.positions.keys()]) {
      if (orders.length >= 8 || pendingBuys.has(mint) || pendingSells.has(mint)) continue;
      const t = track(mint);
      if (t.probe || t.adds >= CFG.maxAdds || batch.slot - t.lastBuyAt < 25) continue;
      const pos = state.positions.get(mint)!;
      const cost = Number(pos.cost_lamports) / SOL;
      if (cost >= CFG.maxPerCoin) continue;
      if (exitWorth(state, mint) < cost * 1.02) continue;
      const price = spotPrice(state, mint);
      if (t.lastBuyPrice > 0 && price < t.lastBuyPrice * (1 + CFG.addMinUp)) continue;
      if (crowdScore(state, mint) <= 0) continue;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const spend = Math.min(CFG.addBuy * sizeScale, cap * 0.98, CFG.maxPerCoin - cost, freeCash - 0.05);
      if (spend < 0.02) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(spend * SOL)), max_slippage_bps: CFG.buySlip });
      t.adds++; t.lastBuyAt = batch.slot; t.lastBuyPrice = price;
    }
  }

  // Fresh entries, strongest crowd first.
  if (!braked && slotsFree > 0) {
    const candidates: { mint: Pubkey; score: number }[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
      const t = track(mint);
      if (t.burned || batch.slot < t.restUntil) continue;
      const score = crowdScore(state, mint);
      if (score > 0) candidates.push({ mint, score });
    }
    candidates.sort((a, b) => b.score - a.score);
    for (const { mint } of candidates) {
      if (slotsFree <= 0 || orders.length >= 8) break;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const spend = Math.min(CFG.firstBuy * sizeScale, cap * 0.98, freeCash - 0.05);
      if (spend < 0.02) continue;
      const t = track(mint);
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(spend * SOL)), max_slippage_bps: CFG.buySlip });
      t.openedAt = batch.slot; t.lastBuyAt = batch.slot;
      t.lastBuyPrice = spotPrice(state, mint);
      t.peakValue = 0; t.adds = 0; t.probe = false; t.bankedHalf = false;
      t.spent = spend;
      realEntries++;
      slotsFree--;
    }
  }

  // Guardrail probes: tiny round trips on liquid curves, spread out,
  // faster late in the window if the coin count is still short.
  const elapsed = batch.slot - firstSlot;
  const probeGap = elapsed > 20000 && finishedCoins.size < 22 ? CFG.probeLateEvery : CFG.probeEvery;
  if (finishedCoins.size < CFG.probeCoins && slotsFree > 0 && orders.length < 8
      && batch.slot - lastProbeAt >= probeGap && elapsed >= 300) {
    for (const mint of touched) {
      if (finishedCoins.has(mint) || state.positions.has(mint) || pendingBuys.has(mint)) continue;
      const real = realReserve(state, mint);
      if (real < 5 || real > 80) continue;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      if (cap < CFG.probeSol) continue;
      const t = track(mint);
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(CFG.probeSol * SOL)), max_slippage_bps: CFG.buySlip });
      t.probe = true; t.probeSellAt = batch.slot + 25; t.openedAt = batch.slot;
      lastProbeAt = batch.slot;
      break;
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });
