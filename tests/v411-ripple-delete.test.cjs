const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const web = path.join(root, 'Resources/web');
const core = require(path.join(web, 'core.js'));
const review = require(path.join(web, 'review.js'));
const cutTiming = require(path.join(web, 'cut-timing.js'));
const i18n = require(path.join(web, 'i18n.js'));
const zh = JSON.parse(fs.readFileSync(path.join(web, 'zh.json'), 'utf8'));
const html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
const elementIds = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);

function makeSimpleHtmlButton(attrs = {}) {
  const dataset = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      dataset[camel] = v;
    }
  }
  const btn = {
    tagName: 'BUTTON',
    disabled: Boolean(attrs.disabled),
    dataset,
    attributes: { ...attrs },
    getAttribute(k) { return this.attributes[k] ?? null; },
    closest(sel) {
      if (sel === '[data-segment-action]' && dataset.segmentAction) return btn;
      if (sel === '[data-track-action]' && dataset.trackAction) return btn;
      return null;
    }
  };
  return btn;
}

function createHarness(initialProject) {
  function makeNode(tag = 'div') {
    const classes = new Set();
    let htmlText = '';
    const node = {
      tagName: tag.toUpperCase(),
      value: '',
      checked: false,
      textContent: '',
      hidden: false,
      disabled: false,
      open: false,
      style: { setProperty(k, v) { this[k] = String(v); }, getPropertyValue(k) { return this[k] || ''; } },
      dataset: {},
      clientWidth: 1000,
      clientHeight: 480,
      offsetWidth: 240,
      offsetHeight: 200,
      offsetTop: 0,
      scrollLeft: 0,
      scrollTop: 0,
      children: [],
      attributes: {},
      classList: {
        add: (...cs) => cs.forEach(c => classes.add(c)),
        remove: (...cs) => cs.forEach(c => classes.delete(c)),
        contains: c => classes.has(c),
        toggle(c, on) { if (on === undefined ? !classes.has(c) : on) classes.add(c); else classes.delete(c); }
      },
      set innerHTML(v) { htmlText = String(v); this.children = []; },
      get innerHTML() { return htmlText; },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      removeAttribute(k) { delete this.attributes[k]; },
      addEventListener() {},
      removeEventListener() {},
      setPointerCapture() {},
      click() { if (!this.disabled) return this.onclick?.({ target: this, preventDefault() {} }); },
      showModal() { this.open = true; },
      close() { this.open = false; },
      appendChild(child) { child.parentElement = node; this.children.push(child); return child; },
      insertBefore(child) { child.parentElement = node; this.children.push(child); return child; },
      remove() {},
      matches: () => false,
      closest(sel) {
        let cur = node;
        while (cur) {
          if (sel === '[data-clip]' && cur.dataset?.clip) return cur;
          if (sel === '[data-lane-key]' && cur.dataset?.laneKey) return cur;
          if (sel === '[data-segment-action]' && cur.dataset?.segmentAction) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      getContext: () => ({
        scale() {}, setTransform() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {},
        stroke() {}, fillRect() {}, save() {}, restore() {}, translate() {},
        createLinearGradient: () => ({ addColorStop() {} })
      }),
      getBoundingClientRect: () => ({ left: 100, right: 1100, top: 50, bottom: 530, width: 1000, height: 480 })
    };
    return node;
  }

  const elements = new Map(elementIds.map(id => [id, makeNode()]));
  const el = id => { assert.ok(elements.has(id), `Missing element ${id}`); return elements.get(id); };
  el('rate').value = '1';
  el('silenceDuration').value = '1';
  el('cursorSnap').checked = true;
  el('segmentMagnet').checked = true;
  el('rippleDelete').checked = true;
  el('segmentContextMenu').hidden = true;

  const callbacks = new Map();
  const windowObj = {
    innerWidth: 1280,
    innerHeight: 860,
    devicePixelRatio: 1,
    addEventListener(name, fn) { callbacks.set(name, fn); },
    removeEventListener() {},
    webkit: {
      messageHandlers: {
        studio: {
          postMessage(msg) {
            const payload = typeof msg === 'string' ? JSON.parse(msg) : msg;
            if (payload.id != null) {
              const res = payload.method === 'appInfo'
                ? { name: 'Two Of Coins Studio', version: '4.1.1', platform: 'macos', language: 'en' }
                : {};
              queueMicrotask(() => windowObj.__studioResolve?.(payload.id, res));
            }
          }
        }
      }
    }
  };
  const document = {
    documentElement: makeNode('html'),
    body: makeNode('body'),
    getElementById: id => elements.get(id) || null,
    querySelector: sel => sel === '.editor' ? makeNode('main') : sel === '.workspace' ? makeNode('div') : sel === '.library' ? makeNode('aside') : null,
    querySelectorAll: () => [],
    createElement: tag => makeNode(tag),
    addEventListener(name, fn) { callbacks.set(name, fn); },
    removeEventListener() {}
  };
  const context = vm.createContext({
    window: windowObj,
    document,
    StudioCore: core,
    StudioReview: review,
    StudioCutTiming: cutTiming,
    StudioI18n: i18n,
    CSS: { escape: s => String(s) },
    console,
    Math, Date, JSON, Map, Set, WeakMap, Array, Object, Number, String, Boolean, Error, RegExp, Promise,
    Float32Array, Uint8Array,
    requestAnimationFrame: fn => fn(),
    setTimeout: fn => { fn(); return 1; },
    clearTimeout: () => {},
    queueMicrotask
  });
  vm.runInContext(appJs, context);

  function load(proj, uiState = {}) {
    context.__initProj = { ...proj, uiState };
    vm.runInContext('loadProject({ project: __initProj }); scale = 40; render();', context);
  }
  if (initialProject) load(initialProject);

  function pressKey(key, mods = {}) {
    const fn = callbacks.get('keydown');
    if (fn) fn({ key, metaKey: !!mods.meta, ctrlKey: !!mods.ctrl, shiftKey: !!mods.shift, altKey: !!mods.alt, target: makeNode('div'), preventDefault() {} });
  }
  function rightClickClip(clipId) {
    const fakeClip = makeNode('div');
    fakeClip.dataset.clip = clipId;
    el('timeline').oncontextmenu({ target: fakeClip, clientX: 240, clientY: 100, preventDefault() {} });
    return el('segmentContextMenu').innerHTML;
  }
  function clickSegmentMenuAction(action) {
    const htmlStr = el('segmentContextMenu').innerHTML;
    assert.ok(htmlStr.includes(`data-segment-action="${action}"`), `Segment menu missing action "${action}": ${htmlStr}`);
    el('segmentContextMenu').onclick({ target: makeSimpleHtmlButton({ 'data-segment-action': action }) });
  }

  return {
    el,
    load,
    project: () => vm.runInContext('project', context),
    uiState: () => vm.runInContext('currentUiState()', context),
    run: code => vm.runInContext(code, context),
    pressKey,
    rightClickClip,
    clickSegmentMenuAction
  };
}

function makeThreeClipProject() {
  return core.validate({
    version: 2,
    name: 'Ripple Delete Test',
    mode: 'single',
    sources: [{ id: 's1', name: 'Host.wav', path: '/tmp/Host.wav', duration: 30 }],
    tracks: [{
      id: 0,
      name: 'Voice',
      role: 'speaker',
      color: '#39bed5',
      muted: false,
      solo: false,
      gain: 1,
      includeInExport: true,
      volumeRegions: [{ id: 'vr1', start: 11, end: 14, gain: 0.8, ramp: 0.05 }]
    }],
    clips: [
      { id: 'c1', sourceId: 's1', sourceStart: 0, duration: 5, start: 0, track: 0, fadeIn: 0, fadeOut: 0, gain: 1 },
      { id: 'c2', sourceId: 's1', sourceStart: 5, duration: 5, start: 5, track: 0, fadeIn: 0, fadeOut: 0, gain: 1 },
      { id: 'c3', sourceId: 's1', sourceStart: 10, duration: 5, start: 10, track: 0, fadeIn: 0, fadeOut: 0, gain: 1 }
    ]
  });
}

test('v4.1.1 core: deleteClips, deleteProjectRanges, and deleteCollapsedGroupSegments support ripple: false', () => {
  const base = makeThreeClipProject();

  // Default (ripple: true) shifts c3 from 10 -> 5 and remaps volume region 11..14 -> 6..9
  const rippled = core.deleteClips(base, ['c2']);
  assert.deepEqual(rippled.clips.map(c => [c.id, c.start]), [['c1', 0], ['c3', 5]]);
  assert.equal(rippled.tracks[0].volumeRegions[0].start, 6);
  assert.equal(rippled.tracks[0].volumeRegions[0].end, 9);

  // In-place (ripple: false) removes c2, leaves empty 5..10 gap, keeps c3 at 10 and volume region at 11..14
  const inPlace = core.deleteClips(base, ['c2'], { ripple: false });
  assert.deepEqual(inPlace.clips.map(c => [c.id, c.start]), [['c1', 0], ['c3', 10]]);
  assert.equal(inPlace.tracks[0].volumeRegions[0].start, 11);
  assert.equal(inPlace.tracks[0].volumeRegions[0].end, 14);

  // deleteProjectRanges with ripple: false leaves gap in place
  const rangeInPlace = core.deleteProjectRanges(base, [{ start: 6, end: 9, track: 0 }], { ripple: false });
  assert.deepEqual(
    rangeInPlace.map(c => [c.start, c.start + c.duration]),
    [[0, 5], [5, 6], [9, 10], [10, 15]]
  );

  // Collapsed track group with ripple: false leaves empty space across all underlying channels
  const twoTrack = core.validate({
    version: 2,
    name: 'Collapsed In Place',
    mode: 'single',
    sources: [
      { id: 's1', name: 'L.wav', path: '/tmp/L.wav', duration: 20 },
      { id: 's2', name: 'R.wav', path: '/tmp/R.wav', duration: 20 }
    ],
    tracks: [
      { id: 0, name: 'L', role: 'speaker', color: '#39bed5', muted: false, solo: false, gain: 1, includeInExport: true },
      { id: 1, name: 'R', role: 'speaker', color: '#edc16e', muted: false, solo: false, gain: 1, includeInExport: true }
    ],
    clips: [
      { id: 'l1', sourceId: 's1', sourceStart: 0, duration: 5, start: 0, track: 0, fadeIn: 0, fadeOut: 0, gain: 1 },
      { id: 'l2', sourceId: 's1', sourceStart: 5, duration: 5, start: 5, track: 0, fadeIn: 0, fadeOut: 0, gain: 1 },
      { id: 'l3', sourceId: 's1', sourceStart: 10, duration: 5, start: 10, track: 0, fadeIn: 0, fadeOut: 0, gain: 1 },
      { id: 'r1', sourceId: 's2', sourceStart: 0, duration: 5, start: 0, track: 1, fadeIn: 0, fadeOut: 0, gain: 1 },
      { id: 'r2', sourceId: 's2', sourceStart: 5, duration: 5, start: 5, track: 1, fadeIn: 0, fadeOut: 0, gain: 1 },
      { id: 'r3', sourceId: 's2', sourceStart: 10, duration: 5, start: 10, track: 1, fadeIn: 0, fadeOut: 0, gain: 1 }
    ]
  });
  const collapsed = core.collapseTrackGroup(twoTrack, [0, 1], { name: 'Stereo' }).project;
  const group = collapsed.collapsedTrackGroups[0];
  const segs = core.collapsedGroupSegments(collapsed, group.id);
  const middle = segs.find(s => Math.abs(s.start - 5) < 0.01);
  assert.ok(middle);
  const afterGrpInPlace = core.deleteCollapsedGroupSegments(collapsed, group.id, [middle], { ripple: false }).project;
  assert.deepEqual(
    afterGrpInPlace.clips.filter(c => c.track === 0).map(c => c.start),
    [0, 10]
  );
  assert.deepEqual(
    afterGrpInPlace.clips.filter(c => c.track === 1).map(c => c.start),
    [0, 10]
  );
});

test('v4.1.1 UI: Ripple delete checkbox persists and controls keyboard/range deletion, while right-click Delete in place always leaves empty space', () => {
  const ui = createHarness(makeThreeClipProject());
  assert.equal(ui.el('rippleDelete').checked, true);
  assert.equal(ui.uiState().rippleDelete, true);

  // 1. With Ripple delete ON (default), right-click single segment shows both Delete and Delete in place
  const singleMenu = ui.rightClickClip('c2');
  assert.match(singleMenu, /data-segment-action="delete"/);
  assert.match(singleMenu, /data-segment-action="delete-in-place"/);
  assert.match(singleMenu, /Delete in place/);

  // Clicking "Delete in place" leaves empty space even while Ripple delete checkbox is checked
  ui.clickSegmentMenuAction('delete-in-place');
  assert.deepEqual(ui.project().clips.map(c => [c.id, c.start]), [['c1', 0], ['c3', 10]]);
  assert.equal(ui.project().tracks[0].volumeRegions[0].start, 11);

  // Undo restores c2 cleanly
  ui.pressKey('z', { meta: true });
  assert.deepEqual(ui.project().clips.map(c => [c.id, c.start]), [['c1', 0], ['c2', 5], ['c3', 10]]);

  // 2. Uncheck Ripple delete -> pressing Z deletes selected segment in place
  ui.el('rippleDelete').checked = false;
  ui.el('rippleDelete').onchange({ target: ui.el('rippleDelete') });
  assert.equal(ui.uiState().rippleDelete, false);

  ui.run('setSingleSelectedClip("c2");');
  ui.pressKey('z');
  assert.deepEqual(ui.project().clips.map(c => [c.id, c.start]), [['c1', 0], ['c3', 10]]);
  assert.equal(ui.project().tracks[0].volumeRegions[0].start, 11);

  // Undo and verify multi-select right-click menu offers "Delete all in place"
  ui.pressKey('z', { meta: true });
  ui.el('rippleDelete').checked = true;
  ui.el('rippleDelete').onchange({ target: ui.el('rippleDelete') });
  ui.run('setSelectedClips(["c1", "c2"]);');
  const multiMenu = ui.rightClickClip('c1');
  assert.match(multiMenu, /data-segment-action="delete"/);
  assert.match(multiMenu, /data-segment-action="delete-in-place"/);
  assert.match(multiMenu, /Delete all in place/);
  ui.clickSegmentMenuAction('delete-in-place');
  assert.deepEqual(ui.project().clips.map(c => [c.id, c.start]), [['c3', 10]]);

  // 3. Range selection delete with Ripple delete OFF leaves empty space in place
  ui.load(makeThreeClipProject(), { rippleDelete: false });
  assert.equal(ui.el('rippleDelete').checked, false);
  assert.equal(ui.uiState().rippleDelete, false);
  ui.run('range = { start: 6, end: 9, track: 0 }; deleteSelection();');
  assert.deepEqual(
    ui.project().clips.map(c => [c.start, c.start + c.duration]),
    [[0, 5], [5, 6], [9, 10], [10, 15]]
  );
  assert.equal(ui.project().tracks[0].volumeRegions[0].start, 11);
});

test('v4.1.1: release files are bumped to 4.1.1 and Chinese i18n covers ripple delete and delete in place strings', () => {
  for (const rel of [
    'packaging/Info.plist',
    'packaging/iPad/Info.plist',
    'scripts/build-app.sh',
    'scripts/package-dmg.sh',
    'Sources/TwoOfCoinsStudio/App.swift',
    'Sources/TwoOfCoinsStudio/ProjectStore.swift',
    'Sources/TwoOfCoinsStudioiPad/StudioiPadViewController.swift',
    'TwoOfCoinsStudio.xcodeproj/project.pbxproj'
  ]) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.match(content, /4\.1\.1/, `${rel} should be bumped to 4.1.1`);
  }

  for (const key of [
    'Ripple delete',
    'Close empty space by shifting later segments forward when deleting',
    'Delete in place',
    'Delete all in place',
    'Remove segment and close gap (Z)',
    'Remove segment in place (Z)',
    'Remove segment and leave empty space',
    'Remove across all underlying channels and leave empty space',
    'Remove all selected segments and leave empty space',
    'Selection deleted in place. ⌘Z to undo.',
    'Segment deleted in place. ⌘Z to undo.',
    '{count} segments deleted in place. ⌘Z to undo.'
  ]) {
    assert.ok(zh[key], `Missing zh.json translation for: ${key}`);
    assert.equal(i18n.translations[key], zh[key], `i18n.js translation mismatch for: ${key}`);
  }
});
