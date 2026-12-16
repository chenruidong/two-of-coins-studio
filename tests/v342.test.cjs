const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const core = require('../Resources/web/core.js');
const review = require('../Resources/web/review.js');
const timing = require('../Resources/web/cut-timing.js');

const root = path.join(__dirname, '..');
const web = path.join(root, 'Resources/web');
const html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(web, 'styles.css'), 'utf8');
const i18nScript = fs.readFileSync(path.join(web, 'i18n.js'), 'utf8');
const appScript = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
const appSwift = fs.readFileSync(path.join(root, 'Sources/TwoOfCoinsStudio/App.swift'), 'utf8');
const modelsSwift = fs.readFileSync(path.join(root, 'Sources/TwoOfCoinsStudio/TranscriptionModels.swift'), 'utf8');
const elementIds = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);

function createV342Harness(initialProject, options = {}) {
  const callbacks = new Map();
  const canvas = () => ({ style: {}, getContext: () => ({ scale() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, clearRect() {} }) });
  function makeNode(tag = 'div') {
    const classes = new Set();
    return {
      tagName: tag.toUpperCase(),
      value: '', checked: false, textContent: '', hidden: false, disabled: false,
      style: {}, dataset: {}, clientWidth: 800, scrollLeft: 0, children: [], attributes: {},
      set className(v) { this._cn = String(v); classes.clear(); for (const c of this._cn.split(/\s+/).filter(Boolean)) classes.add(c); },
      get className() { return this._cn || [...classes].join(' '); },
      classList: {
        add: c => classes.add(c),
        remove: c => classes.delete(c),
        contains: c => classes.has(c),
        toggle(c, on) { if (on === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); } else if (on) classes.add(c); else classes.delete(c); }
      },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      getAttribute(name) { return this.attributes[name] ?? null; },
      removeAttribute(name) { delete this.attributes[name]; },
      setPointerCapture() {},
      scrollIntoView() {},
      blur() {},
      click() { if (!this.disabled) return this.onclick?.(); },
      appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
      insertBefore(child, ref) {
        child.parentNode = this;
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
      },
      remove() {
        if (this.parentNode) {
          const idx = this.parentNode.children.indexOf(this);
          if (idx >= 0) this.parentNode.children.splice(idx, 1);
          this.parentNode = null;
        }
      },
      querySelector: selector => selector === 'canvas' ? canvas() : null,
      getContext: () => canvas().getContext(),
      querySelectorAll: () => [],
      showModal() { this.open = true; },
      close() { this.open = false; },
      getBoundingClientRect() { return { left: 100, right: 900, top: 0, bottom: 500 }; },
      set innerHTML(v) { this.html = v; this.children = []; },
      get innerHTML() { return this.html || ''; }
    };
  }
  const elements = new Map(elementIds.map(id => [id, makeNode()]));
  const el = id => { assert.ok(elements.has(id), `Unknown element ${id}`); return elements.get(id); };
  el('rate').value = '1';
  el('silenceDuration').value = '1';
  el('timeline').getBoundingClientRect = () => ({ left: 100 - el('timelineScroll').scrollLeft });
  const tracksContainer = makeNode();
  const nativeCalls = [];
  const windowObj = {
    addEventListener() {},
    getSelection: () => ({ isCollapsed: true, toString: () => '' }),
    webkit: {
      messageHandlers: {
        studio: {
          postMessage(message) {
            nativeCalls.push(JSON.parse(JSON.stringify(message)));
            let result = {};
            if (message.action === 'appInfo') result = { language: options.language || 'en' };
            else if (options.nativeHandler) result = options.nativeHandler(message);
            queueMicrotask(() => windowObj.nativeResult(message.id, structuredClone(result), null));
          }
        }
      }
    }
  };
  const documentObj = {
    activeElement: { matches: () => false },
    getElementById: el,
    addEventListener(name, cb) { callbacks.set(name, cb); },
    createElement: makeNode,
    documentElement: { lang: 'en' },
    querySelector: selector => {
      if (selector === '.tracks-container') return tracksContainer;
      if (selector === '[name="format"]:checked') return { value: 'wav' };
      if (selector === 'dialog[open]') return [...elements.values()].find(e => e.open) || null;
      return null;
    },
    querySelectorAll: selector => {
      if (selector === '.lane') return el('timeline').children.filter(c => c.classList?.contains('lane'));
      if (selector === '[data-ui-text]') return [...elements.values()].filter(node => Object.hasOwn(node.dataset, 'uiText'));
      return [];
    }
  };
  const context = vm.createContext({
    StudioCore: core, StudioReview: review, StudioCutTiming: timing,
    window: windowObj, document: documentObj, CSS: { escape: s => s },
    setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame: fn => fn()
  });
  vm.runInContext(i18nScript, context);
  context.StudioI18n = windowObj.StudioI18n;
  vm.runInContext(appScript, context);
  if (initialProject) {
    context._init = initialProject;
    vm.runInContext('loadProject(_init)', context);
  }
  return {
    el, nativeCalls, context, windowObj,
    read: expr => JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, context)),
    project: () => JSON.parse(vm.runInContext('JSON.stringify(project)', context)),
    menu: cmd => windowObj.nativeEvent('command', { command: cmd }),
    press: key => {
      let prevented = false;
      callbacks.get('keydown')({ key, target: { matches: () => false }, preventDefault() { prevented = true; } });
      return prevented;
    }
  };
}

test('v3.4.2 layout: top toolbar row, Magic Edit, and Open Gap are completely removed and workspace uses full height', () => {
  assert.doesNotMatch(html, /<header class="toolbar"/);
  assert.doesNotMatch(html, /id="(undo|redo|save|saveAs|open|export|languageToggle|magicEdit|msMagicEdit|splitGap|splitGapDialog)"/);
  assert.doesNotMatch(appScript, /\brunMagicEdit\b|\bopenSplitGapDialog\b/);
  assert.match(css, /\.workspace\{height:100vh\}/);
});

test('v3.4.2 scrollbar: thicker vertical height (24px/22px) and Apple Watch Action Button orange (#ff5e1f)', () => {
  assert.match(css, /\.timeline-hscroll-wrap\{[^}]*height:24px/);
  assert.match(css, /\.timeline-hscroll\{[^}]*height:24px/);
  assert.match(css, /\.timeline-hscroll::-webkit-scrollbar\{height:22px/);
  assert.match(css, /\.timeline-hscroll::-webkit-scrollbar-thumb\{[^}]*background:#ff5e1f/);
});

test('v3.4.2 default model: defaults to Large v3 in Swift catalog and initial UI button', () => {
  assert.match(modelsSwift, /static let defaultID = "large-v3"/);
  assert.match(html, /Model: Large v3 ▾/);
});

test('v3.4.2 menus: File/Edit/Window native menu commands work without toolbar buttons and G shortcut is removed', async () => {
  assert.match(appSwift, /toggleLanguageCommand/);
  assert.match(appSwift, /Language: Switch to 中文/);
  assert.match(appSwift, /splitCommand/);
  assert.match(appSwift, /silenceCommand/);
  assert.match(appSwift, /deleteCommand/);

  const fixture = {
    version: 3, name: 'Menu Test',
    sources: [{ id: 's0', name: 'Host.wav', path: '/tmp/host.wav', duration: 20, peaks: Array(200).fill(0.4) }],
    clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration: 20, track: 0 }]
  };
  const ui = createV342Harness(fixture, {
    nativeHandler: msg => {
      if (msg.action === 'saveProject') return { directory: '/tmp/p', path: '/tmp/p/project.podcaststudio', name: msg.payload.saveAs ? 'Renamed' : 'Menu Test', savedAt: new Date().toISOString() };
      return {};
    }
  });

  // Pressing 'g' no longer opens a gap dialog
  assert.equal(ui.press('g'), false);

  // Edit -> Split, Undo, Redo via native menu commands
  vm.runInContext('time = 8;', ui.context);
  ui.menu('split');
  assert.equal(ui.project().clips.length, 2);
  ui.menu('undo');
  assert.equal(ui.project().clips.length, 1);
  ui.menu('redo');
  assert.equal(ui.project().clips.length, 2);

  // Edit -> Insert Silence via native menu command
  ui.menu('silence');
  assert.equal(ui.el('silenceDialog').open, true);
  ui.el('silenceCancel').onclick();

  // File -> Save & Save As & Export via native menu commands
  ui.menu('save');
  await new Promise(r => setTimeout(r, 10));
  assert.equal(ui.nativeCalls.filter(c => c.action === 'saveProject').at(-1).payload.saveAs, false);

  ui.menu('saveAs');
  await new Promise(r => setTimeout(r, 10));
  assert.equal(ui.nativeCalls.filter(c => c.action === 'saveProject').at(-1).payload.saveAs, true);
  assert.equal(ui.project().name, 'Renamed');

  ui.menu('export');
  assert.equal(ui.el('exportDialog').open, true);
  ui.el('exportCancel').onclick();

  // Window -> Switch Language via native menu command
  ui.menu('toggleLanguage');
  await new Promise(r => setTimeout(r, 10));
  assert.equal(ui.read('displayLanguage'), 'zh');
  assert.equal(ui.nativeCalls.filter(c => c.action === 'setLanguage').at(-1).payload.language, 'zh');

  ui.menu('toggleLanguage');
  await new Promise(r => setTimeout(r, 10));
  assert.equal(ui.read('displayLanguage'), 'en');
  assert.equal(ui.nativeCalls.filter(c => c.action === 'setLanguage').at(-1).payload.language, 'en');
});
