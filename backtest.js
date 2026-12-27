#!/usr/bin/env node
/* Replays real past rounds second by second, using the same rules as the live bot (engine.js).
 *   node backtest.js 5m 7       last 7 days of 5-minute rounds
 *   node backtest.js 15m 13
 * Prices to buy and sell at come from real Polymarket trades. Bitcoin prices are Binance's, one per second.
 * "Earlier" is the first 60% of rounds, "later" the last 40%. A rule worth trusting works in both. */
'use strict';
const fs = require('fs'), path = require('path'), E = require('./engine.js');
const m = process.argv[2] || '5m', days = +process.argv[3] || 7, conf = E.CONFIG.markets[m], DIR = path.join(__dirname, 'data');
if (!conf) { console.error('Use 5m or 15m'); process.exit(1); }
const { len, twap: W, weight } = conf, FEE = E.CONFIG.fee, cost = p => E.cost(p, FEE), net = p => p - FEE * p * (1 - p);
fs.mkdirSync(DIR, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function get(url) { let err; for (let i = 0; i < 5; i++) { try { const r = await fetch(url, { signal: AbortSignal.timeout(20000) }); if (r.ok) return await r.json(); err = Error(r.status + ' ' + url); if (r.status >= 400 && r.status < 500 && r.status !== 429) break; } catch (e) { err = e; if (/ENOTFOUND|ECONNREFUSED/.test(e.cause?.code)) break; } await sleep(500 * 2 ** i); } throw err; }
async function pool(items, n, f) { let i = 0, bad = 0, row = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const x = items[i++]; try { await f(x); row = 0; } catch (e) { if (++row >= 20) throw Error('Too many failed requests in a row. Check your connection.'); if (!bad++) console.error('First failed request:', e.cause?.message || e.message); } } })); return bad; }
const cached = async (name, f) => { const p = path.join(DIR, name); if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p)); const v = await f(); if (v != null) fs.writeFileSync(p, JSON.stringify(v)); return v; };

async function load() {
  const end = Math.floor(Date.now() / 3600000) * 3600 - 3600, from = Math.ceil((end - days * 86400) / len) * len, px = new Map(), hours = [], starts = [], rounds = [];
  for (let h = Math.floor((from - 5 * 3600) / 3600) * 3600; h < end + 60; h += 3600) hours.push(h);
  for (let s = from; s + len <= end; s += len) starts.push(s);
  let bad = await pool(hours, 6, async h => {
    const v = await cached(`px-${h}.json`, async () => { const out = []; for (let a = h; a < h + 3600; a += 900) for (const k of await get(`https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1s&startTime=${a * 1000}&endTime=${(a + 900) * 1000 - 1}&limit=1000`)) out.push([k[0] / 1000, +k[4]]); return out.length >= 3500 ? out : null; });
    for (const [t, p] of v || []) px.set(t, p); });
  bad += await pool(starts, 10, async s => {
    const v = await cached(`tr-${m}-${s}.json`, async () => {
      const e = (await get(`https://gamma-api.polymarket.com/events?slug=${E.slugOf(m, s)}`))?.[0], ev = E.readEvent(e); if (!ev || ev.result == null) return null;
      const rows = []; let cur = '', n = 0;
      do { const d = await get(`https://data-api.polymarket.com/v2/trades?conditionId=${e.markets[0].conditionId}&limit=1000${cur ? '&cursor=' + encodeURIComponent(cur) : ''}`);
        for (const t of d.data) { const up = t.token_id === ev.up, buy = t.side === 'BUY'; if (t.timestamp >= s - 30 && t.timestamp <= s + len) rows.push([t.timestamp - s, up === buy ? 1 : 0, +(up ? t.price : 1 - t.price).toFixed(4)]); }
        cur = d.pagination?.has_more && d.data.at(-1)?.timestamp >= s - 30 ? d.pagination.next_cursor : ''; } while (cur && ++n < 30);
      return { up: ev.result, rows: rows.sort((a, b) => a[0] - b[0]) }; });
    if (v) rounds.push({ start: s, ...v }); });
  console.log(`${m}: ${rounds.length} of ${starts.length} rounds loaded, ${bad} failed requests`);
  return { px, rounds: rounds.sort((a, b) => a.start - b.start) };
}
// One row per second: the model's chance, and Up's buy and sell price from the latest trade on each side.
function replay({ px, rounds }) {
  const at = s => { for (let i = 0; i < 5; i++) { const v = px.get(s - i); if (v) return v; } return null; }, avg = (a, b) => { let n = 0, x = 0; for (let s = a; s < b; s++) { const v = at(s); if (v) { x += v; n++; } } return n ? x / n : null; };
  const out = []; for (const r of rounds) {
    const K = avg(r.start - W, r.start), cl = []; for (let i = 241; i >= 1; i--) cl.push(at(r.start - i * 60 + 59)); if (!K || r.rows.length < 100 || !cl.every(Boolean)) continue;
    const vol = E.volFrom(cl), v = []; let ask = null, bid = null, ta = -99, tb = -99, j = 0, sum = 0, n = 0;
    for (let t = 0; t <= len; t++) {
      while (j < r.rows.length && r.rows[j][0] <= t) { const [s, isAsk, p] = r.rows[j++]; if (isAsk) { ask = p; ta = s; } else { bid = p; tb = s; } }
      const left = len - t, spot = at(r.start + t - 1); if (left < W && spot) { sum += spot; n++; }
      const model = spot ? E.fairProb({ spot, K, left, W, vol, known: left < W && n ? sum / n : null, noise: 6e-5 }).p : null, ok = ask != null && bid != null && model != null, market = ok ? (ask + bid) / 2 : null, old = v[t - 10];
      v.push({ left, age: t, model, market, final: ok ? E.blend(model, market, weight) : null, spread: ok ? Math.max(0, ask - bid) : null, ask: { up: ask, down: bid == null ? null : 1 - bid }, bid: { up: bid, down: ask == null ? null : 1 - ask }, model10: old?.market != null ? old.model : null, market10: old?.market ?? null, fresh: ok && t - ta <= 6 && t - tb <= 6 });
    }
    out.push({ up: r.up, v });
  }
  return out;
}
const callSignal = v => v.age < 30 || v.left < 20 || v.final == null ? null : v.final >= E.CONFIG.call ? 'up' : v.final <= 1 - E.CONFIG.call ? 'down' : null;
function run(rounds, id) {
  const k = E.TRACKS[id] || {}, ret = []; let right = 0, paid = 0;
  for (const r of rounds) { let side = null, held = 0;
    for (let t = 0; t <= len - 10; t++) {
      const v = r.v[t], s = v.fresh ? (id === 'call' ? callSignal(v) : E.signal(id, m, v)) : null; held = s && s === side ? held + 1 : s ? 1 : 0; side = s; if (held < E.CONFIG.hold) continue;
      const f = r.v[Math.min(len, t + E.CONFIG.fillDelay)], a = f.ask[s]; if (a == null || a <= 0 || a >= 1 || a > v.ask[s] + .01) continue;
      const c = cost(a), won = (s === 'up') === !!r.up; let got = null, q = t + E.CONFIG.fillDelay + 1;
      if (k.sl) for (; q <= len - 10 && got == null; q++) { const b = r.v[q].bid[s]; if (b == null) continue; const later = () => net(Math.max(.001, r.v[Math.min(len, q + 2)].bid[s] ?? b));
        if (k.tp && b >= a + k.tp) got = a + k.tp; else if (b <= (k.tp ? a - k.sl : k.sl) || (k.time && (q - t > k.time || r.v[q].left < 20))) got = later(); }
      if (got == null) got = won ? 1 : 0; right += got > c; paid += a; ret.push(got / c - 1); if (!k.repeat) break; t = q + 5; held = 0;
    } }
  const n = ret.length, mean = n ? ret.reduce((a, b) => a + b, 0) / n : 0, sd = n > 1 ? Math.sqrt(ret.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  return { n, right: right / (n || 1), paid: paid / (n || 1), mean, err: 1.96 * sd / Math.sqrt(n || 1) };
}
const show = r => r.n ? `${String(r.n).padStart(5)} trades  made money ${(r.right * 100).toFixed(1)}%  paid ${(r.paid * 100).toFixed(1)}¢  per trade ${(r.mean * 100).toFixed(1)}% ± ${(r.err * 100).toFixed(1)}` : '    0 trades';
module.exports = { replay, run };
if (require.main === module) load().then(d => {
  const R = replay(d), cut = Math.floor(R.length * .6); console.log(`${R.length} rounds had enough data to replay\n`); if (R.length < 50) return console.log('Not enough rounds to judge.');
  for (const id of ['call', ...Object.keys(E.TRACKS)]) { const k = E.TRACKS[id]; if (k?.only && k.only !== m) continue; console.log(k ? k.name + (k.live ? '' : ' (practice)') : 'Up/Down call at 65%, if you bought every one'); console.log('  earlier', show(run(R.slice(0, cut), id))); console.log('  later  ', show(run(R.slice(cut), id))); console.log('  all    ', show(run(R, id))); }
}).catch(e => { console.error(e.message); process.exit(1); });
