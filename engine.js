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
    // check: seconds left when both forecasts are saved, to learn who predicts better.
    // weight: our estimate vs the market's price. Fitted on real December 2026 rounds, then re-learned from the live record.
    '5m':  { len: 300, twap: 60, check: 120, weight: 0.15 },
    '15m': { len: 900, twap: 60, check: 300, weight: 0.35 },
  },
  fee: 0.05,      // taker fee = rate * p * (1-p) per share. Replaced by the market's own rate when it is published
  call: 0.65,     // the round's Up/Down call locks in at this chance
  hold: 3,        // seconds anything must survive before it counts
  fillDelay: 2,   // paper orders fill against the book this many seconds later, not the one that triggered them
  stake: 10,      // dollars per paper trade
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
// Sell into the bids. Returns the money received after the fee.
function dump(bids, shares, rate) {
  let left = shares, got = 0; for (const [p, size] of bids) { const n = Math.min(size, left); got += n * (p - rate * p * (1 - p)); left -= n; if (left < 1e-9) break; }
  return got;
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
const CLOSED = ['won', 'lost', 'sold'];
const profit = k => (k.status === 'won' ? k.shares : k.status === 'sold' ? k.got : 0) - k.spent;
const tradesOf = r => [...Object.entries(r.trades || {}), ...(r.scalps || []).map(k => ['scalp', k])];
function tally(list) { // list of closed trades
  const ret = list.map(k => profit(k) / k.spent), n = ret.length, roi = n ? ret.reduce((a, b) => a + b, 0) / n : null;
  const sd = n > 1 ? Math.sqrt(ret.reduce((a, b) => a + (b - roi) ** 2, 0) / (n - 1)) : 0;
  return { n, wins: list.filter(k => profit(k) > 0).length, net: list.reduce((a, k) => a + profit(k), 0), staked: list.reduce((a, k) => a + k.spent, 0), roi, err: n > 1 ? 1.96 * sd / Math.sqrt(n) : null };
}
function summarize(log) {
  const done = log.filter(r => r.up != null), called = done.filter(r => r.call), scored = done.filter(r => r.model != null && r.market != null);
  const all = log.flatMap(r => tradesOf(r).filter(([, k]) => CLOSED.includes(k.status)).map(([id, k]) => ({ id, k, end: r.end })));
  const tracks = {}; for (const id in TRACKS) tracks[id] = tally(all.filter(x => x.id === id).map(x => x.k));
  const real = all.filter(x => TRACKS[x.id].live).sort((a, b) => a.end - b.end), buys = tally(real.map(x => x.k));
  const span = real.length ? (real.at(-1).end - real[0].end) / 86400 : 0;
  let sum = 0; const curve = real.map(x => ({ t: x.end, v: +(sum += profit(x.k)).toFixed(2) }));
  const bins = []; for (let i = 0; i < 10; i++) {
    const b = scored.filter(r => Math.min(9, Math.floor(r.final * 10)) === i);
    if (b.length) bins.push({ said: b.reduce((a, r) => a + r.final, 0) / b.length, won: b.reduce((a, r) => a + r.up, 0) / b.length, n: b.length });
  }
  const checked = done.filter(r => r.official && r.local != null), brier = k => scored.length ? scored.reduce((a, r) => a + (r[k] - r.up) ** 2, 0) / scored.length : null;
  return {
    calls: { n: called.length, right: called.filter(r => (r.call.side === 'up') === !!r.up).length }, buys, tracks, curve, bins,
    rounds: scored.length, brierMarket: brier('market'), brierFinal: brier('final'),
    agree: checked.length ? checked.filter(r => r.local === r.up).length / checked.length : null, checked: checked.length,
    verdict: buys.n < 200 || span < 14 ? ['wait', `Not proven yet. It needs 200 finished buys (${buys.n} so far) spread over 14 days (${Math.floor(span)} so far).`]
      : buys.roi - buys.err > 0 ? ['good', 'Positive after fees, and unlikely to be luck alone. Still a paper result.']
      : buys.roi > 0 ? ['wait', 'Positive after fees, but still within the range luck can produce.']
      : ['bad', 'Losing after fees. Do not trade this with real money.'],
  };
}

/* ================= the rules, shared by the live bot and backtest.js =================
 * Each track is one kind of trade. `live` tracks tell you to buy. The rest are practice: they lost money, or proved
 * nothing, on past rounds, so they are recorded on paper and never shown as an instruction. */
const TRACKS = {
  strong: { name: 'Strong call', live: true, stop: 20, spread: .04, min: { '5m': .93, '15m': .80 }, both: { '5m': true, '15m': false }, maxAsk: .97,
    tested: { '5m': { n: 1818, right: .971, roi: .013, err: .008 }, '15m': { n: 1243, right: .850, roi: .016, err: .024 } } },
  early:  { name: 'Early call', live: true, only: '15m', stop: 25, spread: .04, lo: .50, hi: .85, gap: .05, sl: .50,
    tested: { '15m': { n: 757, right: .407, roi: .037, err: .027 } } },
  cheap:  { name: 'Long shot', live: false, stop: 25, spread: .04, lo: .05, hi: .50, gap: .10,
    tested: { '5m': { n: 853, right: .185, roi: -.136, err: .179 }, '15m': { n: 290, right: .269, roi: .167, err: .281 } } },
  scalp:  { name: 'Scalp', live: false, repeat: true, stop: 60, spread: .03, lo: .15, hi: .85, jump: .12, lag: .05, tp: .08, sl: .05, time: 90,
    tested: { '5m': { n: 56, right: .500, roi: -.045, err: .056 }, '15m': { n: 44, right: .727, roi: .033, err: .059 } } },
};
const CALL_TESTED = { '5m': { n: 3736, right: .717 }, '15m': { n: 1246, right: .694 } };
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
const ema = (c, n) => { let e = c[0]; for (const x of c) e += (x - e) * 2 / (n + 1); return e; };
function rsi(c, n = 14) { let g = 0, l = 0; for (let i = 1; i < c.length; i++) { const d = c[i] - c[i - 1], a = Math.max(d, 0), b = Math.max(-d, 0); if (i <= n) { g += a / n; l += b / n; } else { g = (g * (n - 1) + a) / n; l = (l * (n - 1) + b) / n; } } return l === 0 ? (g === 0 ? 50 : 100) : 100 - 100 / (1 + g / l); }

/* ================= engine ================= */
class Engine {
  constructor({ storage, config = {}, now } = {}) {
    this.cfg = { ...CONFIG, ...config }; this.storage = storage || { load: () => null, save() {} };
    this.offset = 0; this.now = now || (() => (Date.now() + this.offset) / 1000);
    this.cb = new Map();                                 // second -> Coinbase price
    this.anchors = new Map();                            // round start -> official price / Coinbase average, minus 1
    this.beats = new Map();                              // round start -> official price, for recent results
    this.candles = new Map(); this.big = { 300: new Map(), 900: new Map() }; this.flow = [];
    this.spot = null; this.seen = { coinbase: 0, polymarket: 0 };
    this.rounds = {}; this.timers = []; this.sockets = [];
    let old; try { old = this.storage.load(); } catch (e) { old = null; }
    this.log = Array.isArray(old) ? old : []; for (const x of this.log) if (x.call && x.call.status) delete x.call; // older record format
    this.restat();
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
    this.beats.set(start, beat); if (this.beats.size > 40) this.beats.delete(Math.min(...this.beats.keys()));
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
    return this.rounds[m] = { m, start, end: start + len, K: kept?.K ?? null, src: kept?.src ?? null, rec: kept ?? null, book: null, bookAt: 0, hist: [], held: {}, twap: this.cfg.markets[m].twap, fee: this.cfg.fee };
  }
  record(r) {
    let x = this.log.find(y => y.m === r.m && y.start === r.start);
    if (!x) this.log.push(x = { m: r.m, start: r.start, end: r.end, K: r.K, src: r.src, twap: r.twap }); r.rec = x; return x;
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
    this.flow = this.flow.filter(f => t - f.t <= 180);
    if (this.candles.size > 700) for (const k of [...this.candles.keys()].sort((a, b) => a - b).slice(0, -600)) this.candles.delete(k);
    for (const m in this.cfg.markets) this.evaluate(this.round(m), t);
    this.settle(t);
  }
  evaluate(r, t) {
    const conf = this.cfg.markets[r.m], left = r.end - t, sec = Math.floor(t);
    if (r.src !== 'official') { // keep our own measurement current until Polymarket publishes the real one
      const a = this.indexAvg(r.start - r.twap, r.start); if (a && !(r.src === 'live' && a.src === 'candle')) { r.K = a.v; r.src = a.src; if (r.rec) { r.rec.K = a.v; r.rec.src = a.src; } }
    }
    const vol = this.vol(), loose = !this.anchored() || r.src === 'candle';
    r.view = null; r.block = !this.coinbaseOk() ? 'Waiting for the live Bitcoin price.' : !vol ? 'Loading four hours of price history to measure volatility.'
      : r.K == null ? 'Waiting for the price to beat.' : null;
    if (r.block) { r.held = {}; return; }
    const spot = this.spot * (1 + this.basis()), known = left < r.twap ? this.indexAvg(r.end - r.twap, Math.max(sec, r.end - r.twap + 1))?.v ?? spot : null;
    const base = { K: r.K, left, W: r.twap, vol, known, noise: loose ? 1.5e-4 : 6e-5 }, f = fairProb({ ...base, spot });
    const b = t - r.bookAt < 8 ? r.book : null, ask = { up: b?.up.asks[0]?.[0] ?? null, down: b?.down.asks[0]?.[0] ?? null }, sell = { up: b?.up.bids[0]?.[0] ?? null, down: b?.down.bids[0]?.[0] ?? null };
    const bid = sell.up ?? (ask.down != null ? 1 - ask.down : null), market = ask.up != null && bid != null ? clamp((ask.up + bid) / 2, .01, .99) : null;
    const w = this.weight[r.m], final = blend(f.p, market, w), ago = r.hist.findLast(h => h.t <= sec - 10 && h.t >= sec - 13);
    const v = r.view = { t, left, age: t - r.start, spot, vol, model: f.p, market, final, z: f.z, sd: f.sd, mean: f.mean, ask, bid: sell, spread: market != null ? Math.max(0, ask.up - bid) : null, w, loose, fee: r.fee,
      model10: ago?.market != null ? ago.model : null, market10: ago?.market ?? null, range: [f.mean * (1 - 1.44 * f.sd), f.mean * (1 + 1.44 * f.sd)] };
    if (r.hist.at(-1)?.t !== sec) { r.hist.push({ t: sec, price: +spot.toFixed(2), model: +f.p.toFixed(4), market: market == null ? null : +market.toFixed(4), final: +final.toFixed(4) }); r.fresh = true; } else r.fresh = false;
    const bar = TRACKS.strong.min[r.m], tr = [priceFor(bar, base), priceFor(1 - bar, base)]; v.trigger = left >= TRACKS.strong.stop ? { up: tr[0], down: tr[1] } : { up: null, down: null };
    // the round's Up/Down call
    if (!r.rec?.call && v.age >= 30 && left >= 20) {
      const s = this.held(r, 'call', final >= this.cfg.call ? 'up' : final <= 1 - this.cfg.call ? 'down' : null);
      if (s) { this.record(r).call = { side: s, p: +Math.max(final, 1 - final).toFixed(3), t: Math.floor(t), btc: +this.spot.toFixed(2) }; this.save(); }
    }
    this.trade(r, v);
    if (left <= conf.check && left > conf.check - 20 && market != null) {
      const x = this.record(r); if (x.model == null) { Object.assign(x, { model: +f.p.toFixed(4), market: +market.toFixed(4), final: +final.toFixed(4) }); this.save(); }
    }
  }
  // a signal only counts once it has pointed the same way for a few seconds in a row
  held(r, id, side) {
    const h = r.held[id]; if (!side) { r.held[id] = null; return null; }
    if (!h || h.side !== side) r.held[id] = { side, n: 1 }; else if (r.fresh) h.n++;
    return r.held[id].n >= this.cfg.hold ? side : null;
  }
  trade(r, v) {
    v.signals = {};
    for (const id in TRACKS) {
      const k = TRACKS[id], x = r.rec, open = k.repeat ? x?.scalps?.at(-1) : x?.trades?.[id];
      const raw = v.loose ? null : v.signals[id] = signal(id, r.m, v), live = open && ['pending', 'open'].includes(open.status);
      if (live) { this.manage(r, v, id, open); continue; }
      if (open && open.status !== 'missed' && !(k.repeat && v.t - (open.exitT || open.t) > 5)) continue; // a missed order may try again
      const side = this.held(r, id, raw); if (!side) continue;
      const ask = v.ask[side], t = { side, t: Math.floor(v.t), left: Math.round(v.left), p: +(side === 'up' ? v.final : 1 - v.final).toFixed(3), model: +(side === 'up' ? v.model : 1 - v.model).toFixed(3), ask, limit: +Math.min(ask + .01, k.maxAsk || k.hi).toFixed(3), btc: +this.spot.toFixed(2), status: 'pending' };
      const row = this.record(r); if (k.repeat) (row.scalps ||= []).push(t); else (row.trades ||= {})[id] = t; r.held[id] = null; this.save();
    }
  }
  manage(r, v, id, k) {
    const c = this.cfg, tr = TRACKS[id];
    if (k.status === 'pending') {
      if (v.t < k.t + c.fillDelay || r.bookAt < k.t + c.fillDelay - .5) { if (v.t > k.t + 15) { k.status = 'missed'; this.save(); } return; }
      const got = walk(r.book[k.side].asks, Math.max(c.stake, c.minShares * cost(k.limit, v.fee)), k.limit, v.fee);
      if (got && got.shares >= c.minShares - 1e-6) Object.assign(k, { status: 'open', shares: +got.shares.toFixed(2), spent: +got.spent.toFixed(4), fill: +got.price.toFixed(4), ...(tr.tp ? { target: +(got.price + tr.tp).toFixed(3), stop: +(got.price - tr.sl).toFixed(3) } : tr.sl ? { stop: tr.sl } : {}) });
      else k.status = 'missed';
      return this.save();
    }
    if (v.t - r.bookAt > 8) return;
    const bid = v.bid[k.side]; if (bid == null) return;
    const why = k.target && bid >= k.target ? 'target' : k.stop && bid <= k.stop && v.left > 10 ? 'stop' : tr.time && (v.t - k.t > tr.time || v.left < 20) ? 'time' : null;
    if (!why) return;
    // a target is a resting order, so it sells at its own price with no fee. Stops and time-outs hit the bids.
    const got = why === 'target' ? k.shares * k.target : dump(r.book[k.side].bids, k.shares, v.fee);
    Object.assign(k, { status: 'sold', got: +got.toFixed(4), exit: +(got / k.shares).toFixed(4), exitT: Math.floor(v.t), exitWhy: why }); this.save(); this.restat();
  }
  settle(t) {
    let changed = false;
    for (const x of this.log) {
      if (x.up != null || x.void || t < x.end + 4) continue;
      const a = this.indexAvg(x.end - x.twap, x.end);
      if (a && (a.src === 'live' || t > x.end + 90)) { x.finish = +a.v.toFixed(2); x.local = a.v >= x.K ? 1 : 0; this.close(x, x.local); changed = true; }
      else if (t > x.end + 86400) { x.void = true; changed = true; }
    }
    if (changed) { this.save(); this.restat(); }
  }
  close(x, up) {
    x.up = up;
    for (const [, k] of tradesOf(x)) if (k.status === 'pending') k.status = 'missed'; else if (['open', 'won', 'lost'].includes(k.status)) k.status = (k.side === 'up') === !!up ? 'won' : 'lost';
  }
  setResult(x, up) { this.close(x, up); x.official = true; delete x.void; this.save(); this.restat(); }

  /* ----- what to do right now ----- */
  advice(r) {
    const v = r.view, x = r.rec; if (!v) return { act: 'LOADING', why: r.block };
    const S = s => s === 'up' ? 'UP' : 'DOWN', bar = TRACKS.strong.min[r.m];
    for (const id of ['strong', 'early']) {
      const k = x?.trades?.[id]; if (!k || k.status === 'missed') continue;
      const tr = TRACKS[id], chance = k.side === 'up' ? v.final : 1 - v.final, ask = v.ask[k.side], tst = tr.tested[r.m];
      if (k.status === 'sold') { if (v.t - k.exitT < 45) return { act: 'SELL', side: k.side, id, k, chance, why: `${S(k.side)} fell to ${cents(k.exit)}, below the ${cents(k.stop)} line. Get out and keep what is left.` }; continue; }
      const still = v.signals[id] === k.side && ask != null && ask <= k.limit && v.left >= tr.stop;
      return { act: still || k.status === 'pending' ? 'BUY' : 'HOLD', side: k.side, id, k, chance, limit: k.limit, stop: tr.sl || null, tested: tst,
        why: still || k.status === 'pending' ? id === 'early' ? `Early call, riskier. Only ${pct(tst.right)} of these made money on ${tst.n} past rounds, but the wins were bigger than the losses. Selling at ${cents(tr.sl)} is part of the plan.`
          : `${tr.name}. Calls like this won ${pct(tst.right)} of the time on ${tst.n.toLocaleString('en-US')} past rounds.`
          : ask != null && ask > k.limit ? `The price has moved to ${cents(ask)}, above the ${cents(k.limit)} limit. If you are in, hold. If not, do not chase it.` : `If you are in, hold. It is too late to buy.` };
    }
    if (v.market == null) return { act: 'WAIT', why: this.polyDown() ? 'This connection cannot reach Polymarket, so there are no prices to buy at. Try switching between Wi-Fi and mobile data.' : hasBook(r, v) ? 'One side has no sellers left. The market treats this round as decided.' : 'Loading Polymarket prices.' };
    if (v.left < TRACKS.strong.stop) return { act: 'DONE', why: 'Too close to the finish to buy. Next round is coming up.' };
    if (v.loose) return { act: 'WAIT', why: r.src === 'candle' ? 'The price to beat is only a rough estimate, so no buys until it is exact.' : 'Lining Coinbase up with the official price first.' };
    const s = v.final >= .5 ? 'up' : 'down', c = Math.max(v.final, 1 - v.final);
    return { act: 'WAIT', lean: s, why: v.age < 30 ? 'The round just opened. Letting prices settle.' : c >= bar ? `${S(s)} looks strong. Checking that it holds and the price is fair.` : `${S(s)} is ahead at ${pct(c)}. A buy needs ${pct(bar)}.` };
  }
  checks(r) {
    const v = r.view; if (!v || v.market == null) return [];
    const e = r.rec?.trades?.early; if (e && ['pending', 'open'].includes(e.status) && !r.rec.trades.strong) { // why the early call fired
      return [[`${e.side === 'up' ? 'Up' : 'Down'} cost ${cents(e.ask)}, bot said`, pct(e.model)], ['Cheaper than the bot thinks by', cents(e.model - e.ask)], ['Time left when it fired', Math.round(e.left / 60) + ' min']].map(([label, now]) => ({ label, ok: true, now }));
    }
    const k = TRACKS.strong, s = v.final >= .5 ? 'up' : 'down', c = Math.max(v.final, 1 - v.final), mine = s === 'up' ? v.model : 1 - v.model, bar = k.min[r.m], a = v.ask[s];
    return [[`Chance is ${pct(bar)} or more`, c >= bar, pct(c)], ...(k.both[r.m] ? [[`Bot agrees on its own`, mine >= bar, pct(mine)]] : []), [`Costs ${cents(k.maxAsk)} or less`, a != null && a <= k.maxAsk, a == null ? '--' : cents(a)],
      ['Small buy/sell gap', v.spread <= k.spread + 1e-9, cents(v.spread)], ['Right time to enter', v.age >= 30 && v.left >= k.stop, Math.round(v.left) + 's left'], ['Exact price to beat', !v.loose, v.loose ? 'not yet' : 'yes']].map(([label, ok, now]) => ({ label, ok, now }));
  }
  polyDown() { return Object.values(this.rounds).some(r => (r.fail || 0) >= 3) && this.now() - this.seen.polymarket > 15; }
  pressure() {
    const t = this.now(), win = {}; for (const n of [10, 30, 60, 180]) { let buy = 0, sell = 0; for (const f of this.flow) if (t - f.t <= n) f.buy ? buy += f.usd : sell += f.usd; win[n] = { buy, sell }; }
    const t5 = Math.floor(t / 5) * 5, bins = Array.from({ length: 36 }, (_, i) => ({ t: t5 - (35 - i) * 5, buy: 0, sell: 0 }));
    for (const f of this.flow) { const b = bins[35 - (t5 - Math.floor(f.t / 5) * 5) / 5]; if (b) f.buy ? b.buy += f.usd : b.sell += f.usd; }
    return { win, bins };
  }
  depth(r) { // money waiting to buy each side, within 5 cents of the best price
    if (!r.book || this.now() - r.bookAt > 8) return null; const sum = b => b.length ? b.filter(x => x[0] >= b[0][0] - .05).reduce((a, x) => a + x[0] * x[1], 0) : 0;
    return { up: sum(r.book.up.bids), down: sum(r.book.down.bids) };
  }
  reads() { // classic chart signals, for context. None of them improved the calls when tested
    const c = [...this.candles.values()].sort((a, b) => a.t - b.t), x = c.map(k => k.c); if (x.length < 65 || !this.spot) return [];
    const mom = n => { const p = x.at(-1 - n); return p ? this.spot / p - 1 : 0; }, side = (v, d) => v > d ? 'up' : v < -d ? 'down' : 'none', out = [];
    for (const [n, name] of [[1, '1 minute'], [5, '5 minutes'], [15, '15 minutes'], [60, '1 hour']]) { const v = mom(n); out.push({ label: 'Move, last ' + name, value: (v >= 0 ? '+' : '−') + Math.abs(v * 100).toFixed(2) + '%', lean: side(v, 1e-4) }); }
    const e9 = ema(x.slice(-120), 9), e21 = ema(x.slice(-120), 21), q = rsi(x.slice(-120)), last = c.slice(-20), hi = Math.max(...last.map(k => k.h)), lo = Math.min(...last.map(k => k.l)), at = (this.spot - lo) / (hi - lo || 1);
    out.push({ label: 'EMA 9 against 21', value: e9 >= e21 ? 'Above' : 'Below', lean: e9 >= e21 ? 'up' : 'down' }, { label: 'RSI 14', value: q.toFixed(0) + (q > 70 ? ' overbought' : q < 30 ? ' oversold' : ''), lean: q > 55 ? 'up' : q < 45 ? 'down' : 'none' },
      { label: '20-minute range', value: `${money(lo)} to ${money(hi)}`, lean: at > .65 ? 'up' : at < .35 ? 'down' : 'none' });
    return out;
  }
  bars(step) {
    const one = [...this.candles.values()].sort((a, b) => a.t - b.t); if (step === 60) return one.slice(-350);
    const out = new Map(this.big[step]), first = one[0]?.t ?? Infinity, agg = new Map();
    for (const c of one) { const t = Math.floor(c.t / step) * step; if (t < first) continue; const b = agg.get(t); if (!b) agg.set(t, { t, o: c.o, h: c.h, l: c.l, c: c.c }); else { b.h = Math.max(b.h, c.h); b.l = Math.min(b.l, c.l); b.c = c.c; } }
    for (const [t, b] of agg) out.set(t, b); return [...out.values()].sort((a, b) => a.t - b.t).slice(-300);
  }
  // Calls for rounds before we were running, worked out from minute candles with the same rule. For the chart only, never scored.
  replay() {
    const at = Math.floor(this.now() / 60); if (this._replay?.at === at) return this._replay.v;
    const c = [...this.candles.values()].sort((a, b) => a.t - b.t), ix = new Map(c.map((x, i) => [x.t, i])), out = [], av = x => (x.o + x.h + x.l + x.c) / 4;
    for (const m in this.cfg.markets) { const { len } = this.cfg.markets[m]; if (!c.length) break;
      for (let s = Math.ceil(c[0].t / len) * len; s + len <= this.now(); s += len) {
        if (this.log.some(r => r.m === m && r.start === s && r.call)) continue; const a = ix.get(s - 60), z = ix.get(s + len - 60); if (a == null || z == null) continue; const K = av(c[a]);
        for (let t = s + 60; t <= s + len - 60; t += 60) { const i = ix.get(t - 60); if (i == null || i < 240) continue; const p = fairProb({ spot: c[i].c, K, left: s + len - t, W: 60, vol: volFrom(c.slice(i - 240, i + 1).map(x => x.c)) }).p;
          if (p >= this.cfg.call || p <= 1 - this.cfg.call) { const up = av(c[z]) >= K; out.push({ m, t: t - 60, side: p >= .5 ? 'up' : 'down', ok: (p >= .5) === up, replay: true }); break; } } } }
    this._replay = { at, v: out }; return out;
  }
  marks() {
    const out = this.replay().slice(); for (const r of this.log.slice(-300)) { if (r.call) out.push({ m: r.m, t: r.call.t, side: r.call.side, ok: r.up == null ? null : (r.call.side === 'up') === !!r.up });
      for (const id of ['strong', 'early']) { const k = r.trades?.[id]; if (k && k.status !== 'missed') out.push({ m: r.m, t: k.t, side: k.side, buy: true, ok: CLOSED.includes(k.status) ? profit(k) > 0 : null }); } }
    return out.sort((a, b) => a.t - b.t);
  }
  results() { const s = [...this.beats.keys()].sort((a, b) => a - b), out = []; for (const t of s) { const a = this.beats.get(t), b = this.beats.get(t + 300); if (a && b) out.push({ t: t + 300, up: b >= a, move: b - a }); } return out.slice(-12); }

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
      const s = v.final >= .5 ? 'up' : 'down', a = v.ask[s]; if (a != null) { const e = Math.max(v.final, 1 - v.final) - cost(a, v.fee);
        out.push({ label: `Price of ${s === 'up' ? 'Up' : 'Down'} with the fee`, value: cents(cost(a, v.fee)), lean: 'none', counts: true, note: `${e >= 0 ? cents(e) + ' under' : cents(-e) + ' over'} what the bot thinks it is worth.` }); }
    }
    out.push({ label: 'Likely finish', value: `${money(v.range[0])} to ${money(v.range[1])}`, lean: 'none', counts: true, note: 'Where the final average should land 8 times out of 10.' });
    return out;
  }

  snapshot() {
    const t = this.now(), markets = {}, g = 1 + this.basis();
    for (const m in this.cfg.markets) {
      const r = this.rounds[m]; if (!r) continue; const v = r.view;
      markets[m] = { m, start: r.start, end: r.end, K: r.K, src: r.src, twap: r.twap, block: r.block, call: r.rec?.call ?? null, trades: r.rec?.trades ?? {}, scalps: r.rec?.scalps ?? [], view: v, hist: r.hist,
        advice: this.advice(r), checks: this.checks(r), evidence: v ? this.evidence(r, v) : [], depth: this.depth(r), line: r.K ? r.K / g : null, trigger: v ? { up: v.trigger.up && v.trigger.up / g, down: v.trigger.down && v.trigger.down / g } : {} };
    }
    const lead = []; for (let s = Math.floor(t) - 960; s <= t; s++) { const v = this.cb.get(s); if (v) lead.push([s, v]); }
    return { t, spot: this.spot, basis: this.basis() * (this.spot || 0), lead, markets, tracks: TRACKS, callTested: CALL_TESTED, stats: this.stats, weight: this.weight, saveError: this.saveError || null,
      feeds: { Coinbase: this.coinbaseOk(), Polymarket: t - this.seen.polymarket < 10, 'Official price': this.anchored() }, pressure: this.pressure(), reads: this.reads(), results: this.results(),
      bars: { 60: this.bars(60), 300: this.bars(300), 900: this.bars(900) }, marks: this.marks(),
      scalps: this.log.slice(-100).flatMap(r => (r.scalps || []).map(k => ({ ...k, m: r.m }))).slice(-6).reverse(),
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
    this.fillCandles(); this._vol = null;
    for (const step of [300, 900]) if (!this.big[step].size) try { for (const [t, l, h, o, c] of await this.json('https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=' + step)) this.big[step].set(t, { t, o, h, l, c }); } catch (e) {}
  }
  // Coinbase publishes its candles minutes late, so build the newest ones from second-by-second prices.
  fillCandles() {
    const now = Math.floor(this.now() / 60) * 60;
    for (let m = now - 1020; m < now; m += 60) { if (this.candles.get(m)?.done) continue; const p = []; for (let s = m; s < m + 60; s++) { const v = this.cb.get(s); if (v) p.push(v); } if (p.length >= 55) this.candles.set(m, { t: m, o: p[0], h: Math.max(...p), l: Math.min(...p), c: p.at(-1), done: true }); }
  }
  // The last 16 minutes, second by second, so a round already under way has a price to beat at once.
  // Binance is the only free source; its prices are scaled to sit exactly on Coinbase's.
  async seed() {
    const k = await this.json('https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1s&limit=1000');
    for (let i = 0; i < 40 && !this.coinbaseOk(); i++) await new Promise(r => setTimeout(r, 250)); if (!this.spot) return;
    const f = this.spot / +k.at(-1)[4]; if (Math.abs(f - 1) > .01) return;
    for (const x of k) { const s = Math.round(x[0] / 1000); if (!this.cb.has(s)) this.cb.set(s, +x[4] * f); }
    this.fillCandles(); this._vol = null;
  }
  event(m, start) { return this.json(`https://gamma-api.polymarket.com/events?slug=${slugOf(m, start)}`).then(e => readEvent(e?.[0])); }
  async loadAnchors() { // line Coinbase up with the official price using the last few rounds, so we start corrected
    const now = Math.floor(this.now() / 300) * 300;
    await Promise.all(Array.from({ length: 13 }, (_, i) => i + 1).map(async i => { const s = now - i * 300; if (this.anchors.has(s)) return; try { const ev = await this.event('5m', s); if (ev?.beat) this.anchor(s, ev.twap || 60, ev.beat); } catch (e) {} }));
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
    this.syncClock(); Promise.all([this.loadCandles(), this.seed().catch(() => {})]).then(() => this.loadAnchors());
    every(500, () => this.tick()); every(500, () => { for (const m in this.cfg.markets) this.pollMarket(m); });
    every(15000, () => this.checkOfficial()); every(30000, () => this.loadCandles()); every(300000, () => { this.syncClock(); if (!this.anchored()) return this.loadAnchors(); });
    return this;
  }
  stop() { this.timers.forEach(clearInterval); this.sockets.forEach(f => f()); }
}
Object.assign(Engine, { CONFIG, TRACKS, CALL_TESTED, signal, priceFor, dump, profit, tradesOf, cdfT6, volFrom, fairProb, blend, cost, walk, fitWeight, summarize, readEvent, readBook, findTwap, slugOf, logit, expit });
return Engine;
});
