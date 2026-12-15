const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const core = require('../Resources/web/core.js');
const review = require('../Resources/web/review.js');
const timing = require('../Resources/web/cut-timing.js');

const web = path.join(__dirname, '../Resources/web');
const indexHtml = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
const i18nScript = fs.readFileSync(path.join(web, 'i18n.js'), 'utf8');
const appScript = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
const elementIds = [...indexHtml.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);

const near = (a, b, eps = 1e-6, msg = '') => {
  if (typeof eps === 'string') { msg = eps; eps = 1e-6; }
  assert.ok(Math.abs(a - b) <= eps, msg ? `${msg} (${a} != ${b})` : `${a} != ${b}`);
};

function make3SpeakerFixture({ withMusic = false, withReference = false } = {}) {
  const mkPeaks = (dur, activeSpans) => {
    const n = dur * 10;
    const peaks = Array(n).fill(0.004);
    for (const [a, b, amp = 0.65] of activeSpans) {
      for (let i = Math.floor(a * 10); i < Math.min(n, Math.ceil(b * 10)); i++) peaks[i] = amp;
    }
    return peaks;
  };
  const sources = [
    {
      id: 'sp0', name: 'Alice.wav', path: '/tmp/alice.wav', duration: 40, channels: 1,
      peaks: mkPeaks(40, [[1, 3], [5, 6], [12, 13], [18, 19], [28, 30]]),
      words: [
        { id: 'a0', text: 'Hello', start: 1.0, end: 2.0 },
        { id: 'a1', text: 'um', start: 5.0, end: 6.0 },
        { id: 'a2', text: 'uh', start: 12.0, end: 13.0 },
        { id: 'a3', text: 'erm', start: 18.0, end: 19.0 },
        { id: 'a4', text: 'Ending', start: 28.0, end: 29.5 }
      ]
    },
    {
      id: 'sp1', name: 'Bob.wav', path: '/tmp/bob.wav', duration: 40, channels: 1,
      peaks: mkPeaks(40, [[2.5, 4.0], [29.5, 31.0]]),
      words: [
        { id: 'b0', text: 'Hi', start: 2.5, end: 3.8 },
        { id: 'b1', text: 'Bye', start: 29.5, end: 31.0 }
      ]
    },
    {
      id: 'sp2', name: 'Carol.wav', path: '/tmp/carol.wav', duration: 40, channels: 1,
      peaks: mkPeaks(40, [[18.1, 18.9], [32.0, 34.0]]),
      words: [
        { id: 'c0', text: 'Totally', start: 18.1, end: 18.9 },
        { id: 'c1', text: 'Cheers', start: 32.0, end: 33.5 }
      ]
    }
  ];
  const musicSources = [];
  if (withMusic) {
    sources.push({
      id: 'mus0', name: 'Transition.wav', path: '/tmp/transition.wav', duration: 4.5, channels: 2,
      peaks: Array(45).fill(0.45)
    });
    musicSources.push({ sourceId: 'mus0', start: 10.5 });
  }
  let referenceSourceId = null;
  if (withReference) {
    sources.push({
      id: 'zref', name: 'Zoom_Reference.m4a', path: '/tmp/zoom.m4a', duration: 40, channels: 2,
      peaks: Array(400).fill(0.25)
    });
    referenceSourceId = 'zref';
  }
  return core.createMultiSpeakerProject({
    name: '3-Speaker Episode',
    sources,
    alignments: [
      { sourceId: 'sp0', name: 'Alice', syncOffset: 0, ...(withReference ? { referenceOffset: 0.5 } : {}) },
      { sourceId: 'sp1', name: 'Bob', syncOffset: 0, ...(withReference ? { referenceOffset: 0.5 } : {}) },
      { sourceId: 'sp2', name: 'Carol', syncOffset: 0, ...(withReference ? { referenceOffset: 0.5 } : {}) }
    ],
    method: withReference ? 'zoom' : 'clap',
    referenceSourceId,
    musicSources
  });
}

function createGuiHarness(initialProject) {
  const callbacks = new Map();
  const canvasDrawCalls = [];
  const makeCtx = (owner) => ({
    strokeStyle: '',
    lineWidth: 1,
    scale() {},
    clearRect() {},
    beginPath() {},
    moveTo(x, y) { canvasDrawCalls.push({ owner, op: 'moveTo', x, y, strokeStyle: this.strokeStyle }); },
    lineTo(x, y) { canvasDrawCalls.push({ owner, op: 'lineTo', x, y, strokeStyle: this.strokeStyle }); },
    stroke() { canvasDrawCalls.push({ owner, op: 'stroke', strokeStyle: this.strokeStyle }); }
  });
  function makeNode(tag = 'div') {
    const classes = new Set();
    const node = {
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
          const i = this.parentNode.children.indexOf(this);
          if (i >= 0) this.parentNode.children.splice(i, 1);
          this.parentNode = null;
        }
      },
      querySelector(selector) {
        if (selector === 'canvas') return this.children.find(c => c.tagName === 'CANVAS') || makeNode('canvas');
        if (selector === 'span') return this._span || (this._span = makeNode('span'));
        return null;
      },
      getContext() { return this._ctx || (this._ctx = makeCtx(this)); },
      querySelectorAll: () => [],
      showModal() { this.open = true; },
      close() { this.open = false; },
      getBoundingClientRect() { return { left: 100, right: 900, top: 0, bottom: 500 }; },
      set innerHTML(v) { this.html = v; this.children = []; },
      get innerHTML() { return this.html || ''; }
    };
    return node;
  }

  const elements = new Map(elementIds.map(id => [id, makeNode()]));
  const el = id => { assert.ok(elements.has(id), `Unknown element ${id}`); return elements.get(id); };
  el('rate').value = '1';
  el('silenceDuration').value = '1';
  el('timeline').getBoundingClientRect = () => ({ left: 100 - el('timelineScroll').scrollLeft });
  const tracksContainer = makeNode();
  const nativeCalls = [];

  const updateDynamicLanes = () => {
    const list = el('timeline').children.filter(c => c.classList?.contains('lane'));
    let top = 32;
    for (const lane of list) {
      const h = lane.dataset.combined === 'true' ? 92 : (lane.classList.contains('music-lane') || lane.classList.contains('reference-lane')) ? 112 : 148;
      lane.getBoundingClientRect = () => ({ top, bottom: top + h });
      top += h + 12;
    }
    return list;
  };

  const windowObj = {
    addEventListener() {},
    getSelection: () => ({ isCollapsed: true, toString: () => '' }),
    webkit: {
      messageHandlers: {
        studio: {
          postMessage(message) {
            nativeCalls.push(message);
            let result = {};
            if (message.action === 'appInfo') result = { language: 'en' };
            else if (message.action === 'modelStatus') result = { model: 'large-v3-turbo', installed: true, models: [{ id: 'large-v3-turbo', label: 'Large v3 Turbo', detail: '', bytes: 1, installed: true }] };
            else if (message.action === 'play') result = { duration: 40, time: message.payload.time || 0, playing: true, rate: message.payload.rate || 1, playbackId: message.payload.playbackId };
            else if (message.action === 'pause') result = { time: 0, playing: false, rate: 0 };
            else if (message.action === 'exportAudio') result = { path: '/tmp/out.wav' };
            else if (message.action === 'autoSaveProject') result = { path: '/tmp/p/project.studio', directory: '/tmp/p', savedAt: new Date().toISOString() };
            else if (message.action === 'listRecentProjects') result = { projects: [] };
            queueMicrotask(() => windowObj.nativeResult(message.id, result, null));
          }
        }
      }
    }
  };

  const doc = {
    documentElement: { lang: 'en' },
    activeElement: null,
    getElementById: el,
    createElement: tag => makeNode(tag),
    addEventListener: (name, fn) => callbacks.set(name, fn),
    querySelector: selector => {
      if (selector === '.tracks-container') return tracksContainer;
      if (selector === '[name="format"]:checked') return { value: 'wav' };
      if (selector === 'dialog[open]') return [...elements.values()].find(e => e.open) || null;
      return null;
    },
    querySelectorAll: selector => {
      if (selector === '.lane') return updateDynamicLanes();
      if (selector === '[data-ui-text]') return [...elements.values()].filter(node => Object.hasOwn(node.dataset, 'uiText'));
      return [];
    }
  };

  const context = vm.createContext({
    StudioCore: core, StudioReview: review, StudioCutTiming: timing,
    document: doc, window: windowObj,
    requestAnimationFrame: fn => fn(),
    setTimeout: () => 0, clearTimeout() {},
    JSON, Math, Number, String, Array, Set, Map, Object, Error, RegExp, Date, Promise, console, queueMicrotask
  });
  vm.runInContext(i18nScript, context);
  context.StudioI18n = windowObj.StudioI18n;
  vm.runInContext(appScript, context);
  if (initialProject) {
    context._init = initialProject;
    vm.runInContext('loadProject(_init)', context);
  }
  const read = expr => JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, context));
  return {
    el, nativeCalls, canvasDrawCalls, read, context, updateDynamicLanes,
    project: () => read('project'),
    click: id => el(id).onclick(),
    dragCombined: (startSec, endSec) => {
      const lane = updateDynamicLanes().find(l => l.dataset.combined === 'true');
      assert.ok(lane, 'Combined lane must exist');
      const sc = read('scale');
      const x = t => 100 + t * sc - el('timelineScroll').scrollLeft;
      const y = (lane.getBoundingClientRect().top + lane.getBoundingClientRect().bottom) / 2;
      el('timeline').onpointerdown({ button: 0, pointerId: 7, clientX: x(startSec), clientY: y, target: { closest: s => s === '.lane' ? lane : null } });
      el('timeline').onpointermove({ clientX: x(endSec), clientY: y });
      el('timeline').onpointerup({ pointerId: 7 });
    },
    toggleMonitorMute: trackId => el('trackLabels').onclick({ target: { closest: s => s === '[data-monitor-mute]' ? { dataset: { monitorMute: String(trackId) } } : null } }),
    toggleCollapse: trackId => el('trackLabels').onclick({ target: { closest: s => s === '[data-collapse-track]' ? { dataset: { collapseTrack: String(trackId) } } : null } }),
    setMixGain: (trackId, pct) => {
      const target = { dataset: { trackGain: String(trackId) }, value: String(pct), parentElement: { querySelector: () => null } };
      el('trackLabels').oninput({ target });
      el('trackLabels').onchange({ target });
    }
  };
}

test('findCollapsibleEditGaps collapses only edit-created all-silent gaps and preserves active speech, natural pauses, synced openings, and transition music', () => {
  let p = make3SpeakerFixture({ withMusic: true });
  // Open a 4s synced gap at t=22 for music (no music placed there yet)
  p = core.splitSpeakersAndOpenGap(p, { time: 22.0, gapDuration: 4.0 });
  // Manually delete 3 words in place on Alice (track 0):
  //   [5, 6]   -> all 3 speakers silent, NO music -> MUST collapse
  //   [12, 13] -> all 3 speakers silent, BUT transition music covers [11.5, 14.5] -> MUST NOT collapse
  //   [18, 19] -> Carol speaks [18.1, 18.9] -> speech MUST stay protected (at most tiny silent edges outside wordPad)
  const aliceClip = p.clips.find(c => c.track === 0 && c.start === 0);
  const edited = {
    ...p,
    clips: core.deleteProjectRanges(p, [
      { start: 5.0, end: 6.0, track: 0, clipId: aliceClip.id },
      { start: 12.0, end: 13.0, track: 0, clipId: aliceClip.id },
      { start: 18.0, end: 19.0, track: 0, clipId: aliceClip.id }
    ])
  };
  core.validate(edited);

  const gaps = core.findCollapsibleEditGaps(edited);
  // [5, 6] is collapsible; [12, 13] is protected by transition music; [22, 26] is an intentional synced opening;
  // natural pauses like [7, 11] where no clips were cut are NOT included.
  assert.ok(gaps.some(g => Math.abs(g.start - 5.0) < 0.01 && Math.abs(g.end - 6.0) < 0.01), `Expected [5,6] in ${JSON.stringify(gaps)}`);
  assert.equal(gaps.some(g => g.end > 10.5 && g.start < 15.0), false, 'Transition music span must never be collapsed');
  assert.equal(gaps.some(g => g.end > 18.07 && g.start < 18.93), false, 'Carol active speech must remain protected');
  assert.equal(gaps.some(g => g.end > 22.0 && g.start < 26.0), false, 'Intentional synced opening must remain protected');
  assert.equal(gaps.some(g => g.end > 7.0 && g.start < 11.0), false, 'Natural pause without an edit cut must not be collapsed');

  const collapsed = core.collapseSyncedRanges(edited, gaps);
  assert.doesNotThrow(() => core.validate(collapsed));
  // Running findCollapsibleEditGaps again finds nothing left to collapse
  assert.deepEqual(core.findCollapsibleEditGaps(collapsed), []);
});

test('collapseSyncedRanges cleanly shrinks or removes overlapped insertedGaps while keeping sync lock valid', () => {
  let p = make3SpeakerFixture();
  p = core.splitSpeakersAndOpenGap(p, { time: 10.0, gapDuration: 5.0 });
  // Opening is at timeline [10, 15].
  // 1. Delete [8, 12] (2s of speech + 2s of opening) -> opening shrinks to 3s, total timeline shrinks by 4s
  const part1 = core.collapseSyncedRanges(p, [{ start: 8.0, end: 12.0 }]);
  assert.doesNotThrow(() => core.validate(part1));
  assert.equal(part1.sync.insertedGaps.length, 1);
  near(part1.sync.insertedGaps[0].duration, 3.0);
  near(core.duration(part1), 41.0);

  // 2. Delete completely across the remaining opening [7, 13] -> opening removed cleanly
  const part2 = core.collapseSyncedRanges(part1, [{ start: 7.0, end: 13.0 }]);
  assert.doesNotThrow(() => core.validate(part2));
  assert.equal(part2.sync.insertedGaps, undefined);
  near(core.duration(part2), 35.0);
});

test('GUI Collapse dead air button collapses edit gaps in one click, respects transition music, and undoes cleanly', () => {
  const fixture = make3SpeakerFixture({ withMusic: true });
  const aliceClip = fixture.clips.find(c => c.track === 0);
  fixture.clips = core.deleteProjectRanges(fixture, [
    { start: 5.0, end: 6.0, track: 0, clipId: aliceClip.id },
    { start: 12.0, end: 13.0, track: 0, clipId: aliceClip.id }
  ]);
  const ui = createGuiHarness(fixture);
  assert.equal(ui.el('collapseDeadAir').disabled, false);

  const beforeDur = core.duration(ui.project());
  ui.click('collapseDeadAir');
  const after = ui.project();
  assert.doesNotThrow(() => core.validate(after));
  near(core.duration(after), beforeDur - 1.0);
  assert.match(ui.el('toast').textContent, /Collapsed 1 dead-air gap \(1\.0s\)/);

  // Clicking again reports nothing left to collapse (music-covered [11, 12] stays protected)
  ui.click('collapseDeadAir');
  assert.equal(ui.el('toast').textContent, 'No collapsible dead air found across all speakers.');

  // Undo restores the 1s gap
  ui.click('undo');
  near(core.duration(ui.project()), beforeDur);
});

test('GUI Combined visualization track renders below all 3 speakers, draws combined waveform, and dragging + Delete ripple-collapses all speakers', async () => {
  const fixture = make3SpeakerFixture({ withMusic: true });
  const ui = createGuiHarness(fixture);

  const lanes = ui.updateDynamicLanes();
  const trackOrder = lanes.map(l => l.dataset.track);
  // Placed directly at the bottom of the 3 speaker tracks, before Music
  assert.deepEqual(trackOrder, ['0', '1', '2', 'combined', '3']);

  // Combined canvas actually rendered speaker waveform bars without creating any combined audio source
  const combinedLane = lanes.find(l => l.dataset.combined === 'true');
  const combinedCanvas = combinedLane.children.find(c => c.tagName === 'CANVAS');
  assert.ok(combinedCanvas, 'Combined lane has a waveform canvas');
  const combinedStrokes = ui.canvasDrawCalls.filter(c => c.owner === combinedCanvas && c.op === 'lineTo');
  assert.ok(combinedStrokes.length > 5, 'Combined canvas draws waveform strokes from speaker peaks');
  assert.equal(ui.project().sources.length, 4, 'No combined audio source is generated');

  // Drag-select [10.0, 12.5] on the combined track
  ui.dragCombined(10.0, 12.5);
  assert.equal(ui.el('rangeOverlay').hidden, false);
  assert.equal(ui.el('rangeOverlay').classList.contains('all-speakers'), true);
  assert.equal(ui.el('reviewSelection').disabled, true);
  assert.match(ui.el('selectionInfo').textContent, /All speakers/);

  // Delete collapses [10.0, 12.5] across ALL 3 speakers together while keeping sync lock valid
  const beforeDur = core.duration(ui.project());
  await ui.click('delete');
  const after = ui.project();
  assert.doesNotThrow(() => core.validate(after));
  near(core.duration(after), beforeDur - 2.5);
  for (const tid of [0, 1, 2]) {
    const pieces = after.clips.filter(c => c.track === tid).sort((a, b) => a.start - b.start);
    assert.equal(pieces.length, 2, `Speaker ${tid} split and collapsed cleanly`);
    near(pieces[0].duration, 10.0);
    near(pieces[1].start, 10.0);
    near(pieces[1].sourceStart, 12.5);
  }
  assert.match(ui.el('toast').textContent, /Deleted and collapsed 2\.50s across all speakers/);

  // Undo restores all 3 speakers completely
  ui.click('undo');
  near(core.duration(ui.project()), beforeDur);
});

test('Playback-only Monitor Mute sits next to M without Solo or playback volume slider, and affects playback only', async () => {
  const fixture = make3SpeakerFixture();
  const aliceClip = fixture.clips.find(c => c.track === 0);
  // Delete Alice's "erm" [18, 19] where Carol is actively speaking [18.1, 18.9]
  fixture.clips = core.deleteProjectRanges(fixture, [{ start: 18.0, end: 19.0, track: 0, clipId: aliceClip.id }]);

  const ui = createGuiHarness(fixture);
  // Verify track controls markup: has data-mute and data-monitor-mute, no data-solo and no data-monitor-gain
  const labelsHtml = ui.el('trackLabels').innerHTML;
  assert.match(labelsHtml, /data-mute="0"/);
  assert.match(labelsHtml, /data-monitor-mute="0"/);
  assert.doesNotMatch(labelsHtml, /data-solo=/, 'Solo button must be removed');
  assert.doesNotMatch(labelsHtml, /data-monitor-gain=/, 'Playback monitor volume slider must be removed');

  // Set Mix volume on Alice (track 0) to 120% (persisted mix setting)
  ui.setMixGain(0, 120);
  near(ui.project().tracks[0].gain, 1.2);
  const undoCountBeforeMonitor = ui.read('undoStack.length');
  vm.runInContext('dirty = false', ui.context);

  // 1. Playback-only Monitor Mute on Carol (track 2)
  ui.toggleMonitorMute(2);

  // Must NOT mutate project.tracks, must NOT mark dirty, must NOT add undo entries
  assert.equal(ui.project().tracks[2].muted, false, 'Monitor mute must not mutate project track.muted');
  assert.equal(ui.read('dirty'), false, 'Monitor mute must not mark project dirty');
  assert.equal(ui.read('undoStack.length'), undoCountBeforeMonitor, 'Monitor mute must not push undo entries');

  // 2. Playback honors monitor mute (Carol excluded) and uses Alice Mix gain 1.2
  await ui.click('play');
  await new Promise(r => setImmediate(r));
  const playCall = ui.nativeCalls.filter(c => c.action === 'play').at(-1);
  assert.ok(playCall, 'Play was invoked');
  assert.equal(playCall.payload.clips.some(c => c.track === 2), false, 'Monitor-muted Carol excluded from playback');
  assert.equal(playCall.payload.clips.some(c => c.track === 0), true, 'Alice included in playback');
  assert.equal(playCall.payload.clips.some(c => c.track === 1), true, 'Bob included in playback');
  near(playCall.payload.tracks.find(t => t.id === 0).gain, 1.2);

  // 3. Toggling Monitor Mute LIVE while playing restarts playback immediately with updated tracks
  ui.toggleMonitorMute(2); // unmute Carol for playback
  await new Promise(r => setImmediate(r));
  const livePlayCall = ui.nativeCalls.filter(c => c.action === 'play').at(-1);
  assert.notEqual(livePlayCall, playCall);
  assert.equal(livePlayCall.payload.clips.some(c => c.track === 2), true, 'Unmuting monitor immediately restores Carol in live playback');

  // Re-mute Carol for playback to verify editing & export still ignore it
  ui.toggleMonitorMute(2);
  await new Promise(r => setImmediate(r));

  // 4. Editing / dead-air detection STILL protects monitor-muted Carol's active speech at [18.1, 18.9]!
  const spans = core.findCollapsibleEditGaps(ui.project());
  assert.equal(spans.some(s => s.end > 18.07 && s.start < 18.93), false, 'Monitor-muted Carol speech must still protect dead-air collapse');

  // 5. Export COMPLETELY ignores monitor mute (Carol included) and uses Mix gain 1.2
  await ui.click('exportConfirm');
  await new Promise(r => setImmediate(r));
  const exportCall = ui.nativeCalls.filter(c => c.action === 'exportAudio').at(-1);
  assert.ok(exportCall, 'Export was invoked');
  assert.equal(exportCall.payload.clips.some(c => c.track === 2), true, 'Export must include monitor-muted Carol');
  near(exportCall.payload.tracks.find(t => t.id === 0).gain, 1.2, 'Export must use Mix gain (1.2)');
});

test('Zoom reference track is hidden from timeline, all tracks collapse/expand vertically, and zoom anchors to selected time point', () => {
  const fixture = make3SpeakerFixture({ withMusic: true, withReference: true });
  const ui = createGuiHarness(fixture);

  // Reference track exists in project data (track 3), Music is track 4
  assert.equal(ui.project().tracks.find(t => t.role === 'reference').id, 3);
  const lanes = ui.updateDynamicLanes();
  const trackIds = lanes.map(l => l.dataset.track);
  // Zoom reference (track 3) MUST be hidden from rendered lanes!
  assert.deepEqual(trackIds, ['0', '1', '2', 'combined', '4']);
  assert.doesNotMatch(ui.el('trackLabels').innerHTML, /Zoom Reference/);

  // Collapse Alice (track 0) and Combined track without mutating project/dirty/undo
  vm.runInContext('dirty = false', ui.context);
  const undoBefore = ui.read('undoStack.length');
  const heightBefore = parseInt(ui.el('timeline').style.height, 10);
  ui.toggleCollapse(0);
  ui.toggleCollapse('combined');
  const heightCollapsed = parseInt(ui.el('timeline').style.height, 10);
  assert.ok(heightCollapsed < heightBefore - 100, `Collapsed timeline should shrink (${heightCollapsed} < ${heightBefore})`);
  assert.equal(ui.read('dirty'), false);
  assert.equal(ui.read('undoStack.length'), undoBefore);
  const collapsedLanes = ui.updateDynamicLanes();
  assert.equal(collapsedLanes[0].classList.contains('collapsed-lane'), true);
  assert.equal(collapsedLanes[3].classList.contains('collapsed-lane'), true);

  // Expanding restores original height
  ui.toggleCollapse(0);
  ui.toggleCollapse('combined');
  assert.equal(parseInt(ui.el('timeline').style.height, 10), heightBefore);

  // Zoom towards selected time point: seek to t=25s, ensure it stays pinned at its screen X when zooming in
  vm.runInContext('time = 25; scale = 12; $("timelineScroll").scrollLeft = 0;', ui.context);
  const screenXBefore = 25 * ui.read('scale') - ui.el('timelineScroll').scrollLeft; // 300px
  vm.runInContext('zoom(65)', ui.context);
  const scaleAfter = ui.read('scale');
  const scrollAfter = ui.el('timelineScroll').scrollLeft;
  assert.ok(scaleAfter > 20);
  near(25 * scaleAfter - scrollAfter, screenXBefore, 1e-3, 'Zooming in should pin the selected playhead time to its screen X');

  // When a range [26, 30] is selected (midpoint 28s) and scrolled off-screen, zoom centers on midpoint 28s
  vm.runInContext('range = { start: 26, end: 30, track: 0 }; $("timelineScroll").scrollLeft = 2000; zoom(65);', ui.context);
  const scaleRange = ui.read('scale');
  const scrollRange = ui.el('timelineScroll').scrollLeft;
  near(28 * scaleRange - scrollRange, 400, 1e-3, 'Zooming when selected range is off-screen should center its midpoint');
});
