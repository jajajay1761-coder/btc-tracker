/* A made-up market for the tests: random prices, and quotes that are off by `marketBias`. */
'use strict';
const E = require('./engine.js');
let seed = 7; const rnd = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const gauss = () => Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd());
function world(marketBias, { official = true } = {}) { // one simulated day
  const px = []; let t = 1800000000 - 1800000000 % 900, x = 100000, saved = null;
  const eng = new E({ now: () => t, storage: { load: () => null, save: l => { saved = l; } } });
  for (let i = 300; i > 0; i--) { const o = x; x *= Math.exp(5e-4 * gauss()); eng.candles.set(t - i * 60, { t: t - i * 60, o, h: Math.max(o, x), l: Math.min(o, x), c: x, done: true }); }
  const run = n => { for (let i = 0; i < n; i++) { t += 1; x *= Math.exp(5e-4 / Math.sqrt(60) * gauss());
    eng.onCoinbase(x - 12, t, 500, rnd() > .5); px.push(x);
    for (const m of ['5m', '15m']) { const r = eng.round(m);
      if (official && t - r.start === 90 && px.length > 155) eng.setEvent(r, { up: 'u', down: 'd', beat: px.slice(-151, -91).reduce((a, b) => a + b, 0) / 60, fee: .05, twap: 60 });
      if (r.K) { const f = E.fairProb({ spot: x, K: r.K, left: r.end - t, W: 60, vol: 5e-4 }).p, q = Math.min(.97, Math.max(.03, f + marketBias)), a = Math.round(q * 100) / 100;
      eng.setBook(r, { asks: [[+(a + .01).toFixed(2), 500]], bids: [[+(a - .01).toFixed(2), 500]] }, { asks: [[+(1.01 - a).toFixed(2), 500]], bids: [[+(.99 - a).toFixed(2), 500]] }); } }
    eng.tick(); } };
  return { eng, run, saved: () => saved, time: () => t };
}
module.exports = { world, rnd, gauss };
