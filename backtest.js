#!/usr/bin/env node
/* Replays real past rounds: real Polymarket prices and results, one-second Binance prices.
 *   node backtest.js 5m 7      last 7 days of 5-minute rounds
 *   node backtest.js 15m 14
 * Settings are chosen on the first 60% of rounds and judged on the last 40%, which they never saw. */
'use strict';
const fs = require('fs'), path = require('path'), E = require('./engine.js');
const m = process.argv[2] || '5m', days = +process.argv[3] || 7, conf = E.CONFIG.markets[m], DIR = path.join(__dirname, 'data');
if (!conf) { console.error('Use 5m or 15m'); process.exit(1); }
fs.mkdirSync(DIR, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function get(url) { let err; for (let i = 0; i < 5; i++) { try { const r = await fetch(url, { signal: AbortSignal.timeout(20000) }); if (r.ok) return await r.json(); err = Error(r.status + ' ' + url); if (r.status >= 400 && r.status < 500 && r.status !== 429) break; } catch (e) { err = e; if (/ENOTFOUND|ECONNREFUSED/.test(e.cause?.code)) break; } await sleep(500 * 2 ** i); } throw err; }
async function pool(items, n, f) { let i = 0, bad = 0, row = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const x = items[i++]; try { await f(x); row = 0; } catch (e) { if (++row >= 20) throw Error('Too many failed requests in a row. Check your connection.'); if (!bad++) console.error('First failed request:', e.cause?.message || e.message); } } })); return bad; }
const cached = async (name, f) => { const p = path.join(DIR, name); if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p)); const v = await f(); if (v != null) fs.writeFileSync(p, JSON.stringify(v)); return v; };

async function load() {
  const end = Math.floor(Date.now() / 1000 / 3600) * 3600 - 3600, from = Math.ceil((end - days * 86400) / conf.len) * conf.len;
  const px = new Map(), hours = []; for (let h = Math.floor((from - 5 * 3600) / 3600) * 3600; h < end + 60; h += 3600) hours.push(h);
  const badH = await pool(hours, 6, async h => {
    const v = await cached(`px-${h}.json`, async () => { const out = []; for (let a = h; a < h + 3600; a += 900) for (const k of await get(`https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1s&startTime=${a * 1000}&endTime=${(a + 900) * 1000 - 1}&limit=1000`)) out.push([k[0] / 1000, +k[4]]); return out.length >= 3500 ? out : null; });
    for (const [t, p] of v || []) px.set(t, p); });
  const starts = []; for (let s = from; s + conf.len <= end; s += conf.len) starts.push(s);
  const rounds = [], badR = await pool(starts, 10, async s => {
    const v = await cached(`${m}-${s}.json`, async () => {
      const ev = E.readEvent((await get(`https://gamma-api.polymarket.com/events?slug=${E.slugOf(m, s)}`))?.[0]); if (!ev || ev.result == null) return null;
      const h = await get(`https://data-api.polymarket.com/v2/prices-history?token_id=${ev.up}&start=${s}&end=${s + conf.len}&bucketSeconds=60`);
      return { up: ev.result, beat: ev.beat, fee: ev.fee, twap: ev.twap, hist: (h.data || []).filter(x => x.resolution_seconds === 60).map(x => [x.timestamp, x.price]) }; });
    if (v) rounds.push({ start: s, ...v }); });
  console.log(`${rounds.length} of ${starts.length} rounds, ${px.size} seconds of prices. Failed requests: ${badH + badR}`);
  return { px, rounds: rounds.sort((a, b) => a.start - b.start) };
}
function points({ px, rounds }, W = conf.twap) {
  const at = s => { for (let i = 0; i < 5; i++) { const v = px.get(s - i); if (v) return v; } return null; };
  const avg = (a, b) => { let n = 0, x = 0; for (let s = a; s < b; s++) { const v = at(s); if (v) { x += v; n++; } } return n >= (b - a) * .75 ? x / n : null; };
  const out = []; let agree = 0, seen = 0;
  for (const r of rounds) {
    const end = r.start + conf.len, K = avg(r.start - W, r.start), F = avg(end - W, end); if (!K || !F) continue;
    seen++; if ((F >= K ? 1 : 0) === r.up) agree++;
    for (const [t, q] of r.hist) {
      const left = end - t; if (t - r.start < conf.open || left < conf.stop || !(q > .01 && q < .99)) continue;
      const cl = [], m0 = Math.floor(t / 60) * 60; for (let i = 241; i >= 1; i--) { const v = at(m0 - i * 60 + 59); if (v) cl.push(v); }
      const vol = E.volFrom(cl), spot = at(t - 1); if (!vol || !spot) continue;
      out.push({ id: r.start, t, left, up: r.up, market: q, model: E.fairProb({ spot, K, left, W, vol, known: left < W ? avg(end - W, t) : null }).p });
    }
  }
  return { out, agree: agree / seen, seen };
}
const score = (rows, f) => rows.reduce((a, r) => { const p = Math.min(.998, Math.max(.002, f(r))); return a - Math.log(r.up ? p : 1 - p); }, 0) / rows.length;
function trade(rows, w, edge, { slip = .01, fee = E.CONFIG.fee, gap = E.CONFIG.maxGap } = {}) { // first qualifying point per round
  const used = new Set(), ret = [];
  for (const r of rows) {
    if (used.has(r.id) || Math.abs(r.model - r.market) > gap) continue; const p = E.blend(r.model, r.market, w);
    for (const [q, pr, won] of [[r.market, p, r.up], [1 - r.market, 1 - p, 1 - r.up]]) { const a = q + slip; if (a < E.CONFIG.minAsk || a > E.CONFIG.maxAsk) continue; const c = E.cost(a, fee); if (pr - c >= edge) { used.add(r.id); ret.push(won / c - 1); break; } }
  }
  const n = ret.length, mean = n ? ret.reduce((a, b) => a + b, 0) / n : 0, sd = n > 1 ? Math.sqrt(ret.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  return { n, mean, err: n > 1 ? 1.96 * sd / Math.sqrt(n) : 0, win: ret.filter(x => x > 0).length / (n || 1) };
}
const show = r => r.n ? `${r.n} trades, won ${(r.win * 100).toFixed(1)}%, return ${(r.mean * 100).toFixed(1)}% ± ${(r.err * 100).toFixed(1)}` : 'no trades';
function report(data) {
  for (const W of [1, 30, 60]) { const p = points(data, W); console.log(`Settling on a ${W}s average matches the official result in ${(p.agree * 100).toFixed(2)}% of ${p.seen} rounds`); }
  const { out } = points(data), ids = [...new Set(out.map(r => r.id))].sort((a, b) => a - b), cut = ids[Math.floor(ids.length * .6)], A = out.filter(r => r.id < cut), B = out.filter(r => r.id >= cut);
  if (A.length < 100 || B.length < 100) return console.log('Not enough data to judge.');
  let bw = 0, low = 9; for (let w = 0; w <= 1.001; w += .05) { const l = score(A, r => E.blend(r.model, r.market, w)); if (l < low) { low = l; bw = +w.toFixed(2); } }
  console.log(`\nPrediction error on unseen rounds (lower is better)\n  bot alone ${score(B, r => r.model).toFixed(4)} | market alone ${score(B, r => r.market).toFixed(4)} | blended, bot weight ${bw}: ${score(B, r => E.blend(r.model, r.market, bw)).toFixed(4)}`);
  console.log('\nBot calibration on unseen rounds'); for (let i = 0; i < 10; i++) { const b = B.filter(r => Math.min(9, Math.floor(r.model * 10)) === i); if (b.length > 20) console.log(`  said ${(100 * b.reduce((a, r) => a + r.model, 0) / b.length).toFixed(0)}%  won ${(100 * b.reduce((a, r) => a + r.up, 0) / b.length).toFixed(0)}%  market said ${(100 * b.reduce((a, r) => a + r.market, 0) / b.length).toFixed(0)}%  (${b.length})`); }
  console.log('\nTrading after fees and 1¢ slippage');
  for (const w of [...new Set([bw, conf.weight, .5, 1])]) for (const e of [.01, .02, .03, .05]) console.log(`  weight ${w} edge ${e * 100}¢ | tuning: ${show(trade(A, w, e))} | unseen: ${show(trade(B, w, e))}`);
}
module.exports = { points, trade, score, report };
if (require.main === module) load().then(d => d.rounds.length ? report(d) : console.log('No rounds loaded.')).catch(e => { console.error(e.message); process.exit(1); });
