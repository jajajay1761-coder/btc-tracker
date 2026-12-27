#!/usr/bin/env node
/* Runs the engine around the clock and serves the dashboard. Needs Node 22+, no installs.
 *   node bot.js            then open http://localhost:8080
 *   PORT=9000 node bot.js  to use another port */
'use strict';
const fs = require('fs'), path = require('path'), http = require('http');
if (typeof WebSocket === 'undefined') { console.error('Node 22 or newer is needed. Get it from nodejs.org.'); process.exit(1); }
const Engine = require('./engine.js');
const FILE = path.join(__dirname, 'record.json'), PORT = +process.env.PORT || 8080;

const storage = {
  load() {
    if (!fs.existsSync(FILE)) return null;
    try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); }
    catch (e) { const bad = FILE + '.broken-' + Date.now(); fs.renameSync(FILE, bad); console.error('Record was unreadable. Kept as ' + bad); return null; }
  },
  save(log) { fs.writeFileSync(FILE + '.tmp', JSON.stringify(log)); fs.renameSync(FILE + '.tmp', FILE); }
};
const engine = new Engine({ storage });
const files = { '/': ['bot.html', 'text/html; charset=utf-8'], '/engine.js': ['engine.js', 'text/javascript; charset=utf-8'], '/chart-lib.js': ['chart-lib.js', 'text/javascript; charset=utf-8'] };
const server = http.createServer((q, s) => {
  const url = q.url.split('?')[0];
  if (url === '/api/state') { s.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); return s.end(JSON.stringify(engine.snapshot())); }
  const f = files[url]; if (!f) { s.writeHead(404); return s.end('Not found'); }
  s.writeHead(200, { 'content-type': f[1], 'cache-control': 'no-store' }); fs.createReadStream(path.join(__dirname, f[0])).pipe(s);
});
server.on('error', e => { console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is busy. Try PORT=${PORT + 1} node bot.js` : e.message); process.exit(1); });
server.listen(PORT, '127.0.0.1', () => { engine.start(); console.log(`Dashboard: http://localhost:${PORT}\nPaper trading only. Record: ${FILE}`); });

const said = new Set(), cents = p => (p * 100).toFixed(1) + 'c';
const say = (id, text) => { if (!said.has(id)) { said.add(id); if (process.uptime() > 5) console.log(new Date().toLocaleTimeString(), text); } };
setInterval(() => {
  for (const r of engine.log.slice(-20)) {
    const id = r.m + r.start; if (r.call) say(id + 'c', `${r.m} call: ${r.call.side.toUpperCase()} ${(r.call.p * 100).toFixed(0)}%`);
    for (const [k, t] of Engine.tradesOf(r)) {
      const tr = Engine.TRACKS[k], n = id + k + t.t, what = `${r.m} ${tr.name.toLowerCase()}${tr.live ? '' : ' (practice)'} ${t.side.toUpperCase()}`;
      say(n, `${tr.live ? 'BUY ' : ''}${what} at ${cents(t.limit)} or less`);
      if (['won', 'lost', 'sold'].includes(t.status)) say(n + t.status, `${what} ${t.status}, ${Engine.profit(t) >= 0 ? '+' : '-'}$${Math.abs(Engine.profit(t)).toFixed(2)}`);
    }
    if (r.up != null) say(id + 'r', `${r.m} finished ${r.up ? 'UP' : 'DOWN'}`);
  }
}, 1000);
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { engine.save(); engine.stop(); process.exit(0); });
