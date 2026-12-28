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
const appScript = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(web, 'styles.css'), 'utf8');
const elementIds = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);

function createSpaciousHarness(editorHeight = 960) {
  const canvas = () => ({ style: {}, getContext: () => ({ scale() {}, setTransform() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fillRect() {}, createLinearGradient: () => ({ addColorStop() {} }), save() {}, restore() {}, translate() {} }) });
  function makeNode() {
    const classes = new Set();
    const styleProps = {};
    const style = {
      setProperty(k, v) { styleProps[k] = String(v); style[k] = String(v); },
      getPropertyValue(k) { return styleProps[k] || ''; }
    };
    return {
      value: '', checked: false, textContent: '', hidden: false, disabled: false, open: false,
      set innerHTML(v) { this.html = v; this.children = []; },
      get innerHTML() { return this.html || ''; },
      style, dataset: {}, clientWidth: 1024, clientHeight: 0, offsetHeight: 0, offsetTop: 0,
      scrollLeft: 0, scrollTop: 0, children: [], attributes: {},
      classList: {
        add: c => classes.add(c),
        remove: c => classes.delete(c),
        contains: c => classes.has(c),
        toggle(c, on) { if (on === undefined ? !classes.has(c) : on) classes.add(c); else classes.delete(c); }
      },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      removeAttribute(k) { delete this.attributes[k]; },
      addEventListener() {},
      setPointerCapture() {},
      appendChild(child) { this.children.push(child); },
      insertBefore(child) { this.children.push(child); },
      remove() {},
      querySelector: sel => sel === 'canvas' ? canvas() : null,
      querySelectorAll: () => [],
      getContext: () => canvas().getContext(),
      getBoundingClientRect: () => ({ left: 100, right: 1124, top: 52, bottom: 520 })
    };
  }
  const elements = new Map(elementIds.map(id => [id, makeNode()]));
  const el = id => { assert.ok(elements.has(id), `Missing element ${id}`); return elements.get(id); };
  el('rate').value = '1';
  el('silenceDuration').value = '1';
  el('cloudSyncBanner').hidden = true;
  el('ipadLocalAudioBanner').hidden = true;
  el('timelineHScrollWrap').offsetHeight = 22;

  const editorNode = makeNode();
  editorNode.clientHeight = editorHeight;
  const transportNode = makeNode();
  transportNode.offsetHeight = 116;
  const selBarNode = makeNode();
  selBarNode.offsetTop = 12;
  selBarNode.offsetHeight = 46;
  const tracksContainer = makeNode();
  const workspaceNode = makeNode();
  const libraryAside = makeNode();

  const windowObj = {
    innerWidth: 1440,
    innerHeight: editorHeight,
    addEventListener() {},
    getSelection: () => ({ isCollapsed: true, toString: () => '' })
  };
  const docObj = {
    activeElement: { matches: () => false },
    documentElement: makeNode(),
    body: makeNode(),
    getElementById: el,
    addEventListener() {},
    createElement: makeNode,
    querySelectorAll: sel => sel === '.lane' ? el('timeline').children.filter(c => String(c.className || '').includes('lane')) : [],
    querySelector: sel => {
      if (sel === '.editor') return editorNode;
      if (sel === '.transport') return transportNode;
      if (sel === '.selection-bar') return selBarNode;
      if (sel === '.tracks-container') return tracksContainer;
      if (sel === '.workspace') return workspaceNode;
      if (sel === '.library') return libraryAside;
      if (sel === '[name="format"]:checked') return { value: 'wav' };
      return null;
    }
  };
  const ctx = vm.createContext({
    StudioCore: core,
    StudioReview: review,
    StudioCutTiming: timing,
    window: windowObj,
    document: docObj,
    confirm: () => true,
    CSS: { escape: s => s },
    setTimeout: () => 1,
    clearTimeout() {},
    requestAnimationFrame: fn => fn()
  });
  vm.runInContext(i18nScript, ctx, { filename: 'i18n.js' });
  ctx.StudioI18n = windowObj.StudioI18n;
  vm.runInContext(appScript, ctx, { filename: 'app.js' });

  return {
    el,
    editorNode,
    selBarNode,
    load: data => { ctx._fixture = structuredClone(data); vm.runInContext('loadProject(_fixture)', ctx); },
    read: expr => JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, ctx)),
    eval: expr => vm.runInContext(expr, ctx)
  };
}

test('v4.0.2: fullscreen spacious layout centers single/combined track, makes it taller, and positions top floating controls', () => {
  const ui = createSpaciousHarness(960);

  // Empty onboarding state must NOT activate spacious layout
  assert.equal(ui.editorNode.classList.contains('spacious-layout'), false);

  // Load 2-speaker project collapsed into 1 combined track
  ui.load({
    version: 3,
    name: 'Combined Fullscreen Test',
    mode: 'multispeaker',
    sources: [
      { id: 's0', name: 'Alice.wav', path: '/tmp/Alice.wav', duration: 20, peaks: Array(100).fill(0.4) },
      { id: 's1', name: 'Bob.wav', path: '/tmp/Bob.wav', duration: 20, peaks: Array(100).fill(0.5) }
    ],
    tracks: [
      { id: 0, name: 'Alice', role: 'speaker', sourceId: 's0', color: '#87b9c8', gain: 1, muted: false, solo: false, includeInExport: true },
      { id: 1, name: 'Bob', role: 'speaker', sourceId: 's1', color: '#d9a46c', gain: 1, muted: false, solo: false, includeInExport: true }
    ],
    collapsedTrackGroups: [{ id: 'g1', name: 'Alice + Bob', trackIds: [0, 1], color: '#87b9c8', gain: 1, muted: false }],
    clips: [
      { id: 'c0', sourceId: 's0', sourceStart: 0, duration: 10, start: 0, track: 0 },
      { id: 'c1', sourceId: 's1', sourceStart: 0, duration: 10, start: 0, track: 1 }
    ]
  });

  assert.equal(ui.editorNode.classList.contains('spacious-layout'), true, 'Fullscreen with 1 combined track must enable spacious-layout');
  const lanes = ui.read('visualLanes()');
  assert.equal(lanes.length, 1);
  assert.ok(lanes[0].height > 182, `Combined track height (${lanes[0].height}px) should grow above baseline 182px`);
  assert.ok(lanes[0].waveHeight > 64, `Combined waveform height (${lanes[0].waveHeight}px) should grow above baseline 64px`);
  assert.equal(ui.editorNode.style['--top-float-y'], '66px', 'Top floating offset should track below selection-bar');

  const combinedLaneEl = ui.el('timeline').children.find(c => c.dataset?.collapsedGroup === 'g1');
  assert.ok(combinedLaneEl, 'Combined lane element should be mounted');
  assert.equal(combinedLaneEl.style.height, `${lanes[0].height}px`);
  assert.equal(combinedLaneEl.style['--wave-h'], `${lanes[0].waveHeight}px`);

  // Compact window height (< 640px) disables spacious layout and restores baseline 182px / 64px
  ui.editorNode.clientHeight = 560;
  ui.eval('renderTimeline()');
  assert.equal(ui.editorNode.classList.contains('spacious-layout'), false, 'Compact height must disable spacious-layout');
  const compactLanes = ui.read('visualLanes()');
  assert.equal(compactLanes[0].height, 182);
  assert.equal(compactLanes[0].waveHeight, 64);

  // Fullscreen with 4 separate expanded tracks fills the viewport -> spacious layout stays OFF
  ui.editorNode.clientHeight = 860;
  ui.load({
    version: 3,
    name: 'Four Tracks Test',
    mode: 'multispeaker',
    sources: [
      { id: 's0', name: 'A.wav', path: '/tmp/A.wav', duration: 10, peaks: Array(50).fill(0.4) },
      { id: 's1', name: 'B.wav', path: '/tmp/B.wav', duration: 10, peaks: Array(50).fill(0.4) },
      { id: 's2', name: 'C.wav', path: '/tmp/C.wav', duration: 10, peaks: Array(50).fill(0.4) },
      { id: 's3', name: 'D.wav', path: '/tmp/D.wav', duration: 10, peaks: Array(50).fill(0.4) }
    ],
    tracks: [
      { id: 0, name: 'A', role: 'speaker', sourceId: 's0', color: '#87b9c8', gain: 1, muted: false, solo: false, includeInExport: true },
      { id: 1, name: 'B', role: 'speaker', sourceId: 's1', color: '#d9a46c', gain: 1, muted: false, solo: false, includeInExport: true },
      { id: 2, name: 'C', role: 'speaker', sourceId: 's2', color: '#a0c887', gain: 1, muted: false, solo: false, includeInExport: true },
      { id: 3, name: 'D', role: 'speaker', sourceId: 's3', color: '#c887b9', gain: 1, muted: false, solo: false, includeInExport: true }
    ],
    clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, duration: 10, start: 0, track: 0 }]
  });
  assert.equal(ui.editorNode.classList.contains('spacious-layout'), false, '4 full tracks on 860px editor should stay in normal scrollable mode');

  // Fullscreen single-speaker project boosts voice lane height cleanly
  ui.editorNode.clientHeight = 960;
  ui.load({
    version: 3,
    name: 'Single Voice Fullscreen',
    mode: 'single',
    sources: [{ id: 's0', name: 'Solo.wav', path: '/tmp/Solo.wav', duration: 20, peaks: Array(100).fill(0.4) }],
    clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, duration: 20, start: 0, track: 0 }]
  });
  assert.equal(ui.editorNode.classList.contains('spacious-layout'), true);
  const soloLanes = ui.read('visualLanes()');
  assert.ok(soloLanes[0].height > 164, `Single voice lane (${soloLanes[0].height}px) should grow taller in spacious layout`);
  assert.ok(soloLanes[0].waveHeight > 80);
});

test('v4.0.2: CSS rules for centered spacious stage and version bumped to 4.0.2 across all release files', () => {
  assert.match(css, /\.editor\.spacious-layout \.selection-bar\{order:1/);
  assert.match(css, /\.editor\.spacious-layout \.selection-bar \.zoom-readout\{bottom:auto;top:calc\(100% \+ 9px\)\}/);
  assert.match(css, /\.editor\.spacious-layout \.clip-effects,\.editor\.spacious-layout \.local-volume-bar\{order:2;position:absolute/);
  assert.match(css, /\.editor\.spacious-layout \.tracks-container\{order:3;flex:0 0 auto;margin-top:auto/);
  assert.match(css, /\.editor\.spacious-layout \.timeline-hscroll-wrap\{order:4;margin-top:8px;margin-bottom:auto\}/);
  assert.match(css, /var\(--wave-h,64px\)/);

  for (const rel of [
    'packaging/Info.plist',
    'packaging/iPad/Info.plist',
    'TwoOfCoinsStudio.xcodeproj/project.pbxproj',
    'scripts/build-app.sh',
    'scripts/package-dmg.sh',
    'Sources/TwoOfCoinsStudio/App.swift',
    'Sources/TwoOfCoinsStudio/ProjectStore.swift',
    'Sources/TwoOfCoinsStudioiPad/StudioiPadViewController.swift'
  ]) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.match(content, /4\.0\.2/, `${rel} should be 4.0.2`);
  }
});
