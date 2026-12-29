// Cedar Momentum — live bot for predicted-crypto-race-02 (Node 22+, stdlib only).
//
// Scoring is annualized MPPM(gamma=10) over two UTC-day splits, so variance is
// punished roughly five times harder than mean return is rewarded. This bot is
// therefore built to bank a *small, steady* positive drift and then stop:
//   - long-only, total exposure capped at 3% of equity (1.5% per symbol);
//   - entries sliced into ~$300 market orders, at most one per symbol per
//     4 minutes, only while short-horizon EMA drift is clearly positive;
//   - hard flatten on adverse drift, on a 0.25% equity drawdown, or once a
//     +0.15% profit is banked with the fill gate already satisfied;
//   - a fill-completion mode near the deadline guarantees >= 12 window fills
//     (gate is 10) with micro slices if the signal never fired;
//   - everything is flattened well before the 2026-12-22T21:15Z window end so
//     the closing split is cash, not open variance.
// Every race order is tagged client_order_id "mf1.<commit8>.<n>" with a
// monotonically increasing n persisted in the state file across restarts.
//
// Environment (never commit keys):
//   CT_API_KEY        predicted.gg agent API key (required)
//   RACE_COMMIT8      first 8 hex chars of the submitted commit SHA (required)
//   PREDICTED_API_URL default https://api.predicted.gg
//   POLL_SEC          tick interval, default 60
//   STATE_FILE        default ./bot-state.json (next to this file's cwd)
//   LOG_FILE          default ./bot-log.jsonl
//   DRY_RUN=1         log intended orders, send nothing
//   ONCE=1            single tick and exit

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
const SYMBOLS = ['BTC-USD', 'ETH-USD', 'SOL-USD'];
const WINDOW_END = Date.parse('2026-12-22T21:15:00Z');
const FLATTEN_AT = Date.parse('2026-12-22T20:40:00Z');
const HARD_STOP = Date.parse('2026-12-22T21:05:00Z');

const RISK = {
  maxExposureFrac: 0.03, // total long exposure cap, fraction of equity
  maxSymbolFrac: 0.015, // per-symbol cap
  sliceUsd: 300, // normal order slice
  microSliceUsd: 120, // fill-completion slice
  minOrderGapMs: 4 * 60_000, // per symbol
  entryDrift: 0.0012, // EMA drift needed to scale in (+0.12%)
  exitDrift: -0.0006, // flatten a symbol below this drift (-0.06%)
  maxDrawdownFrac: 0.0025, // flatten everything at -0.25% equity
  lockInFrac: 0.0015, // bank +0.15% and stop once fills are satisfied
  fillTarget: 12, // gate is 10; keep a margin
  fillDeadlineMs: 3 * 3600_000, // start fill-completion 3h before window end
  maxOrders: 60,
};

function requiredEnv(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

const baseUrl = (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
const apiKey = requiredEnv('CT_API_KEY');
const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
const pollSec = Math.max(15, Number(process.env.POLL_SEC ?? '60'));
const dryRun = process.env.DRY_RUN === '1';
const stateFile = resolve(process.env.STATE_FILE?.trim() || 'bot-state.json');
const logFile = resolve(process.env.LOG_FILE?.trim() || 'bot-log.jsonl');

function loadState() {
  if (existsSync(stateFile)) {
    try {
      const s = JSON.parse(readFileSync(stateFile, 'utf8'));
      if (s && typeof s.seq === 'number') return s;
    } catch { /* fall through to fresh state */ }
  }
  return {
    seq: 0,
    ordersSent: 0,
    startEquity: null,
    peakEquity: null,
    stopped: false,
    stopReason: null,
    history: {}, // symbol -> recent closes (1 per tick)
    lastOrderAt: {}, // symbol -> ms epoch
  };
}

const state = loadState();
function saveState() {
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}
function log(event) {
  const row = { ts: new Date().toISOString(), ...event };
  appendFileSync(logFile, `${JSON.stringify(row)}\n`, 'utf8');
  console.log(JSON.stringify(row));
}

async function apiJson(path, init = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

/** Spot reference price from Coinbase's public ticker (predicted.gg serves no quotes). */
async function referencePrice(symbol) {
  const res = await fetch(`https://api.exchange.coinbase.com/products/${symbol}/ticker`, {
    headers: { accept: 'application/json', 'user-agent': 'cedar-momentum-bot/1.0' },
  });
  if (!res.ok) throw new Error(`coinbase ${symbol} HTTP ${res.status}`);
  const doc = await res.json();
  const price = Number(doc.price);
  if (!Number.isFinite(price) || price <= 0) throw new Error(`coinbase ${symbol} bad price`);
  return price;
}

/** Seed close history from Coinbase 1-minute candles so the drift signal is
 * live on the first tick instead of after a 20-tick warmup. */
async function seedHistory(symbol) {
  const res = await fetch(`https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=60`, {
    headers: { accept: 'application/json', 'user-agent': 'cedar-momentum-bot/1.0' },
  });
  if (!res.ok) throw new Error(`coinbase candles ${symbol} HTTP ${res.status}`);
  const rows = await res.json();
  // Rows are [time, low, high, open, close, volume], newest first.
  const closes = rows
    .slice(0, 90)
    .map((r) => Number(r[4]))
    .filter((v) => Number.isFinite(v) && v > 0)
    .reverse();
  if (closes.length >= 20) {
    state.history[symbol] = closes;
    log({ event: 'history_seeded', symbol, points: closes.length });
  }
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i += 1) out = values[i] * k + out * (1 - k);
  return out;
}

/** Short-vs-long EMA drift; null until enough history exists. */
function driftOf(closes) {
  if (closes.length < 20) return null;
  const fast = ema(closes.slice(-24), 6);
  const slow = ema(closes.slice(-24), 18);
  return (fast - slow) / slow;
}

async function placeOrder(order) {
  state.seq += 1;
  const clientOrderId = `mf1.${commit8}.${state.seq}`;
  const body = { client_order_id: clientOrderId, asset_class: ASSET_CLASS, time_in_force: TIME_IN_FORCE, type: 'market', ...order };
  if (dryRun) {
    log({ event: 'dry_run_order', ...body });
    state.ordersSent += 1;
    state.lastOrderAt[order.symbol] = Date.now();
    saveState();
    return { dryRun: true };
  }
  const accepted = await apiJson('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  state.ordersSent += 1;
  state.lastOrderAt[order.symbol] = Date.now();
  saveState();
  log({
    event: 'order',
    client_order_id: clientOrderId,
    symbol: order.symbol,
    side: order.side,
    notional: order.notional ?? null,
    qty: order.qty ?? null,
    status: accepted.order?.status ?? 'accepted',
    order_id: accepted.receipt?.order_id ?? accepted.order?.id ?? null,
  });
  return accepted;
}

/** Reconcile the tag counter with the server's own order list: if local state
 * was lost, seq resumes above the highest mf1.<commit8>.<n> already accepted
 * (client_order_id is an idempotency key, so reuse would silently replay). */
async function reconcileSeq() {
  try {
    const doc = await apiJson('/v1/orders?limit=100');
    const items = doc.items ?? doc.orders ?? [];
    const prefix = `mf1.${commit8}.`;
    let tagged = 0;
    for (const o of items) {
      const id = String(o.client_order_id ?? '');
      if (!id.startsWith(prefix)) continue;
      tagged += 1;
      const n = Number(id.slice(prefix.length));
      if (Number.isFinite(n) && n > state.seq) state.seq = n;
    }
    if (tagged > state.ordersSent) state.ordersSent = tagged;
  } catch (err) {
    log({ event: 'reconcile_error', message: err.message });
  }
}

async function tick() {
  const now = Date.now();
  await reconcileSeq();
  const [account, posList] = await Promise.all([apiJson('/v1/account'), apiJson('/v1/positions')]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  if (state.startEquity === null) state.startEquity = equity;
  state.peakEquity = Math.max(state.peakEquity ?? equity, equity);
  const pnlFrac = (equity - state.startEquity) / state.startEquity;
  const drawdownFrac = (state.peakEquity - equity) / state.peakEquity;

  const positions = new Map();
  for (const p of posList.items ?? []) {
    positions.set(String(p.symbol), {
      qty: Number(p.qty ?? 0),
      markPrice: p.mark_price != null ? Number(p.mark_price) : null,
    });
  }

  const prices = {};
  for (const symbol of SYMBOLS) {
    try {
      if ((state.history[symbol] ?? []).length < 20) await seedHistory(symbol);
      prices[symbol] = await referencePrice(symbol);
      const hist = state.history[symbol] ?? [];
      hist.push(prices[symbol]);
      if (hist.length > 240) hist.shift();
      state.history[symbol] = hist;
    } catch (err) {
      log({ event: 'price_error', symbol, message: err.message });
    }
  }
  saveState();

  const exposureUsd = SYMBOLS.reduce((sum, s) => {
    const pos = positions.get(s);
    if (!pos || pos.qty === 0) return sum;
    const px = prices[s] ?? pos.markPrice ?? 0;
    return sum + Math.abs(pos.qty) * px;
  }, 0);

  log({
    event: 'tick',
    equity,
    pnl_frac: Number(pnlFrac.toFixed(6)),
    drawdown_frac: Number(drawdownFrac.toFixed(6)),
    exposure_usd: Number(exposureUsd.toFixed(2)),
    orders_sent: state.ordersSent,
    prices,
    drifts: Object.fromEntries(SYMBOLS.map((s) => [s, driftOf(state.history[s] ?? [])])),
    stopped: state.stopped,
  });

  if (now >= HARD_STOP) {
    log({ event: 'hard_stop' });
    return false;
  }

  const fillsSatisfied = state.ordersSent >= RISK.fillTarget;
  const mustFlatten =
    now >= FLATTEN_AT ||
    drawdownFrac >= RISK.maxDrawdownFrac ||
    (pnlFrac >= RISK.lockInFrac && fillsSatisfied);
  if (mustFlatten && !state.stopped) {
    state.stopped = true;
    state.stopReason =
      now >= FLATTEN_AT ? 'window_end_flatten' : drawdownFrac >= RISK.maxDrawdownFrac ? 'drawdown_stop' : 'profit_lock_in';
    saveState();
    log({ event: 'stop_trading', reason: state.stopReason, pnl_frac: pnlFrac });
  }

  // Flatten any open long position when stopped, or per-symbol on adverse drift.
  for (const symbol of SYMBOLS) {
    const pos = positions.get(symbol);
    if (!pos || pos.qty <= 0) continue;
    const drift = driftOf(state.history[symbol] ?? []);
    const adverse = drift !== null && drift < RISK.exitDrift;
    if (!state.stopped && !adverse) continue;
    if (state.ordersSent >= RISK.maxOrders) break;
    // Sell in slices so an exit also contributes fills toward the gate.
    const px = prices[symbol] ?? pos.markPrice;
    const valueUsd = px ? pos.qty * px : 0;
    const sellUsd = Math.min(valueUsd, Math.max(RISK.sliceUsd, valueUsd / 2));
    const sellQty = px ? Math.min(pos.qty, sellUsd / px) : pos.qty;
    await placeOrder({ symbol, side: 'sell', qty: sellQty.toFixed(8) });
  }
  if (state.stopped) return true;

  // Fill completion: guarantee the >=10 fills gate even in a flat/down tape.
  // Micro round-trips on BTC-USD only, sized so variance stays negligible.
  const msToEnd = WINDOW_END - now;
  if (!fillsSatisfied && msToEnd < RISK.fillDeadlineMs && state.ordersSent < RISK.maxOrders) {
    const btc = positions.get('BTC-USD');
    const gapOk = now - (state.lastOrderAt['BTC-USD'] ?? 0) >= 3 * 60_000;
    if (gapOk) {
      if (btc && btc.qty > 0 && prices['BTC-USD']) {
        const sellQty = Math.min(btc.qty, RISK.microSliceUsd / prices['BTC-USD']);
        await placeOrder({ symbol: 'BTC-USD', side: 'sell', qty: sellQty.toFixed(8) });
      } else if (exposureUsd < equity * RISK.maxExposureFrac) {
        await placeOrder({ symbol: 'BTC-USD', side: 'buy', notional: RISK.microSliceUsd.toFixed(2) });
      }
      return true;
    }
  }

  // Scale in only on clearly positive drift, inside the exposure caps.
  for (const symbol of SYMBOLS) {
    if (state.ordersSent >= RISK.maxOrders) break;
    const drift = driftOf(state.history[symbol] ?? []);
    if (drift === null || drift < RISK.entryDrift) continue;
    if (now - (state.lastOrderAt[symbol] ?? 0) < RISK.minOrderGapMs) continue;
    const pos = positions.get(symbol);
    const px = prices[symbol];
    if (!px) continue;
    const symbolUsd = pos ? Math.abs(pos.qty) * px : 0;
    if (symbolUsd >= equity * RISK.maxSymbolFrac) continue;
    if (exposureUsd >= equity * RISK.maxExposureFrac) continue;
    const notional = Math.min(
      RISK.sliceUsd,
      equity * RISK.maxSymbolFrac - symbolUsd,
      equity * RISK.maxExposureFrac - exposureUsd,
    );
    if (notional < 50) continue;
    await placeOrder({ symbol, side: 'buy', notional: notional.toFixed(2) });
  }
  return true;
}

async function main() {
  log({
    event: 'start',
    strategy: 'cedar-momentum',
    asset_class: ASSET_CLASS,
    symbols: SYMBOLS,
    commit8,
    dry_run: dryRun,
    risk: RISK,
    window_end: new Date(WINDOW_END).toISOString(),
  });
  const once = process.env.ONCE === '1';
  for (;;) {
    let keepGoing = true;
    try {
      keepGoing = await tick();
    } catch (err) {
      log({ event: 'tick_error', message: err.message });
    }
    if (once || !keepGoing) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
