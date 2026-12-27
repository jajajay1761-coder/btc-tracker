/* Packs bot.html, engine.js and the TradingView chart library into one file, index.html. Run after changing either:  node build.js */
const fs = require('fs'), path = require('path'), at = f => path.join(__dirname, f);
const build = () => ['chart-lib.js', 'engine.js'].reduce((page, f) => {
  const tag = `<script src="${f}"></script>`, code = fs.readFileSync(at(f), 'utf8');
  if (page.split(tag).length !== 2 || /<\/script/i.test(code)) throw Error('Cannot pack ' + f);
  return page.replace(tag, () => '<script>\n' + code + '</script>');
}, fs.readFileSync(at('bot.html'), 'utf8'));
module.exports = build;
if (require.main === module) { fs.writeFileSync(at('index.html'), build()); console.log('Wrote index.html'); }
