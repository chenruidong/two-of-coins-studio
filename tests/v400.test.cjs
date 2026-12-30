const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const core = require('../Resources/web/core.js');
const review = require('../Resources/web/review.js');
const cutTiming = require('../Resources/web/cut-timing.js');
const i18n = require('../Resources/web/i18n.js');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'Resources/web/index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'Resources/web/styles.css'), 'utf8');
const appJs = fs.readFileSync(path.join(root, 'Resources/web/app.js'), 'utf8');
const elementIds = [...new Set([...html.matchAll(/id="([^"]+)"/g)].map(m => m[1]))];

function near(a, b, eps = 1e-4) {
  assert.ok(Math.abs(a - b) <= eps, `Expected ${a} ≈ ${b} (diff ${Math.abs(a - b)})`);
}

function makePeaks(duration, ampFn) {
  const count = Math.max(10, Math.round(duration * 100));
  const out = new Array(count);
  for (let i = 0; i < count; i++) out[i] = ampFn(i / 100);
  return out;
}

function makeMultiSpeakerFixture() {
  const sA = {
    id: 'sA',
    name: 'Alice.wav',
    path: '/tmp/Alice.wav',
    duration: 20,
    sampleRate: 48000,
    channels: 1,
    peaks: makePeaks(20, t => (t >= 2 && t < 18 ? 0.4 : 0.05)),
    words: [
      { id: 'wa1', text: 'AliceFirst', start: 1.0, end: 1.8 },
      { id: 'wa2', text: 'OverlapAlice', start: 4.0, end: 4.9 },
      { id: 'wa3', text: 'AliceLate', start: 12.0, end: 12.8 }
    ]
  };
  const sB = {
    id: 'sB',
    name: 'Bob.wav',
    path: '/tmp/Bob.wav',
    duration: 20,
    sampleRate: 48000,
    channels: 1,
    peaks: makePeaks(20, t => (t >= 3 && t < 15 ? 0.3 : 0.02)),
    words: [
      { id: 'wb1', text: 'BobStart', start: 1.2, end: 1.9 },
      { id: 'wb2', text: 'OverlapBob', start: 4.1, end: 4.8 },
      { id: 'wb3', text: 'BobLate', start: 13.0, end: 13.7 }
    ]
  };
  const sM = {
    id: 'sM',
    name: 'Music.wav',
    path: '/tmp/Music.wav',
    duration: 20,
    sampleRate: 48000,
    channels: 2,
    peaks: makePeaks(20, () => 0.25),
    words: []
  };
  return core.validate({
    version: 2,
    name: 'V4 Test Episode',
    mode: 'multispeaker',
    sync: { locked: true, method: 'aligned', referenceSourceId: null },
    tracks: [
      { id: 0, name: 'Alice', role: 'speaker', color: '#87b9c8', sourceId: 'sA', syncOffset: 0, gain: 1 },
      { id: 1, name: 'Bob', role: 'speaker', color: '#c8a96e', sourceId: 'sB', syncOffset: 0, gain: 1 },
      { id: 2, name: 'Music', role: 'music', color: '#9cc48a', gain: 1 }
    ],
    sources: [sA, sB, sM],
    clips: [
      { id: 'a1', sourceId: 'sA', sourceStart: 0, duration: 8, start: 0, track: 0, fadeIn: 0, fadeOut: 0, gain: 1 },
      { id: 'a2', sourceId: 'sA', sourceStart: 8, duration: 12, start: 8, track: 0, fadeIn: 0, fadeOut: 0, gain: 1 },
      { id: 'b1', sourceId: 'sB', sourceStart: 0, duration: 8, start: 0, track: 1, fadeIn: 0, fadeOut: 0, gain: 1 },
      { id: 'b2', sourceId: 'sB', sourceStart: 8, duration: 12, start: 8, track: 1, fadeIn: 0, fadeOut: 0, gain: 1 },
      { id: 'm1', sourceId: 'sM', sourceStart: 0, duration: 10, start: 0, track: 2, fadeIn: 0, fadeOut: 0, gain: 1 }
    ]
  });
}

function makeSimpleHtmlButton(attrs = {}) {
  const dataset = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      dataset[camel] = String(v);
    }
  }
  return {
    dataset,
    disabled: Boolean(attrs.disabled),
    closest(sel) {
      if (sel === '[data-segment-action]' && dataset.segmentAction) return this;
      if (sel === '[data-track-action]' && dataset.trackAction) return this;
      if (sel === '[data-collapse-selected-tracks]' && dataset.collapseSelectedTracks) return this;
      if (sel === '[data-expand-group]' && dataset.expandGroup) return this;
      if (sel === '[data-group-label]' && dataset.groupLabel) return this;
      if (sel === '[data-collapsed-group]' && dataset.collapsedGroup) return this;
      if (sel === '[data-track-label]' && dataset.trackLabel) return this;
      if (sel === '.track-label-row' && attrs.isTrackRow) return this;
      if (sel === 'button,input,select,a') return attrs.isButton ? this : null;
      return null;
    }
  };
}

function createV400Harness(initialProject) {
  const callbacks = new Map();
  const nativeCalls = [];
  const canvasDrawLog = new WeakMap();

  function makeClassList(node) {
    const classes = () => new Set((node.className || '').split(/\s+/).filter(Boolean));
    return {
      add(...names) { const s = classes(); names.forEach(n => s.add(n)); node.className = [...s].join(' '); },
      remove(...names) { const s = classes(); names.forEach(n => s.delete(n)); node.className = [...s].join(' '); },
      toggle(name, force) { const s = classes(); const on = force === undefined ? !s.has(name) : !!force; if (on) s.add(name); else s.delete(name); node.className = [...s].join(' '); return on; },
      contains(name) { return classes().has(name); }
    };
  }

  function makeCanvas() {
    const strokes = [];
    let currentLine = null;
    const ctx = {
      strokeStyle: '',
      lineWidth: 1,
      scale() {},
      clearRect() { strokes.length = 0; },
      beginPath() { currentLine = []; },
      moveTo(x, y) { if (currentLine) currentLine.push({ op: 'M', x, y }); },
      lineTo(x, y) { if (currentLine) currentLine.push({ op: 'L', x, y }); },
      stroke() { if (currentLine && currentLine.length) strokes.push({ style: this.strokeStyle, pts: currentLine }); currentLine = null; }
    };
    const canvas = { style: {}, width: 0, height: 0, getContext: () => ctx };
    canvasDrawLog.set(canvas, strokes);
    return canvas;
  }

  function parseHtmlWords(htmlStr) {
    const words = [];
    for (const m of (htmlStr || '').matchAll(/data-word-key="([^"]+)"/g)) {
      const n = makeNode('button');
      n.dataset.wordKey = m[1];
      words.push(n);
    }
    return words;
  }

  function makeNode(tag = 'div') {
    const listeners = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      style: { setProperty(k, v) { this[k] = v; } },
      dataset: {},
      className: '',
      textContent: '',
      value: '',
      hidden: false,
      disabled: false,
      checked: false,
      scrollLeft: 0,
      scrollTop: 0,
      clientWidth: 1000,
      offsetWidth: 260,
      offsetHeight: 220,
      children: [],
      attributes: {},
      _canvas: null,
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k]; },
      removeAttribute(k) { delete this.attributes[k]; },
      setPointerCapture() {},
      releasePointerCapture() {},
      addEventListener(type, fn) { listeners.set(type, fn); },
      dispatch(type, evt) { const fn = listeners.get(type); if (fn) fn(evt); },
      closest(sel) {
        const parts = sel.split(',').map(s => s.trim());
        let cur = this;
        while (cur) {
          for (const p of parts) {
            if (p === '.lane' && cur.classList?.contains('lane')) return cur;
            if (p === '[data-clip]' && cur.dataset?.clip) return cur;
            if (p === '[data-move-bar]' && cur.dataset?.moveBar) return cur;
            if (p === '[data-group-move-bar]' && cur.dataset?.groupMoveBar) return cur;
            if (p === '[data-edge-handle]' && cur.dataset?.edgeHandle) return cur;
            if (p === '[data-word-key]' && cur.dataset?.wordKey) return cur;
            if (p === '[data-lane-key]' && cur.dataset?.laneKey != null) return cur;
            if (p === '[data-track-label]' && cur.dataset?.trackLabel != null) return cur;
            if (p === '[data-group-label]' && cur.dataset?.groupLabel != null) return cur;
            if (p === '[data-collapsed-group]' && cur.dataset?.collapsedGroup != null) return cur;
            if (p === '.track-label-row' && cur.classList?.contains('track-label-row')) return cur;
          }
          cur = cur.parentElement;
        }
        return null;
      },
      matches() { return false; },
      appendChild(child) { this.children.push(child); child.parentElement = this; return child; },
      insertBefore(child, ref) {
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        child.parentElement = this;
        return child;
      },
      remove() {
        if (this.parentElement) {
          const i = this.parentElement.children.indexOf(this);
          if (i >= 0) this.parentElement.children.splice(i, 1);
        }
      },
      querySelector(sel) {
        if (sel === 'canvas') {
          if (!this._canvas) this._canvas = makeCanvas();
          return this._canvas;
        }
        if (sel === '.clip-caption-band') {
          return this.children.find(c => c.classList?.contains('clip-caption-band')) || null;
        }
        return null;
      },
      querySelectorAll(sel) {
        if (sel === '[data-word-key]') return parseHtmlWords(this.html);
        return [];
      },
      getContext: () => makeCanvas().getContext(),
      showModal() { this.open = true; },
      close() { this.open = false; },
      getBoundingClientRect() { return { left: 100, right: 1100, top: 0, bottom: 600 }; },
      set innerHTML(v) { this.html = v; this.children = []; },
      get innerHTML() { return this.html || ''; }
    };
    node.classList = makeClassList(node);
    return node;
  }

  const elements = new Map(elementIds.map(id => [id, makeNode()]));
  const el = id => { assert.ok(elements.has(id), `Unknown element ${id}`); return elements.get(id); };
  el('rate').value = '1';
  el('silenceDuration').value = '1';
  el('silenceThresholdDb').value = '-40';
  el('silenceKeepGap').value = '0.35';
  el('silenceInPlaceThresholdDb').value = '-40';
  el('silenceInPlaceKeepGap').value = '0.35';
  el('subtitleFormat').value = 'txt';
  el('cursorSnap').checked = true;
  el('segmentMagnet').checked = true;
  el('timeline').getBoundingClientRect = () => ({ left: 100 - el('timelineScroll').scrollLeft, top: 0, right: 1100, bottom: 600 });

  const tracksContainer = makeNode();

  function parseTrackLabelRows() {
    const htmlStr = el('trackLabels').innerHTML || '';
    if (!el('trackLabels')._rows || el('trackLabels')._lastHtml !== htmlStr) {
      el('trackLabels')._lastHtml = htmlStr;
      const rows = [];
      for (const m of htmlStr.matchAll(/<div class="([^"]*track-label-row[^"]*)"[^>]*>/g)) {
        const tag = m[0];
        if (tag.includes('header-spacer')) continue;
        const r = makeNode('div');
        r.className = m[1];
        const tl = tag.match(/data-track-label="([^"]+)"/);
        const gl = tag.match(/data-group-label="([^"]+)"/);
        const cg = tag.match(/data-collapsed-group="([^"]+)"/);
        const lk = tag.match(/data-lane-key="([^"]+)"/);
        if (tl) r.dataset.trackLabel = tl[1];
        if (gl) r.dataset.groupLabel = gl[1];
        if (cg) r.dataset.collapsedGroup = cg[1];
        if (lk) r.dataset.laneKey = lk[1];
        rows.push(r);
      }
      el('trackLabels')._rows = rows;
    }
    return el('trackLabels')._rows;
  }

  function updateDynamicLanes() {
    const list = el('timeline').children.filter(c => c.classList?.contains('lane'));
    let y = 32;
    for (const lane of list) {
      const h = parseInt(lane.style.height, 10) || 142;
      const top = y;
      lane.getBoundingClientRect = () => ({ top, bottom: top + h });
      y += h + 12;
    }
    return list;
  }

  const document = {
    documentElement: { lang: 'en' },
    activeElement: null,
    getElementById: id => elements.get(id) || null,
    createElement: tag => makeNode(tag),
    querySelector: sel => {
      if (sel === '.tracks-container') return tracksContainer;
      if (sel === 'dialog[open]') return null;
      if (sel === '[name="format"]:checked') return { value: 'wav' };
      const mTrack = sel.match(/^\[data-track-label="([^"]+)"\]$/);
      if (mTrack) return parseTrackLabelRows().find(r => r.dataset.trackLabel === mTrack[1]) || null;
      const mGroup = sel.match(/^\[data-group-label="([^"]+)"\]$/);
      if (mGroup) return parseTrackLabelRows().find(r => r.dataset.groupLabel === mGroup[1]) || null;
      return null;
    },
    querySelectorAll: sel => {
      if (sel === '.lane') return updateDynamicLanes();
      if (sel === '[data-track-label]') return parseTrackLabelRows().filter(r => r.dataset.trackLabel != null);
      if (sel === '[data-group-label]') return parseTrackLabelRows().filter(r => r.dataset.groupLabel != null);
      if (sel === '[data-collapsed-group]') return parseTrackLabelRows().filter(r => r.dataset.collapsedGroup != null);
      return [];
    },
    addEventListener: (event, fn) => callbacks.set(event, fn)
  };

  const windowObj = {
    innerWidth: 1400,
    innerHeight: 900,
    devicePixelRatio: 1,
    addEventListener() {},
    getSelection: () => ({ isCollapsed: true, toString: () => '', removeAllRanges() {} }),
    webkit: {
      messageHandlers: {
        studio: {
          postMessage(msg) {
            nativeCalls.push(msg);
            if (msg.action === 'appInfo') queueMicrotask(() => windowObj.nativeResult(msg.id, { language: 'en', hideExportAckPrompt: true }, null));
            else if (msg.action === 'recentProjects') queueMicrotask(() => windowObj.nativeResult(msg.id, { projects: [] }, null));
            else if (msg.action === 'exportAudio') queueMicrotask(() => windowObj.nativeResult(msg.id, { path: '/tmp/out.wav' }, null));
            else if (msg.action === 'cutActivity') {
              const res = { windows: msg.payload.ranges.map(r => ({ start: r.start, step: 0.01, rms: Array(Math.max(1, Math.ceil((r.end - r.start) / 0.01))).fill(0.12) })) };
              queueMicrotask(() => windowObj.nativeResult(msg.id, res, null));
            }
            else queueMicrotask(() => windowObj.nativeResult(msg.id, {}, null));
          }
        }
      }
    }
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
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
    queueMicrotask
  });
  vm.runInContext(appJs, context);
  windowObj.setProject = proj => {
    context.__initProj = proj;
    vm.runInContext('loadProject({ project: __initProj }); scale = 40; render();', context);
  };
  if (initialProject) windowObj.setProject(initialProject);

  function pressKey(key, mods = {}) {
    const fn = callbacks.get('keydown');
    if (fn) fn({ key, metaKey: !!mods.meta, ctrlKey: !!mods.ctrl, shiftKey: !!mods.shift, altKey: !!mods.alt, target: makeNode('div'), preventDefault() {} });
  }

  function clickTrackCard(laneKey, { shift = false } = {}) {
    const rows = parseTrackLabelRows();
    const row = rows.find(r => r.dataset.laneKey === String(laneKey));
    assert.ok(row, `Track row ${laneKey} not found`);
    el('trackLabels').onclick({ target: row, shiftKey: shift, preventDefault() {} });
  }

  function rightClickTrackCard(laneKey) {
    const rows = parseTrackLabelRows();
    const row = rows.find(r => r.dataset.laneKey === String(laneKey));
    assert.ok(row, `Track row ${laneKey} not found`);
    el('trackLabels').oncontextmenu({ target: row, clientX: 60, clientY: 120, preventDefault() {} });
    return el('trackContextMenu').innerHTML;
  }

  function clickTrackMenuAction(action) {
    const htmlStr = el('trackContextMenu').innerHTML;
    assert.ok(htmlStr.includes(`data-track-action="${action}"`), `Track menu missing action "${action}": ${htmlStr}`);
    el('trackContextMenu').onclick({ target: makeSimpleHtmlButton({ 'data-track-action': action, isButton: true }) });
  }

  function rightClickClip(clipId) {
    const fakeClip = makeNode('div');
    fakeClip.dataset.clip = clipId;
    el('timeline').oncontextmenu({ target: fakeClip, clientX: 240, clientY: 100, preventDefault() {} });
    return el('segmentContextMenu').innerHTML;
  }

  function clickSegmentMenuAction(action, extraAttrs = {}) {
    const htmlStr = el('segmentContextMenu').innerHTML;
    assert.ok(htmlStr.includes(`data-segment-action="${action}"`), `Segment menu missing action "${action}": ${htmlStr}`);
    el('segmentContextMenu').onclick({ target: makeSimpleHtmlButton({ 'data-segment-action': action, ...extraAttrs, isButton: true }) });
  }

  return {
    el,
    context,
    nativeCalls,
    canvasDrawLog,
    project: () => vm.runInContext('project', context),
    read: expr => vm.runInContext(expr, context),
    run: code => vm.runInContext(code, context),
    lanes: () => updateDynamicLanes(),
    trackLabelRows: () => parseTrackLabelRows(),
    laneClips: lane => lane.children.filter(c => c.classList?.contains('clip')),
    pressKey,
    clickTrackCard,
    rightClickTrackCard,
    clickTrackMenuAction,
    rightClickClip,
    clickSegmentMenuAction
  };
}

test('v4.0.0 core: inspectMergeSelection & mergeClips combine contiguous segments and reject discontinuities', () => {
  // Single track with 3 contiguous clips split from one recording
  const base = core.validate({
    version: 2,
    name: 'Merge Test',
    mode: 'single',
    sources: [
      { id: 's1', name: 'A.wav', path: '/tmp/A.wav', duration: 30 },
      { id: 's2', name: 'B.wav', path: '/tmp/B.wav', duration: 10 }
    ],
    clips: [
      { id: 'c1', sourceId: 's1', sourceStart: 0, duration: 5, start: 0, track: 0, fadeIn: 0.2, fadeOut: 0.1, gain: 1.2, muted: false },
      { id: 'c2', sourceId: 's1', sourceStart: 5, duration: 5, start: 5, track: 0, fadeIn: 0.1, fadeOut: 0.1, gain: 1.0, muted: true, starred: true },
      { id: 'c3', sourceId: 's1', sourceStart: 10, duration: 5, start: 10, track: 0, fadeIn: 0.05, fadeOut: 0.3, gain: 0.9, muted: false },
      { id: 'c4', sourceId: 's1', sourceStart: 18, duration: 5, start: 15, track: 0, fadeIn: 0, fadeOut: 0, gain: 1.0 },
      { id: 'c5', sourceId: 's2', sourceStart: 0, duration: 5, start: 20, track: 0, fadeIn: 0, fadeOut: 0, gain: 1.0 },
      { id: 'sil1', kind: 'silence', sourceId: null, sourceStart: 0, duration: 2, start: 25, track: 0, fadeIn: 0, fadeOut: 0, gain: 1.0 },
      { id: 'sil2', kind: 'silence', sourceId: null, sourceStart: 0, duration: 3, start: 27, track: 0, fadeIn: 0, fadeOut: 0, gain: 1.0 },
      { id: 'm1', sourceId: 's2', sourceStart: 0, duration: 4, start: 0, track: 1, fadeIn: 0, fadeOut: 0, gain: 1.0 }
    ]
  });

  // 3 contiguous clips [c1, c2, c3] -> can merge into 15s clip preserving outer fades, first gain, starred, unmuted
  const ok = core.inspectMergeSelection(base, ['c3', 'c1', 'c2']);
  assert.equal(ok.canMerge, true);
  assert.equal(ok.reason, 'ok');
  const merged = core.mergeClips(base, ['c1', 'c2', 'c3']);
  assert.equal(merged.count, 3);
  const mc = merged.project.clips.find(c => c.id === merged.mergedClipId);
  assert.ok(mc);
  near(mc.start, 0);
  near(mc.sourceStart, 0);
  near(mc.duration, 15);
  near(mc.fadeIn, 0.2);
  near(mc.fadeOut, 0.3);
  near(mc.gain, 1.2);
  assert.equal(mc.starred, true);
  assert.equal(Boolean(mc.muted), false, '[active][muted][active] merges into active');

  // Two all-muted contiguous clips stay muted
  const allMuted = { ...base, clips: base.clips.map(c => (c.id === 'c1' || c.id === 'c2') ? { ...c, muted: true } : c) };
  const mergedMuted = core.mergeClips(allMuted, ['c1', 'c2']);
  assert.equal(mergedMuted.project.clips.find(c => c.id === mergedMuted.mergedClipId).muted, true);

  // Contiguous silence clips merge cleanly
  const silMerged = core.mergeClips(base, ['sil1', 'sil2']);
  const silClip = silMerged.project.clips.find(c => c.id === silMerged.mergedClipId);
  assert.equal(silClip.kind, 'silence');
  near(silClip.duration, 5);
  near(silClip.start, 25);

  // Non-contiguous (unselected c2 between c1 and c3) -> rejected
  const gap = core.inspectMergeSelection(base, ['c1', 'c3']);
  assert.equal(gap.canMerge, false);
  assert.equal(gap.reason, 'not_contiguous');
  assert.equal(gap.timelineContiguous, false);

  // Source discontinuity (c3 ends at source 15, c4 starts at source 18) -> rejected with timelineContiguous=true
  const disc = core.inspectMergeSelection(base, ['c3', 'c4']);
  assert.equal(disc.canMerge, false);
  assert.equal(disc.reason, 'source_discontinuity');
  assert.equal(disc.timelineContiguous, true);
  assert.throws(() => core.mergeClips(base, ['c3', 'c4']), /cut or reordered/);

  // Different recordings (c4 uses s1, c5 uses s2) -> rejected
  const diffSrc = core.inspectMergeSelection(base, ['c4', 'c5']);
  assert.equal(diffSrc.canMerge, false);
  assert.equal(diffSrc.reason, 'different_sources');

  // Multiple tracks -> rejected
  const multiTrack = core.inspectMergeSelection(base, ['c1', 'm1']);
  assert.equal(multiTrack.canMerge, false);
  assert.equal(multiTrack.reason, 'multiple_tracks');

  // Multi-speaker synced track merge keeps sync validation passing
  const ms = makeMultiSpeakerFixture();
  const msMerged = core.mergeClips(ms, ['a1', 'a2']);
  const aMerged = msMerged.project.clips.filter(c => c.track === 0);
  assert.equal(aMerged.length, 1);
  near(aMerged[0].duration, 20);
  near(aMerged[0].start, 0);
  near(aMerged[0].sourceStart, 0);
  assert.equal(aMerged[0].manualPosition, undefined);
});

test('v4.0.0 UI: right-click context menu & selection bar expose Merge for contiguous same-track segments with undo', () => {
  const ui = createV400Harness(makeMultiSpeakerFixture());

  // Select two contiguous segments on Alice track (a1 [0..8] + a2 [8..20])
  ui.run("setSelectedClips(['a1', 'a2']); renderTimeline({ layout: false });");
  assert.equal(ui.el('multiClipActions').hidden, false);
  assert.equal(ui.el('multiMergeBtn').hidden, false);

  const menuHtml = ui.rightClickClip('a1');
  assert.match(menuHtml, /data-segment-action="merge"/);
  assert.doesNotMatch(menuHtml, /data-segment-action="merge"[^>]*disabled/);

  // Click Merge in right-click menu
  ui.clickSegmentMenuAction('merge');
  const aliceAfter = ui.project().clips.filter(c => c.track === 0);
  assert.equal(aliceAfter.length, 1);
  near(aliceAfter[0].duration, 20);
  assert.equal(ui.read('selectedClip'), aliceAfter[0].id);
  assert.match(ui.el('toast').textContent, /Merged 2 segments into one segment/);

  // Undo restores original 2 clips
  ui.pressKey('z', { meta: true });
  assert.equal(ui.project().clips.filter(c => c.track === 0).length, 2);

  // Cross-track selection hides Merge in both menu and bar
  ui.run("setSelectedClips(['a1', 'b1']); renderTimeline({ layout: false });");
  assert.equal(ui.el('multiMergeBtn').hidden, true);
  const crossMenu = ui.rightClickClip('a1');
  assert.doesNotMatch(crossMenu, /data-segment-action="merge"/);

  // Source discontinuity (delete 1s in between so a1 [0..7] & a2 [8..20] are shifted adjacent? No, test non-contiguous gap)
  ui.run("project = StudioCore.deleteClips(project, ['a2']); project = StudioCore.validate({ ...project, clips: [...project.clips, { id: 'a3', sourceId: 'sA', sourceStart: 12, duration: 8, start: 12, track: 0, fadeIn: 0, fadeOut: 0, gain: 1 }] }); setSelectedClips(['a1', 'a3']); renderTimeline({ layout: false });");
  assert.equal(ui.el('multiMergeBtn').hidden, true);
  const gapMenu = ui.rightClickClip('a1');
  assert.doesNotMatch(gapMenu, /data-segment-action="merge"/);
});

test('v4.0.0 core: reversible track collapse preserves prior edits, propagates unified edits to all channels, and expands cleanly', () => {
  // Start with pre-collapse edits: Alice [2..4] is muted, Bob has gain 1.25 and a volumeRegion
  let p = makeMultiSpeakerFixture();
  p = core.muteProjectRanges(p, [{ start: 2, end: 4, track: 0 }]).project;
  p = core.setTrackGain(p, 1, 1.25);
  p = core.upsertTrackVolumeRegion(p, 1, { id: 'vrB', start: 0, end: 10, gain: 0.8, ramp: 0.05 });

  // Collapse Alice (0) + Bob (1)
  const col = core.collapseTrackGroup(p, [0, 1]);
  p = col.project;
  const gid = col.groupId;
  assert.equal(core.projectCollapsedGroups(p).length, 1);
  assert.equal(col.group.name, 'Alice + Bob');
  assert.deepEqual(col.group.trackIds, [0, 1]);

  // Pre-collapse Alice mute at [2..4] is preserved in underlying clips AND does not break unified segments prematurely
  const preMutedAlice = p.clips.find(c => c.track === 0 && c.muted);
  assert.ok(preMutedAlice && Math.abs(preMutedAlice.start - 2) < 1e-4 && Math.abs(preMutedAlice.duration - 2) < 1e-4);

  // Unified segments split at shared cut t=8 -> [0..8] and [8..20]
  let segs = core.collapsedGroupSegments(p, gid);
  assert.equal(segs.length, 2);
  near(segs[0].start, 0); near(segs[0].end, 8);
  near(segs[1].start, 8); near(segs[1].end, 20);

  // 1. Cut/split at t=5 applies to BOTH Alice and Bob
  p = core.splitCollapsedGroupAt(p, gid, 5).project;
  assert.ok(p.clips.some(c => c.track === 0 && Math.abs(c.start - 5) < 1e-4));
  assert.ok(p.clips.some(c => c.track === 1 && Math.abs(c.start - 5) < 1e-4));
  segs = core.collapsedGroupSegments(p, gid);
  assert.equal(segs.length, 3); // [0..5], [5..8], [8..20]

  // 2. Mute unified segment [5..8] mutes BOTH Alice and Bob in [5..8]
  p = core.setCollapsedGroupSegmentsMuted(p, gid, [segs[1]], true).project;
  assert.equal(p.clips.find(c => c.track === 0 && Math.abs(c.start - 5) < 1e-4).muted, true);
  assert.equal(p.clips.find(c => c.track === 1 && Math.abs(c.start - 5) < 1e-4).muted, true);
  segs = core.collapsedGroupSegments(p, gid);
  assert.equal(segs[1].muted, true);

  // Export renderableClips excludes BOTH the pre-collapse Alice mute [2..4] AND the combined mute [5..8]
  const expClips = core.renderableClips(p, { forExport: true });
  assert.equal(expClips.some(c => c.track === 0 && Math.abs(c.start - 2) < 1e-4), false);
  assert.equal(expClips.some(c => (c.track === 0 || c.track === 1) && Math.abs(c.start - 5) < 1e-4), false);
  assert.equal(expClips.some(c => c.track === 1 && c.start < 4 && c.start + c.duration > 2), true, 'Bob still audible during Alice-only pre-collapse mute');

  // Monitor solo for collapsed group solos BOTH underlying tracks
  const soloClips = core.renderableClips(p, { forExport: false, monitor: new Map([[`group:${gid}`, { solo: true, muted: false, gain: 1 }]]) });
  assert.ok(soloClips.some(c => c.track === 0));
  assert.ok(soloClips.some(c => c.track === 1));
  assert.equal(soloClips.some(c => c.track === 2), false, 'Music track excluded when collapsed group is soloed');

  // 3. Merge unified segments [0..5] and [5..8] -> merges across t=5 while PRESERVING Alice's pre-collapse mute [2..4]!
  p = core.setCollapsedGroupSegmentsMuted(p, gid, [segs[1]], false).project;
  segs = core.collapsedGroupSegments(p, gid);
  const mergeCheck = core.inspectCollapsedGroupMerge(p, gid, [segs[0], segs[1]]);
  assert.equal(mergeCheck.canMerge, true);
  p = core.mergeCollapsedGroupSegments(p, gid, [segs[0], segs[1]]).project;
  assert.equal(p.clips.some(c => c.track === 0 && c.muted && Math.abs(c.start - 2) < 1e-4 && Math.abs(c.duration - 2) < 1e-4), true, 'Pre-collapse Alice mute preserved across unified merge');
  assert.equal(p.clips.filter(c => c.track === 1 && c.start < 8).length, 1, 'Bob [0..5]+[5..8] merged cleanly back into [0..8]');

  // 4. Delete unified segment [8..20] removes it across BOTH Alice and Bob, then move [0..8] by +2s across BOTH
  segs = core.collapsedGroupSegments(p, gid);
  assert.equal(segs.length, 2); // [0..8], [8..20]
  p = core.deleteCollapsedGroupSegments(p, gid, [segs[1]]).project;
  assert.equal(p.clips.some(c => (c.track === 0 || c.track === 1) && c.start >= 8 - 1e-4), false);

  segs = core.collapsedGroupSegments(p, gid);
  assert.equal(segs.length, 1); // [0..8]
  const slidePlan = core.prepareCollapsedGroupSlideDrag(p, gid, [segs[0]]);
  assert.ok(slidePlan);
  const movedClips = core.slideCollapsedGroupSegments(p, gid, [segs[0]], 2.0);
  p = core.validate({ ...p, clips: movedClips });
  // Both Alice clips and Bob clip moved by +2s (preserving Alice's internal mute at [4..6])
  near(Math.min(...p.clips.filter(c => c.track === 0).map(c => c.start)), 2.0);
  near(Math.min(...p.clips.filter(c => c.track === 1).map(c => c.start)), 2.0);
  assert.ok(p.clips.some(c => c.track === 0 && c.muted && Math.abs(c.start - 4) < 1e-4 && Math.abs(c.duration - 2) < 1e-4));

  // 5. Group volume & local volume region fold cleanly into renderableTracks and bake back onto tracks on Expand
  p = core.setCollapsedGroupGain(p, gid, 1.5);
  p = core.upsertCollapsedGroupVolumeRegion(p, gid, { id: 'vrG', start: 2, end: 6, gain: 0.5, ramp: 0.05 });
  const rTracks = core.renderableTracks(p, { forExport: true });
  near(rTracks.find(t => t.id === 0).gain, 1.5);
  near(rTracks.find(t => t.id === 1).gain, 1.25 * 1.5);
  assert.equal(rTracks.find(t => t.id === 1).volumeRegions.length, 2);

  // 6. Expand back to separate tracks -> preserves ALL edits (mutes, cuts, deletes, moves, gain, volumeRegions)
  const exp = core.expandTrackGroup(p, gid);
  p = exp.project;
  assert.equal(core.projectCollapsedGroups(p).length, 0);
  const t0After = p.tracks.find(t => t.id === 0);
  const t1After = p.tracks.find(t => t.id === 1);
  near(t0After.gain, 1.5);
  near(t1After.gain, 1.875);
  assert.equal(t0After.volumeRegions.length, 1);
  assert.equal(t1After.volumeRegions.length, 3, 'Overlapping group region splits track 1 [0..10] into [0..2], [2..6], [6..10]');
  near(core.trackGainAt(t1After, 1.0), 1.875 * 0.8);
  near(core.trackGainAt(t1After, 4.0), 1.875 * 0.8 * 0.5);
  near(core.trackGainAt(t1After, 8.0), 1.875 * 0.8);
  // Moves, deletes, and Alice's internal mute all intact after expand!
  near(Math.min(...p.clips.filter(c => c.track === 0).map(c => c.start)), 2.0);
  near(Math.min(...p.clips.filter(c => c.track === 1).map(c => c.start)), 2.0);
  assert.equal(p.clips.some(c => (c.track === 0 || c.track === 1) && c.start >= 10.01), false);
  assert.ok(p.clips.some(c => c.track === 0 && c.muted && Math.abs(c.start - 4) < 1e-4));

  // 7. Validation rejects invalid collapsedTrackGroups
  assert.throws(() => core.validate({ ...p, collapsedTrackGroups: [{ id: 'bad', name: 'One', trackIds: [0] }] }), /Invalid collapsed track/);
  assert.throws(() => core.validate({
    ...p,
    collapsedTrackGroups: [
      { id: 'g1', name: 'A', trackIds: [0, 1] },
      { id: 'g2', name: 'B', trackIds: [1, 2] }
    ]
  }), /Invalid collapsed track/);
});

test('v4.0.0 UI: Shift+click track cards -> Collapse -> combined waveform + multi-line overlapping transcript -> unified edits -> export -> right-click Expand', async () => {
  // Include a pre-collapse mute on Alice [1..2] so we verify pre-collapse mutes survive Collapse + Expand
  let init = makeMultiSpeakerFixture();
  init = core.muteProjectRanges(init, [{ start: 1, end: 2, track: 0 }]).project;
  const ui = createV400Harness(init);

  // Initially 3 lanes (Alice, Bob, Music) and Collapse controls hidden
  assert.equal(ui.lanes().length, 3);
  assert.equal(ui.el('trackSelectionActions').hidden, true);
  assert.doesNotMatch(ui.el('trackLabels').innerHTML, /data-collapse-selected-tracks/);

  // Shift+click Alice (0) then Shift+click Bob (1)
  ui.clickTrackCard('0', { shift: false });
  ui.clickTrackCard('1', { shift: true });
  assert.deepEqual([...ui.read('selectedTracks')].sort(), ['0', '1']);
  assert.equal(ui.el('trackSelectionActions').hidden, false);
  assert.match(ui.el('trackLabels').innerHTML, /data-collapse-selected-tracks="1"/);
  assert.match(ui.el('trackLabels').innerHTML, /Collapse \(2\)/);

  // Right-clicking selected track card also offers Collapse selected tracks
  const preMenu = ui.rightClickTrackCard('1');
  assert.match(preMenu, /data-track-action="collapse"/);

  // Click Collapse button in selection bar
  ui.el('collapseSelectedTracksBtn').onclick();
  assert.equal(ui.project().collapsedTrackGroups.length, 1);
  const gid = ui.project().collapsedTrackGroups[0].id;

  // Underlying 2 speaker lanes replaced by 1 taller combined lane (+ Music lane = 2 total lanes)
  const lanes = ui.lanes();
  assert.equal(lanes.length, 2);
  const combinedLane = lanes.find(l => l.dataset.collapsedGroup === gid);
  assert.ok(combinedLane, 'Combined lane rendered');
  assert.equal(combinedLane.classList.contains('combined-lane'), true);
  const combinedHeight = parseInt(combinedLane.style.height, 10);
  assert.ok(combinedHeight > 142, `Combined 2-speaker lane height (${combinedHeight}px) should exceed normal 142px`);

  // Combined track label row shows member dots, ⇶ 2 badge, and ⤢ expand button
  const groupRowHtml = ui.el('trackLabels').innerHTML;
  assert.match(groupRowHtml, new RegExp(`data-group-label="${gid}"`));
  assert.match(groupRowHtml, /⇶ 2/);
  assert.match(groupRowHtml, new RegExp(`data-expand-group="${gid}"`));

  // Unified segments rendered inside combined lane: [0..8] and [8..20]
  const segEls = ui.laneClips(combinedLane);
  assert.equal(segEls.length, 2);

  // Combined waveform canvas drew non-zero peaks!
  const firstCanvas = segEls[0].querySelector('canvas');
  const strokes = ui.canvasDrawLog.get(firstCanvas) || [];
  assert.ok(strokes.length > 0 && strokes[0].pts.length > 10, 'Combined waveform canvas drew waveform lines');

  // Multi-line transcript renders 2 stacked .clip-caption-row lines showing BOTH Alice & Bob's overlapping words!
  const segHtml = segEls[0].innerHTML;
  assert.match(segHtml, /class="clip-caption-multi"/, 'Multi-line caption band rendered on combined segment');
  const rowMatches = segHtml.match(/class="clip-caption-row"/g) || [];
  assert.equal(rowMatches.length, 2, 'Two stacked transcript lines rendered for Alice & Bob');
  assert.match(segHtml, /OverlapAlice/, 'Alice overlapping word visible in unified track');
  assert.match(segHtml, /OverlapBob/, 'Bob overlapping word visible in unified track');

  // Unified Cut (X) at t=5 splits BOTH Alice and Bob
  ui.run(`activeLaneKey = 'group:${gid}'; activeTrack = 0; time = 5;`);
  ui.pressKey('x');
  assert.equal(ui.laneClips(combinedLane).length, 3);
  assert.ok(ui.project().clips.some(c => c.track === 0 && Math.abs(c.start - 5) < 1e-4));
  assert.ok(ui.project().clips.some(c => c.track === 1 && Math.abs(c.start - 5) < 1e-4));

  const findCombinedSegEl = startSec => {
    const seg = ui.run(`collapsedSegmentsFor('${gid}').find(s => Math.abs(s.start - ${startSec}) < 1e-4)`);
    assert.ok(seg, `Expected collapsed segment starting at ${startSec}s`);
    const elSeg = ui.laneClips(combinedLane).find(el => el.dataset.clip === seg.id);
    assert.ok(elSeg, `Expected rendered DOM element for collapsed segment ${seg.id}`);
    return elSeg;
  };

  // Unified Mute (M) on segment [5..8] mutes BOTH Alice and Bob
  const seg58 = findCombinedSegEl(5);
  ui.run(`setSingleSelectedClip('${seg58.dataset.clip}'); renderTimeline({ layout: false });`);
  ui.pressKey('m');
  assert.equal(ui.project().clips.find(c => c.track === 0 && Math.abs(c.start - 5) < 1e-4).muted, true);
  assert.equal(ui.project().clips.find(c => c.track === 1 && Math.abs(c.start - 5) < 1e-4).muted, true);

  // Unified Export: notice describes collapsed track & exportAudio sends single mix excluding muted spans
  assert.equal(ui.el('exportMultiNotice').hidden, false);
  assert.match(ui.el('exportMultiNotice').textContent, /collapsed tracks|collapsed track/);
  ui.run('hideExportAckPrompt = true;');
  await ui.el('exportConfirm').onclick();
  const expCall = ui.nativeCalls.filter(c => c.action === 'exportAudio').at(-1);
  assert.ok(expCall, 'exportAudio called');
  assert.equal(expCall.payload.clips.some(c => (c.track === 0 || c.track === 1) && Math.abs(c.start - 5) < 1e-4), false, 'Muted combined segment excluded from export');
  assert.equal(expCall.payload.clips.some(c => c.track === 0 && Math.abs(c.start - 1) < 1e-4), false, 'Pre-collapse Alice mute excluded from export');
  assert.equal(expCall.payload.clips.some(c => c.track === 1 && Math.abs(c.start - 0) < 1e-4), true, 'Unmuted Bob audio included in export');

  // Unmute [5..8] with R, then merge contiguous unified segments [0..5] and [5..8] via right-click menu!
  ui.pressKey('r');
  assert.equal(Boolean(ui.project().clips.find(c => c.track === 0 && Math.abs(c.start - 5) < 1e-4).muted), false);
  assert.equal(Boolean(ui.project().clips.find(c => c.track === 1 && Math.abs(c.start - 5) < 1e-4).muted), false);
  const seg05 = findCombinedSegEl(0);
  const seg58Unmuted = findCombinedSegEl(5);
  ui.run(`setSelectedClips(['${seg05.dataset.clip}', '${seg58Unmuted.dataset.clip}']); renderTimeline({ layout: false });`);
  const collapsedMergeMenu = ui.rightClickClip(seg05.dataset.clip);
  assert.match(collapsedMergeMenu, /data-segment-action="merge"/);
  ui.clickSegmentMenuAction('merge');
  assert.equal(ui.laneClips(combinedLane).length, 2, 'Unified segments [0..5]+[5..8] merged back into [0..8]');
  assert.ok(ui.project().clips.some(c => c.track === 0 && c.muted && Math.abs(c.start - 1) < 1e-4), 'Pre-collapse Alice mute preserved across unified merge');

  // Re-split at t=5 so we also verify cut + mute + move all survive right-click Expand
  ui.run(`activeLaneKey = 'group:${gid}'; activeTrack = 0; time = 5;`);
  ui.pressKey('x');
  assert.equal(ui.laneClips(combinedLane).length, 3);

  const seg820 = findCombinedSegEl(8);
  ui.run(`
    const seg = collapsedSegmentById('${seg820.dataset.clip}');
    const moved = StudioCore.slideCollapsedGroupSegments(project, '${gid}', [seg], 2.0);
    commitClips(moved, null, 'move_segment', 'Moved collapsed segment');
  `);
  near(ui.project().clips.find(c => c.track === 0 && c.start > 9).start, 10.0);
  near(ui.project().clips.find(c => c.track === 1 && c.start > 9).start, 10.0);

  // Re-mute [5..8] so we verify mute + cut + move ALL survive right-click Expand
  const seg58Now = findCombinedSegEl(5);
  ui.run(`setSingleSelectedClip('${seg58Now.dataset.clip}'); renderTimeline({ layout: false });`);
  ui.pressKey('m');

  // Also test deleting a selected word inside the collapsed track cuts BOTH Alice & Bob (then undo to preserve move/mute checks)
  ui.run(`
    const w = [...wordByKey.values()].find(x => x.text === 'OverlapAlice');
    selected = new Set([w.key]); setSelectedClips([]); range = null;
    activeLaneKey = 'group:${gid}'; activeTrack = 0;
  `);
  await ui.run('deleteSelection()');
  // Both Alice & Bob have a cut around [4.0..4.9]
  assert.equal(ui.project().clips.some(c => c.track === 0 && c.start < 4.5 && c.start + c.duration > 4.5), false, 'Word delete in collapsed track cuts Alice');
  assert.equal(ui.project().clips.some(c => c.track === 1 && c.start < 4.5 && c.start + c.duration > 4.5), false, 'Word delete in collapsed track cuts Bob');
  ui.pressKey('z', { meta: true }); // undo word delete before testing Expand

  // Right-click on collapsed segment ALSO includes Expand to separate tracks
  const seg58After = findCombinedSegEl(5);
  const segMenuHtml = ui.rightClickClip(seg58After.dataset.clip);
  assert.match(segMenuHtml, /data-segment-action="expand-track"/);

  // Right-click on collapsed track card -> click Expand to separate tracks
  const collapsedCardMenu = ui.rightClickTrackCard(`group:${gid}`);
  assert.match(collapsedCardMenu, /data-track-action="expand"/);
  ui.clickTrackMenuAction('expand');

  // Back to 3 separate lanes (Alice, Bob, Music) with EVERY edit preserved!
  assert.equal((ui.project().collapsedTrackGroups || []).length, 0);
  assert.equal(ui.lanes().length, 3);
  assert.equal(ui.project().clips.find(c => c.track === 0 && Math.abs(c.start - 1) < 1e-4).muted, true, 'Pre-collapse Alice mute preserved');
  assert.equal(ui.project().clips.find(c => c.track === 0 && Math.abs(c.start - 5) < 1e-4).muted, true, 'Combined-view mute preserved on Alice');
  assert.equal(ui.project().clips.find(c => c.track === 1 && Math.abs(c.start - 5) < 1e-4).muted, true, 'Combined-view mute preserved on Bob');
  near(ui.project().clips.find(c => c.track === 0 && c.start > 9).start, 10.0);
  near(ui.project().clips.find(c => c.track === 1 && c.start > 9).start, 10.0);

  // Undo expands back into collapsed track cleanly!
  ui.pressKey('z', { meta: true });
  assert.equal(ui.project().collapsedTrackGroups.length, 1);
  assert.equal(ui.lanes().length, 2);
});

test('v4.0.0: major version bumped to 4.0.0 across all release files and Chinese i18n covers Merge & Collapse', () => {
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
    assert.match(content, /4\.\d+\.\d+/, `${rel} should be 4.x.x`);
  }

  assert.match(css, /\.lane\.combined-lane/);
  assert.match(css, /\.clip-caption-multi/);
  assert.match(css, /\.clip-caption-row/);
  assert.match(html, /id="multiMergeBtn"/);
  assert.match(html, /id="collapseSelectedTracksBtn"/);
  assert.match(html, /id="trackContextMenu"/);

  i18n.setLanguage('zh');
  assert.equal(i18n.text('Merge'), '合并');
  assert.equal(i18n.text('Collapse tracks'), '合并轨道');
  assert.equal(i18n.text('Collapse (2)'), '合并轨道（2）');
  assert.equal(i18n.text('Expand to separate tracks'), '展开为独立轨道');
  assert.equal(i18n.text('Merged 3 segments into one segment. ⌘Z to undo.'), '已将 3 个片段合并为一个片段。按 ⌘Z 撤销。');
  assert.equal(i18n.text('Collapsed 2 tracks into "Alice + Bob". Right-click the track to expand.'), '已将 2 条轨道合并为“Alice + Bob”。右键点击该轨道可展开还原。');
  assert.equal(i18n.text('Expanded "Alice + Bob" back to 2 separate tracks. All edits preserved.'), '已将“Alice + Bob”展开还原为 2 条独立轨道，所有编辑均已保留。');
  assert.equal(i18n.text('Exports the collapsed track (Alice + Bob) as a single combined audio file.'), '将合并轨道（Alice + Bob）导出为单个混音音频文件。');
  i18n.setLanguage('en');
});
