const test = require('node:test'), assert = require('node:assert/strict'), { world } = require('./sim.js'), E = require('./engine.js');
const trades = (w, id) => w.eng.log.flatMap(r => E.tradesOf(r)).filter(([k, t]) => k === id && ['won', 'lost', 'sold'].includes(t.status)).map(x => x[1]);
test('strong calls: one per round at most, fill late, never above the limit, and win as often as they should', () => {
  const w = world(0); w.run(86400 * 2); const s = w.eng.stats, t5 = s['5m'].tracks.strong, all = trades(w, 'strong');
  assert.ok(t5.n > 100, String(t5.n)); assert.ok(t5.wins / t5.n > .9, `${t5.wins} of ${t5.n}`); assert.ok(all.every(k => k.fill <= k.limit + 1e-9 && k.limit <= E.TRACKS.strong.maxAsk));
  assert.equal(new Set(w.eng.log.map(r => r.m + r.start)).size, w.eng.log.length); assert.ok(Math.abs(s.all.buys.roi) < .08, String(s.all.buys.roi)); assert.ok(w.saved().length);
});
test('early calls buy the underpriced side on 15m only, and sell when the price falls to the stop', () => {
  const w = world(-.09); w.run(86400 * 2); const e = trades(w, 'early'), sold = e.filter(k => k.status === 'sold');
  assert.ok(e.length > 20, String(e.length)); assert.ok(e.every(k => k.side === 'up' && k.ask >= .5 && k.ask < .85)); assert.ok(sold.length && sold.every(k => k.exit <= .5 && k.exitWhy === 'stop')); assert.equal(w.eng.stats['5m'].tracks.early.n, 0);
});
test('practice trades never count as buys and never become advice', () => {
  const w = world(-.12); let bad = 0; for (let i = 0; i < 4000; i++) { w.run(5); for (const r of Object.values(w.eng.rounds)) { const a = w.eng.advice(r); if (a.id && !E.TRACKS[a.id].live) bad++; } }
  const s = w.eng.stats.all; assert.equal(bad, 0); assert.ok(s.tracks.cheap.n > 0); assert.equal(s.buys.n, s.tracks.strong.n + s.tracks.early.n);
});
test('a changed official result flips the trades it settled', () => {
  const w = world(0); w.run(86400); const x = w.eng.log.find(r => r.trades?.strong?.status === 'won'); w.eng.setResult(x, x.up ? 0 : 1); assert.equal(x.trades.strong.status, 'lost'); assert.ok(E.profit(x.trades.strong) < 0);
});
test('lines Coinbase up with the official price, and learns the $12 gap', () => {
  const w = world(0); w.run(3200); assert.ok(w.eng.anchored()); const b = w.eng.snapshot().basis; assert.ok(b > 9 && b < 15, String(b)); assert.equal(w.eng.rounds['5m'].src, 'official');
});
test('without official prices it still calls direction, but does not buy', () => {
  const w = world(0, { official: false }); w.run(9000); const s = w.eng.snapshot(); assert.equal(s.feeds['Official price'], false); assert.ok(w.eng.stats.all.calls.n > 20); assert.equal(w.eng.log.flatMap(r => E.tradesOf(r)).length, 0);
});
test('the Up/Down call comes nearly every round and is right about 7 times in 10', () => {
  const w = world(0); w.run(86400 * 2); const c = w.eng.stats['5m'].calls; assert.ok(c.n > 540, String(c.n)); assert.ok(c.right / c.n > .64 && c.right / c.n < .82, String(c.right / c.n));
});
test('stale prices block calls', () => { const w = world(0); w.run(400); const e = w.eng, was = e.now; e.now = () => was() + 20; e.tick(); assert.ok(e.rounds['5m'].block); });
test('quiet seconds with no trades do not count as missing data', () => {
  let t = 1800000000 - 1800000000 % 900 - 70; const e = new E({ now: () => t }); e.onCoinbase(50000, t, 100, true);
  for (let i = 0; i < 80; i++) { t++; e.seen.coinbase = t; e.tick(); } assert.equal(e.rounds['5m'].K, 50000); assert.equal(e.rounds['5m'].src, 'live');
});
test('rounds that open together share one official price', () => {
  const t = 1800000000 - 1800000000 % 900 + 100, e = new E({ now: () => t }); e.onCoinbase(50000, t); e.tick();
  e.setEvent(e.rounds['5m'], { up: 'u', down: 'd', beat: 50010, fee: .05, twap: 60 }); assert.equal(e.rounds['15m'].K, 50010); assert.equal(e.rounds['15m'].src, 'official');
});
test('trigger prices are where the strong call would fire', () => {
  const o = { K: 50000, left: 200, W: 60, vol: 5e-4, noise: 6e-5 }, x = E.priceFor(.93, o); assert.ok(x > 50000); assert.ok(Math.abs(E.fairProb({ ...o, spot: x }).p - .93) < 1e-4);
});
test('the snapshot has everything the page draws', () => {
  const w = world(0); w.run(20000); const s = JSON.parse(JSON.stringify(w.eng.snapshot())), r = s.markets['5m'];
  assert.ok(s.bars[60].length > 200 && s.bars[300].length > 40 && s.marks.length && s.reads.length === 7 && s.pressure.bins.length === 36 && s.results.length); assert.ok(r.advice.act && r.checks.length && r.depth.up > 0);
  const p = s.pressure.win[60]; assert.ok(p.buy + p.sell > 20000); assert.ok(s.pressure.bins.reduce((a, b) => a + b.buy + b.sell, 0) > 80000);
});
test('a rough price to beat never leads to a buy, and is replaced when better data arrives', () => {
  const w = world(0); w.run(5000); const e = w.eng, r = e.rounds['5m']; r.official = false; r.src = 'candle'; r.K = 1; const cb = e.cb; e.cb = new Map(); for (let s = w.time() - 40; s <= w.time(); s++) if (cb.get(s)) e.cb.set(s, cb.get(s));
  e.candles.set(r.start - 60, { t: r.start - 60, o: 9e4, h: 9e4, l: 9e4, c: 9e4, done: true }); e.evaluate(r, w.time()); assert.equal(r.src, 'candle'); assert.equal(r.view.loose, true); assert.deepEqual(r.view.signals, {});
  e.cb = cb; e.evaluate(r, w.time()); assert.equal(r.src, 'live'); assert.ok(r.K > 95000); assert.equal(r.view.loose, false);
});
test('a missed order tries again in the same round', () => {
  const w = world(0); w.run(5000); const e = w.eng, r = e.rounds['5m'], x = e.record(r); x.trades = { strong: { side: 'up', t: w.time() - 60, status: 'missed' } }; r.held = {};
  const v = { ...r.view, t: w.time(), loose: false, left: 100, age: 200, model: .97, market: .95, final: .955, spread: .02, ask: { up: .96, down: .06 }, bid: { up: .94, down: .04 } };
  for (let i = 0; i < 3; i++) { r.fresh = true; e.trade(r, v); } assert.equal(x.trades.strong.status, 'pending'); x.trades.strong.status = 'won'; for (let i = 0; i < 4; i++) e.trade(r, v); assert.equal(x.trades.strong.status, 'won');
});
test('a fast start is not proof: the verdict needs 14 days as well as 200 buys', () => {
  const log = n => Array.from({ length: 300 }, (_, i) => ({ m: '5m', end: i * n, up: 1, trades: { strong: { side: 'up', status: 'won', shares: 11, spent: 10 } } }));
  assert.equal(E.summarize(log(300)).verdict[0], 'wait'); assert.equal(E.summarize(log(6000)).verdict[0], 'good');
});
