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
const i18nScript = fs.readFileSync(path.join(web, 'i18n.js'), 'utf8');
const appScript = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
const elementIds = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);

function createHarness(options = {}) {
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
            let error = null;
            if (message.action === 'appInfo') result = { language: options.language || 'en' };
            else if (options.nativeHandler) {
              try { result = options.nativeHandler(message); }
              catch (err) { error = err.message || String(err); }
            }
            queueMicrotask(() => windowObj.nativeResult(message.id, error ? {} : structuredClone(result), error));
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
    setTimeout: fn => { fn(); return 1; }, clearTimeout() {}, requestAnimationFrame: fn => fn()
  });
  vm.runInContext(i18nScript, context);
  context.StudioI18n = windowObj.StudioI18n;
  vm.runInContext(appScript, context);
  return {
    el, nativeCalls, context, windowObj,
    load: payload => { context._load = payload; vm.runInContext('loadProject(_load)', context); },
    project: () => JSON.parse(vm.runInContext('JSON.stringify(project)', context)),
    read: expr => JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, context)),
    menu: cmd => windowObj.nativeEvent('command', { command: cmd })
  };
}

test('missing media banner shows and Locate Missing Audio relinks sources and persists', async () => {
  const ui = createHarness({
    nativeHandler: msg => {
      if (msg.action === 'relinkSources') {
        return {
          resolved: {
            s0: { path: '/Users/rc/Drive/HP PREVIEW/Host.wav', relativePath: '../Host.wav', fileSize: 1234, peaks: [0.2, 0.7] }
          },
          relinkedCount: 1,
          remainingMissing: [],
          remainingMissingIds: []
        };
      }
      if (msg.action === 'autoSaveProject') {
        return { directory: '/Users/rc/Drive/HP PREVIEW/EDITOR', path: '/Users/rc/Drive/HP PREVIEW/EDITOR/project.podcaststudio', savedAt: '2026-12-16T12:00:00Z' };
      }
      return {};
    }
  });

  ui.load({
    directory: '/Users/rc/Drive/HP PREVIEW/EDITOR',
    missingFiles: ['/Users/other/Drive/HP PREVIEW/Host.wav'],
    missingSourceIds: ['s0'],
    project: {
      version: 3, name: 'HP PREVIEW EDITOR',
      sources: [{ id: 's0', name: 'Host.wav', path: '/Users/other/Drive/HP PREVIEW/Host.wav', duration: 20 }],
      clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration: 20, track: 0 }]
    }
  });

  assert.equal(ui.el('missingMediaBanner').hidden, false);
  assert.match(ui.el('sources').innerHTML, /Audio file missing/);

  ui.el('relinkAudioBtn').click();
  await new Promise(r => setTimeout(r, 15));

  assert.equal(ui.el('missingMediaBanner').hidden, true);
  assert.equal(ui.project().sources[0].path, '/Users/rc/Drive/HP PREVIEW/Host.wav');
  assert.equal(ui.project().sources[0].relativePath, '../Host.wav');
  assert.ok(ui.nativeCalls.some(c => c.action === 'autoSaveProject'));
});

test('Save As applies remappedProcessedPaths in JS so subsequent autosave never writes stale oldDir paths', async () => {
  const ui = createHarness({
    nativeHandler: msg => {
      if (msg.action === 'saveProject') {
        return {
          directory: '/Users/rc/Drive/EP1',
          path: '/Users/rc/Drive/EP1/project.podcaststudio',
          name: 'EP1',
          savedAt: '2026-12-16T12:01:00Z',
          remappedProcessedPaths: { s0: '/Users/rc/Drive/EP1/cache/processed/s0.wav' }
        };
      }
      if (msg.action === 'autoSaveProject') {
        return { directory: '/Users/rc/Drive/EP1', path: '/Users/rc/Drive/EP1/project.podcaststudio', savedAt: '2026-12-16T12:02:00Z' };
      }
      return {};
    }
  });

  ui.load({
    directory: '/Users/rc/two-of-coins-studio/projects/old',
    project: {
      version: 3, name: 'Old',
      audioProcessing: { enabled: true, perSource: { s0: { processedPath: '/Users/rc/two-of-coins-studio/projects/old/cache/processed/s0.wav' } } },
      sources: [{ id: 's0', name: 'Host.wav', path: '/tmp/host.wav', processedPath: '/Users/rc/two-of-coins-studio/projects/old/cache/processed/s0.wav', duration: 20, peaks: [0.1, 0.5] }],
      clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration: 20, track: 0 }]
    }
  });

  ui.menu('saveAs');
  await new Promise(r => setTimeout(r, 15));

  assert.equal(ui.project().sources[0].processedPath, '/Users/rc/Drive/EP1/cache/processed/s0.wav');
  assert.equal(ui.project().audioProcessing.perSource.s0.processedPath, '/Users/rc/Drive/EP1/cache/processed/s0.wav');

  // Trigger an autosave and verify it sends the new path and omits already-cached peaks
  vm.runInContext('changed(true)', ui.context);
  await new Promise(r => setTimeout(r, 15));
  const autoCall = ui.nativeCalls.filter(c => c.action === 'autoSaveProject').at(-1);
  assert.equal(autoCall.payload.project.sources[0].processedPath, '/Users/rc/Drive/EP1/cache/processed/s0.wav');
  assert.equal(autoCall.payload.project.sources[0].peaks, undefined);
});

test('loadProject resets stale filterLabels/search, reports missingTranscripts, and surfaces autosave errors', async () => {
  let failAutoSave = true;
  const ui = createHarness({
    nativeHandler: msg => {
      if (msg.action === 'autoSaveProject') {
        if (failAutoSave) throw new Error('Read-only Google Drive folder');
        return { directory: '/tmp/p', path: '/tmp/p/project.podcaststudio', savedAt: '2026-12-16T12:03:00Z' };
      }
      return {};
    }
  });

  ui.load({
    directory: '/tmp/p1',
    project: {
      version: 3, name: 'P1', uiState: { filterLabels: ['然后'] },
      sources: [{ id: 's0', name: 'Host.wav', path: '/tmp/host.wav', duration: 10, peaks: [0.3] }],
      clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration: 10, track: 0 }]
    }
  });
  assert.deepEqual(ui.read('[...filterLabels]'), ['然后']);
  ui.el('search').value = 'old query';

  // Load second project without uiState.filterLabels and with missingTranscripts
  ui.load({
    directory: '/tmp/p2',
    missingTranscripts: ['Host.wav'],
    project: {
      version: 3, name: 'P2',
      sources: [{ id: 's0', name: 'Host.wav', path: '/tmp/host.wav', duration: 10, peaks: [0.3] }],
      clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration: 10, track: 0 }]
    }
  });
  assert.deepEqual(ui.read('[...filterLabels]'), []);
  assert.equal(ui.el('search').value, '');
  assert.match(ui.el('toast').textContent, /transcripts/);

  // Auto-save error is surfaced via toast instead of silently swallowed
  vm.runInContext('changed(true)', ui.context);
  await new Promise(r => setTimeout(r, 15));
  assert.match(ui.el('toast').textContent, /Auto-save failed: Read-only Google Drive folder/);
});
