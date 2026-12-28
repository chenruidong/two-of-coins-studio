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

const near = (a, b, eps = 0.05, msg) => assert.ok(Math.abs(a - b) <= eps, msg || `${a} !~= ${b}`);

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
  // Track 0: a1 [0..8], a2 [10..15], a3 [15..20], a4 [28..40]
  // Track 1: b1 [0..7], b2 [10..15], b3 [15..20], b4 [28..40]
  // Track 2: c1 [0..6], c2 [10..15], c3 [15..20], c4 [28..40]
  const clips = [
    { id: 'a1', sourceId: 's0', track: 0, start: 0, sourceStart: 0, duration: 8 },
    { id: 'a2', sourceId: 's0', track: 0, start: 10, sourceStart: 10, duration: 5 },
    { id: 'a3', sourceId: 's0', track: 0, start: 15, sourceStart: 15, duration: 5 },
    { id: 'a4', sourceId: 's0', track: 0, start: 28, sourceStart: 28, duration: 12 },

    { id: 'b1', sourceId: 's1', track: 1, start: 0, sourceStart: 0, duration: 7 },
    { id: 'b2', sourceId: 's1', track: 1, start: 10, sourceStart: 10, duration: 5 },
    { id: 'b3', sourceId: 's1', track: 1, start: 15, sourceStart: 15, duration: 5 },
    { id: 'b4', sourceId: 's1', track: 1, start: 28, sourceStart: 28, duration: 12 },

    { id: 'c1', sourceId: 's2', track: 2, start: 0, sourceStart: 0, duration: 6 },
    { id: 'c2', sourceId: 's2', track: 2, start: 10, sourceStart: 10, duration: 5 },
    { id: 'c3', sourceId: 's2', track: 2, start: 15, sourceStart: 15, duration: 5 },
    { id: 'c4', sourceId: 's2', track: 2, start: 28, sourceStart: 28, duration: 12 }
  ];
  return core.prepareEditorProject({
    version: 3,
    name: 'Group Test Episode',
    mode: 'multispeaker',
    sync: { locked: true, method: 'zoom', collapsedRanges: [], insertedGaps: [] },
    sources,
    tracks,
    clips
  });
}

function parseGroupBoxes(htmlStr) {
  const out = [];
  const re = /<div class="([^"]+)" data-group-box="([^"]+)" style="left:([\d.]+)px;top:([\d.]+)px;width:([\d.]+)px;height:([\d.]+)px"><\/div>/g;
  for (const m of (htmlStr || '').matchAll(re)) {
    out.push({
      className: m[1],
      focused: m[1].split(/\s+/).includes('focused'),
      groupId: m[2],
      left: Number(m[3]),
      top: Number(m[4]),
      width: Number(m[5]),
      height: Number(m[6])
    });
  }
  return out;
}

function createV387Harness(initialProject) {
  const callbacks = new Map();
  const timers = [];
  let timerId = 1;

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
    if (!el('trackLabels')._rows || el('trackLabels')._lastHtml !== htmlStr) {
      el('trackLabels')._lastHtml = htmlStr;
      el('trackLabels')._rows = [...htmlStr.matchAll(/data-track-label="(\d+)"/g)].map(m => {
        const row = makeNode();
        row.dataset.trackLabel = m[1];
        return row;
      });
    }
    return el('trackLabels')._rows;
  };
  let dynamicLanes = [];
  function updateDynamicLanes() {
    dynamicLanes = el('timeline').children.filter(c => c.className?.split(/\s+/).includes('lane'));
    let y = 32;
    for (const lane of dynamicLanes) {
      const h = lane.className.includes('collapsed-lane') ? 40 : (lane.className.includes('music-lane') ? 92 : 142);
      const top = y, bottom = y + h;
      lane.getBoundingClientRect = () => ({ left: 100, right: 1100, top, bottom });
      y += h + 12;
    }
    return dynamicLanes;
  }
  const document = {
    documentElement: { lang: 'en' },
    activeElement: null,
    getElementById: el,
    createElement: tag => makeNode(tag),
    addEventListener(type, fn) { callbacks.set(type, fn); },
    querySelector(sel) {
      if (sel === '.tracks-container') return tracksContainer;
      if (sel === '.workspace') return el('workspace');
      if (sel === '.library') return makeNode('aside');
      const m = sel.match(/^\[data-track-label="(\d+)"\]$/);
      if (m) return trackLabelRows().find(r => r.dataset.trackLabel === m[1]) || null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '.lane') return updateDynamicLanes();
      if (sel === '[data-track-label]') return trackLabelRows();
      return [];
    }
  };
  const windowObj = {
    document,
    innerWidth: 1400,
    innerHeight: 900,
    devicePixelRatio: 1,
    getSelection: () => ({ isCollapsed: true, rangeCount: 0, removeAllRanges() {} }),
    addEventListener() {}
  };
  const context = {
    window: windowObj,
    document,
    StudioCore: core,
    StudioReview: review,
    StudioCutTiming: cutTiming,
    StudioI18n: i18n,
    Math, Date, Number, String, Boolean, Array, Object, Set, Map, WeakMap, JSON, RegExp, Error, Promise, Float32Array, Int32Array, Uint16Array,
    setTimeout(fn, delay) { const id = timerId++; timers.push({ id, fn, delay: delay || 0, cleared: false }); return id; },
    clearTimeout(id) { const t = timers.find(x => x.id === id); if (t) t.cleared = true; },
    requestAnimationFrame(fn) { fn(); },
    console
  };
  vm.createContext(context);
  vm.runInContext(appSource, context, { filename: 'app.js' });
  context.__initProject = initialProject;
  vm.runInContext('project = __initProject; scale = 10; renderedTracksSignature = ""; render();', context);
  updateDynamicLanes();

  const read = expr => vm.runInContext(expr, context);
  const flushShortTimers = () => {
    for (const t of timers.slice()) {
      if (!t.cleared && t.delay <= 300) { t.cleared = true; t.fn(); }
    }
  };
  const laneMidY = trackId => {
    const lanes = updateDynamicLanes();
    const lane = lanes.find(l => Number(l.dataset.track) === trackId);
    assert.ok(lane, `Lane ${trackId} not found`);
    const r = lane.getBoundingClientRect();
    return (r.top + r.bottom) / 2;
  };
  const x = t => 100 + t * read('scale');

  return {
    el, read, flushShortTimers, updateDynamicLanes,
    project: () => read('project'),
    selectedIds: () => Array.from(read('selectedClipIds()')),
    groupBoxes: () => parseGroupBoxes(el('groupBoxes').innerHTML),
    dragBox(fromT, fromTrack, toT, toTrack, { shiftKey = false } = {}) {
      const lanes = updateDynamicLanes();
      const startLane = lanes.find(l => Number(l.dataset.track) === fromTrack);
      const y0 = laneMidY(fromTrack), y1 = laneMidY(toTrack);
      el('timeline').onpointerdown({
        button: 0, pointerId: 10, clientX: x(fromT), clientY: y0, shiftKey,
        preventDefault() {},
        target: { closest: s => s === '.lane' ? startLane : (s === '#timeline' ? el('timeline') : null) }
      });
      el('timeline').onpointermove({ clientX: x(toT), clientY: y1, shiftKey });
      el('timeline').onpointerup({ pointerId: 10 });
    },
    dragGroupMoveBar(trackId, deltaSec) {
      const target = { closest: s => s === '[data-group-move-bar]' ? { dataset: { groupMoveBar: '1', track: String(trackId) } } : null };
      const startT = 12;
      el('timeline').onpointerdown({ button: 0, pointerId: 11, clientX: x(startT), clientY: laneMidY(trackId), target });
      el('timeline').onpointermove({ clientX: x(startT + deltaSec), clientY: laneMidY(trackId) });
      el('timeline').onpointerup({ pointerId: 11 });
    },
    dragClipHeader(clipId, trackId, deltaSec) {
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
    singleClick(t, trackId, clipId = null, { shiftKey = false, header = false } = {}) {
      const lane = updateDynamicLanes().find(l => Number(l.dataset.track) === trackId);
      const target = {
        closest: s => {
          if (s === '.lane') return lane;
          if (clipId && s === '[data-clip]') return { dataset: { clip: clipId } };
          if (header && s === '.clip-header') return {};
          if (s === '#timeline') return el('timeline');
          return null;
        }
      };
      el('timeline').onpointerdown({ button: 0, pointerId: 13, clientX: x(t), clientY: laneMidY(trackId), detail: 1, shiftKey, target });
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
    clipEl(trackId, clipId) {
      const lane = updateDynamicLanes().find(l => Number(l.dataset.track) === trackId);
      return lane.children.find(c => c.dataset?.clip === clipId) || null;
    }
  };
}

test('core: groupClips, expand, merge, ungroup, singleton auto-pruning, validation, and pasteClip', () => {
  const proj = make3TrackFixture();

  // Group 2 clips
  const g1 = core.groupClips(proj, ['a2', 'b2']);
  assert.equal(g1.changed, true);
  assert.ok(typeof g1.groupId === 'string' && g1.groupId.length > 0);
  assert.deepEqual(g1.clipIds.sort(), ['a2', 'b2']);
  assert.equal(g1.project.clips.find(c => c.id === 'a2').groupId, g1.groupId);
  assert.equal(g1.project.clips.find(c => c.id === 'b2').groupId, g1.groupId);
  assert.equal(g1.project.clips.find(c => c.id === 'c2').groupId, undefined);
  assert.doesNotThrow(() => core.validate(g1.project));

  // inspectGroupSelection recognizes full group -> 'ungroup'
  assert.equal(core.inspectGroupSelection(g1.project, ['a2', 'b2']).action, 'ungroup');

  // Expanding group with c2 preserves original groupId
  assert.equal(core.inspectGroupSelection(g1.project, ['a2', 'c2']).action, 'expand');
  const expanded = core.toggleGroupClips(g1.project, ['a2', 'c2']);
  assert.equal(expanded.action, 'expand');
  assert.equal(expanded.groupId, g1.groupId);
  assert.deepEqual(expanded.clipIds.sort(), ['a2', 'b2', 'c2']);
  assert.equal(expanded.project.clips.find(c => c.id === 'c2').groupId, g1.groupId);

  // Create a second independent group
  const g2 = core.groupClips(expanded.project, ['a3', 'b3']);
  assert.notEqual(g2.groupId, g1.groupId);
  assert.equal(g2.project.clips.find(c => c.id === 'a2').groupId, g1.groupId);
  assert.equal(g2.project.clips.find(c => c.id === 'a3').groupId, g2.groupId);

  // Merging two groups via toggleGroupClips
  assert.equal(core.inspectGroupSelection(g2.project, ['a2', 'b2', 'a3', 'b3']).action, 'merge');
  const merged = core.toggleGroupClips(g2.project, ['a2', 'b2', 'a3', 'b3']);
  assert.equal(merged.action, 'merge');
  assert.equal(merged.groupId, g1.groupId);
  for (const id of ['a2', 'b2', 'c2', 'a3', 'b3']) {
    assert.equal(merged.project.clips.find(c => c.id === id).groupId, g1.groupId);
  }

  // Toggle on full group ungroups all members
  const ungrouped = core.toggleGroupClips(merged.project, ['a2', 'b2', 'c2', 'a3', 'b3']);
  assert.equal(ungrouped.action, 'ungroup');
  for (const id of ['a2', 'b2', 'c2', 'a3', 'b3']) {
    assert.equal(ungrouped.project.clips.find(c => c.id === id).groupId, undefined);
  }

  // Deleting one member of a 2-clip group auto-prunes the remaining singleton groupId
  const afterDelOne = core.deleteClips(g1.project, ['a2']);
  assert.equal(afterDelOne.clips.find(c => c.id === 'a2'), undefined);
  assert.equal(afterDelOne.clips.find(c => c.id === 'b2').groupId, undefined, 'Singleton group must be pruned');

  const afterLockedDel = core.editLockedSegment(g1.project, 'a2', 'delete');
  assert.equal(afterLockedDel.clips.find(c => c.id === 'b2').groupId, undefined, 'editLockedSegment delete must prune singleton group');

  // Deleting a track containing one member of a 2-clip group prunes the remaining member
  const afterDelTrack = core.deleteTrack(g1.project, 0);
  assert.equal(afterDelTrack.clips.find(c => c.id === 'b2').groupId, undefined);

  // pasteClip strips groupId so pasted copy does not join source group
  const groupedClip = g1.project.clips.find(c => c.id === 'a2');
  const pasted = core.pasteClip(g1.project.clips, groupedClip, 45, 2, { freeTracks: new Set([2]) });
  const copy = pasted.find(c => !g1.project.clips.some(o => o.id === c.id));
  assert.ok(copy);
  assert.equal(copy.groupId, undefined);

  // Validation rejects empty/non-string groupId
  assert.throws(() => core.validate({
    ...proj,
    clips: proj.clips.map(c => c.id === 'a2' ? { ...c, groupId: '' } : c)
  }), /Invalid timeline segment/);
  assert.throws(() => core.validate({
    ...proj,
    clips: proj.clips.map(c => c.id === 'a2' ? { ...c, groupId: 123 } : c)
  }), /Invalid timeline segment/);
});

test('UI: G shortcut & right-click menu group/ungroup segments, persist linked drag/mute, and undo cleanly', () => {
  const ui = createV387Harness(make3TrackFixture());

  // Box-select a2, b2, c2 (tracks 0..2, time 11..14)
  ui.dragBox(11, 0, 14, 2);
  assert.deepEqual(ui.selectedIds().sort(), ['a2', 'b2', 'c2']);
  assert.equal(ui.groupBoxes().length, 0);
  assert.match(ui.el('multiGroupBtn').textContent, /Group/);

  // Press 'g' to group them
  assert.equal(ui.press('g'), true);
  assert.equal(ui.read('undoStack.length'), 1);
  const gid = ui.project().clips.find(c => c.id === 'a2').groupId;
  assert.ok(gid);
  for (const id of ['a2', 'b2', 'c2']) {
    assert.equal(ui.project().clips.find(c => c.id === id).groupId, gid);
  }
  assert.deepEqual(ui.selectedIds().sort(), ['a2', 'b2', 'c2']);
  assert.match(ui.el('selectionInfo').textContent, /Grouped/);
  assert.match(ui.el('multiGroupBtn').textContent, /Ungroup/);

  // Boundary box exists and is focused while group is selected
  let boxes = ui.groupBoxes();
  assert.equal(boxes.length, 1);
  assert.equal(boxes[0].groupId, gid);
  assert.equal(boxes[0].focused, true);
  for (const [tid, cid] of [[0, 'a2'], [1, 'b2'], [2, 'c2']]) {
    const elClip = ui.clipEl(tid, cid);
    assert.equal(elClip.classList.contains('selected'), true);
    assert.equal(elClip.classList.contains('in-group'), true);
  }

  // Click away (empty lane space at t=24) -> group stays visible with reduced-saliency .in-group and unfocused boundary box
  ui.singleClick(24, 0, null);
  assert.deepEqual(ui.selectedIds(), []);
  boxes = ui.groupBoxes();
  assert.equal(boxes.length, 1);
  assert.equal(boxes[0].focused, false, 'Boundary box drops .focused when group is not in focus');
  for (const [tid, cid] of [[0, 'a2'], [1, 'b2'], [2, 'c2']]) {
    const elClip = ui.clipEl(tid, cid);
    assert.equal(elClip.classList.contains('selected'), false);
    assert.equal(elClip.classList.contains('in-group'), true, 'Grouped clip retains reduced-saliency .in-group when unfocused');
  }

  // Clicking ANY single member of the unfocused group selects the whole group!
  ui.singleClick(12, 1, 'b2');
  assert.deepEqual(ui.selectedIds().sort(), ['a2', 'b2', 'c2']);
  assert.equal(ui.groupBoxes()[0].focused, true);

  // Dragging group move bar moves all 3 segments (snapping to a1's end at 8.0s) and updates the boundary box position!
  const boxLeftBefore = ui.groupBoxes()[0].left;
  ui.dragGroupMoveBar(1, -1.5);
  for (const id of ['a2', 'b2', 'c2']) near(ui.project().clips.find(c => c.id === id).start, 8.0);
  near(ui.groupBoxes()[0].left, boxLeftBefore - 20, 0.5);

  // Click away, then drag an UNFOCUSED member's header directly -> focuses & moves the entire group together!
  ui.singleClick(24, 0, null);
  assert.deepEqual(ui.selectedIds(), []);
  ui.dragClipHeader('c2', 2, 2.0);
  for (const id of ['a2', 'b2', 'c2']) near(ui.project().clips.find(c => c.id === id).start, 10.0);
  assert.deepEqual(ui.selectedIds().sort(), ['a2', 'b2', 'c2']);

  // Click away, then right-click an UNFOCUSED member -> auto-selects whole group & exposes Ungroup + Mute all
  ui.singleClick(24, 0, null);
  ui.rightClickClip('b2', 1);
  assert.deepEqual(ui.selectedIds().sort(), ['a2', 'b2', 'c2']);
  assert.match(ui.el('segmentContextMenu').innerHTML, /Ungroup/);
  assert.match(ui.el('segmentContextMenu').innerHTML, /Mute all/);

  // Mute via context menu mutes ALL members of the group
  ui.clickSegmentMenuAction('mute');
  for (const id of ['a2', 'b2', 'c2']) assert.equal(ui.project().clips.find(c => c.id === id).muted, true);
  // Press R unmutes ALL members of the group
  assert.equal(ui.press('r'), true);
  for (const id of ['a2', 'b2', 'c2']) assert.equal(ui.project().clips.find(c => c.id === id).muted, undefined);

  // Press 'g' again ungroups them
  assert.equal(ui.press('g'), true);
  assert.equal(ui.groupBoxes().length, 0);
  for (const id of ['a2', 'b2', 'c2']) {
    assert.equal(ui.project().clips.find(c => c.id === id).groupId, undefined);
  }
  assert.deepEqual(ui.selectedIds().sort(), ['a2', 'b2', 'c2'], 'Ungrouping keeps selection so user can re-group or act');

  // Right-click context menu can re-group them, and Cmd+Z undoes cleanly
  ui.rightClickClip('a2', 0);
  assert.match(ui.el('segmentContextMenu').innerHTML, /Group segments/);
  ui.clickSegmentMenuAction('group');
  assert.equal(ui.groupBoxes().length, 1);

  ui.press('z', { metaKey: true });
  assert.equal(ui.groupBoxes().length, 0);
});

test('UI: expanding a group, multiple adjacent groups with distinct boundary boxes, and focus switching', () => {
  const ui = createV387Harness(make3TrackFixture());

  // 1. Create Group 1 on [a2, b2] (tracks 0..1, time 10..15)
  ui.dragBox(11, 0, 14, 1);
  assert.deepEqual(ui.selectedIds().sort(), ['a2', 'b2']);
  assert.equal(ui.press('g'), true);
  const g1 = ui.project().clips.find(c => c.id === 'a2').groupId;

  // 2. Create adjacent Group 2 on [a3, b3] (tracks 0..1, time 15..20 — touching Group 1 at t=15!)
  ui.dragBox(16, 0, 19, 1);
  assert.deepEqual(ui.selectedIds().sort(), ['a3', 'b3']);
  assert.equal(ui.press('g'), true);
  const g2 = ui.project().clips.find(c => c.id === 'a3').groupId;
  assert.notEqual(g1, g2);

  // Verify BOTH boundary boxes exist and do NOT overlap at t=15 (scale=10 -> x=150px)
  let boxes = ui.groupBoxes();
  assert.equal(boxes.length, 2);
  const box1 = boxes.find(b => b.groupId === g1);
  const box2 = boxes.find(b => b.groupId === g2);
  assert.ok(box1 && box2);
  assert.equal(box1.focused, false, 'Group 1 is unfocused while Group 2 is selected');
  assert.equal(box2.focused, true, 'Group 2 is focused');
  assert.ok(box1.left + box1.width < box2.left, `Adjacent group boxes must have visual separation (${box1.left + box1.width} < ${box2.left})`);

  // Verify unfocused Group 1 clips retain .in-group (reduced saliency) while Group 2 has .selected.in-group
  assert.equal(ui.clipEl(0, 'a2').classList.contains('in-group'), true);
  assert.equal(ui.clipEl(0, 'a2').classList.contains('selected'), false);
  assert.equal(ui.clipEl(0, 'a3').classList.contains('in-group'), true);
  assert.equal(ui.clipEl(0, 'a3').classList.contains('selected'), true);

  // 3. Clicking an ungrouped clip a4 switches focus to a4 while keeping BOTH groups visible unfocused
  ui.singleClick(32, 0, 'a4');
  assert.deepEqual(ui.selectedIds(), ['a4']);
  boxes = ui.groupBoxes();
  assert.equal(boxes.length, 2);
  assert.equal(boxes.every(b => !b.focused), true);
  assert.equal(ui.clipEl(0, 'a2').classList.contains('in-group'), true);
  assert.equal(ui.clipEl(0, 'a3').classList.contains('in-group'), true);

  // 4. Expand Group 1 via marquee touching part of Group 1 (b2) + ungrouped c2 -> auto-includes a2, pressing 'g' expands Group 1!
  ui.dragBox(11, 1, 14, 2);
  assert.deepEqual(ui.selectedIds().sort(), ['a2', 'b2', 'c2'], 'Marquee touching b2 auto-selects full Group 1 [a2, b2] + c2');
  assert.match(ui.el('multiGroupBtn').textContent, /Expand group/);
  const heightBeforeExpand = ui.groupBoxes().find(b => b.groupId === g1).height;
  assert.equal(ui.press('g'), true);
  assert.equal(ui.project().clips.find(c => c.id === 'c2').groupId, g1, 'Group 1 expanded to include c2 preserving g1 id');
  assert.equal(ui.project().clips.find(c => c.id === 'a3').groupId, g2, 'Group 2 remains independent');
  const heightAfterExpand = ui.groupBoxes().find(b => b.groupId === g1).height;
  assert.ok(heightAfterExpand > heightBeforeExpand, 'Expanded Group 1 boundary box grows vertically to include track 2');

  // 5. Expand Group 2 via Shift+Click (select Group 2, Shift+click c3, right-click -> Expand group)
  ui.singleClick(17, 0, 'a3');
  assert.deepEqual(ui.selectedIds().sort(), ['a3', 'b3']);
  ui.singleClick(17, 2, 'c3', { shiftKey: true });
  assert.deepEqual(ui.selectedIds().sort(), ['a3', 'b3', 'c3']);
  ui.rightClickClip('c3', 2);
  assert.match(ui.el('segmentContextMenu').innerHTML, /Expand group/);
  ui.clickSegmentMenuAction('group');
  assert.equal(ui.project().clips.find(c => c.id === 'c3').groupId, g2);
  assert.equal(ui.groupBoxes().length, 2);

  // 6. Selecting both Group 1 and Group 2 and pressing 'g' merges them into 1 group
  ui.singleClick(12, 0, 'a2');
  ui.singleClick(17, 0, 'a3', { shiftKey: true });
  assert.deepEqual(ui.selectedIds().sort(), ['a2', 'a3', 'b2', 'b3', 'c2', 'c3']);
  assert.match(ui.el('multiGroupBtn').textContent, /Merge groups/);
  assert.equal(ui.press('g'), true);
  assert.equal(ui.groupBoxes().length, 1);
  for (const id of ['a2', 'a3', 'b2', 'b3', 'c2', 'c3']) {
    assert.equal(ui.project().clips.find(c => c.id === id).groupId, g1);
  }
});

test('v3.8.7: CSS visuals, cheatsheet G shortcut, i18n coverage, and version bump to 3.8.x', () => {
  // Low-profile boundary box & reduced-saliency unfocused styles
  assert.match(css, /\.clip\.in-group:not\(\.selected\)/);
  assert.match(css, /\.group-boundary-box\{[^}]*border:1px dashed rgba\(237,193,110,\.34\)/);
  assert.match(css, /\.group-boundary-box\.focused\{[^}]*border:1px solid rgba\(237,193,110,\.62\)/);

  // Cheatsheet documents G shortcut
  assert.match(html, /<kbd>G<\/kbd><span data-i18n="Group or ungroup selected segments">/);

  // Chinese translations cover new group strings
  i18n.setLanguage('zh');
  assert.equal(i18n.text('Group segments'), '编组片段');
  assert.equal(i18n.text('Ungroup'), '取消编组');
  assert.equal(i18n.text('Expand group'), '扩展分组');
  assert.equal(i18n.text('Grouped 3 segments.'), '已将 3 个片段编为一组。');
  assert.equal(i18n.text('3 segments · 2 tracks · Grouped'), '3 个片段 · 2 条轨道 · 已编组');
  i18n.setLanguage('en');

  // Version bump to 3.8.x across all release files
  for (const rel of [
    'packaging/Info.plist',
    'scripts/build-app.sh',
    'scripts/package-dmg.sh',
    'Sources/TwoOfCoinsStudio/App.swift',
    'Sources/TwoOfCoinsStudio/ProjectStore.swift'
  ]) {
    const content = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    assert.match(content, /(?:3\.(?:8|9)|4\.\d+)\.\d+/, `${rel} should be 3.8.x+`);
  }
});
