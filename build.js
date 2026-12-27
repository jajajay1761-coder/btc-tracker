/* Packs bot.html and engine.js into one file, index.html. Run after changing either:  node build.js */
const fs = require('fs'), path = require('path'), at = f => path.join(__dirname, f);
const build = () => {
  const page = fs.readFileSync(at('bot.html'), 'utf8'), tag = '<script src="engine.js"></script>', engine = fs.readFileSync(at('engine.js'), 'utf8');
  if (page.split(tag).length !== 2 || /<\/script/i.test(engine)) throw Error('Cannot pack the page');
  return page.replace(tag, () => '<script>\n' + engine + '</script>');
};
module.exports = build;
if (require.main === module) { fs.writeFileSync(at('index.html'), build()); console.log('Wrote index.html'); }
