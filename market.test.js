const test = require('node:test'), assert = require('node:assert/strict'), { world } = require('./sim.js'), E = require('./engine.js');
test('fair market: the bot stays out almost always', () => {
  const w = world(0); w.run(43200); const s = w.eng.stats.all; assert.ok(s.rounds > 150); assert.ok(s.calls < s.rounds * .05, `${s.calls} calls in ${s.rounds} rounds`);
});
const eager = eng => { for (const m in eng.weight) eng.weight[m] = .5; eng.restat = function () { this.stats = { all: E.summarize(this.log), '5m': {}, '15m': {} }; }; };
test('mispriced market: buys the cheap side, once per round, fills late and settles', () => {
  const w = world(-.15); eager(w.eng); w.run(43200); const s = w.eng.stats.all, calls = w.eng.log.filter(r => r.call);
  assert.ok(s.calls > 40, String(s.calls)); assert.ok(calls.filter(r => r.call.side === 'up').length > calls.length * .95); assert.ok(s.roi > 0);
  assert.equal(new Set(w.eng.log.map(r => r.m + r.start)).size, w.eng.log.length); assert.ok(calls.every(r => r.call.stake <= 20 && r.call.ask <= r.call.limit)); assert.ok(w.saved().length);
  assert.ok(calls.filter(r => r.call.status === 'filled').every(r => r.call.fill <= r.call.limit + 1e-9));
});
test('lines Coinbase up with the official price, and learns the $12 gap', () => {
  const w = world(0); w.run(3200); assert.ok(w.eng.anchored()); const b = w.eng.snapshot().basis; assert.ok(b > 9 && b < 15, String(b)); assert.equal(w.eng.rounds['5m'].src, 'official');
});
test('without official prices it still calls direction, but asks for a bigger margin to buy', () => {
  const w = world(0, { official: false }); w.run(1000); const s = w.eng.snapshot(); assert.equal(s.feeds['Official price'], false); assert.equal(s.markets['5m'].view.need, E.CONFIG.minEdgeLoose);
});
test('the Up/Down call is scored every round and is as accurate as it claims', () => {
  const w = world(0); w.run(86400); const s = w.eng.stats.all; assert.ok(s.dir > 330); assert.ok(Math.abs(s.right / s.dir - s.expected) < .06, `${s.right / s.dir} vs ${s.expected}`);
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
