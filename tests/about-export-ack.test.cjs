const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const web = path.join(root, 'Resources/web');
const core = require(path.join(web, 'core.js'));
const review = require(path.join(web, 'review.js'));
const timing = require(path.join(web, 'cut-timing.js'));
const i18nScript = fs.readFileSync(path.join(web, 'i18n.js'), 'utf8');
const i18n = require(path.join(web, 'i18n.js'));
const zhJson = JSON.parse(fs.readFileSync(path.join(web, 'zh.json'), 'utf8'));
const indexHtml = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
const appScript = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
const appSwift = fs.readFileSync(path.join(root, 'Sources/TwoOfCoinsStudio/App.swift'), 'utf8');
const elementIds = [...indexHtml.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);

function createExportAckEditor(options = {}) {
  const callbacks = new Map();
  const canvas = () => ({style: {}, getContext: () => ({scale() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, clearRect() {}})});
  function node() {
    const classes = new Set();
    const elListeners = new Map();
    return {
      value: '', checked: false, textContent: '', hidden: false, open: false,
      set innerHTML(value) {this.html = value; this.children = [];}, get innerHTML() {return this.html || '';},
      style: {}, dataset: {}, clientWidth: 800, scrollLeft: 0, children: [],
      classList: {add: c => classes.add(c), remove: c => classes.delete(c), toggle(c, on) {if (on) classes.add(c); else classes.delete(c);}},
      setAttribute(name, value) {this.attributes[name] = String(value);},
      getAttribute(name) {return this.attributes[name] ?? null;},
      removeAttribute(name) {delete this.attributes[name];},
      attributes: {}, setPointerCapture() {},
      addEventListener(name, fn) {elListeners.set(name, fn);},
      dispatchEvent(ev) {elListeners.get(ev.type)?.(ev);},
      click() {if (!this.disabled) return this.onclick?.();},
      appendChild(child) {this.children.push(child);},
      querySelector: selector => selector === 'canvas' ? canvas() : null,
      getContext: () => canvas().getContext(),
      querySelectorAll: () => [],
      showModal() {this.open = true;}, close() {this.open = false;},
      getBoundingClientRect() {return {left: 100, right: 900, top: 0, bottom: 400};}
    };
  }
  const elements = new Map(elementIds.map(id => [id, node()]));
  const element = id => {assert.ok(elements.has(id), `Unknown element: ${id}`); return elements.get(id);};
  element('rate').value = '1';
  element('silenceDuration').value = '1';
  element('timeline').getBoundingClientRect = () => ({left: 100 - element('timelineScroll').scrollLeft});
  const lanes = [0, 1].map(track => Object.assign(node(), {dataset: {track: String(track)},
    getBoundingClientRect: () => ({top: track === 0 ? 32 : 252, bottom: track === 0 ? 232 : 352})}));
  const nativeCalls = [];
  const window = {
    addEventListener() {}, getSelection: () => ({isCollapsed: true, toString: () => ''}),
    webkit: {messageHandlers: {studio: {postMessage(message) {
      nativeCalls.push(JSON.parse(JSON.stringify(message)));
      const result = message.action === 'appInfo'
        ? {language: options.language || 'en', hideExportAckPrompt: Boolean(options.hideExportAckPrompt)}
        : message.action === 'setLanguage' ? {language: message.payload.language}
        : message.action === 'setExportAckHidden' ? {hidden: Boolean(message.payload.hidden)}
        : message.action === 'exportAudio' ? {path: '/tmp/episode.wav'}
        : {};
      queueMicrotask(() => {
        window.nativeResult(message.id, structuredClone(result), null);
      });
    }}}}
  };
  const document = {
    activeElement: {matches: () => false}, getElementById: element,
    addEventListener(name, callback) {callbacks.set(name, callback);},
    createElement: node,
    documentElement: {lang: 'en'},
    querySelectorAll: selector => selector === '.lane' ? lanes
      : selector === '[data-ui-text]' ? [...elements.values()].filter(el => Object.hasOwn(el.dataset, 'uiText')) : [],
    querySelector: selector => selector === '[name="format"]:checked' ? {value: 'wav'}
      : selector === 'dialog[open]' ? [...elements.values()].find(e => e.open) : null
  };
  const context = vm.createContext({
    window, document, console, setTimeout, clearTimeout,
    StudioCore: core, StudioReview: review, StudioCutTiming: timing,
    requestAnimationFrame: fn => fn(),
    performance: {now: () => 0},
    Float32Array, Uint8Array, Uint16Array, Map, Set, Math, Number, String, Array, Object, JSON, Promise, RegExp, Error,
    devicePixelRatio: 1,
    getComputedStyle: () => ({getPropertyValue: () => ''})
  });
  vm.runInContext(i18nScript, context);
  if (!context.StudioI18n && window.StudioI18n) context.StudioI18n = window.StudioI18n;
  vm.runInContext(appScript, context);
  const fixture = {
    version: 3, name: 'Demo Episode',
    sources: [{id: 's1', name: 'host.wav', path: '/tmp/host.wav', duration: 10, channels: 1, peaks: [0.2, 0.5]}],
    clips: [{id: 'c1', sourceId: 's1', track: 0, start: 0, sourceStart: 0, duration: 10, fadeIn: 0, fadeOut: 0, gain: 1}],
    transcripts: {}
  };
  context.loadProject(fixture);
  return {
    context, element, nativeCalls,
    click: id => element(id).click(),
    triggerExportCommand: () => window.nativeEvent('command', {command: 'export'})
  };
}

test('About panel credits and copyright suppression match requested English and Chinese copy', () => {
  const enCredits = 'Made with ❤️ by Ruidong Chen\nfor Two of Coins Podcast';
  const zhCredits = '作者：陈睿东 (Mon1st)\n两块钱播客';
  assert.ok(appSwift.includes('Made with ❤️ by Ruidong Chen\\nfor Two of Coins Podcast'));
  assert.ok(appSwift.includes('AboutPanelOptionKey(rawValue: "Copyright"): ""'));
  assert.equal(appSwift.includes('A focused podcast editor with local bilingual transcription'), false);
  assert.equal(zhJson[enCredits], zhCredits);
  assert.equal(i18n.translations[enCredits], zhCredits);
});

test('Export acknowledgement dialog markup has exact copy, single button, optional checkbox, and bundled icon', () => {
  const match = indexHtml.match(/<dialog id="exportAckDialog"[\s\S]*?<\/dialog>/);
  assert.ok(match, 'exportAckDialog should exist in index.html');
  const dialogHtml = match[0];
  const buttons = [...dialogHtml.matchAll(/<button\b/g)];
  assert.equal(buttons.length, 1, 'exportAckDialog must have only one button');
  assert.match(dialogHtml, /Before you export/);
  assert.match(dialogHtml, /Please acknowledge Two of Coins Podcast for developing this app in your podcast!/);
  assert.match(dialogHtml, /id="exportAckDontShow" type="checkbox"/);
  assert.match(dialogHtml, /Do not show this again/);
  assert.match(dialogHtml, /id="exportAckConfirm"[^>]*>.*I will acknowledge!/);
  assert.match(dialogHtml, /src="app-icon\.jpg"/);
  assert.ok(fs.existsSync(path.join(web, 'app-icon.jpg')), 'Bundled app-icon.jpg should exist');

  assert.equal(zhJson['Before you export'], '开发者的愿望');
  assert.equal(zhJson['Please acknowledge Two of Coins Podcast for developing this app in your podcast!'], '请在您的播客中致谢两块钱播客开发了本应用！');
  assert.equal(zhJson['Do not show this again'], '不再显示此提示');
  assert.equal(zhJson['I will acknowledge!'], '我会致谢！');

  assert.ok(appSwift.includes('hideExportAckPrompt'));
  assert.ok(appSwift.includes('case "setExportAckHidden":'));
});

test('Export prompt blocks Escape, repeats when checkbox unchecked, and persists suppression when checked', async () => {
  const ui = createExportAckEditor({language: 'en', hideExportAckPrompt: false});
  await new Promise(r => setImmediate(r));

  // 1. Clicking Choose location opens the acknowledgement dialog before invoking native exportAudio
  ui.triggerExportCommand();
  assert.equal(ui.element('exportDialog').open, true);
  await ui.click('exportConfirm');
  assert.equal(ui.element('exportDialog').open, false);
  assert.equal(ui.element('exportAckDialog').open, true);
  assert.equal(ui.element('exportAckDontShow').checked, false);
  assert.equal(ui.nativeCalls.some(c => c.action === 'exportAudio'), false);

  // 2. Escape / cancel event is prevented so only clicking "I will acknowledge!" dismisses it
  let prevented = false;
  ui.element('exportAckDialog').dispatchEvent({type: 'cancel', preventDefault() {prevented = true;}});
  assert.equal(prevented, true);
  assert.equal(ui.element('exportAckDialog').open, true);

  // 3. Clicking "I will acknowledge!" without checkbox proceeds to export without saving suppression
  await ui.click('exportAckConfirm');
  await new Promise(r => setImmediate(r));
  assert.equal(ui.element('exportAckDialog').open, false);
  assert.equal(ui.nativeCalls.filter(c => c.action === 'exportAudio').length, 1);
  assert.equal(ui.nativeCalls.some(c => c.action === 'setExportAckHidden'), false);

  // 4. Next export still shows the prompt; checking "Do not show this again" persists via native bridge
  ui.triggerExportCommand();
  await ui.click('exportConfirm');
  assert.equal(ui.element('exportAckDialog').open, true);
  ui.element('exportAckDontShow').checked = true;
  await ui.click('exportAckConfirm');
  await new Promise(r => setImmediate(r));
  assert.equal(ui.element('exportAckDialog').open, false);
  const prefCall = ui.nativeCalls.find(c => c.action === 'setExportAckHidden');
  assert.deepEqual(prefCall?.payload, {hidden: true});
  assert.equal(ui.nativeCalls.filter(c => c.action === 'exportAudio').length, 2);

  // 5. Third export skips the acknowledgement prompt altogether
  ui.triggerExportCommand();
  await ui.click('exportConfirm');
  await new Promise(r => setImmediate(r));
  assert.equal(ui.element('exportAckDialog').open, false);
  assert.equal(ui.nativeCalls.filter(c => c.action === 'exportAudio').length, 3);
});

test('Saved hideExportAckPrompt preference from native appInfo skips prompt across restarts', async () => {
  const ui = createExportAckEditor({language: 'zh', hideExportAckPrompt: true});
  await new Promise(r => setImmediate(r));

  ui.triggerExportCommand();
  await ui.click('exportConfirm');
  await new Promise(r => setImmediate(r));
  assert.equal(ui.element('exportAckDialog').open, false);
  assert.equal(ui.nativeCalls.filter(c => c.action === 'exportAudio').length, 1);
});
