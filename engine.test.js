/* node --test */
const test = require('node:test'), assert = require('node:assert/strict'), E = require('./engine.js');
const near = (a, b, d) => assert.ok(Math.abs(a - b) <= d, `${a} is not within ${d} of ${b}`);
const { rnd, gauss } = require('./sim.js');

test('variance of the settlement average matches simulation, before and inside the final window', () => {
  const vol = 6e-4, S = 100000, sd1 = vol / Math.sqrt(60);
  for (const left of [180, 60, 30]) {
    let v = 0; const N = 6000;
    for (let i = 0; i < N; i++) { let x = 0, sum = 0; for (let s = 1; s <= left; s++) { x += sd1 * gauss(); if (s > left - 60) sum += x; } v += (sum / 60) ** 2; }
    near(E.fairProb({ spot: S, K: S, left, W: 60, vol, noise: 0 }).sd / Math.sqrt(v / N), 1, .06);
  }
});
test('at the money is 50%, more lead or less time raises confidence', () => {
  const p = (spot, left) => E.fairProb({ spot, K: 100000, left, W: 60, vol: 6e-4 }).p;
  near(p(100000, 200), .5, 1e-9); assert.ok(p(100100, 200) > p(100050, 200)); assert.ok(p(100050, 90) > p(100050, 250)); near(p(100050, 90) + p(99950, 90), 1, .002);
});
test('a late spike cannot undo an average that is already locked in', () => {
  const a = E.fairProb({ spot: 100100, K: 100000, left: 5, W: 60, vol: 6e-4, known: 99950 }); assert.ok(a.mean < 100000 && a.p < .1);
});
test('fee and order walking', () => {
  near(E.cost(.5, .05), .5125, 1e-12); const w = E.walk([[.5, 10], [.52, 100], [.6, 999]], 20, .55, .05);
  near(w.spent, 20, 1e-9); assert.ok(w.price > .5 && w.price < .52); assert.equal(E.walk([[.6, 50]], 20, .55, .05), null);
});
test('selling into the bids', () => { near(E.dump([[.5, 10], [.4, 10]], 15, .05), 10 * (.5 - .0125) + 5 * (.4 - .012), 1e-9); });
test('weight learning follows whoever is right, and waits for data', () => {
  const rows = Array.from({ length: 800 }, () => { const t = .1 + .8 * rnd(); return { up: rnd() < t ? 1 : 0, good: t, bad: .5 + (rnd() - .5) * .8 }; });
  assert.ok(E.fitWeight(rows.map(r => ({ up: r.up, model: r.good, market: r.bad })), .5) >= .8); assert.ok(E.fitWeight(rows.map(r => ({ up: r.up, model: r.bad, market: r.good })), .5) <= .2);
  assert.equal(E.fitWeight([], .5), .5);
});
test('market data parsing', () => {
  const e = E.readEvent({ title: 'x', eventMetadata: { priceToBeat: 100 }, markets: [{ outcomes: '["Down","Up"]', clobTokenIds: '["d","u"]', outcomePrices: '["0","1"]', closed: true, feeSchedule: { rate: .05 }, cryptoMarketConfig: { twapLookbackSeconds: 30 } }] });
  assert.deepEqual([e.up, e.down, e.result, e.fee, e.twap, e.beat], ['u', 'd', 1, .05, 30, 100]); assert.equal(E.readEvent(undefined), null);
  const b = E.readBook({ asks: [{ price: '.6', size: '1' }, { price: '.5', size: '2' }], bids: [{ price: '.3', size: '1' }, { price: '.4', size: '1' }] }); assert.equal(b.asks[0][0], .5); assert.equal(b.bids[0][0], .4);
});

test('index.html is up to date with bot.html and engine.js', () => {
  assert.equal(require('node:fs').readFileSync(__dirname + '/index.html', 'utf8'), require('./build.js')(), 'Run: node build.js');
});
