'use strict';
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

function createHarness({ editorHeight = 960, editorLeft = 236, timelineLeft = 440, timelineTop = 260, viewportWidth = 1000, platform = 'macOS' } = {}) {
  const stats = {
    canvasesCreated: 0,
    canvasResizes: 0,
    strokeCalls: 0,
    fillRectCalls: 0,
    insertAdjacentCalls: 0,
    querySelectorAllCalls: 0
  };
  const timers = [];
  let timerId = 1;

  function makeClassList(owner) {
    const set = new Set();
    return {
      add(...xs) { xs.forEach(x => set.add(x)); owner._cls = [...set].join(' '); },
      remove(...xs) { xs.forEach(x => set.delete(x)); owner._cls = [...set].join(' '); },
      toggle(x, on) { const n = on === undefined ? !set.has(x) : Boolean(on); if (n) set.add(x); else set.delete(x); owner._cls = [...set].join(' '); return n; },
      contains(x) { return set.has(x); },
      syncFrom(s) { set.clear(); for (const t of String(s || '').split(/\s+/).filter(Boolean)) set.add(t); owner._cls = [...set].join(' '); }
    };
  }

  function makeCanvas() {
    stats.canvasesCreated++;
    let _w = 0, _h = 0;
    const ctx = {
      strokeStyle: '', fillStyle: '', lineWidth: 1, globalAlpha: 1,
      scale() {}, setTransform() {}, clearRect() {}, save() {}, restore() {}, translate() {},
      fillRect() { stats.fillRectCalls++; },
      beginPath() {}, moveTo() {}, lineTo() {},
      stroke() { stats.strokeCalls++; },
      createLinearGradient() { return { addColorStop() {} }; }
    };
    return {
      tagName: 'CANVAS',
      style: { setProperty(k, v) { this[k] = String(v); } },
      get width() { return _w; },
      set width(v) { if (_w !== v) stats.canvasResizes++; _w = v; },
      get height() { return _h; },
      set height(v) { if (_h !== v) stats.canvasResizes++; _h = v; },
      getContext: () => ctx
    };
  }

  function makeNode(tag = 'div', id = '') {
    const listeners = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      id,
      hidden: false,
      disabled: false,
      checked: false,
      value: '',
      _text: '',
      _html: '',
      _cls: '',
      style: { setProperty(k, v) { this[k] = String(v); } },
      dataset: {},
      children: [],
      parentElement: null,
      clientWidth: viewportWidth,
      clientHeight: editorHeight,
      scrollWidth: viewportWidth,
      scrollHeight: editorHeight,
      scrollLeft: 0,
      scrollTop: 0,
      offsetWidth: viewportWidth,
      offsetHeight: 42,
      offsetTop: 0,
      attributes: {},
      get className() { return this._cls; },
      set className(v) { this._cls = String(v || ''); this.classList.syncFrom(this._cls); },
      get textContent() { return this._text; },
      set textContent(v) { this._text = String(v ?? ''); },
      get innerHTML() { return this._html; },
      set innerHTML(v) {
        this._html = String(v ?? '');
        if (!this._html) { this.children = []; return; }
        if (this._html === '<canvas></canvas>') {
          const c = makeCanvas(); c.parentElement = this; this.children = [c]; return;
        }
        if (this._html.includes('clip-header')) {
          const hdr = makeNode('div'); hdr.className = 'clip-header'; hdr.parentElement = this;
          const tools = makeNode('div'); tools.className = 'clip-tools'; tools.parentElement = this;
          this._tools = tools;
          if (this._html.includes('<canvas>')) {
            const c = makeCanvas(); c.parentElement = this;
            this.children = [hdr, c, tools];
          } else {
            this.children = [hdr, tools];
          }
        }
      },
      get outerHTML() { return this._html; },
      set outerHTML(v) { this._html = String(v ?? ''); },
      get firstElementChild() { return this.children[0] || null; },
      get lastElementChild() { return this.children[this.children.length - 1] || null; },
      get nextElementSibling() {
        if (!this.parentElement) return null;
        const i = this.parentElement.children.indexOf(this);
        return i >= 0 ? (this.parentElement.children[i + 1] || null) : null;
      },
      appendChild(c) { c.parentElement = this; this.children.push(c); return c; },
      insertBefore(c, ref) {
        if (c.parentElement) {
          const prev = c.parentElement.children.indexOf(c);
          if (prev >= 0) c.parentElement.children.splice(prev, 1);
        }
        c.parentElement = this;
        const i = ref ? this.children.indexOf(ref) : -1;
        if (i >= 0) this.children.splice(i, 0, c); else this.children.push(c);
        return c;
      },
      remove() {
        if (!this.parentElement) return;
        const i = this.parentElement.children.indexOf(this);
        if (i >= 0) this.parentElement.children.splice(i, 1);
        this.parentElement = null;
      },
      insertAdjacentHTML(pos, h) {
        stats.insertAdjacentCalls++;
        if (pos === 'beforeend' && h) {
          const band = makeNode('div'); band._html = String(h);
          this.appendChild(band);
        }
      },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      removeAttribute(k) { delete this.attributes[k]; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, evt) {
        for (const fn of listeners.get(type) || []) fn(evt);
      },
      setPointerCapture(pid) { this._capturedPointer = pid; },
      closest() { return null; },
      matches() { return false; },
      showModal() { this.open = true; },
      close() { this.open = false; },
      getBoundingClientRect() {
        return { left: editorLeft, top: 0, right: editorLeft + viewportWidth + 220, bottom: editorHeight, width: viewportWidth + 220, height: editorHeight };
      },
      querySelector(sel) {
        if (sel === 'canvas') return this.children.find(c => c.tagName === 'CANVAS') || null;
        if (sel === '.clip-tools') return this._tools || null;
        return null;
      },
      querySelectorAll() { stats.querySelectorAllCalls++; return []; }
    };
    node.classList = makeClassList(node);
    return node;
  }

  const elements = new Map(elementIds.map(id => [id, makeNode('div', id)]));
  const el = id => { assert.ok(elements.has(id), `Missing element ${id}`); return elements.get(id); };
  el('rate').value = '1';
  el('zoom').value = '50';
  el('silenceDuration').value = '1';
  el('cursorSnap').checked = true;
  el('segmentMagnet').checked = true;
  el('transcript').insertAdjacentHTML = undefined;
  el('cloudSyncBanner').hidden = true;
  el('ipadLocalAudioBanner').hidden = true;
  el('spaciousTopMenu').hidden = true;
  el('spaciousTopMenu').offsetHeight = 42;
  el('timelineHScrollWrap').offsetHeight = 22;
  el('timelineScroll').clientWidth = viewportWidth;
  el('timelineScroll').getBoundingClientRect = () => ({
    left: timelineLeft, right: timelineLeft + viewportWidth, top: timelineTop, bottom: timelineTop + 340, width: viewportWidth, height: 340
  });
  el('timeline').getBoundingClientRect = () => ({
    left: timelineLeft - el('timelineScroll').scrollLeft,
    right: timelineLeft - el('timelineScroll').scrollLeft + Math.max(viewportWidth, parseFloat(el('timeline').style.width) || viewportWidth),
    top: timelineTop,
    bottom: timelineTop + (parseFloat(el('timeline').style.height) || 340)
  });

  const editorNode = makeNode('main');
  editorNode.className = 'editor';
  editorNode.clientHeight = editorHeight;
  editorNode.getBoundingClientRect = () => ({
    left: editorLeft, top: 0, right: editorLeft + 1220, bottom: editorHeight, width: 1220, height: editorHeight
  });
  const transportNode = makeNode('footer'); transportNode.offsetHeight = 116;
  const selBarNode = makeNode('div'); selBarNode.offsetHeight = 46;
  const tracksContainer = makeNode('div');
  tracksContainer.clientHeight = 360;
  tracksContainer.scrollHeight = 360;
  tracksContainer.clientWidth = 1190;
  tracksContainer.getBoundingClientRect = () => ({ left: editorLeft + 12, right: editorLeft + 1204, top: timelineTop, bottom: timelineTop + 360, width: 1192, height: 360 });
  const workspaceNode = makeNode('div');
  const libraryAside = makeNode('aside');

  const updateDynamicLanes = () => {
    const list = el('timeline').children.filter(c => c.classList?.contains('lane'));
    let y = timelineTop + 32;
    for (const lane of list) {
      const h = parseFloat(lane.style.height) || 142;
      const top = y, bottom = y + h;
      lane.getBoundingClientRect = () => ({ left: timelineLeft, right: timelineLeft + viewportWidth, top, bottom, width: viewportWidth, height: h });
      y = bottom + 12;
    }
    return list;
  };

  const windowObj = {
    innerWidth: 1440,
    innerHeight: editorHeight,
    devicePixelRatio: 2,
    addEventListener() {},
    getSelection: () => ({ isCollapsed: true, toString: () => '', removeAllRanges() {} }),
    webkit: {
      messageHandlers: {
        studio: {
          postMessage(msg) {
            const result = msg.action === 'appInfo' ? { name: 'Two Of Coins Studio', version: '4.0.3', platform, language: 'en' } : {};
            queueMicrotask(() => windowObj.nativeResult(msg.id, structuredClone(result), null));
          }
        }
      }
    }
  };
  const docObj = {
    activeElement: null,
    documentElement: makeNode('html'),
    body: makeNode('body'),
    getElementById: el,
    addEventListener() {},
    createElement: tag => makeNode(tag),
    querySelectorAll: sel => sel === '.lane' ? updateDynamicLanes() : [],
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
    StudioCore: core, StudioReview: review, StudioCutTiming: timing,
    window: windowObj, document: docObj, console, Math, Date, Map, Set, WeakMap, Array, Object, Number, String, Boolean, JSON, Promise, RegExp, Error, Float32Array, Uint16Array, ArrayBuffer,
    confirm: () => true,
    CSS: { escape: s => s },
    setTimeout: (fn, ms) => { const id = timerId++; timers.push({ id, fn, ms, cleared: false }); return id; },
    clearTimeout: id => { const t = timers.find(x => x.id === id); if (t) t.cleared = true; },
    requestAnimationFrame: fn => fn()
  });
  vm.runInContext(i18nScript, ctx, { filename: 'i18n.js' });
  ctx.StudioI18n = windowObj.StudioI18n;
  vm.runInContext(appScript, ctx, { filename: 'app.js' });

  return {
    el, editorNode, tracksContainer, stats, updateDynamicLanes,
    resetStats() { for (const k of Object.keys(stats)) stats[k] = 0; },
    flushTimers() { for (const t of timers.splice(0)) if (!t.cleared && (t.ms || 0) <= 250) t.fn(); },
    load(proj) { ctx._fixture = structuredClone(proj); vm.runInContext('loadProject({ project: _fixture, directory: "/tmp/test" })', ctx); },
    eval: expr => vm.runInContext(expr, ctx),
    read: expr => JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, ctx)),
    xFor(sec) { return timelineLeft + sec * vm.runInContext('scale', ctx) - el('timelineScroll').scrollLeft; }
  };
}

function makeLargeMergedProject(countPerTrack = 450) {
  const duration = countPerTrack * 4;
  const peaks0 = new Float32Array(duration * 20);
  const peaks1 = new Float32Array(duration * 20);
  for (let i = 0; i < peaks0.length; i++) {
    peaks0[i] = 0.25 + 0.4 * Math.abs(Math.sin(i * 0.05));
    peaks1[i] = 0.2 + 0.45 * Math.abs(Math.cos(i * 0.04));
  }
  const words0 = [], words1 = [];
  for (let t = 0; t < Math.min(duration, 600); t += 0.6) {
    words0.push({ id: 'w0_' + words0.length, text: '你好', start: t, end: t + 0.4 });
    words1.push({ id: 'w1_' + words1.length, text: 'world', start: t + 0.2, end: t + 0.5 });
  }
  const clips = [];
  for (let i = 0; i < countPerTrack; i++) {
    const s0 = i * 4;
    clips.push({ id: 'a' + i, track: 0, sourceId: 's0', sourceStart: s0, start: s0, duration: 3.5, muted: i % 6 === 0 });
    clips.push({ id: 'b' + i, track: 1, sourceId: 's1', sourceStart: s0 + 0.4, start: s0 + 0.4, duration: 3.4, muted: i % 8 === 0 });
  }
  return {
    version: 3,
    name: 'Large Merged Episode',
    mode: 'multispeaker',
    sync: { locked: true, method: 'aligned', collapsedRanges: [], insertedGaps: [] },
    sources: [
      { id: 's0', name: 'Alice.wav', path: '/tmp/a.wav', duration, peaks: peaks0, words: words0 },
      { id: 's1', name: 'Bob.wav', path: '/tmp/b.wav', duration, peaks: peaks1, words: words1 }
    ],
    tracks: [
      { id: 0, name: 'Alice', role: 'speaker', sourceId: 's0', syncOffset: 0, color: '#87b9c8', gain: 1, muted: false, solo: false, includeInExport: true },
      { id: 1, name: 'Bob', role: 'speaker', sourceId: 's1', syncOffset: 0, color: '#d9a46c', gain: 1, muted: false, solo: false, includeInExport: true }
    ],
    collapsedTrackGroups: [{ id: 'g1', name: 'Alice + Bob', trackIds: [0, 1], color: '#87b9c8', gain: 1, muted: false }],
    clips
  };
}

test('merged track switches to dense overview when zoomed out and shared wave strip at medium zoom with zero scroll DOM churn', () => {
  const ui = createHarness();
  ui.load(makeLargeMergedProject(450));
  const combinedLane = ui.updateDynamicLanes().find(l => l.dataset.collapsedGroup === 'g1');
  assert.ok(combinedLane, 'Combined lane should be mounted');

  // 1) Zoom in first, then Fit / zoomed out -> dense overview: single overview canvas, 0 clip DOM elements
  ui.eval('zoomToSeconds(20)');
  ui.resetStats();
  ui.eval('fit()');
  const fitClipNodes = combinedLane.children.filter(c => c.dataset?.clip);
  const fitOverview = combinedLane.children.find(c => c.className === 'lane-overview');
  assert.equal(fitClipNodes.length, 0, 'Zoomed-out merged track must render 0 DOM clip nodes in dense overview mode');
  assert.ok(fitOverview, 'Dense overview layer must be mounted on zoomed-out merged track');
  assert.ok(ui.stats.strokeCalls > 0 && ui.stats.fillRectCalls > 0, 'Dense overview canvas must draw segment backgrounds and combined waveform');

  // Calling renderTimeline again with unchanged state hits lane signature cache (0 redraws)
  ui.resetStats();
  ui.eval('renderTimeline({ layout: false })');
  assert.equal(ui.stats.strokeCalls, 0, 'Unchanged renderTimeline must skip combined lane via signature memoization');
  assert.equal(ui.stats.fillRectCalls, 0);

  // 2) Scrolling 25 steps while zoomed out (~500+ segments visible) uses overscan cache with 0 caption rebuilds & 0 qsa
  ui.eval('applyZoom(22)');
  ui.resetStats();
  for (let i = 1; i <= 25; i++) {
    ui.el('timelineScroll').scrollLeft = i * 24;
    ui.eval('renderTimeline({ layout: false, scrollOnly: true })');
  }
  assert.equal(combinedLane.children.filter(c => c.dataset?.clip).length, 0, 'Still dense overview while scrolling zoomed out');
  assert.equal(ui.stats.canvasesCreated, 0, 'Scrolling zoomed out must allocate 0 new canvases');
  assert.equal(ui.stats.insertAdjacentCalls, 0, 'Scrolling zoomed out must perform 0 DOM caption rebuilds');
  assert.equal(ui.stats.querySelectorAllCalls, 0, 'Scrolling zoomed out must perform 0 querySelectorAll scans');
  assert.ok(ui.stats.strokeCalls <= 8, `Overscan cache should keep stroke redraws tiny across 600px scroll (got ${ui.stats.strokeCalls})`);

  // 3) Clicking a segment in dense mode still hit-tests accurately via binary search and mounts only that 1 selected segment
  ui.el('timelineScroll').scrollLeft = 0;
  ui.eval('renderTimeline({ layout: false });');
  const segCount = ui.read("collapsedSegmentsFor('g1').length");
  assert.ok(segCount > 500);
  const targetSeg = ui.read("collapsedSegmentsFor('g1')[100]");
  const hitAtMid = ui.read(`collapsedSegmentAtPoint('g1', ${(targetSeg.start + targetSeg.end) / 2})`);
  assert.equal(hitAtMid.id, targetSeg.id, 'Binary-search collapsedSegmentAtPoint must find exact segment in dense mode');
  ui.eval(`setSingleSelectedClip(${JSON.stringify(targetSeg.id)}); renderTimeline({ layout: false });`);
  const denseSelectedNodes = combinedLane.children.filter(c => c.dataset?.clip);
  assert.equal(denseSelectedNodes.length, 1, 'Dense mode mounts only the single selected segment on top of overview');
  assert.equal(denseSelectedNodes[0].dataset.clip, targetSeg.id);
  ui.eval('clearSelection(); renderTimeline({ layout: false });');

  // 4) Medium zoom (140s visible, ~45 segments) -> shared wave strip mode (1 shared canvas, no per-segment canvases)
  ui.eval('zoomToSeconds(140)');
  assert.equal(combinedLane.classList.contains('shared-wave'), true, 'Medium zoom on large merged track enables shared-wave strip mode');
  const stripLayer = combinedLane.children.find(c => c.className === 'lane-wave');
  assert.ok(stripLayer, 'Shared lane-wave layer should be mounted');
  const stripClips = combinedLane.children.filter(c => c.dataset?.clip);
  assert.ok(stripClips.length > 20 && stripClips.length < 80, `Expected medium-zoom visible segments (got ${stripClips.length})`);
  assert.equal(stripClips.some(c => c.combinedView?.canvas), false, 'Unselected segments in shared-wave strip mode must not own per-segment canvases');

  // 5) Small scroll steps in strip mode reuse overscan wave canvas and skip already-rendered full segments
  ui.resetStats();
  for (let i = 1; i <= 10; i++) {
    ui.el('timelineScroll').scrollLeft = i * 24;
    ui.eval('renderTimeline({ layout: false, scrollOnly: true })');
  }
  assert.equal(ui.stats.canvasesCreated, 0, 'Scrolling in strip mode allocates 0 new canvases');
  assert.ok(ui.stats.strokeCalls <= 4, `Overscan wave strip should rarely redraw over 240px scroll (got ${ui.stats.strokeCalls})`);

  // 6) Zoom-out sweep (18 steps) creates 0 per-segment canvases and keeps canvas resizes minimal
  ui.eval('zoomToSeconds(15)');
  ui.resetStats();
  for (let i = 0; i < 18; i++) {
    ui.eval(`applyZoom(${76 - i * 3.5})`);
  }
  assert.equal(ui.stats.canvasesCreated, 0, 'Zoom-out sweep must reuse shared/overview canvas instead of allocating per-segment canvases');
  assert.ok(ui.stats.canvasResizes <= 6, `Zoom-out sweep must keep canvas resizes tiny (got ${ui.stats.canvasResizes})`);
});

test('empty-space marquee selection works from above, below, and left of merged and separate tracks without clipping', () => {
  const ui = createHarness({ editorHeight: 960, editorLeft: 236, timelineLeft: 440, timelineTop: 260, viewportWidth: 1000 });
  ui.load({
    version: 3,
    name: 'Empty Space Marquee Test',
    mode: 'multispeaker',
    sync: { locked: true, method: 'aligned', collapsedRanges: [], insertedGaps: [] },
    sources: [
      { id: 's0', name: 'Alice.wav', path: '/tmp/a.wav', duration: 60, peaks: Array(300).fill(0.4) },
      { id: 's1', name: 'Bob.wav', path: '/tmp/b.wav', duration: 60, peaks: Array(300).fill(0.5) }
    ],
    tracks: [
      { id: 0, name: 'Alice', role: 'speaker', sourceId: 's0', syncOffset: 0, color: '#87b9c8', gain: 1, muted: false, solo: false, includeInExport: true },
      { id: 1, name: 'Bob', role: 'speaker', sourceId: 's1', syncOffset: 0, color: '#d9a46c', gain: 1, muted: false, solo: false, includeInExport: true }
    ],
    collapsedTrackGroups: [{ id: 'g1', name: 'Alice + Bob', trackIds: [0, 1], color: '#87b9c8', gain: 1, muted: false }],
    clips: [
      { id: 'a0', track: 0, sourceId: 's0', sourceStart: 0, start: 0, duration: 8 },
      { id: 'a1', track: 0, sourceId: 's0', sourceStart: 10, start: 10, duration: 8 },
      { id: 'a2', track: 0, sourceId: 's0', sourceStart: 20, start: 20, duration: 8 },
      { id: 'b0', track: 1, sourceId: 's1', sourceStart: 0, start: 0, duration: 8 },
      { id: 'b1', track: 1, sourceId: 's1', sourceStart: 10, start: 10, duration: 8 },
      { id: 'b2', track: 1, sourceId: 's1', sourceStart: 20, start: 20, duration: 8 }
    ]
  });

  ui.eval('zoomToSeconds(40)');
  const lanes = ui.updateDynamicLanes();
  assert.equal(lanes.length, 1);
  const laneRect = lanes[0].getBoundingClientRect();
  assert.equal(ui.editorNode.classList.contains('spacious-layout'), true);

  const emptyEditorTarget = { closest: () => null };

  // 1) Start drag in empty space ABOVE the merged track (y = 110, well above timelineTop=260) and drag down into track across [9s..22s]
  let prevented = false;
  ui.editorNode.dispatch('pointerdown', {
    button: 0, pointerId: 101, clientX: ui.xFor(9), clientY: 110, target: emptyEditorTarget,
    preventDefault() { prevented = true; }
  });
  assert.equal(prevented, true, 'Empty-space pointerdown prevents native text selection');
  assert.equal(ui.editorNode._capturedPointer, 101, 'Editor captures pointer for empty-space marquee drag');

  // Move horizontally while still above track -> marquee box visible at top=110, nothing selected yet
  ui.editorNode.dispatch('pointermove', { pointerId: 101, clientX: ui.xFor(22), clientY: 160 });
  assert.equal(ui.el('marqueeBox').hidden, false, 'Marquee box visible in empty space above track');
  assert.equal(parseFloat(ui.el('marqueeBox').style.top), 110, 'Marquee box top is NOT clamped to timeline ruler');
  assert.deepEqual(ui.read('selectedClipIds()'), [], 'Box entirely above track selects nothing');

  // Continue dragging DOWN into the merged track -> selects segments [10..18] and [20..28]
  ui.editorNode.dispatch('pointermove', { pointerId: 101, clientX: ui.xFor(22), clientY: (laneRect.top + laneRect.bottom) / 2 });
  assert.equal(ui.el('marqueeBox').hidden, false);
  const midHeight = parseFloat(ui.el('marqueeBox').style.height);
  assert.ok(midHeight > 200, `Marquee box spans from empty space into track (height=${midHeight}px)`);
  const segs = ui.read("collapsedSegmentsFor('g1')");
  assert.deepEqual(ui.read('selectedClipIds()'), [segs[1].id, segs[2].id], 'Dragging from above track selects overlapping merged segments');

  ui.editorNode.dispatch('pointerup', { pointerId: 101 });
  assert.equal(ui.el('marqueeBox').hidden, true);
  assert.deepEqual(ui.read('selectedClipIds()'), [segs[1].id, segs[2].id]);

  // 2) Single click in empty space BELOW the track clears selection
  ui.editorNode.dispatch('pointerdown', { button: 0, pointerId: 102, clientX: ui.xFor(15), clientY: 740, target: emptyEditorTarget, preventDefault() {} });
  ui.editorNode.dispatch('pointerup', { pointerId: 102 });
  ui.flushTimers();
  assert.deepEqual(ui.read('selectedClipIds()'), [], 'Single click in empty space clears selection');

  // 3) Start drag in empty space BELOW the track (y = 740, below scrollbar) and drag UP across [2s..14s]
  ui.editorNode.dispatch('pointerdown', { button: 0, pointerId: 103, clientX: ui.xFor(14), clientY: 740, target: emptyEditorTarget, preventDefault() {} });
  ui.editorNode.dispatch('pointermove', { pointerId: 103, clientX: ui.xFor(2), clientY: (laneRect.top + laneRect.bottom) / 2 });
  assert.equal(ui.el('marqueeBox').hidden, false);
  assert.deepEqual(ui.read('selectedClipIds()'), [segs[0].id, segs[1].id], 'Dragging upward from empty space below track selects merged segments');
  ui.editorNode.dispatch('pointerup', { pointerId: 103 });

  // 4) Start drag in empty space to the LEFT of scrolled timeline (above track labels, clientX=300 < timelineLeft=440)
  //    When scrolled so t=12s is at the visible left edge, dragging only inside x<440 must select NOTHING,
  //    and dragging right into the track to t=22s must NOT select hidden off-screen segment [0..8] before scrollLeft!
  const scale = ui.read('scale');
  ui.el('timelineScroll').scrollLeft = Math.round(12 * scale);
  ui.eval('clearSelection(); renderTimeline({ layout: false });');
  ui.editorNode.dispatch('pointerdown', { button: 0, pointerId: 104, clientX: 300, clientY: 110, target: emptyEditorTarget, preventDefault() {} });
  // Dragging still left of timelineScroll.left (300 -> 360 < 440) even across lane Y must not select anything or auto-scroll
  ui.editorNode.dispatch('pointermove', { pointerId: 104, clientX: 360, clientY: (laneRect.top + laneRect.bottom) / 2 });
  assert.deepEqual(ui.read('selectedClipIds()'), [], 'Dragging strictly left of visible timeline viewport must not select hidden off-screen clips');
  assert.equal(ui.el('timelineScroll').scrollLeft, Math.round(12 * scale), 'Must not auto-scroll left before entering timeline horizontally');
  // Now drag right into visible track to t=22s -> selects visible segments [10..18] (partially visible at 12..18) and [20..28], NOT off-screen [0..8]
  ui.editorNode.dispatch('pointermove', { pointerId: 104, clientX: ui.xFor(22), clientY: (laneRect.top + laneRect.bottom) / 2 });
  assert.deepEqual(ui.read('selectedClipIds()'), [segs[1].id, segs[2].id], 'Starting left of scrolled track selects only from visible left edge onward');
  ui.editorNode.dispatch('pointerup', { pointerId: 104 });

  // 5) Clicking interactive controls inside .editor (e.g. top menu, scrollbar, selection bar, buttons) must NOT start marquee
  ui.el('timelineScroll').scrollLeft = 0;
  for (const blockedSel of ['#spaciousTopMenu', '#timelineHScroll', '.selection-bar', '.transport', '.track-label-row:not(.header-spacer)', 'button']) {
    let blockedPrevented = false;
    ui.editorNode.dispatch('pointerdown', {
      button: 0, pointerId: 105, clientX: 500, clientY: 50,
      target: { closest: sel => sel.includes(blockedSel) ? {} : null },
      preventDefault() { blockedPrevented = true; }
    });
    assert.equal(blockedPrevented, false, `Control matching ${blockedSel} must not be hijacked by empty-space marquee`);
    assert.equal(ui.eval('drag'), null, `drag must remain null for ${blockedSel}`);
  }

  // 6) Expand back to 2 separate tracks -> starting drag in empty space above/below tracks selects clips across BOTH separate tracks
  ui.eval("expandCollapsedTrackGroup('g1')");
  const sepLanes = ui.updateDynamicLanes();
  assert.equal(sepLanes.length, 2);
  const bottomY = sepLanes[1].getBoundingClientRect().bottom + 80;
  ui.editorNode.dispatch('pointerdown', { button: 0, pointerId: 106, clientX: ui.xFor(9), clientY: 100, target: emptyEditorTarget, preventDefault() {} });
  ui.editorNode.dispatch('pointermove', { pointerId: 106, clientX: ui.xFor(19), clientY: bottomY });
  assert.deepEqual(ui.read('selectedClipIds()').sort(), ['a1', 'b1'], 'Empty-space drag spanning both separate tracks selects clips on both tracks');
  ui.editorNode.dispatch('pointerup', { pointerId: 106 });

  // 7) HTML & CSS placement check: #marqueeBox is a direct child of .editor (outside #timeline) and keeps transparent fill
  const timelineIdx = html.indexOf('<div id="timeline"');
  const marqueeIdx = html.indexOf('<div id="marqueeBox"');
  const emptyIdx = html.indexOf('<div id="empty"');
  assert.ok(marqueeIdx > emptyIdx && marqueeIdx > timelineIdx, '#marqueeBox must live outside #timeline under <main class="editor">');
  assert.match(css, /\.marquee-box\{[^}]*background:\s*transparent/);
  assert.match(css, /\.lane\.combined-lane\.shared-wave \.clip\.muted:not\(\.selected\):not\(\.starred\)\{filter:none/);
});
