const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const webDir = path.join(__dirname, '../Resources/web');
const core = require(path.join(webDir, 'core.js'));
const review = require(path.join(webDir, 'review.js'));
const cutTiming = require(path.join(webDir, 'cut-timing.js'));
const i18n = require(path.join(webDir, 'i18n.js'));

const i18nScript = fs.readFileSync(path.join(webDir, 'i18n.js'), 'utf8');
const appScript = fs.readFileSync(path.join(webDir, 'app.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
const stylesCss = fs.readFileSync(path.join(webDir, 'styles.css'), 'utf8');
const infoPlist = fs.readFileSync(path.join(__dirname, '../packaging/Info.plist'), 'utf8');
const buildAppSh = fs.readFileSync(path.join(__dirname, '../scripts/build-app.sh'), 'utf8');
const packageDmgSh = fs.readFileSync(path.join(__dirname, '../scripts/package-dmg.sh'), 'utf8');
const appSwift = fs.readFileSync(path.join(__dirname, '../Sources/TwoOfCoinsStudio/App.swift'), 'utf8');
const projectStoreSwift = fs.readFileSync(path.join(__dirname, '../Sources/TwoOfCoinsStudio/ProjectStore.swift'), 'utf8');

const near = (a, b, tol = 1e-4) => assert.ok(Math.abs(a - b) <= tol, `${a} !≈ ${b}`);

function makeEditor(initialProject) {
  const elements = new Map();
  const callbacks = new Map();
  const timers = new Map();
  let nextTimer = 1;
  const nativeCalls = [];

  class FakeClassList {
    constructor(el) { this.el = el; }
    set() { return new Set(String(this.el.className || '').split(/\s+/).filter(Boolean)); }
    write(s) { this.el.className = [...s].join(' '); }
    add(...n) { const s = this.set(); for (const x of n) s.add(x); this.write(s); }
    remove(...n) { const s = this.set(); for (const x of n) s.delete(x); this.write(s); }
    toggle(n, f) { const s = this.set(); const on = f === undefined ? !s.has(n) : Boolean(f); if (on) s.add(n); else s.delete(n); this.write(s); return on; }
    contains(n) { return this.set().has(n); }
  }

  function makeEl(id = '', tag = 'div') {
    let html = '';
    const el = {
      id, tagName: tag.toUpperCase(), className: '', textContent: '', value: '',
      checked: false, hidden: false, disabled: false, open: false,
      scrollLeft: 0, clientWidth: 1000, scrollWidth: 1000,
      dataset: {}, style: {}, children: [],
      attributes: new Map(),
      get innerHTML() { return html; },
      set innerHTML(v) { html = String(v); el.children = []; },
      get firstElementChild() { return el.children[0] || null; },
      get lastElementChild() { return el.children.at(-1) || null; },
      appendChild(c) { el.children.push(c); return c; },
      insertBefore(c, ref) {
        const cur = el.children.indexOf(c);
        if (cur >= 0) el.children.splice(cur, 1);
        const i = ref ? el.children.indexOf(ref) : -1;
        if (i >= 0) el.children.splice(i, 0, c); else el.children.push(c);
        return c;
      },
      removeChild(c) { const i = el.children.indexOf(c); if (i >= 0) el.children.splice(i, 1); },
      remove() {},
      setAttribute(k, v) { el.attributes.set(k, String(v)); },
      getAttribute(k) { return el.attributes.get(k) || null; },
      querySelector(sel) {
        if (sel === 'canvas') return makeCanvas();
        return null;
      },
      querySelectorAll() { return []; },
      closest() { return null; },
      setPointerCapture() {},
      getBoundingClientRect() { return { left: 100, right: 1100, top: 20, bottom: 220, width: 1000, height: 200 }; },
      showModal() { el.open = true; },
      close() { el.open = false; },
      focus() {},
      blur() {},
      addEventListener(name, fn) { el['on' + name] = fn; }
    };
    el.classList = new FakeClassList(el);
    return el;
  }

  function makeCanvas() {
    return {
      width: 0, height: 0, style: {},
      getContext() {
        return {
          scale() {}, setTransform() {}, clearRect() {}, beginPath() {},
          moveTo() {}, lineTo() {}, stroke() {}, fillRect() {}, fillStyle: '', strokeStyle: '', lineWidth: 1
        };
      }
    };
  }

  const element = id => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };
  const lanes = [makeEl('lane-0'), makeEl('lane-1')];
  lanes[0].dataset.track = '0';
  lanes[1].dataset.track = '1';
  lanes[0].getBoundingClientRect = () => ({ left: 100, right: 1100, top: 40, bottom: 160, width: 1000, height: 120 });
  lanes[1].getBoundingClientRect = () => ({ left: 100, right: 1100, top: 180, bottom: 300, width: 1000, height: 120 });

  element('zoom').value = '40';
  element('rate').value = '1';
  element('cursorSnap').checked = true;
  element('segmentMagnet').checked = true;

  const document = {
    documentElement: { lang: 'en' },
    activeElement: { matches: () => false },
    getElementById: element,
    createElement(tag) { return makeEl('', tag); },
    querySelector(sel) {
      if (sel === '.tracks-container') return element('tracksContainer');
      const m = sel.match(/^\.lane\[data-track="(\d+)"\]$/);
      if (m) return lanes[Number(m[1])] || null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '.lane') return lanes;
      return [];
    },
    addEventListener(name, fn) { callbacks.set(name, fn); }
  };

  const window = {
    devicePixelRatio: 1,
    addEventListener() {},
    getSelection: () => ({ toString: () => '' }),
    webkit: {
      messageHandlers: {
        studio: {
          postMessage(msg) {
            nativeCalls.push(msg);
            let res = {};
            if (msg.action === 'appInfo') res = { language: 'en', version: '3.8.3' };
            else if (msg.action === 'listRecentProjects') res = { projects: [] };
            else if (msg.action === 'listModels') res = { models: [], selected: 'large-v3' };
            else if (msg.action === 'stop') res = {};
            if (typeof window.nativeResult === 'function') window.nativeResult(msg.id, res, null);
          }
        }
      }
    }
  };

  const context = vm.createContext({
    window, document, console, Math, Date, Number, String, Array, Object, Set, Map, WeakMap,
    Float32Array, Uint16Array, Uint8Array, Promise, JSON, Error, RegExp,
    StudioCore: core, StudioReview: review, StudioCutTiming: cutTiming,
    setTimeout(fn, ms) { const id = nextTimer++; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame(fn) { fn(); }
  });
  vm.runInContext(i18nScript, context, { filename: 'i18n.js' });
  context.StudioI18n = window.StudioI18n;
  vm.runInContext(appScript, context, { filename: 'app.js' });
  context.fixture = structuredClone(initialProject);
  vm.runInContext('loadProject(fixture)', context);

  const read = expr => JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, context));
  const x = t => 100 + t * read('scale') - element('timelineScroll').scrollLeft;
  const y = track => track === 0 ? 90 : 230;
  const target = map => ({ closest: sel => map[sel] || null });

  function flushShortTimers() {
    for (const [id, entry] of [...timers]) {
      if (entry.ms <= 300) { timers.delete(id); entry.fn(); }
    }
  }

  return {
    context, element, lanes, read,
    project: () => read('project'),
    laneHtml: (track = 0) => lanes[track].children.map(el => el.innerHTML).join(''),
    select(id) {
      const c = read('project.clips').find(item => item.id === id);
      const clipEl = { dataset: { clip: id } };
      element('timeline').onpointerdown({
        button: 0, pointerId: 1, clientX: x(c.start + c.duration / 2), clientY: y(c.track),
        target: target({ '.lane': lanes[c.track], '[data-clip]': clipEl })
      });
      element('timeline').onpointerup({ pointerId: 1 });
      flushShortTimers();
    },
    beginEdge(id, edge, atTime) {
      const c = read('project.clips').find(item => item.id === id);
      assert.ok(c, `Missing clip ${id}`);
      const t = atTime ?? (edge === 'left' ? c.start : c.start + c.duration);
      const clipEl = { dataset: { clip: id } };
      element('timeline').onpointerdown({
        button: 0, pointerId: 7, clientX: x(t), clientY: y(c.track),
        target: target({ '.lane': lanes[c.track], '[data-clip]': clipEl, '[data-edge]': { dataset: { edge } } })
      });
    },
    move(atTime, track = 0) {
      element('timeline').onpointermove({ clientX: x(atTime), clientY: y(track) });
    },
    end() { element('timeline').onpointerup({ pointerId: 7 }); },
    cancel() { element('timeline').onpointercancel(); },
    undo() { vm.runInContext('history(true)', context); },
    redo() { vm.runInContext('history(false)', context); },
    click(id) { element(id).onclick(); }
  };
}

test('v3.8.3 core.resizeClipEdge: shared boundary between [10s][15s] rolls cleanly in both directions', () => {
  const project = {
    version: 3,
    name: 'Roll test',
    sources: [{ id: 's1', name: 'talk.wav', path: '/tmp/talk.wav', duration: 25, sampleRate: 48000, channels: 1, peaks: [0.5] }],
    clips: [
      { id: 'c1', sourceId: 's1', sourceStart: 0, duration: 10, start: 0, track: 0 },
      { id: 'c2', sourceId: 's1', sourceStart: 10, duration: 15, start: 10, track: 0, muted: true }
    ]
  };

  // Drag right edge of [10s] to 12s => [12s][13s]
  const rolledRight = core.resizeClipEdge(project, 'c1', 'right', 12);
  near(rolledRight[0].start, 0); near(rolledRight[0].sourceStart, 0); near(rolledRight[0].duration, 12);
  near(rolledRight[1].start, 12); near(rolledRight[1].sourceStart, 12); near(rolledRight[1].duration, 13);
  assert.equal(rolledRight[1].muted, true);

  // Drag left edge of [13s] back left to 8s => [8s][17s]
  const p2 = { ...project, clips: rolledRight };
  const rolledLeft = core.resizeClipEdge(p2, 'c2', 'left', 8);
  near(rolledLeft[0].start, 0); near(rolledLeft[0].sourceStart, 0); near(rolledLeft[0].duration, 8);
  near(rolledLeft[1].start, 8); near(rolledLeft[1].sourceStart, 8); near(rolledLeft[1].duration, 17);

  // Dragging beyond neighbor's end clamps cleanly to minimum clip duration (0.01s)
  const clampedRight = core.resizeClipEdge(project, 'c1', 'right', 40);
  near(clampedRight[0].duration, 24.99);
  near(clampedRight[1].start, 24.99);
  near(clampedRight[1].duration, 0.01);

  const clampedLeft = core.resizeClipEdge(project, 'c2', 'left', -5);
  near(clampedLeft[0].duration, 0.01);
  near(clampedLeft[1].start, 0.01);
  near(clampedLeft[1].duration, 24.99);
});

test('v3.8.3 core.resizeClipEdge: isolated [10s] segment trims inward and reversibly restores audio on both edges', () => {
  const project = {
    version: 3,
    name: 'Isolated trim test',
    sources: [{ id: 's1', name: 'solo.wav', path: '/tmp/solo.wav', duration: 10, sampleRate: 48000, channels: 1, peaks: [0.5] }],
    clips: [{ id: 'solo', sourceId: 's1', sourceStart: 0, duration: 10, start: 5, track: 0 }]
  };

  // Move right side boundary left by 1s => [9s]
  const trimmedRight = core.resizeClipEdge(project, 'solo', 'right', 14);
  near(trimmedRight[0].start, 5); near(trimmedRight[0].sourceStart, 0); near(trimmedRight[0].duration, 9);

  // Drag right side back right to 14.5 => restores [9.5s]
  const restoredHalf = core.resizeClipEdge({ ...project, clips: trimmedRight }, 'solo', 'right', 14.5);
  near(restoredHalf[0].start, 5); near(restoredHalf[0].sourceStart, 0); near(restoredHalf[0].duration, 9.5);

  // Drag past source end (20s) clamps at original 10s duration
  const restoredFull = core.resizeClipEdge({ ...project, clips: restoredHalf }, 'solo', 'right', 20);
  near(restoredFull[0].duration, 10);

  // Mirror on left edge: move left side right by 2s => start=7, sourceStart=2, duration=8
  const trimmedLeft = core.resizeClipEdge(project, 'solo', 'left', 7);
  near(trimmedLeft[0].start, 7); near(trimmedLeft[0].sourceStart, 2); near(trimmedLeft[0].duration, 8);

  // Drag left side back left to 6.2 => start=6.2, sourceStart=1.2, duration=8.8
  const restoredLeft = core.resizeClipEdge({ ...project, clips: trimmedLeft }, 'solo', 'left', 6.2);
  near(restoredLeft[0].start, 6.2); near(restoredLeft[0].sourceStart, 1.2); near(restoredLeft[0].duration, 8.8);

  // Drag left side past sourceStart=0 (to t=2) clamps at start=5, sourceStart=0, duration=10
  const clampedLeft = core.resizeClipEdge({ ...project, clips: restoredLeft }, 'solo', 'left', 2);
  near(clampedLeft[0].start, 5); near(clampedLeft[0].sourceStart, 0); near(clampedLeft[0].duration, 10);
});

test('v3.8.3 core.resizeClipEdge: adjacent different sources without headroom trim inward cleanly, and gaps clamp before neighbor', () => {
  const project = {
    version: 3,
    name: 'Two files',
    sources: [
      { id: 's1', name: 'a.wav', path: '/tmp/a.wav', duration: 10, sampleRate: 48000, channels: 1, peaks: [0.5] },
      { id: 's2', name: 'b.wav', path: '/tmp/b.wav', duration: 15, sampleRate: 48000, channels: 1, peaks: [0.5] }
    ],
    clips: [
      { id: 'a', sourceId: 's1', sourceStart: 0, duration: 10, start: 0, track: 0 },
      { id: 'b', sourceId: 's2', sourceStart: 0, duration: 15, start: 10, track: 0 }
    ]
  };

  // Drag a's right edge left to 9: b has sourceStart=0 so b stays at 10, a trims to [0..9]
  const trimmedA = core.resizeClipEdge(project, 'a', 'right', 9);
  near(trimmedA[0].duration, 9);
  near(trimmedA[1].start, 10); near(trimmedA[1].duration, 15);

  // Now a has a gap before b: dragging a's right edge to 9.5 restores cleanly, and 12 clamps to 10 (both source end and b.start)
  const restoredA = core.resizeClipEdge({ ...project, clips: trimmedA }, 'a', 'right', 9.5);
  near(restoredA[0].duration, 9.5);
  const clampedA = core.resizeClipEdge({ ...project, clips: restoredA }, 'a', 'right', 12);
  near(clampedA[0].duration, 10);

  // Symmetric: drag b's left edge right to 11 (a is at its source end so a stays [0..10], b trims to [11..25])
  const trimmedB = core.resizeClipEdge(project, 'b', 'left', 11);
  near(trimmedB[0].duration, 10);
  near(trimmedB[1].start, 11); near(trimmedB[1].sourceStart, 1); near(trimmedB[1].duration, 14);
  const restoredB = core.resizeClipEdge({ ...project, clips: trimmedB }, 'b', 'left', 10.5);
  near(restoredB[1].start, 10.5); near(restoredB[1].sourceStart, 0.5); near(restoredB[1].duration, 14.5);
});

test('v3.8.3 core.resizeClipEdge: sync-locked multi-speaker tracks stay synchronized and respect collapsed ranges & inserted gaps', () => {
  const project = {
    version: 3,
    mode: 'multispeaker',
    name: 'Synced',
    sources: [
      { id: 'sp1', name: 's1.wav', path: '/tmp/s1.wav', duration: 30, sampleRate: 48000, channels: 1, peaks: [0.5] },
      { id: 'sp2', name: 's2.wav', path: '/tmp/s2.wav', duration: 30, sampleRate: 48000, channels: 1, peaks: [0.5] }
    ],
    tracks: [
      { id: 0, name: 'Speaker 1', role: 'speaker', sourceId: 'sp1', syncOffset: 0, gain: 1, muted: false, solo: false, includeInExport: true },
      { id: 1, name: 'Speaker 2', role: 'speaker', sourceId: 'sp2', syncOffset: 0, gain: 1, muted: false, solo: false, includeInExport: true }
    ],
    sync: {
      locked: true,
      method: 'clap',
      collapsedRanges: [{ start: 20, end: 25 }],
      insertedGaps: []
    },
    clips: [
      { id: 's1a', sourceId: 'sp1', sourceStart: 0, duration: 10, start: 0, track: 0 },
      { id: 's1b', sourceId: 'sp1', sourceStart: 10, duration: 10, start: 10, track: 0 },
      { id: 's1c', sourceId: 'sp1', sourceStart: 25, duration: 5, start: 20, track: 0 },
      { id: 's2a', sourceId: 'sp2', sourceStart: 0, duration: 20, start: 0, track: 1 }
    ]
  };
  core.validate(project);

  // Rolling split boundary between s1a [0..10] and s1b [10..20] keeps sync lock intact without manualPosition
  const rolled = core.resizeClipEdge(project, 's1a', 'right', 12.5);
  near(rolled[0].duration, 12.5);
  near(rolled[1].start, 12.5); near(rolled[1].sourceStart, 12.5); near(rolled[1].duration, 7.5);
  assert.equal(rolled[0].manualPosition, undefined);
  assert.equal(rolled[1].manualPosition, undefined);

  // Boundary at collapsed range (t=20): s1b cannot extend right past 20, s1c cannot extend left past 20,
  // but dragging s1b's right edge left to 18 trims s1b cleanly while leaving s1c untouched!
  const trimmedBeforeCollapse = core.resizeClipEdge(project, 's1b', 'right', 18);
  near(trimmedBeforeCollapse[1].duration, 8);
  near(trimmedBeforeCollapse[2].start, 20); near(trimmedBeforeCollapse[2].sourceStart, 25);

  const attemptIntoCollapse = core.resizeClipEdge(project, 's1b', 'right', 22);
  near(attemptIntoCollapse[1].duration, 10);

  // Dragging s1c's left edge right to 21 trims s1c cleanly; dragging back to 19 clamps at 20 (collapsed range edge)
  const trimmedAfterCollapse = core.resizeClipEdge(project, 's1c', 'left', 21);
  near(trimmedAfterCollapse[2].start, 21); near(trimmedAfterCollapse[2].sourceStart, 26); near(trimmedAfterCollapse[2].duration, 4);
  const clampedAfterCollapse = core.resizeClipEdge({ ...project, clips: trimmedAfterCollapse }, 's1c', 'left', 19);
  near(clampedAfterCollapse[2].start, 20); near(clampedAfterCollapse[2].sourceStart, 25); near(clampedAfterCollapse[2].duration, 5);
});

test('v3.8.3 core.resizeClipEdge: silence segments and audio-adjacent silence roll/trim cleanly', () => {
  const project = {
    version: 3,
    name: 'Silence edges',
    sources: [{ id: 's1', name: 'a.wav', path: '/tmp/a.wav', duration: 25, sampleRate: 48000, channels: 1, peaks: [0.5] }],
    clips: [
      { id: 'audio', sourceId: 's1', sourceStart: 0, duration: 10, start: 0, track: 0 },
      { id: 'sil', kind: 'silence', sourceStart: 0, duration: 5, start: 10, track: 0 }
    ]
  };
  const rolled = core.resizeClipEdge(project, 'audio', 'right', 12);
  near(rolled[0].duration, 12);
  near(rolled[1].start, 12); near(rolled[1].sourceStart, 0); near(rolled[1].duration, 3);

  const extendedSil = core.resizeClipEdge({ ...project, clips: rolled }, 'sil', 'right', 18);
  near(extendedSil[1].start, 12); near(extendedSil[1].duration, 6);
});

test('v3.8.3 UI: left/right edge dragbars replace fade handles, snap with magnet, preserve bottom-panel fade controls, and undo cleanly', () => {
  const project = {
    version: 3,
    name: 'UI edge drag',
    sources: [
      { id: 's1', name: 'talk.wav', path: '/tmp/talk.wav', duration: 25, sampleRate: 48000, channels: 1, peaks: [0.5] },
      { id: 's2', name: 'music.wav', path: '/tmp/music.wav', duration: 20, sampleRate: 48000, channels: 1, peaks: [0.4] }
    ],
    clips: [
      { id: 'c1', sourceId: 's1', sourceStart: 0, duration: 10, start: 0, track: 0, fadeIn: 1.5, fadeOut: 1.0 },
      { id: 'c2', sourceId: 's1', sourceStart: 10, duration: 15, start: 10, track: 0 },
      { id: 'm1', sourceId: 's2', sourceStart: 0, duration: 8, start: 12.1, track: 1 }
    ]
  };

  const ui = makeEditor(project);
  ui.select('c1');

  // Edge handles exist on selected clip; old fade-handle / data-fade are gone; fade-region overlay stays!
  const html = ui.laneHtml(0);
  assert.match(html, /class="edge-handle left" data-edge="left"/);
  assert.match(html, /class="edge-handle right" data-edge="right"/);
  assert.match(html, /class="fade-region in"/);
  assert.match(html, /class="fade-region out"/);
  assert.doesNotMatch(html, /data-fade=/);
  assert.doesNotMatch(html, /class="fade-handle/);

  // Drag right edge handle near m1's start (12.1s) with segmentMagnet on -> snaps to 12.1s and rolls [c1][c2]
  ui.beginEdge('c1', 'right', 10);
  ui.move(12.02, 0);
  // Preview does not mutate project yet, and snapGuide shows at 12.1s
  near(ui.project().clips[0].duration, 10);
  assert.equal(ui.element('snapGuide').hidden, false);
  ui.end();

  near(ui.project().clips[0].duration, 12.1);
  near(ui.project().clips[1].start, 12.1);
  near(ui.project().clips[1].duration, 12.9);
  // Fades were NOT altered by dragging the edge bar!
  near(ui.project().clips[0].fadeIn, 1.5);
  near(ui.project().clips[0].fadeOut, 1.0);

  // Fade in / Fade out are still controlled from the bottom panel numeric inputs
  ui.select('c1');
  ui.element('fadeIn').value = '2.5';
  ui.element('fadeOut').value = '1.25';
  ui.element('clipGain').value = '100';
  ui.click('applyEffects');
  near(ui.project().clips[0].fadeIn, 2.5);
  near(ui.project().clips[0].fadeOut, 1.25);

  // Pressing Enter in fadeIn also applies
  ui.select('c1');
  ui.element('fadeIn').value = '0.75';
  ui.element('fadeIn').onkeydown({ key: 'Enter', preventDefault() {} });
  near(ui.project().clips[0].fadeIn, 0.75);

  // Undo restores step by step
  ui.undo(); near(ui.project().clips[0].fadeIn, 2.5);
  ui.undo(); near(ui.project().clips[0].fadeIn, 1.5);
  ui.undo(); near(ui.project().clips[0].duration, 10); near(ui.project().clips[1].duration, 15);
});

test('v3.8.3 UI: trimming isolated segment and dragging back restores length cleanly with segmentMagnet off', () => {
  const project = {
    version: 3,
    name: 'Isolated UI',
    sources: [{ id: 's1', name: 'solo.wav', path: '/tmp/solo.wav', duration: 10, sampleRate: 48000, channels: 1, peaks: [0.5] }],
    clips: [{ id: 'c1', sourceId: 's1', sourceStart: 0, duration: 10, start: 0, track: 0 }]
  };
  const ui = makeEditor(project);
  ui.element('segmentMagnet').checked = false;
  ui.element('segmentMagnet').onchange({ target: ui.element('segmentMagnet') });
  ui.select('c1');

  // Drag right edge left from 10s to 9s -> [9s]
  ui.beginEdge('c1', 'right', 10);
  ui.move(9, 0);
  ui.end();
  near(ui.project().clips[0].duration, 9);

  // Drag right edge back right from 9s to 9.5s -> [9.5s]
  ui.beginEdge('c1', 'right', 9);
  ui.move(9.5, 0);
  ui.end();
  near(ui.project().clips[0].duration, 9.5);
});

test('v3.8.3 Version bump, styles, HTML hint, and i18n coverage', () => {
  assert.match(infoPlist, /<key>CFBundleShortVersionString<\/key><string>(?:3\.(?:8|9)|4\.\d+)\.\d+<\/string>/);
  assert.match(buildAppSh, /VERSION="\$\{PODCAST_VERSION:-(?:3\.(?:8|9)|4\.\d+)\.\d+\}"/);
  assert.match(packageDmgSh, /VERSION="\$\{PODCAST_VERSION:-(?:3\.(?:8|9)|4\.\d+)\.\d+\}"/);
  assert.match(appSwift, /"(?:3\.(?:8|9)|4\.\d+)\.\d+"/);
  assert.match(projectStoreSwift, /studioVersion = "(?:3\.(?:8|9)|4\.\d+)\.\d+"/);

  assert.match(indexHtml, /Drag segment edge handles to adjust cut boundaries\./);
  assert.doesNotMatch(indexHtml, /Drag yellow handles to fade\./);
  assert.match(stylesCss, /\.edge-handle\.left\{left:0/);
  assert.match(stylesCss, /\.edge-handle\.right\{right:0/);
  assert.doesNotMatch(stylesCss, /\.fade-handle/);

  i18n.setLanguage('zh');
  assert.equal(i18n.text('Drag segment edge handles to adjust cut boundaries.'), '拖动片段左右边缘手柄可调整剪切边界。');
  assert.equal(i18n.text('Drag left boundary'), '拖动左边界');
  assert.equal(i18n.text('Drag right boundary'), '拖动右边界');
  assert.equal(i18n.text('Drag edge bars'), '拖动边缘竖条');
  i18n.setLanguage('en');
});
