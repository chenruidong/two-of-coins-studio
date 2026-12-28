const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const core = require('../Resources/web/core.js');
const review = require('../Resources/web/review.js');
const timing = require('../Resources/web/cut-timing.js');
const i18nScript = fs.readFileSync(path.join(__dirname, '../Resources/web/i18n.js'), 'utf8');
const web = path.join(__dirname, '../Resources/web');
const appScript = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
const elementIds = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);

function createIPadHarness(fixture, options = {}) {
  const callbacks = new Map();
  const canvas = () => ({ style: {}, getContext: () => ({ scale() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, clearRect() {} }) });
  function makeNode() {
    const classes = new Set();
    const listeners = new Map();
    return {
      value: '', checked: false, textContent: '', hidden: false, disabled: false, open: false,
      set innerHTML(v) { this.html = v; this.children = []; },
      get innerHTML() { return this.html || ''; },
      style: {}, dataset: {}, clientWidth: 1024, scrollLeft: 0, scrollTop: 0, children: [],
      attributes: {},
      classList: {
        add: c => classes.add(c),
        remove: c => classes.delete(c),
        contains: c => classes.has(c),
        toggle(c, on) { if (on === undefined ? !classes.has(c) : on) classes.add(c); else classes.delete(c); }
      },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      removeAttribute(k) { delete this.attributes[k]; },
      addEventListener(type, fn) { listeners.set(type, fn); },
      dispatch(type, evt) { listeners.get(type)?.(evt); },
      setPointerCapture() {},
      click() { if (!this.disabled) return this.onclick?.({ target: this, preventDefault() {} }); },
      appendChild(child) { this.children.push(child); },
      querySelector: sel => sel === 'canvas' ? canvas() : null,
      querySelectorAll: () => [],
      getContext: () => canvas().getContext(),
      showModal() { this.open = true; },
      close() { this.open = false; },
      getBoundingClientRect() { return { left: 100, right: 1124, top: 52, bottom: 520 }; }
    };
  }
  const elements = new Map(elementIds.map(id => [id, makeNode()]));
  const el = id => { assert.ok(elements.has(id), `Missing element ${id}`); return elements.get(id); };
  el('rate').value = '1';
  el('silenceDuration').value = '1';
  el('timeline').getBoundingClientRect = () => ({ left: 100 - el('timelineScroll').scrollLeft, top: 52, right: 1124, bottom: 520 });
  const workspaceNode = makeNode();
  const libraryAside = makeNode();
  const tracksContainer = makeNode();
  const lanes = [0, 1].map(t => Object.assign(makeNode(), {
    dataset: { track: String(t) },
    getBoundingClientRect: () => ({ top: 84 + t * 160, bottom: 224 + t * 160 })
  }));
  const nativeCalls = [];
  const platform = options.platform || 'iPadOS';
  const capabilities = options.capabilities || (platform === 'iPadOS'
    ? { transcription: false, cloudSync: true, localAudioVault: true, exportSourceCopies: false }
    : { transcription: true, cloudSync: true, localAudioVault: false, exportSourceCopies: true });

  const windowObj = {
    innerWidth: 1194,
    innerHeight: 834,
    addEventListener() {},
    getSelection: () => ({ isCollapsed: true, toString: () => '' }),
    webkit: {
      messageHandlers: {
        studio: {
          postMessage(msg) {
            nativeCalls.push(JSON.parse(JSON.stringify(msg)));
            let result = {};
            if (msg.action === 'appInfo') {
              result = {
                name: 'Two Of Coins Studio',
                version: '3.9.0',
                platform,
                deviceName: platform === 'iPadOS' ? 'iPad Pro' : 'Mac mini',
                language: options.language || 'en',
                capabilities,
                cloudRoot: { available: true, mode: 'ubiquity_container', displayPath: 'iCloud Drive / Two Of Coins Studio' }
              };
            } else if (msg.action === 'modelStatus') {
              result = platform === 'iPadOS'
                ? { supported: false, installed: false, downloading: false, model: '', models: [] }
                : { supported: true, installed: true, downloading: false, model: 'large-v3', models: [{ id: 'large-v3', label: 'Large v3', detail: 'Full', bytes: 3e9, installed: true }] };
            } else if (msg.action === 'listRecentProjects') {
              result = {
                projects: [{
                  name: 'Ep 42',
                  directory: '/icloud/projects/ep_42',
                  path: '/icloud/projects/ep_42/project.podcaststudio',
                  updatedAt: '2026-12-28T14:00:00Z',
                  mode: 'multispeaker',
                  isCloud: true,
                  localMediaCached: 1,
                  localMediaTotal: 2
                }]
              };
            } else if (options.nativeHandler) {
              result = options.nativeHandler(msg) ?? {};
            }
            queueMicrotask(() => windowObj.nativeResult(msg.id, structuredClone(result), null));
          }
        }
      }
    }
  };
  const docElement = makeNode();
  docElement.lang = 'en';
  const bodyNode = makeNode();
  const documentObj = {
    activeElement: { matches: () => false },
    documentElement: docElement,
    body: bodyNode,
    getElementById: el,
    addEventListener(name, cb) { callbacks.set(name, cb); },
    createElement: makeNode,
    querySelectorAll: sel => sel === '.lane' ? lanes : [],
    querySelector: sel => {
      if (sel === '.workspace') return workspaceNode;
      if (sel === '.library') return libraryAside;
      if (sel === '.tracks-container') return tracksContainer;
      if (sel === '[name="format"]:checked') return { value: 'wav' };
      if (sel === 'dialog[open]') return [...elements.values()].find(n => n.open) || null;
      return null;
    }
  };
  const timers = new Map();
  let nextTimer = 1;
  const ctx = vm.createContext({
    StudioCore: core,
    StudioReview: review,
    StudioCutTiming: timing,
    window: windowObj,
    document: documentObj,
    confirm: () => true,
    CSS: { escape: s => s },
    setTimeout: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; },
    clearTimeout: id => timers.delete(id),
    requestAnimationFrame: fn => fn()
  });
  vm.runInContext(i18nScript, ctx, { filename: 'i18n.js' });
  ctx.StudioI18n = windowObj.StudioI18n;
  vm.runInContext(appScript, ctx, { filename: 'app.js' });

  async function flushMicrotasks() {
    await new Promise(r => setTimeout(r, 0));
    await new Promise(r => setTimeout(r, 0));
  }

  return {
    el,
    docElement,
    bodyNode,
    libraryAside,
    tracksContainer,
    lanes,
    nativeCalls,
    window: windowObj,
    flushMicrotasks,
    load: data => { ctx._fixture = structuredClone(data); vm.runInContext('loadProject(_fixture)', ctx); },
    read: expr => JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, ctx)),
    eval: expr => vm.runInContext(expr, ctx),
    flushShortTimers: () => {
      for (const [id, entry] of [...timers]) {
        if (entry.ms <= 300) { timers.delete(id); entry.fn(); }
      }
    }
  };
}

function makeSampleCloudPayload(missing = false) {
  return {
    directory: '/icloud/projects/ep_42',
    path: '/icloud/projects/ep_42/project.podcaststudio',
    isCloud: true,
    projectKey: 'sync-ep-42',
    cloudSync: { syncId: 'sync-ep-42', revision: 4, lastEditedByDevice: 'Mac mini', lastEditedByPlatform: 'macOS' },
    missingFiles: missing ? ['/Users/rc/Podcasts/Alice.wav'] : [],
    missingSourceIds: missing ? ['s0'] : [],
    localMedia: {
      projectKey: 'sync-ep-42',
      cachedCount: missing ? 0 : 1,
      totalCount: 1,
      totalLocalBytes: missing ? 0 : 12_000_000,
      sources: [{ id: 's0', name: 'Alice.wav', fileName: 'Alice.wav', expectedBytes: 12_000_000, localBytes: missing ? 0 : 12_000_000, cached: !missing }]
    },
    project: {
      version: 3,
      name: 'Ep 42',
      mode: 'single',
      sources: [{ id: 's0', name: 'Alice.wav', path: missing ? '/Users/rc/Podcasts/Alice.wav' : '/ipad/LocalMedia/sync-ep-42/Alice.wav', canonicalPath: '/Users/rc/Podcasts/Alice.wav', duration: 20, peaks: Array(200).fill(0.4) }],
      clips: [
        { id: 'c0', sourceId: 's0', sourceStart: 0, duration: 8, start: 0, track: 0 },
        { id: 'c1', sourceId: 's0', sourceStart: 8, duration: 12, start: 8, track: 0 }
      ]
    }
  };
}

test('iPad mode shows iPad toolbar, hides Whisper transcription controls, defaults library collapsed, and toggles segment mute on/off', async () => {
  const ui = createIPadHarness(null, { platform: 'iPadOS' });
  await ui.flushMicrotasks();

  assert.equal(ui.docElement.classList.contains('platform-ipad'), true);
  assert.equal(ui.el('ipadToolbar').hidden, false);
  assert.equal(ui.el('localAudioFootText').textContent, 'Audio stays on this iPad');

  ui.load(makeSampleCloudPayload(false));
  assert.equal(ui.libraryAside.hidden, true, 'Library should collapse by default on iPad');
  assert.equal(ui.el('sources').innerHTML.includes('data-transcribe'), false, 'Per-source transcribe button must be hidden on iPad');
  assert.match(ui.el('transcript').innerHTML, /Transcribe on your Mac/);
  assert.equal(ui.el('ipadLocalAudioBanner').hidden, true);
  assert.match(ui.el('ipadSyncPillText').textContent, /iCloud · r4/);

  // Smart mute at playhead (time=0 hits c0) toggles mute ON even without prior selection
  ui.el('ipadMuteBtn').click();
  assert.equal(ui.read('project.clips[0].muted'), true);
  assert.match(ui.el('ipadMuteBtn').innerHTML, /Unmute/);
  assert.equal(ui.el('singleClipTouchActions').hidden, false);

  // Tapping single-clip Unmute button restores c0 immediately
  ui.el('singleMuteBtn').click();
  assert.equal(ui.read('Boolean(project.clips[0].muted)'), false);
  assert.match(ui.el('ipadMuteBtn').innerHTML, /Mute/);

  // Touch mode switches between Pan and Select
  assert.equal(ui.read('ipadTouchMode'), 'pan');
  ui.el('ipadTouchModeBtn').click();
  assert.equal(ui.read('ipadTouchMode'), 'select');
  assert.match(ui.el('ipadTouchModeLabel').textContent, /Select/);
});

test('iPad missing local audio banner triggers copySourcesToLocalVault and clears once copied', async () => {
  const ui = createIPadHarness(null, {
    platform: 'iPadOS',
    nativeHandler(msg) {
      if (msg.action === 'copySourcesToLocalVault') {
        return {
          resolved: { s0: { path: '/ipad/LocalMedia/sync-ep-42/Alice.wav', canonicalPath: '/Users/rc/Podcasts/Alice.wav', localCopyCached: true } },
          relinkedCount: 1,
          copiedCount: 1,
          copiedBytes: 12_000_000,
          remainingMissing: [],
          remainingMissingIds: [],
          localMedia: { projectKey: 'sync-ep-42', cachedCount: 1, totalCount: 1, totalLocalBytes: 12_000_000, sources: [{ id: 's0', name: 'Alice.wav', fileName: 'Alice.wav', expectedBytes: 12_000_000, localBytes: 12_000_000, cached: true }] }
        };
      }
      return {};
    }
  });
  await ui.flushMicrotasks();
  ui.load(makeSampleCloudPayload(true));

  assert.equal(ui.el('ipadLocalAudioBanner').hidden, false);
  assert.match(ui.el('ipadLocalAudioText').textContent, /0\/1 ready/);

  await ui.el('ipadCopyAudioBtn').click();
  await ui.flushMicrotasks();

  assert.ok(ui.nativeCalls.some(c => c.action === 'copySourcesToLocalVault'));
  assert.equal(ui.el('ipadLocalAudioBanner').hidden, true);
  assert.equal(ui.read('project.sources[0].path'), '/ipad/LocalMedia/sync-ep-42/Alice.wav');
  assert.equal(ui.read('project.sources[0].canonicalPath'), '/Users/rc/Podcasts/Alice.wav');
});

test('iCloud remote update auto-reloads when idle and shows banner when playing or conflicted', async () => {
  let reloaded = false;
  const updatedPayload = makeSampleCloudPayload(false);
  updatedPayload.cloudSync.revision = 5;
  updatedPayload.project.clips[1].muted = true;

  const ui = createIPadHarness(null, {
    platform: 'macOS',
    nativeHandler(msg) {
      if (msg.action === 'reloadProjectFromDisk') {
        reloaded = true;
        return updatedPayload;
      }
      return {};
    }
  });
  await ui.flushMicrotasks();
  assert.equal(ui.el('ipadToolbar').hidden, true, 'Mac must keep iPad toolbar hidden');
  ui.load(makeSampleCloudPayload(false));

  // Idle + clean -> auto-reloads silently and applies remote mute edit
  ui.window.nativeEvent('cloudSyncUpdate', { revision: 5, device: 'iPad Pro', platform: 'iPadOS' });
  await ui.flushMicrotasks();
  assert.equal(reloaded, true);
  assert.equal(ui.read('project.clips[1].muted'), true);

  // Dirty -> shows non-intrusive Load Latest banner instead of wiping unsaved edits
  ui.eval('dirty = true');
  ui.window.nativeEvent('cloudSyncUpdate', { revision: 6, device: 'iPad Pro', platform: 'iPadOS' });
  assert.equal(ui.el('cloudSyncBanner').hidden, false);
  assert.match(ui.el('cloudSyncBannerText').textContent, /iPad Pro/);

  // Conflict event shows conflict banner with Resolve button
  ui.window.nativeEvent('cloudSyncConflict', { conflicts: [{ id: 'v1', device: 'iPad Pro', revision: 6, url: '/tmp/conflict' }] });
  assert.equal(ui.el('cloudSyncBanner').hidden, false);
  assert.equal(ui.el('cloudSyncResolveBtn').hidden, false);
});
