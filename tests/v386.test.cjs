const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const web = path.join(__dirname, '../Resources/web');
const core = require(path.join(web, 'core.js'));
const review = require(path.join(web, 'review.js'));
const cutTiming = require(path.join(web, 'cut-timing.js'));
const i18n = require(path.join(web, 'i18n.js'));
const html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(web, 'styles.css'), 'utf8');
const appSource = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
const elementIds = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);

const near = (a, b, eps = 0.02, msg) => assert.ok(Math.abs(a - b) <= eps, msg || `${a} !~= ${b}`);

function make3TrackFixture() {
  const sources = [0, 1, 2].map(i => ({
    id: `s${i}`,
    name: `Speaker${i + 1}.mp3`,
    path: `/audio/s${i}.mp3`,
    duration: 60,
    peaks: Array(600).fill(0.4),
    words: []
  }));
  const tracks = [
    { id: 0, name: 'Alice', role: 'speaker', color: '#87b9c8', sourceId: 's0', syncOffset: 0, gain: 1, muted: false, solo: false, includeInExport: true },
    { id: 1, name: 'Bob', role: 'speaker', color: '#c8a887', sourceId: 's1', syncOffset: 0, gain: 1, muted: false, solo: false, includeInExport: true },
    { id: 2, name: 'Carol', role: 'speaker', color: '#9bc887', sourceId: 's2', syncOffset: 0, gain: 1, muted: false, solo: false, includeInExport: true }
  ];
  // Carefully laid out clips with gaps so we can test partial overlaps, boundaries, and group movement:
  // Track 0: a1 [0..8], a2 [10..15], a3 [15..20], a4 [28..40]
  // Track 1: b1 [0..7], b2 [11..18], b3 [26..38]
  // Track 2: c1 [0..6], c2 [9..14], c3 [16..21], c4 [27..39]
  const clips = [
    { id: 'a1', sourceId: 's0', track: 0, start: 0, sourceStart: 0, duration: 8 },
    { id: 'a2', sourceId: 's0', track: 0, start: 10, sourceStart: 10, duration: 5 },
    { id: 'a3', sourceId: 's0', track: 0, start: 15, sourceStart: 15, duration: 5 },
    { id: 'a4', sourceId: 's0', track: 0, start: 28, sourceStart: 28, duration: 12 },

    { id: 'b1', sourceId: 's1', track: 1, start: 0, sourceStart: 0, duration: 7 },
    { id: 'b2', sourceId: 's1', track: 1, start: 11, sourceStart: 11, duration: 7 },
    { id: 'b3', sourceId: 's1', track: 1, start: 26, sourceStart: 26, duration: 12 },

    { id: 'c1', sourceId: 's2', track: 2, start: 0, sourceStart: 0, duration: 6 },
    { id: 'c2', sourceId: 's2', track: 2, start: 9, sourceStart: 9, duration: 5 },
    { id: 'c3', sourceId: 's2', track: 2, start: 16, sourceStart: 16, duration: 5 },
    { id: 'c4', sourceId: 's2', track: 2, start: 27, sourceStart: 27, duration: 12 }
  ];
  return core.prepareEditorProject({
    version: 3,
    name: 'Three Speaker Test',
    mode: 'multispeaker',
    sync: { locked: true, method: 'zoom', collapsedRanges: [], insertedGaps: [] },
    sources,
    tracks,
    clips
  });
}

function createV386Harness(initialProject) {
  const callbacks = new Map();
  const timers = [];
  let timerId = 1;
  let selectionClearedCount = 0;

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
    const ctx = {
      save() {}, restore() {}, scale() {}, setTransform() {}, clearRect() {},
      beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fillRect() {},
      createLinearGradient() { return { addColorStop() {} }; }
    };
    return { style: {}, width: 0, height: 0, getContext: () => ctx };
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
      offsetWidth: 240,
      offsetHeight: 200,
      children: [],
      attributes: {},
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k]; },
      removeAttribute(k) { delete this.attributes[k]; },
      setPointerCapture() {},
      releasePointerCapture() {},
      addEventListener(type, fn) { listeners.set(type, fn); },
      dispatch(type, evt) { const fn = listeners.get(type); if (fn) fn(evt); },
      closest() { return null; },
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
      querySelector: sel => sel === 'canvas' ? makeCanvas() : null,
      querySelectorAll: () => [],
      getContext: () => makeCanvas().getContext(),
      showModal() { this.open = true; },
      close() { this.open = false; },
      getBoundingClientRect() { return { left: 100, right: 1100, top: 0, bottom: 520 }; },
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
  el('timeline').getBoundingClientRect = () => ({ left: 100 - el('timelineScroll').scrollLeft, top: 0, right: 1100, bottom: 520 });

  const tracksContainer = makeNode();
  const trackLabelRows = () => {
    const htmlStr = el('trackLabels').innerHTML || '';
    // Keep synthetic track label rows so updateActiveTrackClasses can toggle classes on them
    if (!el('trackLabels')._rows || el('trackLabels')._lastHtml !== htmlStr) {
      el('trackLabels')._lastHtml = htmlStr;
      el('trackLabels')._rows = [...htmlStr.matchAll(/data-track-label="(\d+)"/g)].map(m => {
        const r = makeNode();
        r.dataset.trackLabel = m[1];
        r.className = 'track-label-row';
        return r;
      });
    }
    return el('trackLabels')._rows;
  };

  const updateDynamicLanes = () => {
    const list = el('timeline').children.filter(c => c.classList?.contains('lane'));
    list.forEach((lane, i) => {
      const top = 32 + i * 154;
      lane.getBoundingClientRect = () => ({ top, bottom: top + 142 });
    });
    return list;
  };

  const document = {
    documentElement: { lang: 'en' },
    activeElement: null,
    getElementById: id => elements.get(id) || null,
    createElement: tag => makeNode(tag),
    querySelector: sel => {
      if (sel === '.tracks-container') return tracksContainer;
      if (sel === 'dialog[open]') return null;
      return null;
    },
    querySelectorAll: sel => {
      if (sel === '.lane') return updateDynamicLanes();
      if (sel === '[data-track-label]') return trackLabelRows();
      return [];
    },
    addEventListener: (event, fn) => callbacks.set(event, fn)
  };

  const windowObj = {
    innerWidth: 1400,
    innerHeight: 900,
    devicePixelRatio: 1,
    addEventListener() {},
    getSelection: () => ({
      isCollapsed: true,
      toString: () => '',
      removeAllRanges() { selectionClearedCount++; }
    }),
    webkit: {
      messageHandlers: {
        studio: {
          postMessage(msg) {
            if (msg.action === 'appInfo') queueMicrotask(() => windowObj.nativeResult(msg.id, { language: 'en' }, null));
            else if (msg.action === 'recentProjects') queueMicrotask(() => windowObj.nativeResult(msg.id, { projects: [] }, null));
            else queueMicrotask(() => windowObj.nativeResult(msg.id, {}, null));
          }
        }
      }
    }
  };

  const context = vm.createContext({
    window: windowObj, document, StudioCore: core, StudioReview: review,
    StudioCutTiming: cutTiming, StudioI18n: i18n, console,
    setTimeout: (fn, ms) => { const id = timerId++; timers.push({ id, fn, ms, cleared: false }); return id; },
    clearTimeout: id => { const t = timers.find(x => x.id === id); if (t) t.cleared = true; },
    requestAnimationFrame: fn => fn(),
    performance: { now: () => Date.now() },
    HTMLElement: function () {},
    Blob: function () {},
    URL: { createObjectURL: () => '', revokeObjectURL: () => '' }
  });
  vm.runInContext(appSource, context);

  const flushShortTimers = () => {
    for (const t of timers.splice(0)) {
      if (!t.cleared && (t.ms || 0) <= 250) t.fn();
    }
  };
  const read = expr => vm.runInContext(expr, context);
  const load = proj => { context.__proj = proj; vm.runInContext('loadProject(__proj)', context); };
  if (initialProject) load(initialProject);

  const x = t => 100 + t * read('scale') - el('timelineScroll').scrollLeft;
  const laneMidY = trackId => {
    const lane = updateDynamicLanes().find(l => Number(l.dataset.track) === trackId);
    assert.ok(lane, `Lane for track ${trackId} not found`);
    const r = lane.getBoundingClientRect();
    return (r.top + r.bottom) / 2;
  };

  return {
    el, read, context, flushShortTimers, updateDynamicLanes, trackLabelRows,
    selectionClearedCount: () => selectionClearedCount,
    project: () => read('project'),
    selectedIds: () => Array.from(read('selectedClipIds()')),
    dragBox(fromT, fromTrack, toT, toTrack, { startInGap = false } = {}) {
      const lanes = updateDynamicLanes();
      const startLane = lanes.find(l => Number(l.dataset.track) === fromTrack);
      const y0 = startInGap ? startLane.getBoundingClientRect().bottom + 6 : laneMidY(fromTrack);
      const y1 = laneMidY(toTrack);
      let prevented = false;
      el('timeline').onpointerdown({
        button: 0, pointerId: 10, clientX: x(fromT), clientY: y0,
        preventDefault() { prevented = true; },
        target: startInGap
          ? { closest: s => s === '#timeline' ? el('timeline') : null }
          : { closest: s => s === '.lane' ? startLane : (s === '#timeline' ? el('timeline') : null) }
      });
      el('timeline').onpointermove({ clientX: x(toT), clientY: y1 });
      const midMarqueeHidden = el('marqueeBox').hidden;
      const midRangeHidden = el('rangeOverlay').hidden;
      el('timeline').onpointerup({ pointerId: 10 });
      return { prevented, midMarqueeHidden, midRangeHidden };
    },
    dragGroupMoveBar(trackId, deltaSec) {
      const target = { closest: s => s === '[data-group-move-bar]' ? { dataset: { groupMoveBar: '1', track: String(trackId) } } : null };
      const startT = 15;
      el('timeline').onpointerdown({ button: 0, pointerId: 11, clientX: x(startT), clientY: laneMidY(trackId), target });
      el('timeline').onpointermove({ clientX: x(startT + deltaSec), clientY: laneMidY(trackId) });
      el('timeline').onpointerup({ pointerId: 11 });
    },
    dragSelectedHeader(clipId, trackId, deltaSec) {
      const lane = updateDynamicLanes().find(l => Number(l.dataset.track) === trackId);
      const clip = read('project').clips.find(c => c.id === clipId);
      const startT = clip.start + clip.duration / 2;
      const target = {
        closest: s => {
          if (s === '.lane') return lane;
          if (s === '[data-clip]') return { dataset: { clip: clipId } };
          if (s === '.clip-header') return {};
          if (s === '#timeline') return el('timeline');
          return null;
        }
      };
      el('timeline').onpointerdown({ button: 0, pointerId: 12, clientX: x(startT), clientY: laneMidY(trackId), target });
      el('timeline').onpointermove({ clientX: x(startT + deltaSec), clientY: laneMidY(trackId) });
      el('timeline').onpointerup({ pointerId: 12 });
    },
    singleClick(t, trackId, clipId = null) {
      const lane = updateDynamicLanes().find(l => Number(l.dataset.track) === trackId);
      const target = {
        closest: s => {
          if (s === '.lane') return lane;
          if (clipId && s === '[data-clip]') return { dataset: { clip: clipId } };
          if (s === '#timeline') return el('timeline');
          return null;
        }
      };
      el('timeline').onpointerdown({ button: 0, pointerId: 13, clientX: x(t), clientY: laneMidY(trackId), detail: 1, target });
      el('timeline').onpointerup({ pointerId: 13 });
      flushShortTimers();
    },
    rightClickClip(clipId, trackId) {
      const lane = updateDynamicLanes().find(l => Number(l.dataset.track) === trackId);
      el('timeline').oncontextmenu({
        clientX: 300, clientY: 200,
        preventDefault() {},
        target: { closest: s => s === '[data-clip]' ? { dataset: { clip: clipId } } : (s === '.lane' ? lane : null) }
      });
    },
    clickSegmentMenuAction(action) {
      el('segmentContextMenu').onclick({
        target: { closest: s => s === '[data-segment-action]' ? { dataset: { segmentAction: action }, disabled: false } : null }
      });
    },
    press(key, extra = {}) {
      let prevented = false;
      callbacks.get('keydown')({
        key, code: key === ' ' ? 'Space' : '',
        target: { matches: () => false },
        preventDefault() { prevented = true; },
        ...extra
      });
      return prevented;
    },
    laneClips(trackId) {
      const lane = updateDynamicLanes().find(l => Number(l.dataset.track) === trackId);
      return lane.children.filter(c => c.dataset?.clip);
    },
    laneGroupMoveBar(trackId) {
      const lane = updateDynamicLanes().find(l => Number(l.dataset.track) === trackId);
      return lane.children.find(c => c.dataset?.groupMoveBar === '1') || null;
    }
  };
}

test('core: slideClips & prepareGroupSlideDrag move multi-channel segments rigidly with cross-track collision clamping & snapping', () => {
  const proj = make3TrackFixture();
  // Group: Track 0 a2 [10..15] + a3 [15..20], Track 1 b2 [11..18], Track 2 c2 [9..14] + c3 [16..21]
  // Left walls: Track 0: 8 -> min -2; Track 1: 7 -> min -4; Track 2: 6 -> min -3 => tightest left is -2!
  // Right walls: Track 0: 28 -> max +8; Track 1: 26 -> max +8; Track 2: 27 -> max +6 => tightest right is +6!
  const ids = ['a2', 'a3', 'b2', 'c2', 'c3'];

  // Move right by +3.5s -> all 5 move by exact +3.5s
  const movedRight = core.slideClips(proj, ids, 3.5);
  near(movedRight.find(c => c.id === 'a2').start, 13.5);
  near(movedRight.find(c => c.id === 'a3').start, 18.5);
  near(movedRight.find(c => c.id === 'b2').start, 14.5);
  near(movedRight.find(c => c.id === 'c2').start, 12.5);
  near(movedRight.find(c => c.id === 'c3').start, 19.5);
  assert.equal(movedRight.find(c => c.id === 'a2').manualPosition, true);
  assert.equal(movedRight.find(c => c.id === 'a1').start, 0); // unselected untouched
  assert.doesNotThrow(() => core.validate({ ...proj, clips: movedRight }));

  // Move left by -5s -> clamped at -2s (Track 0 hits a1 end at 8s)
  const clampedLeft = core.slideClips(proj, ids, -5);
  near(clampedLeft.find(c => c.id === 'a2').start, 8);
  near(clampedLeft.find(c => c.id === 'a3').start, 13);
  near(clampedLeft.find(c => c.id === 'b2').start, 9);
  near(clampedLeft.find(c => c.id === 'c2').start, 7);
  near(clampedLeft.find(c => c.id === 'c3').start, 14);
  assert.doesNotThrow(() => core.validate({ ...proj, clips: clampedLeft }));

  // Move right by +7.5s -> clamped at +6s (Track 2 c3 [16..21] hits c4 at 27s)
  const clampedRight = core.slideClips(proj, ids, 7.5);
  near(clampedRight.find(c => c.id === 'c3').start, 22);
  near(clampedRight.find(c => c.id === 'a3').start, 21);
  near(clampedRight.find(c => c.id === 'b2').start, 17);
  assert.doesNotThrow(() => core.validate({ ...proj, clips: clampedRight }));

  // Moving back by -3.5s from movedRight clears manualPosition cleanly
  const movedBack = core.slideClips({ ...proj, clips: movedRight }, ids, -3.5);
  near(movedBack.find(c => c.id === 'a2').start, 10);
  assert.equal(movedBack.find(c => c.id === 'a2').manualPosition, undefined);

  // Snap test: dragging desiredDelta = -1.85 snaps Track 0 start (10 + delta = 8.15) to a1's end boundary at 8.0!
  const plan = core.prepareGroupSlideDrag(proj, ids);
  const snapped = plan.snap(-1.85, 0.3);
  assert.equal(snapped.snapped, true);
  near(snapped.delta, -2.0, 1e-6);
  near(snapped.boundary, 8.0, 1e-6);

  // Jump past end of all tracks (+35s) is legal and preserves exact relative alignment across all 3 tracks
  const jumped = core.slideClips(proj, ids, 35);
  near(jumped.find(c => c.id === 'a2').start, 45);
  near(jumped.find(c => c.id === 'b2').start, 46);
  near(jumped.find(c => c.id === 'c2').start, 44);
  assert.doesNotThrow(() => core.validate({ ...proj, clips: jumped }));
});

test('core: setClipsMuted, setClipsStarred, and deleteClips update multiple channels in one validated step', () => {
  const proj = make3TrackFixture();
  const ids = ['a2', 'b2', 'c2'];

  const muted = core.setClipsMuted(proj, ids, true);
  for (const id of ids) assert.equal(muted.clips.find(c => c.id === id).muted, true);
  assert.equal(muted.clips.find(c => c.id === 'a1').muted, undefined);
  const playable = core.renderableClips(muted, { forExport: true });
  assert.equal(playable.some(c => ids.includes(c.id)), false);

  const unmuted = core.setClipsMuted(muted, ids, false);
  for (const id of ids) assert.equal(unmuted.clips.find(c => c.id === id).muted, undefined);

  const starred = core.setClipsStarred(proj, ids, true);
  for (const id of ids) assert.equal(starred.clips.find(c => c.id === id).starred, true);

  const deleted = core.deleteClips(proj, ids);
  for (const id of ids) assert.equal(deleted.clips.find(c => c.id === id), undefined);
  // In-place on sync-locked tracks: neighbors stay at exact timestamps
  near(deleted.clips.find(c => c.id === 'a3').start, 15);
  near(deleted.clips.find(c => c.id === 'b3').start, 26);
  near(deleted.clips.find(c => c.id === 'c3').start, 16);
});

test('UI: 2D box drag across 3 tracks selects all overlapping segments with no blue shading and highlights channels', () => {
  // CSS check: native WebKit blue text selection prevented & marquee box has no blue fill
  assert.match(css, /-webkit-user-select:\s*none/);
  assert.match(css, /\.marquee-box\{[^}]*background:\s*transparent/);

  const ui = createV386Harness(make3TrackFixture());
  // Drag box from track 0 to track 2, time [12, 17]:
  // Track 0: a2 [10..15] (overlaps), a3 [15..20] (overlaps); a1 [0..8] & a4 [28..40] excluded
  // Track 1: b2 [11..18] (overlaps); b1 & b3 excluded
  // Track 2: c2 [9..14] (overlaps), c3 [16..21] (overlaps); c1 & c4 excluded
  const res = ui.dragBox(12, 0, 17, 2);
  assert.equal(res.prevented, true, 'pointerdown on timeline prevents native WebKit text selection');
  assert.ok(ui.selectionClearedCount() >= 1);
  assert.equal(res.midMarqueeHidden, false, 'dashed amber marquee box visible while dragging');
  assert.equal(res.midRangeHidden, true, 'no blue rangeOverlay while drag-selecting');
  assert.equal(ui.el('marqueeBox').hidden, true, 'marquee box hides on pointerup');
  assert.equal(ui.el('rangeOverlay').hidden, true, 'no blue rangeOverlay after drag-selecting');
  assert.equal(ui.read('range'), null);

  assert.deepEqual(ui.selectedIds().sort(), ['a2', 'a3', 'b2', 'c2', 'c3']);
  assert.match(ui.el('selectionInfo').textContent, /5 segments · 3 tracks/);
  assert.equal(ui.el('multiClipActions').hidden, false);
  assert.equal(ui.el('clipEffects').hidden, true, 'single-segment fade/gain bar hidden for multi-selection');

  // All 3 channels highlighted with .selected-track and each exposes a group move bar
  for (const tid of [0, 1, 2]) {
    const lane = ui.updateDynamicLanes().find(l => Number(l.dataset.track) === tid);
    assert.equal(lane.classList.contains('selected-track'), true);
    const labelRow = ui.trackLabelRows().find(r => Number(r.dataset.trackLabel) === tid);
    assert.equal(labelRow.classList.contains('selected-track'), true);
    assert.ok(ui.laneGroupMoveBar(tid), `Track ${tid} should show a group move bar`);
  }
  for (const elClip of ui.laneClips(0)) {
    const expected = ['a2', 'a3'].includes(elClip.dataset.clip);
    assert.equal(elClip.classList.contains('selected'), expected);
    assert.equal(elClip.classList.contains('group-selected'), expected);
  }

  // Reverse drag (bottom-right to top-left) covering only tracks 1..2 [13, 17] selects b2, c2, c3 (NOT track 0!)
  ui.dragBox(17, 2, 13, 1);
  assert.deepEqual(ui.selectedIds().sort(), ['b2', 'c2', 'c3']);
  const lane0 = ui.updateDynamicLanes().find(l => Number(l.dataset.track) === 0);
  assert.equal(lane0.classList.contains('selected-track'), false);

  // Starting drag in the gap between track 0 and track 1 still works cleanly
  ui.dragBox(12, 0, 17, 2, { startInGap: true });
  assert.deepEqual(ui.selectedIds().sort(), ['b2', 'c2', 'c3']);
});

test('UI: multi-selected segments move together as one via group move bar or header, with single undo', () => {
  const ui = createV386Harness(make3TrackFixture());
  ui.dragBox(12, 0, 17, 2);
  assert.deepEqual(ui.selectedIds().sort(), ['a2', 'a3', 'b2', 'c2', 'c3']);
  assert.equal(ui.read('undoStack.length'), 0);

  // Drag group move bar on track 1 right by +3s -> all 5 segments across all 3 tracks move +3s together
  ui.dragGroupMoveBar(1, 3.0);
  assert.equal(ui.read('undoStack.length'), 1);
  const after = ui.project();
  near(after.clips.find(c => c.id === 'a2').start, 13);
  near(after.clips.find(c => c.id === 'a3').start, 18);
  near(after.clips.find(c => c.id === 'b2').start, 14);
  near(after.clips.find(c => c.id === 'c2').start, 12);
  near(after.clips.find(c => c.id === 'c3').start, 19);
  // Multi-selection stays active after moving so user can adjust further or mute immediately
  assert.deepEqual(ui.selectedIds().sort(), ['a2', 'a3', 'b2', 'c2', 'c3']);

  // Dragging a selected segment's header left by -2s also moves all 5 segments together
  ui.dragSelectedHeader('c2', 2, -2.0);
  assert.equal(ui.read('undoStack.length'), 2);
  near(ui.project().clips.find(c => c.id === 'a2').start, 11);
  near(ui.project().clips.find(c => c.id === 'b2').start, 12);
  near(ui.project().clips.find(c => c.id === 'c2').start, 10);

  // Single Cmd+Z undoes the whole 5-segment move in one step
  ui.press('z', { metaKey: true });
  near(ui.project().clips.find(c => c.id === 'a2').start, 13);
  near(ui.project().clips.find(c => c.id === 'b2').start, 14);
  near(ui.project().clips.find(c => c.id === 'c2').start, 12);
});

test('UI: multi-selected segments mute/unmute together via context menu, selection bar, and M/R shortcuts; single click clears selection', () => {
  const ui = createV386Harness(make3TrackFixture());
  ui.dragBox(12, 0, 17, 2);
  const expected = ['a2', 'a3', 'b2', 'c2', 'c3'];
  assert.deepEqual(ui.selectedIds().sort(), expected);

  // 1. Right-click any selected segment -> group context menu keeps selection intact and mutes all in 1 action
  ui.rightClickClip('b2', 1);
  assert.equal(ui.el('segmentContextMenu').hidden, false);
  assert.deepEqual(ui.selectedIds().sort(), expected, 'Right-clicking a member of multi-selection must not collapse selection');
  assert.match(ui.el('segmentContextMenu').innerHTML, /Mute all/);
  ui.clickSegmentMenuAction('mute');
  assert.equal(ui.read('undoStack.length'), 1);
  for (const id of expected) assert.equal(ui.project().clips.find(c => c.id === id).muted, true);
  assert.equal(ui.project().clips.find(c => c.id === 'a1').muted, undefined);
  assert.deepEqual(ui.selectedIds().sort(), expected);
  assert.match(ui.el('selectionInfo').textContent, /5 muted/);
  assert.equal(ui.el('multiMuteBtn').hidden, true);
  assert.equal(ui.el('multiUnmuteBtn').hidden, false);

  // 2. Press R -> unmutes ALL 5 muted segments in one action
  assert.equal(ui.press('r'), true);
  assert.equal(ui.read('undoStack.length'), 2);
  for (const id of expected) assert.equal(ui.project().clips.find(c => c.id === id).muted, undefined);

  // 3. Inline "Mute all" button in selection bar mutes all 5 in one action
  ui.el('multiMuteBtn').onclick();
  assert.equal(ui.read('undoStack.length'), 3);
  for (const id of expected) assert.equal(ui.project().clips.find(c => c.id === id).muted, true);

  // 4. Press M when all are muted -> unmutes all 5; press M again -> mutes all 5
  assert.equal(ui.press('m'), true);
  for (const id of expected) assert.equal(ui.project().clips.find(c => c.id === id).muted, undefined);
  assert.equal(ui.press('m'), true);
  for (const id of expected) assert.equal(ui.project().clips.find(c => c.id === id).muted, true);

  // 5. Single-click anywhere (even on a packed clip!) goes back to NONE selected
  ui.singleClick(12, 0, 'a2');
  assert.deepEqual(ui.selectedIds(), []);
  assert.equal(ui.read('selectedClip'), null);
  assert.equal(ui.read('range'), null);
  assert.equal(ui.el('multiClipActions').hidden, true);
  assert.equal(ui.el('selectionInfo').textContent, 'No selection');

  // 6. Single-click a clip when nothing is selected still selects that single segment as before
  ui.singleClick(12, 0, 'a2');
  assert.deepEqual(ui.selectedIds(), ['a2']);
  assert.equal(ui.read('selectedClip'), 'a2');

  // 7. Single-click empty lane space clears single selection to none
  ui.singleClick(24, 0, null);
  assert.deepEqual(ui.selectedIds(), []);
  assert.equal(ui.read('selectedClip'), null);
});
