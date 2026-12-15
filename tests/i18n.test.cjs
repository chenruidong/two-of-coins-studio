const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const i18n = require('../Resources/web/i18n.js');
const web = path.join(__dirname,'../Resources/web');
test('web and native translation catalogs match and all annotated static labels are covered', () => {
  assert.deepEqual(i18n.translations, JSON.parse(fs.readFileSync(path.join(web,'zh.json'),'utf8')));
  const html = fs.readFileSync(path.join(web,'index.html'),'utf8');
  const missing=[];
  for(const match of html.matchAll(/data-i18n(?:-(?:title|aria-label|placeholder))?="([^"]+)"/g)) {
    const key=match[1].replaceAll('&amp;','&').replaceAll('&quot;','"').replaceAll('&#x27;',"'");
    if(!Object.hasOwn(i18n.translations,key))missing.push(key);
  }
  assert.deepEqual(missing,[]);
});
test('Chinese variable messages keep user text and paths intact and switch back to English', () => {
  i18n.setLanguage('zh');
  assert.equal(i18n.text('Two Of Coins Studio'),'两块钱编辑室');
  assert.equal(i18n.text('Transcribing Original Recording.wav'),'正在转录 Original Recording.wav');
  assert.equal(i18n.text('3 pending · 1 approved · 2 restored'),'3 处待确认 · 1 处已确认 · 2 处已恢复');
  assert.equal(i18n.text('Export complete: /private/path/Original.wav'),'导出完成：/private/path/Original.wav');
  assert.equal(i18n.text('Speaker said English'),'Speaker said English');
  i18n.setLanguage('en'); assert.equal(i18n.text('Two Of Coins Studio'),'Two Of Coins Studio');
});
