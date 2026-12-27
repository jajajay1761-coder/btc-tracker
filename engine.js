/* letusbull engine: prices, probability, calls and paper trading for Polymarket BTC 5m / 15m rounds.
 * Runs unchanged in a browser (bot.html) and in Node (bot.js). It never places real orders. */
(function (root, make) {
  if (typeof module === 'object' && module.exports) module.exports = make();
  else root.Engine = make();
})(typeof self !== 'undefined' ? self : this, function () {
'use strict';

/* ================= settings ================= */
const CONFIG = {
  markets: {
    // check: seconds left when the Up/Down call is locked in and scored. open/stop: no buying this close to the start/end.
    // weight: our estimate vs the market's price. Fitted on real December 2026 rounds, then re-learned from the live record.
    '5m':  { len: 300, twap: 60, check: 120, open: 20, stop: 25, weight: 0.15 },
    '15m': { len: 900, twap: 60, check: 300, open: 30, stop: 30, weight: 0.35 },
  },
  fee: 0.05,            // taker fee = rate * p * (1-p) per share. Replaced by the market's own rate when it is published
  fillDelay: 2,         // paper orders fill against the book this many seconds later, not the one that triggered them
  hold: 3,              // seconds a signal must survive before it becomes a call
  stake: 10,            // dollars per paper trade
  minShares: 5,
};

/* ================= maths (pure, tested) ================= */
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const logit = p => { p = clamp(p, 1e-4, 1 - 1e-4); return Math.log(p / (1 - p)); };
const expit = x => 1 / (1 + Math.exp(-x));
const cdfT6 = x => { const s = x / Math.sqrt(6 + x * x), q = 1 - s * s; return .5 + .5 * s * (1 + q / 2 + 3 * q * q / 8); };

// Volatility per square-root minute, blended from the last 15, 60 and 240 one-minute returns.
// Coefficients come from the fit already used by the v8 page (2025 data, checked on 2026).
const VOL = [-0.3593, 0.4601, 0.3136, 0.1993];
function volFrom(closes) {
  if (closes.length < 241) return null;
  const r = []; for (let i = closes.length - 240; i < closes.length; i++) r.push(Math.log(closes[i] / closes[i - 1]) ** 2);
  const v = n => Math.max(Math.sqrt(r.slice(-n).reduce((a, b) => a + b, 0) / n), 1e-5);
  return Math.exp(VOL[0] + VOL[1] * Math.log(v(15)) + VOL[2] * Math.log(v(60)) + VOL[3] * Math.log(v(240)));
}

// Chance that the average price over the final `W` seconds finishes at or above K.
// `known` is the average of the part of that window that has already happened.
function fairProb({ spot, K, left, W, vol, known = null, noise = 1e-4 }) {
  left = Math.max(left, 0);
  let mean = spot, varMin;
  if (left >= W) varMin = (left - W + W / 3) / 60;
  else { const r = left / W; mean = (known ?? spot) * (1 - r) + spot * r; varMin = left / 60 * r * r / 3; }
  const sd = Math.sqrt(vol * vol * varMin + noise * noise), z = Math.log(mean / K) / sd;
  return { p: clamp(cdfT6(z), .005, .995), z, sd, mean };
}
const blend = (model, market, w) => market == null ? model : expit(w * logit(model) + (1 - w) * logit(market));
const cost = (price, rate) => price + rate * price * (1 - price);

// Walk the asks: how many shares does `usd` buy without paying more than `limit`?
function walk(asks, usd, limit, rate) {
  let shares = 0, spent = 0, paid = 0;
  for (const [p, size] of asks) {
    if (p > limit + 1e-9) break;
    const c = cost(p, rate), n = Math.min(size, (usd - spent) / c);
    if (n <= 0) break;
    shares += n; spent += n * c; paid += n * p;
  }
  return shares ? { shares, spent, price: paid / shares } : null;
}
// Best weight for our estimate on settled rounds. Pulled towards the default until there is evidence.
function fitWeight(rows, prior) {
  if (rows.length < 100) return prior;
  let best = prior, low = Infinity;
  for (let w = 0; w <= 1.0001; w += .05) {
    let l = 8 * (w - prior) ** 2;
    for (const r of rows) { const p = clamp(blend(r.model, r.market, w), .002, .998); l -= Math.log(r.up ? p : 1 - p); }
    if (l < low) { low = l; best = w; }
  }
  return +best.toFixed(2);
}
function summarize(log) {
  const done = log.filter(r => r.up != null), dir = done.filter(r => r.final != null);
  const calls = done.filter(r => r.call && r.call.status === 'filled');
  const scored = done.filter(r => r.model != null && r.market != null);
  const pnl = r => ((r.call.side === 'up') === !!r.up ? r.call.shares : 0) - r.call.spent;
  const ret = calls.map(r => pnl(r) / r.call.spent), n = ret.length;
  const mean = n ? ret.reduce((a, b) => a + b, 0) / n : 0;
  const sd = n > 1 ? Math.sqrt(ret.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  const err = n > 1 ? 1.96 * sd / Math.sqrt(n) : null;
  const brier = k => scored.length ? scored.reduce((a, r) => a + (r[k] - r.up) ** 2, 0) / scored.length : null;
  let sum = 0; const curve = calls.slice().sort((a, b) => a.end - b.end).map(r => ({ t: r.end, v: +(sum += pnl(r)).toFixed(2) }));
  const bins = []; for (let i = 0; i < 10; i++) {
    const b = scored.filter(r => Math.min(9, Math.floor(r.final * 10)) === i);
    if (b.length) bins.push({ said: b.reduce((a, r) => a + r.final, 0) / b.length, won: b.reduce((a, r) => a + r.up, 0) / b.length, n: b.length });
  }
  const checked = done.filter(r => r.official && r.local != null);
  return {
    rounds: scored.length, dir: dir.length, right: dir.filter(r => (r.final >= .5) === !!r.up).length, expected: dir.length ? dir.reduce((a, r) => a + Math.max(r.final, 1 - r.final), 0) / dir.length : null,
    calls: n, wins: calls.filter(r => pnl(r) > 0).length,
    breakeven: n ? calls.reduce((a, r) => a + r.call.spent / r.call.shares, 0) / n : null,
    net: sum, staked: calls.reduce((a, r) => a + r.call.spent, 0), roi: mean, roiErr: err,
    missed: log.filter(r => r.call && r.call.status === 'missed').length,
    brierModel: brier('model'), brierMarket: brier('market'), brierFinal: brier('final'),
    agree: checked.length ? checked.filter(r => r.local === r.up).length / checked.length : null, checked: checked.length,
    curve, bins,
    verdict: n < 200 ? ['wait', `Not proven yet. ${n} of 200 settled buys needed before the profit figure means anything.`]
      : mean - err > 0 ? ['good', 'Positive after fees, and unlikely to be luck alone. Still a paper result.']
      : mean > 0 ? ['wait', 'Positive after fees, but still within the range luck can produce.']
      : ['bad', 'Losing after fees. Do not trade this with real money.'],
  };
}

/* ================= the rules, shared by the live bot and backtest.js =================
 * Each track is one kind of trade. `live` tracks tell you to buy. The rest are practice: they lost money, or proved
 * nothing, on past rounds, so they are recorded on paper and never shown as an instruction. */
const TRACKS = {
  strong: { name: 'Strong call', live: true, stop: 20, spread: .04, min: { '5m': .93, '15m': .80 }, both: { '5m': true, '15m': false }, maxAsk: .97 },
  early:  { name: 'Early call', live: true, only: '15m', stop: 25, spread: .04, lo: .50, hi: .85, gap: .05 },
  cheap:  { name: 'Long shot', live: false, stop: 25, spread: .04, lo: .05, hi: .50, gap: .10 },
  scalp:  { name: 'Scalp', live: false, repeat: true, stop: 60, spread: .03, lo: .15, hi: .85, jump: .12, lag: .05, tp: .08, sl: .05, time: 90 },
};
// v: { left, age, model, market, final, spread, ask:{up,down}, model10, market10 }  ->  'up', 'down' or null
function signal(id, m, v) {
  const k = TRACKS[id]; if (k.only && k.only !== m) return null;
  if (v.market == null || v.age < 30 || v.left < k.stop || v.spread > k.spread + 1e-9) return null;
  const mine = s => s === 'up' ? v.model : 1 - v.model;
  if (id === 'strong') {
    const s = v.final >= .5 ? 'up' : 'down', c = Math.max(v.final, 1 - v.final);
    return c >= k.min[m] && (!k.both[m] || mine(s) >= k.min[m]) && v.ask[s] != null && v.ask[s] <= k.maxAsk ? s : null;
  }
  for (const s of ['up', 'down']) {
    const a = v.ask[s], d = s === 'up' ? 1 : -1; if (a == null || a < k.lo || a >= k.hi) continue;
    if (id === 'scalp') { if (v.model10 != null && d * (v.model - v.model10) > k.jump && d * (v.market - v.market10) < k.lag) return s; }
    else if (mine(s) - a >= k.gap && mine(s) - a <= .5) return s;
  }
  return null;
}
// what would make the strong call fire: the Bitcoin price where the bot's own estimate reaches the bar
function priceFor(p, o) { let lo = o.K * .97, hi = o.K * 1.03; if (fairProb({ ...o, spot: hi }).p < p || fairProb({ ...o, spot: lo }).p > p) return null; for (let i = 0; i < 40; i++) { const x = (lo + hi) / 2; if (fairProb({ ...o, spot: x }).p < p) lo = x; else hi = x; } return (lo + hi) / 2; }

/* ================= helpers ================= */
const parse = v => typeof v === 'string' ? JSON.parse(v) : v;
const money = (x, d = 0) => '$' + Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = p => Math.round(p * 100) + '%';
const cents = p => +(p * 100).toFixed(1) + '¢';
const slugOf = (m, start) => `btc-updown-${m}-${start}`;
function median(a) { const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }
// The averaging window has changed before, so use the market's own setting if it publishes one.
function findTwap(o, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 5) return null;
  for (const [k, v] of Object.entries(o)) {
    if (/twap|lookback/i.test(k) && Number(v) >= 5 && Number(v) <= 300) return Number(v);
    const inner = typeof v === 'object' ? findTwap(v, depth + 1) : null; if (inner) return inner;
  }
  return null;
}
function readEvent(e) {
  const k = e?.markets?.[0]; if (!k) return null;
  const names = parse(k.outcomes), tok = parse(k.clobTokenIds), px = k.outcomePrices ? parse(k.outcomePrices).map(Number) : [];
  const u = names.findIndex(x => /^(up|yes)$/i.test(x)), d = 1 - u; if (u < 0 || !tok?.[u] || !tok?.[d]) return null;
  const rate = Number(k.feeSchedule?.rate);
  return { title: e.title || k.question || '', up: tok[u], down: tok[d], beat: Number(e.eventMetadata?.priceToBeat) || null,
    fee: k.feesEnabled === false ? 0 : rate >= .02 && rate <= .2 ? rate : null, twap: findTwap(k.cryptoMarketConfig) || findTwap(e.cryptoMarketConfig),
    result: k.closed && (px[u] === 1 || px[u] === 0) ? px[u] : null };
}
const readBook = b => ({
  asks: (b.asks || []).map(x => [+x.price, +x.size]).sort((a, c) => a[0] - c[0]),
  bids: (b.bids || []).map(x => [+x.price, +x.size]).sort((a, c) => c[0] - a[0]) });

const hasBook = (r, v) => r.book && v.t - r.bookAt < 8;

/* ================= engine ================= */
class Engine {
  constructor({ storage, config = {}, now } = {}) {
    this.cfg = { ...CONFIG, ...config }; this.storage = storage || { load: () => null, save() {} };
    this.offset = 0; this.now = now || (() => (Date.now() + this.offset) / 1000);
    this.cb = new Map();                                 // second -> Coinbase price
    this.anchors = new Map();                            // round start -> official price / Coinbase average, minus 1
    this.candles = new Map(); this.flow = [];
    this.spot = null; this.seen = { coinbase: 0, polymarket: 0 };
    this.rounds = {}; this.timers = []; this.sockets = [];
    let old; try { old = this.storage.load(); } catch (e) { old = null; }
    this.log = Array.isArray(old) ? old : []; this.restat();
  }
  restat() {
    this.weight = {};
    for (const m in this.cfg.markets) this.weight[m] = fitWeight(this.log.filter(r => r.m === m && r.up != null && r.model != null && r.market != null).slice(-3000), this.cfg.markets[m].weight);
    this.stats = { all: summarize(this.log) };
    for (const m in this.cfg.markets) this.stats[m] = summarize(this.log.filter(r => r.m === m));
  }
  save() { this.log = this.log.slice(-6000); try { this.storage.save(this.log); } catch (e) { this.saveError = String(e.message || e); } }

  /* ----- prices ----- */
  onCoinbase(p, t, usd, buy) {
    if (!(p > 0)) return; this.spot = p; this.seen.coinbase = this.now();
    if (t == null) return;
    this.cb.set(Math.floor(t), p);
    const m = Math.floor(t / 60) * 60, c = this.candles.get(m);
    if (!c) this.candles.set(m, { t: m, o: p, h: p, l: p, c: p }); else { c.h = Math.max(c.h, p); c.l = Math.min(c.l, p); c.c = p; }
    if (usd) this.flow.push({ t, usd, buy });
  }
  coinbaseOk() { return this.spot != null && this.now() - this.seen.coinbase < 6; }
  // The markets settle on a Chainlink average that is no longer streamed for free. Polymarket still publishes that
  // number as each round's price to beat, so we use it to measure how far Coinbase sits from it, and correct for that.
  basis() { const a = [...this.anchors].sort((x, y) => x[0] - y[0]).slice(-6).map(x => x[1]); return a.length ? median(a) : 0; }
  anchored() { return this.anchors.size >= 3 && this.now() - Math.max(...this.anchors.keys()) < 1800; }
  anchor(start, twap, beat) {
    const c = this.coinbaseAvg(start - twap, start); if (!c || Math.abs(beat / c.v - 1) > .005) return;
    this.anchors.set(start, beat / c.v - 1); if (this.anchors.size > 24) this.anchors.delete(Math.min(...this.anchors.keys()));
  }
  // Coinbase average over [from, to): from live trades, or from the minute candle if we were not running then.
  coinbaseAvg(from, to) {
    let n = 0, sum = 0; for (let s = from; s < to; s++) { let v; for (let i = 0; i < 5 && !v; i++) v = this.cb.get(s - i); if (v) { sum += v; n++; } }
    if (n >= Math.max(1, (to - from) * .75)) return { v: sum / n, src: 'live' };
    const c = this.candles.get(from); return to - from === 60 && c?.done ? { v: (c.o + c.h + c.l + c.c) / 4, src: 'candle' } : null;
  }
  indexAvg(from, to) { const a = this.coinbaseAvg(from, to); return a && { v: a.v * (1 + this.basis()), src: a.src }; }
  vol() {
    const m = Math.floor(this.now() / 60) * 60;
    if (this._vol?.m === m && this._vol.v) return this._vol.v;
    const c = [...this.candles.values()].filter(x => x.t < m).sort((a, b) => a.t - b.t).slice(-241);
    const v = c.length === 241 && c[240].t - c[0].t <= 250 * 60 ? volFrom(c.map(x => x.c)) : null;
    this._vol = { m, v }; return v;
  }

  /* ----- rounds ----- */
  round(m) {
    const { len } = this.cfg.markets[m], start = Math.floor(this.now() / len) * len, cur = this.rounds[m];
    if (cur?.start === start) return cur;
    const kept = this.log.find(r => r.m === m && r.start === start);
    return this.rounds[m] = { m, start, end: start + len, K: kept?.K ?? null, src: kept?.src ?? null, call: kept?.call ?? null, book: null, bookAt: 0, hist: [], streak: 0, twap: this.cfg.markets[m].twap, fee: this.cfg.fee };
  }
  record(r) {
    let x = this.log.find(y => y.m === r.m && y.start === r.start);
    if (!x) this.log.push(x = { m: r.m, start: r.start, end: r.end, K: r.K, src: r.src, twap: r.twap }); return x;
  }
  setEvent(r, ev) {
    r.ev = ev; r.fee = ev.fee ?? r.fee;
    if (ev.twap && ev.twap !== r.twap) { r.twap = ev.twap; if (!r.official) r.K = null; }
    // a 5m and a 15m round that open together share the same price to beat, so one official number serves both
    if (ev.beat) for (const x of Object.values(this.rounds)) if (x.start === r.start && x.twap === r.twap) this.setBeat(x, ev.beat);
  }
  setBeat(r, beat) {
    const ref = r.K || this.spot; if (r.official || !ref || Math.abs(beat / ref - 1) > .01) return;
    r.K = beat; r.src = 'official'; r.official = true; this.anchor(r.start, r.twap, beat);
    const x = this.log.find(y => y.m === r.m && y.start === r.start); if (x) { x.K = beat; x.src = 'official'; }
  }
  setBook(r, up, down) { r.book = { up, down }; r.bookAt = this.now(); this.seen.polymarket = this.now(); }

  tick() {
    const t = this.now(), sec = Math.floor(t);
    if (this.coinbaseOk() && !this.cb.has(sec)) this.cb.set(sec, this.spot); // no trade this second: the last price still stands
    if (this.cb.size > 2400) for (const s of this.cb.keys()) if (s < sec - 2100) this.cb.delete(s);
    this.flow = this.flow.filter(f => t - f.t <= 60);
    if (this.candles.size > 700) for (const k of [...this.candles.keys()].sort((a, b) => a - b).slice(0, -600)) this.candles.delete(k);
    for (const m in this.cfg.markets) this.evaluate(this.round(m), t);
    this.settle(t);
  }
  evaluate(r, t) {
    const conf = this.cfg.markets[r.m], left = r.end - t, sec = Math.floor(t);
    if (r.K == null) { const a = this.indexAvg(r.start - r.twap, r.start); if (a) { r.K = a.v; r.src = a.src; } }
    const vol = this.vol(), loose = !this.anchored();
    r.view = null; r.block = !this.coinbaseOk() ? 'Waiting for the live Bitcoin price.' : !vol ? 'Loading four hours of price history to measure volatility.' : r.K == null ? 'The bot started too late to measure the price to beat. Waiting for Polymarket to publish it, which takes a minute or more.' : null;
    if (r.block) { r.streak = 0; return; }
    const spot = this.spot * (1 + this.basis());
    const known = left < r.twap ? this.indexAvg(r.end - r.twap, Math.max(sec, r.end - r.twap + 1))?.v ?? spot : null;
    const f = fairProb({ spot, K: r.K, left, W: r.twap, vol, known, noise: loose ? 1.5e-4 : 6e-5 });
    const b = t - r.bookAt < 8 ? r.book : null, ask = { up: b?.up.asks[0]?.[0] ?? null, down: b?.down.asks[0]?.[0] ?? null };
    const bid = b?.up.bids[0]?.[0] ?? (ask.down != null ? 1 - ask.down : null);
    const market = ask.up != null && bid != null ? clamp((ask.up + bid) / 2, .01, .99) : null;
    const w = this.weight[r.m], final = blend(f.p, market, w);
    const v = r.view = { t, left, spot, vol, model: f.p, market, final, z: f.z, sd: f.sd, mean: f.mean, ask, spread: market != null ? ask.up - bid : null, w, loose, fee: r.fee };
    if (r.hist.at(-1)?.t !== sec) r.hist.push({ t: sec, price: +spot.toFixed(2), model: +f.p.toFixed(4), market: market == null ? null : +market.toFixed(4), final: +final.toFixed(4) });
    this.decide(r, v, conf);
    if (left <= conf.check && left > conf.check - 20 && market != null) {
      const x = this.record(r); if (x.model == null) { Object.assign(x, { model: +f.p.toFixed(4), market: +market.toFixed(4), final: +final.toFixed(4) }); this.save(); }
    }
  }
  decide(r, v, conf) {
    const c = this.cfg, chance = { up: v.final, down: 1 - v.final };
    v.edge = {}; for (const s of ['up', 'down']) v.edge[s] = v.ask[s] == null ? null : chance[s] - cost(v.ask[s], v.fee);
    const side = v.side = (v.edge.up ?? -9) >= (v.edge.down ?? -9) ? 'up' : 'down', edge = v.edge[side], ask = v.ask[side];
    v.need = v.loose ? c.minEdgeLoose : c.minEdge;
    if (r.call) { if (r.call.status === 'pending') this.fill(r, v); return; }
    const S = side === 'up' ? 'Up' : 'Down';
    v.why = v.market == null && hasBook(r, v) ? 'One side has no sellers left. The market treats this round as decided.'
      : v.market == null ? 'No fresh Polymarket prices, so there is nothing to compare against.'
      : v.t - r.start < conf.open ? 'The round just opened. Letting prices settle.'
      : v.left < conf.stop ? 'Too close to the finish to get filled fairly.'
      : v.spread > c.maxSpread ? `The gap between buy and sell prices is ${cents(v.spread)}. Too expensive to enter.`
      : Math.abs(v.model - v.market) > c.maxGap ? `The bot says ${pct(v.model)} Up and the market says ${pct(v.market)}. A gap that big usually means the bot is missing something.`
      : ask < c.minAsk || ask > c.maxAsk ? `${S} costs ${cents(ask)}. Prices that extreme leave no room for error.`
      : edge < v.need ? (edge > 0 ? `Best option is ${S}, but it only gains ${cents(edge)} a share after fees. It needs ${cents(v.need)}.` : `Neither side is worth its price. ${S} is closest and still loses ${cents(-edge)} a share after fees.`)
      : null;
    if (v.why) { r.streak = 0; return; }
    if (r.streakSide !== side) { r.streak = 0; r.streakSide = side; }
    const s = Math.floor(v.t); if (r.streakAt !== s) { r.streakAt = s; r.streak++; }
    if (r.streak < c.hold) { v.why = `${S} looks underpriced. Checking that it holds.`; return; }
    const p = chance[side], full = cost(ask, v.fee), stake = c.bankroll * Math.min(c.maxStake, c.kelly * (p - full) / (1 - full));
    let limit = ask; while (limit + .01 <= c.maxAsk && p - cost(limit + .01, v.fee) >= v.need / 2) limit = +(limit + .01).toFixed(3);
    r.call = { side, t: v.t, left: Math.round(v.left), p: +p.toFixed(4), ask, limit, stake: +stake.toFixed(2), edge: +edge.toFixed(4), price: +v.spot.toFixed(2), status: 'pending' };
    r.call.evidence = this.evidence(r, v).filter(e => e.counts).map(e => `${e.label}: ${e.value}`);
    this.record(r).call = r.call; this.save();
  }
  fill(r, v) {
    const k = r.call; if (v.t < k.t + this.cfg.fillDelay || r.bookAt < k.t + this.cfg.fillDelay - .5) return;
    const min = this.cfg.minShares * cost(k.limit, v.fee), got = walk(r.book[k.side].asks, Math.max(k.stake, min), k.limit, v.fee);
    if (got && got.shares >= this.cfg.minShares - 1e-6) Object.assign(k, { status: 'filled', shares: +got.shares.toFixed(2), spent: +got.spent.toFixed(4), fill: +got.price.toFixed(4) });
    else k.status = 'missed';
    this.record(r).call = k; this.save();
  }
  settle(t) {
    let changed = false;
    for (const x of this.log) {
      if (x.up != null || x.void || t < x.end + 4) continue;
      if (x.call?.status === 'pending') x.call.status = 'missed';
      const a = this.indexAvg(x.end - x.twap, x.end);
      if (a && (a.src === 'live' || t > x.end + 90)) { x.finish = +a.v.toFixed(2); x.local = x.up = a.v >= x.K ? 1 : 0; changed = true; }
      else if (t > x.end + 86400) { x.void = true; changed = true; }
    }
    if (changed) { this.save(); this.restat(); }
  }
  setResult(x, up) { x.up = up; x.official = true; delete x.void; this.save(); this.restat(); }

  /* ----- the reasons, in plain words. `counts` marks what actually moves the number ----- */
  evidence(r, v) {
    const gap = v.spot - r.K, move = v.sd * v.spot, out = [], side = p => p > .52 ? 'up' : p < .48 ? 'down' : 'none';
    out.push({ label: 'Distance from the price to beat', value: `${money(gap)} ${gap >= 0 ? 'above' : 'below'}`, lean: side(v.model), counts: true,
      note: `Bitcoin usually moves about ${money(move)} in the time left, so this lead is ${Math.abs(v.z).toFixed(1)}× a normal move.` });
    if (v.left < r.twap) out.push({ label: 'Final average already locked in', value: pct(1 - v.left / r.twap), lean: side(v.model), counts: true,
      note: `The round settles on a ${r.twap}-second average. The part so far points to a finish near ${money(v.mean)}.` });
    out.push({ label: 'Volatility', value: `±${money(v.vol * v.spot * Math.sqrt((r.end - r.start) / 60))} per ${r.m}`, lean: 'none', counts: true, note: 'More volatility makes a lead easier to lose. Blended from the last 15, 60 and 240 minutes.' });
    if (v.market != null) {
      out.push({ label: 'What the market thinks', value: `${pct(v.market)} Up`, lean: side(v.market), counts: true, note: `Blended with the bot's own ${pct(v.model)}. The bot's view gets ${pct(v.w)} of the weight.` });
      const e = v.edge[v.side]; if (e != null) out.push({ label: `Value of buying ${v.side === 'up' ? 'Up' : 'Down'}`, value: `${e >= 0 ? '+' : '−'}${cents(Math.abs(e))} a share`, lean: e >= v.need ? v.side : 'none', counts: true,
        note: `${cents(v.ask[v.side])} plus a ${cents(cost(v.ask[v.side], v.fee) - v.ask[v.side])} fee, against a ${pct(v.side === 'up' ? v.final : 1 - v.final)} chance.` });
    }
    const f = this.flow.filter(x => v.t - x.t <= 30), all = f.reduce((a, x) => a + x.usd, 0), buy = f.reduce((a, x) => a + (x.buy ? x.usd : 0), 0);
    if (all > 0) out.push({ label: 'Coinbase buyers, last 30 s', value: pct(buy / all), lean: buy / all > .6 ? 'up' : buy / all < .4 ? 'down' : 'none', counts: false, note: `Of ${money(all)} traded.` });
    return out;
  }

  snapshot() {
    const t = this.now(), markets = {};
    for (const m in this.cfg.markets) {
      const r = this.rounds[m]; if (!r) continue;
      markets[m] = { m, start: r.start, end: r.end, K: r.K, src: r.src, twap: r.twap, slug: slugOf(m, r.start), block: r.block, call: r.call, view: r.view, hist: r.hist, evidence: r.view ? this.evidence(r, r.view) : [] };
    }
    const lead = []; for (let s = Math.floor(t) - 960; s <= t; s++) { const v = this.cb.get(s); if (v) lead.push([s, v]); }
    return { t, spot: this.spot, basis: this.basis() * (this.spot || 0), lead, markets, stats: this.stats, weight: this.weight, saveError: this.saveError || null,
      feeds: { Coinbase: this.coinbaseOk(), Polymarket: t - this.seen.polymarket < 10, 'Official price': this.anchored() },
      candles: [...this.candles.values()].sort((a, b) => a.t - b.t).slice(-90).map(({ t, o, h, l, c }) => ({ t, o, h, l, c })),
      recent: this.log.filter(r => t >= r.end || r.call).sort((a, b) => b.end - a.end || (a.m < b.m ? -1 : 1)).slice(0, 40) };
  }

  /* ================= network ================= */
  async json(url, ms = 6000) {
    const c = new AbortController(), k = setTimeout(() => c.abort(), ms);
    try { const r = await fetch(url, { signal: c.signal, cache: 'no-store' }); if (!r.ok) throw Error(r.status); return await r.json(); } finally { clearTimeout(k); }
  }
  socket(url, onOpen, onMsg, quiet) {
    let ws, last = Date.now(), wait = 1000, stopped = false, retry = null;
    const again = () => { if (stopped || retry) return; retry = setTimeout(() => { retry = null; open(); }, wait); wait = Math.min(wait * 2, 20000); };
    const open = () => {
      last = Date.now(); let me; try { me = ws = new WebSocket(url); } catch (e) { return again(); }
      me.onopen = () => me.send(JSON.stringify(onOpen));
      me.onmessage = e => { if (me !== ws) return; let d; try { d = JSON.parse(e.data); } catch (x) { return; } if (onMsg(d)) { last = Date.now(); wait = 1000; } };
      me.onerror = () => { try { me.close(); } catch (e) {} };
      me.onclose = () => { if (me === ws) again(); };
    };
    open();
    const k = setInterval(() => {
      if (Date.now() - last > quiet && !retry) { const dead = ws; ws = null; try { dead?.close(); } catch (e) {} again(); }
    }, 5000);
    this.timers.push(k); this.sockets.push(() => { stopped = true; clearTimeout(retry); try { ws?.close(); } catch (e) {} });
  }
  async syncClock() { try { const a = Date.now(), d = await this.json('https://api.exchange.coinbase.com/time'), b = Date.now(); if (d.epoch && b - a < 2000) this.offset = d.epoch * 1000 - (a + b) / 2; } catch (e) {} }
  async loadCandles() {
    const cur = Math.floor(this.now() / 60) * 60, put = (t, o, h, l, c) => { if (t < cur) this.candles.set(t, { t, o, h, l, c, done: true }); else if (!this.candles.has(t)) this.candles.set(t, { t, o, h, l, c }); };
    try { for (const [t, l, h, o, c] of await this.json('https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60')) put(t, o, h, l, c); }
    catch (e) { if (this.candles.size < 241) try { const d = await this.json('https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=1'); for (const k of d.result.XXBTZUSD) put(+k[0], +k[1], +k[2], +k[3], +k[4]); } catch (e2) {} }
    this._vol = null;
  }
  event(m, start) { return this.json(`https://gamma-api.polymarket.com/events?slug=${slugOf(m, start)}`).then(e => readEvent(e?.[0])); }
  async loadAnchors() { // line Coinbase up with the official price using the last few rounds, so we start corrected
    const now = Math.floor(this.now() / 300) * 300;
    await Promise.all([1, 2, 3, 4, 5, 6].map(async i => { const s = now - i * 300; if (this.anchors.has(s)) return; try { const ev = await this.event('5m', s); if (ev?.beat) this.anchor(s, ev.twap || 60, ev.beat); } catch (e) {} }));
  }
  async pollMarket(m) {
    const r = this.round(m); if (r.busy || Date.now() < (r.next || 0)) return; r.busy = true;
    try {
      if (!r.ev || (!r.official && Date.now() > (r.evNext || 0))) { r.evNext = Date.now() + 15000; const ev = await this.event(m, r.start); if (ev) this.setEvent(r, ev); }
      if (!r.ev) throw Error('no event');
      const [u, d] = await Promise.all([r.ev.up, r.ev.down].map(x => this.json('https://clob.polymarket.com/book?token_id=' + x, 4000)));
      this.setBook(r, readBook(u), readBook(d)); r.fail = 0; r.next = Date.now() + 1500;
    } catch (e) { r.fail = (r.fail || 0) + 1; r.next = Date.now() + Math.min(2000 * r.fail, 20000); }
    r.busy = false;
  }
  async checkOfficial() { // replace our own result with Polymarket's as soon as it is published
    const t = this.now(), x = this.log.find(r => !r.official && t > r.end + 90 && (r.tries || 0) < 12 && t > (r.retry || 0)); if (!x) return;
    x.tries = (x.tries || 0) + 1; x.retry = t + 60 * x.tries;
    try { const ev = await this.event(x.m, x.start); if (ev?.beat) { x.K = ev.beat; x.src = 'official'; this.anchor(x.start, x.twap, ev.beat); } if (ev?.result != null) this.setResult(x, ev.result); } catch (e) {}
  }
  start() {
    this.socket('wss://ws-feed.exchange.coinbase.com', { type: 'subscribe', product_ids: ['BTC-USD'], channels: ['matches', 'heartbeat'] }, d => {
      if (d.type === 'heartbeat') { this.seen.coinbase = this.now(); return true; }
      if (d.type === 'last_match') { this.onCoinbase(+d.price); return true; }
      if (d.type === 'match') { this.onCoinbase(+d.price, Date.parse(d.time) / 1000, d.price * d.size, d.side === 'sell'); return true; } // side is the maker's, so flip it
    }, 12000);
    const every = (ms, f) => this.timers.push(setInterval(() => { try { const p = f(); p?.catch?.(() => {}); } catch (e) { this.lastError = e; (typeof console !== 'undefined') && console.error(e); } }, ms));
    this.syncClock(); this.loadCandles().then(() => this.loadAnchors());
    every(500, () => this.tick()); every(500, () => { for (const m in this.cfg.markets) this.pollMarket(m); });
    every(15000, () => this.checkOfficial()); every(30000, () => this.loadCandles()); every(300000, () => { this.syncClock(); if (!this.anchored()) return this.loadAnchors(); });
    return this;
  }
  stop() { this.timers.forEach(clearInterval); this.sockets.forEach(f => f()); }
}
Object.assign(Engine, { CONFIG, cdfT6, volFrom, fairProb, blend, cost, walk, fitWeight, summarize, readEvent, readBook, findTwap, slugOf, logit, expit });
return Engine;
});
