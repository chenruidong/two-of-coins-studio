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
  let clock = 0;
  const ctx = vm.createContext({
    StudioCore: core,
    StudioReview: review,
    StudioCutTiming: timing,
    window: windowObj,
    document: documentObj,
    confirm: () => true,
    CSS: { escape: s => s },
    setTimeout: (fn, ms = 0) => { const id = nextTimer++; timers.set(id, { fn, ms, due: clock + ms }); return id; },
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

  function advanceTimers(deltaMs) {
    const target = clock + deltaMs;
    while (true) {
      let nextId = null, nextEntry = null;
      for (const [id, entry] of timers) {
        if (entry.due <= target && (!nextEntry || entry.due < nextEntry.due)) {
          nextId = id;
          nextEntry = entry;
        }
      }
      if (!nextEntry) break;
      clock = nextEntry.due;
      timers.delete(nextId);
      nextEntry.fn();
    }
    clock = target;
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
    advanceTimers,
    load: data => { ctx._fixture = structuredClone(data); vm.runInContext('loadProject(_fixture)', ctx); },
    read: expr => JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, ctx)),
    eval: expr => vm.runInContext(expr, ctx),
    flushShortTimers: () => advanceTimers(300)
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

test('iPad touch hold-then-drag activates marquee selection instead of panning timeline', async () => {
  const ui = createIPadHarness(null, { platform: 'iPadOS' });
  await ui.flushMicrotasks();

  const payload = makeSampleCloudPayload(false);
  payload.project.sources[0].duration = 120;
  payload.project.clips = [
    { id: 'c0', sourceId: 's0', sourceStart: 0, duration: 8, start: 0, track: 0 },
    { id: 'c1', sourceId: 's0', sourceStart: 8, duration: 10, start: 10, track: 0 },
    { id: 'c2', sourceId: 's0', sourceStart: 18, duration: 12, start: 22, track: 0 },
    { id: 'c3', sourceId: 's0', sourceStart: 30, duration: 12, start: 8, track: 1 }
  ];
  ui.load(payload);
  // Zoom in so timeline is wider than clientWidth (1024px) while t=0..25 stays inside viewport
  ui.eval('scale = 35; renderTimeline();');
  const scale = ui.read('scale');
  const xFor = t => 100 - ui.el('timelineScroll').scrollLeft + t * scale;
  const lane0Target = { closest: s => s === '.lane' ? ui.lanes[0] : (s === '#timeline' ? ui.el('timeline') : null) };
  const clipTarget = (clipId, laneIdx = 0) => ({
    closest: s => {
      if (s === '[data-clip]') return { dataset: { clip: clipId } };
      if (s === '.lane') return ui.lanes[laneIdx];
      if (s === '#timeline') return ui.el('timeline');
      return null;
    }
  });

  // 1) Immediate swipe (< 240ms) pans the timeline and does NOT activate selection
  ui.el('timelineScroll').scrollLeft = 100;
  ui.el('timeline').onpointerdown({ button: 0, pointerId: 1, pointerType: 'touch', clientX: 300, clientY: 140, target: lane0Target, preventDefault() {} });
  ui.el('timeline').onpointermove({ pointerId: 1, pointerType: 'touch', clientX: 220, clientY: 140 });
  assert.equal(ui.el('timelineScroll').scrollLeft, 180, 'Immediate drag should pan timeline');
  assert.equal(ui.el('touchHoldIndicator').hidden, true);
  assert.equal(ui.el('marqueeBox').hidden, true);
  ui.advanceTimers(800);
  assert.equal(ui.el('touchHoldIndicator').hidden, true, 'Hold timer must stay cancelled after pan starts');
  assert.equal(ui.el('segmentContextMenu').hidden, true);
  ui.el('timeline').onpointerup({ pointerId: 1 });
  assert.deepEqual(ui.read('selectedClipIds()'), []);

  // 2) Brief rest (>= 240ms) with minor fingertip jitter (< 10px) arms selection, then dragging selects clips without panning
  ui.el('timelineScroll').scrollLeft = 0;
  const startX = xFor(4);
  ui.el('timeline').onpointerdown({ button: 0, pointerId: 2, pointerType: 'touch', clientX: startX, clientY: 140, target: clipTarget('c0', 0), preventDefault() {} });
  // Natural 4px fingertip tremble during hold must not cancel hold-to-select
  ui.el('timeline').onpointermove({ pointerId: 2, pointerType: 'touch', clientX: startX + 4, clientY: 142 });
  assert.equal(ui.el('timelineScroll').scrollLeft, 0);
  ui.advanceTimers(240);

  assert.equal(ui.read('drag.kind'), 'select');
  assert.equal(ui.read('drag.holdArmed'), true);
  assert.equal(ui.el('touchHoldIndicator').hidden, false, 'Hold indicator should appear once selection arms');
  assert.equal(ui.el('touchHoldPill').textContent, '⬚ Select');
  assert.equal(ui.el('ipadTouchModeBtn').classList.contains('hold-armed'), true);
  assert.deepEqual(ui.read('selectedClipIds()'), ['c0'], 'Resting on a clip pre-selects it when armed');
  assert.ok(ui.nativeCalls.some(c => c.action === 'haptic' && c.payload?.style === 'medium'));

  // Now drag across c1 (and onto track 1's c3) -> marquee box selects all hit clips, timeline does NOT pan
  ui.el('timeline').onpointermove({ pointerId: 2, pointerType: 'touch', clientX: xFor(15), clientY: 280 });
  assert.equal(ui.el('timelineScroll').scrollLeft, 0, 'Hold-drag must NOT pan the timeline');
  assert.equal(ui.el('touchHoldIndicator').hidden, true, 'Hold ring hides once marquee drag starts');
  assert.equal(ui.el('marqueeBox').hidden, false, 'Marquee box should be visible while dragging');
  assert.deepEqual(ui.read('selectedClipIds()').sort(), ['c0', 'c1', 'c3']);

  // Advancing past context-menu threshold while dragging must NOT open context menu
  ui.advanceTimers(700);
  assert.equal(ui.el('segmentContextMenu').hidden, true);
  ui.el('timeline').onpointerup({ pointerId: 2 });
  assert.equal(ui.el('marqueeBox').hidden, true);
  assert.equal(ui.el('ipadTouchModeBtn').classList.contains('hold-armed'), false);
  assert.deepEqual(ui.read('selectedClipIds()').sort(), ['c0', 'c1', 'c3']);

  // 3) Holding still (>= 780ms) on an already multi-selected clip preserves multi-selection and opens multi-segment context menu
  ui.el('timeline').onpointerdown({ button: 0, pointerId: 3, pointerType: 'touch', clientX: xFor(4), clientY: 140, target: clipTarget('c0', 0), preventDefault() {} });
  ui.advanceTimers(240);
  assert.deepEqual(ui.read('selectedClipIds()').sort(), ['c0', 'c1', 'c3'], 'Multi-selection preserved while holding');
  ui.advanceTimers(560);
  assert.equal(ui.el('segmentContextMenu').hidden, false, 'Stationary long hold opens segment context menu');
  assert.match(ui.el('segmentContextMenu').innerHTML, /3 segments/);
  ui.el('timeline').onpointerup({ pointerId: 3 });

  // 4) Hold on empty track space (>= 240ms) then drag across clips selects them without panning
  ui.eval('clearSelection(); renderTimeline({layout:false});');
  ui.el('segmentContextMenu').hidden = true;
  ui.el('timeline').onpointerdown({ button: 0, pointerId: 4, pointerType: 'touch', clientX: xFor(9), clientY: 140, target: lane0Target, preventDefault() {} });
  ui.advanceTimers(240);
  assert.equal(ui.read('drag.kind'), 'select');
  assert.equal(ui.el('touchHoldIndicator').hidden, false);
  ui.el('timeline').onpointermove({ pointerId: 4, pointerType: 'touch', clientX: xFor(25), clientY: 140 });
  assert.equal(ui.el('timelineScroll').scrollLeft, 0);
  assert.deepEqual(ui.read('selectedClipIds()').sort(), ['c1', 'c2']);
  ui.el('timeline').onpointerup({ pointerId: 4 });
  assert.deepEqual(ui.read('selectedClipIds()').sort(), ['c1', 'c2']);

  // 5) Short tap (< 240ms) on a single clip still selects it cleanly
  ui.el('timeline').onpointerdown({ button: 0, pointerId: 5, pointerType: 'touch', clientX: xFor(4), clientY: 140, target: clipTarget('c0', 0), preventDefault() {} });
  ui.advanceTimers(80);
  ui.el('timeline').onpointerup({ pointerId: 5 });
  ui.advanceTimers(260);
  assert.deepEqual(ui.read('selectedClipIds()'), ['c0']);

  // 6) Verify iPad CSS prevents WKWebView native scroll hijacking on timeline
  const css = fs.readFileSync(path.join(web, 'styles.css'), 'utf8');
  assert.match(css, /\.platform-ipad \.timeline,\.platform-ipad \.timeline-scroll\{touch-action:none\}/);
});

test('iPad Save Project As dialog saves named project to iCloud root or picked folder and updates cloud status', async () => {
  const ui = createIPadHarness(null, {
    platform: 'iPadOS',
    nativeHandler(msg) {
      if (msg.action === 'cloudStatus') {
        return {
          cloudRoot: { available: true, mode: 'custom_bookmark', displayPath: 'Two of Coins Shared' },
          isCloud: true,
          inActiveCloudRoot: false,
          directory: '/mobile/iCloud~com~twoofcoins~studio/Documents/projects/new_project_2',
          projectFolderName: 'new_project_2',
          projectLocationDisplay: 'iCloud Drive / Two Of Coins Studio / projects / new_project_2',
          conflicts: []
        };
      }
      if (msg.action === 'saveProject') {
        assert.equal(msg.payload.saveAs, true);
        return {
          directory: `/icloud/Two of Coins Shared/projects/${msg.payload.projectName}`,
          path: `/icloud/Two of Coins Shared/projects/${msg.payload.projectName}/project.podcaststudio`,
          name: msg.payload.projectName,
          savedAt: '2026-12-31T03:30:00Z',
          isCloud: true,
          inActiveCloudRoot: true,
          projectFolderName: msg.payload.projectName,
          projectLocationDisplay: `Two of Coins Shared / projects / ${msg.payload.projectName}`,
          projectKey: 'sync-saved-as-1',
          cloudSync: { syncId: 'sync-saved-as-1', revision: 1, lastEditedByDevice: 'iPad Pro', lastEditedByPlatform: 'iPadOS' }
        };
      }
      return {};
    }
  });
  await ui.flushMicrotasks();
  ui.load(makeSampleCloudPayload(false));

  // Toolbar Save As button opens the touch-friendly Save Project As dialog
  await ui.el('ipadSaveAsBtn').click();
  await ui.flushMicrotasks();
  assert.equal(ui.el('ipadSaveAsDialog').open, true);
  assert.match(ui.el('ipadSaveAsCloudRootPath').textContent, /Two of Coins Shared/);
  assert.match(ui.el('ipadSaveAsCurrentLoc').textContent, /new_project_2/);

  // User picks a custom name and selects "Choose iCloud / Files folder…"
  ui.el('ipadSaveAsName').value = 'Ep 99 iPad Edit';
  ui.el('ipadSaveAsDestCloudRoot').checked = false;
  ui.el('ipadSaveAsDestPickFolder').checked = true;
  ui.el('ipadSaveAsDestPickFolder').onchange();
  assert.equal(ui.el('ipadSaveAsConfirm').textContent, 'Choose Folder & Save…');

  await ui.el('ipadSaveAsConfirm').click();
  await ui.flushMicrotasks();

  const saveCall = ui.nativeCalls.find(c => c.action === 'saveProject');
  assert.ok(saveCall, 'Expected saveProject native call');
  assert.equal(saveCall.payload.saveAs, true);
  assert.equal(saveCall.payload.projectName, 'Ep 99 iPad Edit');
  assert.equal(saveCall.payload.destination, 'pickFolder');
  assert.equal(ui.el('ipadSaveAsDialog').open, false);
  assert.equal(ui.read('project.name'), 'Ep 99 iPad Edit');
  assert.equal(ui.el('ipadProjectTitle').textContent, 'Ep 99 iPad Edit');
  assert.equal(ui.read('isCloudProject'), true);
  assert.equal(ui.read('inActiveCloudRoot'), true);
});

test('iCloud Sync dialog surfaces active-root mismatch after linking custom folder and enables re-sync', async () => {
  const ui = createIPadHarness(null, {
    platform: 'iPadOS',
    nativeHandler(msg) {
      if (msg.action === 'cloudStatus') {
        return {
          cloudRoot: { available: true, mode: 'custom_bookmark', displayPath: 'Two of Coins Shared' },
          isCloud: true,
          inActiveCloudRoot: false,
          directory: '/mobile/iCloud~com~twoofcoins~studio/Documents/projects/new_project_2',
          projectFolderName: 'new_project_2',
          projectLocationDisplay: 'iCloud Drive / Two Of Coins Studio / projects / new_project_2',
          conflicts: []
        };
      }
      if (msg.action === 'syncProjectToCloud') {
        return {
          directory: '/icloud/Two of Coins Shared/projects/ep_42',
          path: '/icloud/Two of Coins Shared/projects/ep_42/project.podcaststudio',
          isCloud: true,
          inActiveCloudRoot: true,
          projectFolderName: 'ep_42',
          projectLocationDisplay: 'Two of Coins Shared / projects / ep_42',
          projectKey: 'sync-ep-42',
          cloudSync: { syncId: 'sync-ep-42', revision: 5, lastEditedByDevice: 'iPad Pro' },
          cloudRoot: { available: true, mode: 'custom_bookmark', displayPath: 'Two of Coins Shared' }
        };
      }
      return {};
    }
  });
  await ui.flushMicrotasks();
  ui.load(makeSampleCloudPayload(false));

  // Open iCloud Sync dialog: project is in old container, NOT in newly linked "Two of Coins Shared"
  await ui.el('ipadSyncPill').click();
  await ui.flushMicrotasks();

  assert.equal(ui.el('cloudSyncDialog').open, true);
  assert.equal(ui.el('cloudSyncBadge').textContent, 'Different iCloud folder');
  assert.equal(ui.el('cloudSyncBadge').classList.contains('warning'), true);
  assert.match(ui.el('cloudSyncInfo').innerHTML, /new_project_2/);
  assert.match(ui.el('cloudSyncInfo').innerHTML, /Two of Coins Shared/);
  assert.equal(ui.el('cloudEnableSyncBtn').hidden, false, 'Sync button must be visible when open project is outside linked iCloud folder');
  assert.equal(ui.el('cloudEnableSyncBtn').textContent, 'Sync to active iCloud folder');
  assert.equal(ui.el('cloudSaveAsBtn').hidden, false, 'Save Project As button should appear in iPad iCloud Sync dialog');

  // Tapping Sync to active iCloud folder invokes syncProjectToCloud and updates state to synced
  await ui.el('cloudEnableSyncBtn').click();
  await ui.flushMicrotasks();

  assert.ok(ui.nativeCalls.some(c => c.action === 'syncProjectToCloud'));
  assert.equal(ui.read('inActiveCloudRoot'), true);
  assert.equal(ui.el('cloudSyncBadge').textContent, 'Synced via iCloud');
  assert.equal(ui.el('cloudEnableSyncBtn').hidden, true);
});

test('iPad default stereo recording creates 2 synced L/R tracks and pairs with iPhone companion for 4 synced room tracks', async () => {
  const mkPeaks = (len, amp) => Array.from({ length: len }, () => amp);
  const ui = createIPadHarness(null, {
    platform: 'iPadOS',
    capabilities: { transcription: false, speechDetection: true, recording: true, stereoRecording: true, roomMicPairing: true, cloudSync: true, localAudioVault: true, exportSourceCopies: false },
    nativeHandler(msg) {
      if (msg.action === 'startRoomMicPairing') {
        return { searching: true, connected: false, connectedCount: 0, companions: [] };
      }
      if (msg.action === 'startRecording') {
        assert.equal(msg.payload.captureMode, 'stereo', 'iPad recording must default to stereo capture');
        return {
          state: 'recording',
          elapsed: 0.2,
          level: 0.5,
          levelLeft: 0.5,
          levelRight: 0.3,
          channels: 2,
          stereoActive: true,
          inputName: 'iPad Microphone · Front (Stereo)',
          companionLinked: true
        };
      }
      if (msg.action === 'stopRecording') {
        return {
          takeId: 'take-4ch-1',
          awaitingCompanion: true,
          channels: 2,
          stereoActive: true,
          projectKey: 'sync-room-4ch',
          sources: [
            { id: 'ipad_l', name: 'iPad (Left)', path: '/ipad/LocalMedia/sync-room-4ch/take.wav', channelIndex: 0, channels: 1, sourceChannels: 2, duration: 12, peaks: [...mkPeaks(600, 0.7), ...mkPeaks(600, 0.05)] },
            { id: 'ipad_r', name: 'iPad (Right)', path: '/ipad/LocalMedia/sync-room-4ch/take.wav', channelIndex: 1, channels: 1, sourceChannels: 2, duration: 12, peaks: [...mkPeaks(600, 0.12), ...mkPeaks(600, 0.05)] }
          ]
        };
      }
      if (msg.action === 'ensureProjectDir') {
        return { directory: '/icloud/projects/room_ep', path: '/icloud/projects/room_ep/project.podcaststudio', isCloud: true, inActiveCloudRoot: true };
      }
      return {};
    }
  });
  await ui.flushMicrotasks();

  // Room Mic button visible on iPad; pairing event updates toolbar pill to 4ch connected state
  assert.equal(ui.el('ipadRoomMicBtn').hidden, false);
  ui.window.nativeEvent('roomMicStatus', {
    searching: true,
    connected: true,
    connectedCount: 1,
    companions: [{ name: 'iPhone 17', connected: true, recordingState: 'ready', channels: 2, stereoActive: true, levelLeft: 0.2, levelRight: 0.2 }]
  });
  assert.equal(ui.el('ipadRoomMicBtn').classList.contains('paired'), true);
  assert.match(ui.el('ipadRoomMicLabel').textContent, /iPhone 17 \(4ch\)/);

  // Start recording -> dual L/R stereo meters render in recording bar
  await ui.el('ipadRecordBtn').click();
  await ui.flushMicrotasks();
  assert.equal(ui.el('recordingBar').hidden, false);
  assert.equal(ui.el('recordingStereoMeters').hidden, false);
  assert.equal(ui.el('recordingMeterLeftFill').style.width, '50%');
  assert.equal(ui.el('recordingMeterRightFill').style.width, '30%');
  assert.equal(ui.el('recordingModeBadge').textContent, 'Stereo 2ch');

  // Stop recording -> creates 2 sync-locked iPad L/R speaker tracks immediately
  await ui.el('recordingStopBtn').click();
  await ui.flushMicrotasks();
  assert.equal(ui.read('project.mode'), 'multispeaker');
  assert.equal(ui.read('project.sync.locked'), true);
  assert.equal(ui.read('project.tracks.filter(t => t.role === "speaker").length'), 2);
  assert.deepEqual(ui.read('project.tracks.filter(t => t.role === "speaker").map(t => t.name)'), ['iPad (Left)', 'iPad (Right)']);

  // Paired iPhone companion WAV arrives & aligns -> adds Tracks 3 & 4 synced with driftPpm!
  ui.window.nativeEvent('companionRecordingReady', {
    takeId: 'take-4ch-1',
    peerName: 'iPhone 17',
    anchorSourceIds: ['ipad_l', 'ipad_r'],
    anchorSyncOffset: 0,
    companionSyncOffset: 0.4,
    rawOffset: 0.4,
    confidence: 8.5,
    driftPpm: -22.4,
    driftCorrected: true,
    sources: [
      { id: 'iphone_l', name: 'iPhone 17 (Left)', path: '/ipad/LocalMedia/sync-room-4ch/iphone_synced.wav', channelIndex: 0, channels: 1, sourceChannels: 2, duration: 11.6, peaks: [...mkPeaks(580, 0.04), ...mkPeaks(580, 0.72)] },
      { id: 'iphone_r', name: 'iPhone 17 (Right)', path: '/ipad/LocalMedia/sync-room-4ch/iphone_synced.wav', channelIndex: 1, channels: 1, sourceChannels: 2, duration: 11.6, peaks: [...mkPeaks(580, 0.04), ...mkPeaks(580, 0.14)] }
    ]
  });
  await ui.flushMicrotasks();

  const speakerTracks = ui.read('project.tracks.filter(t => t.role === "speaker")');
  assert.equal(speakerTracks.length, 4, 'Must have 4 synced room speaker tracks (iPad L/R + iPhone L/R)');
  assert.equal(ui.read('project.sync.method'), 'room');
  assert.equal(speakerTracks[2].syncOffset, 0.4);
  assert.equal(speakerTracks[3].syncOffset, 0.4);
  assert.equal(speakerTracks[2].driftPpm, -22.4);

  // Verify 4-track mic bleed suppression works cleanly across all 4 room tracks
  const bleedRes = core.suppressMicBleed(ui.read('project'), { minMarginDb: 10, guardSec: 0.15 });
  assert.ok(bleedRes.count > 0, 'Mic bleed suppression must suppress secondary far-mic bleed across the 4 room tracks');
});
