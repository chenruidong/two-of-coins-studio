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
const appSource = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
const elementIds = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);

function makePeaks(duration, pps, fn) {
  const n = Math.round(duration * pps);
  const out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = fn(i / pps);
  return out;
}

function dbToLin(db) {
  return Math.pow(10, db / 20);
}

function makeRoomTwoTrackProject() {
  // 24-second synthetic 2-speaker room recording:
  //   0–6s  : Speaker A solo (-16 dB), Speaker B has -36 dB bleed (20 dB isolation)
  //   6–10s : Simultaneous speech! Speaker A (-16 dB) + Speaker B (-18 dB)
  //   10–16s: Speaker B solo (-14 dB), Speaker A has -37 dB bleed (23 dB isolation)
  //   16–19s: Loud Speaker B (-8 dB) + normal Speaker A (-20 dB) => 12 dB raw diff,
  //           but 11 dB above expected bleed (-31 dB), so adaptive isolation MUST keep A!
  //   19–24s: Speaker A solo (-16 dB), Speaker B has -36 dB bleed
  const duration = 24;
  const pps = 50;
  const peaksA = makePeaks(duration, pps, t => {
    if (t < 6) return dbToLin(-16);
    if (t < 10) return dbToLin(-16);
    if (t < 16) return dbToLin(-37);
    if (t < 19) return dbToLin(-20);
    return dbToLin(-16);
  });
  const peaksB = makePeaks(duration, pps, t => {
    if (t < 6) return dbToLin(-36);
    if (t < 10) return dbToLin(-18);
    if (t < 16) return dbToLin(-14);
    if (t < 19) return dbToLin(-8);
    return dbToLin(-36);
  });

  // Duplicate words on both tracks during solo speech + distinct words during overlap
  const wordsA = [
    { id: 'a1', start: 1.0, end: 2.0, text: 'hello' },
    { id: 'a2', start: 3.0, end: 4.0, text: 'world' },
    { id: 'a3', start: 7.0, end: 8.5, text: 'overlapA' },
    { id: 'a4', start: 11.5, end: 13.0, text: 'bleedFromB' },
    { id: 'a5', start: 13.5, end: 14.5, text: 'moreBleed' },
    { id: 'a6', start: 17.0, end: 18.0, text: 'softSimultaneousA' },
    { id: 'a7', start: 20.5, end: 22.0, text: 'closingA' }
  ];
  const wordsB = [
    { id: 'b1', start: 1.0, end: 2.0, text: 'hello' },
    { id: 'b2', start: 3.0, end: 4.0, text: 'world' },
    { id: 'b3', start: 7.2, end: 8.8, text: 'overlapB' },
    { id: 'b4', start: 11.5, end: 13.0, text: 'bleedFromB' },
    { id: 'b5', start: 13.5, end: 14.5, text: 'moreBleed' },
    { id: 'b6', start: 17.0, end: 18.0, text: 'loudSimultaneousB' },
    { id: 'b7', start: 20.5, end: 22.0, text: 'closingA' }
  ];

  return {
    version: 3,
    name: 'Room Interview',
    mode: 'multispeaker',
    sync: { method: 'aligned', locked: true },
    sources: [
      { id: 'sA', name: 'Host A', path: '/a.wav', duration, sampleRate: 44100, channels: 1, peaks: peaksA, words: wordsA },
      { id: 'sB', name: 'Host B', path: '/b.wav', duration, sampleRate: 44100, channels: 1, peaks: peaksB, words: wordsB }
    ],
    tracks: [
      { id: 0, name: 'Host A', role: 'speaker', color: '#87b9c8', sourceId: 'sA', syncOffset: 0, syncMethod: 'aligned', syncConfidence: 1, gain: 1, muted: false, solo: false, includeInExport: true },
      { id: 1, name: 'Host B', role: 'speaker', color: '#c89b7b', sourceId: 'sB', syncOffset: 0, syncMethod: 'aligned', syncConfidence: 1, gain: 1, muted: false, solo: false, includeInExport: true }
    ],
    clips: [
      { id: 'cA', sourceId: 'sA', track: 0, start: 0, sourceStart: 0, duration },
      { id: 'cB', sourceId: 'sB', track: 1, start: 0, sourceStart: 0, duration }
    ]
  };
}

test('suppressMicBleed silences high-confidence secondary pickups, keeps simultaneous speech, and removes bleed transcripts', () => {
  const project = makeRoomTwoTrackProject();
  assert.equal(core.canSuppressMicBleed(project), true);

  const res = core.suppressMicBleed(project, { minMarginDb: 12, guardSec: 0.15 });
  assert.ok(res.count >= 3, `expected >= 3 suppressed bleed ranges, got ${res.count}`);
  assert.equal(res.trackCount, 2);
  assert.ok(res.removedSeconds > 14, `expected > 14s total bleed removed, got ${res.removedSeconds}`);
  assert.equal(res.removedWords, 5);
  assert.ok(res.pairIsolation['0->1'] >= 19 && res.pairIsolation['0->1'] <= 21);
  assert.ok(res.pairIsolation['1->0'] >= 22 && res.pairIsolation['1->0'] <= 24);

  // Sync-locked project must remain valid with zero drift
  core.validate(res.project);

  // Check visible transcript words after suppression
  const visible = core.projectWords(res.project);
  const visA = visible.filter(w => w.track === 0).map(w => w.text);
  const visB = visible.filter(w => w.track === 1).map(w => w.text);

  // Track A kept solo speech + overlap + loud-B/normal-A simultaneous speech, dropped bleed from B
  assert.deepEqual(visA, ['hello', 'world', 'overlapA', 'softSimultaneousA', 'closingA']);
  // Track B kept overlap + solo speech + loud simultaneous speech, dropped bleed from A
  assert.deepEqual(visB, ['overlapB', 'bleedFromB', 'moreBleed', 'loudSimultaneousB']);

  // Original immutable source transcripts were never mutated
  assert.equal(project.sources[0].words.length, 7);
  assert.equal(project.sources[1].words.length, 7);
});

test('suppressMicBleed protects speech edges by guardSec and handles 3 speakers while ignoring music/reference tracks', () => {
  const duration = 12;
  const pps = 50;
  // 0-4s: S0 solo; 4-8s: S1 solo; 8-12s: S2 solo; Music is loud throughout
  const peaks0 = makePeaks(duration, pps, t => dbToLin(t < 4 ? -15 : -37));
  const peaks1 = makePeaks(duration, pps, t => dbToLin(t >= 4 && t < 8 ? -15 : -37));
  const peaks2 = makePeaks(duration, pps, t => dbToLin(t >= 8 ? -15 : -37));
  const peaksM = makePeaks(duration, pps, () => dbToLin(-10));

  const project = {
    version: 3,
    name: 'Three Speakers + Music',
    mode: 'multispeaker',
    sync: { method: 'aligned', locked: true },
    sources: [
      { id: 's0', name: 'S0', path: '/0.wav', duration, sampleRate: 44100, channels: 1, peaks: peaks0, words: [] },
      { id: 's1', name: 'S1', path: '/1.wav', duration, sampleRate: 44100, channels: 1, peaks: peaks1, words: [] },
      { id: 's2', name: 'S2', path: '/2.wav', duration, sampleRate: 44100, channels: 1, peaks: peaks2, words: [] },
      { id: 'sm', name: 'BGM', path: '/m.wav', duration, sampleRate: 44100, channels: 2, peaks: peaksM, words: [] }
    ],
    tracks: [
      { id: 0, name: 'S0', role: 'speaker', color: '#87b9c8', sourceId: 's0', syncOffset: 0, syncMethod: 'aligned', syncConfidence: 1, gain: 1, muted: false, solo: false, includeInExport: true },
      { id: 1, name: 'S1', role: 'speaker', color: '#c89b7b', sourceId: 's1', syncOffset: 0, syncMethod: 'aligned', syncConfidence: 1, gain: 1, muted: false, solo: false, includeInExport: true },
      { id: 2, name: 'S2', role: 'speaker', color: '#9bc887', sourceId: 's2', syncOffset: 0, syncMethod: 'aligned', syncConfidence: 1, gain: 1, muted: false, solo: false, includeInExport: true },
      { id: 3, name: 'Music', role: 'music', color: '#9b98bc', gain: 1, muted: false, solo: false, includeInExport: true }
    ],
    clips: [
      { id: 'c0', sourceId: 's0', track: 0, start: 0, sourceStart: 0, duration },
      { id: 'c1', sourceId: 's1', track: 1, start: 0, sourceStart: 0, duration },
      { id: 'c2', sourceId: 's2', track: 2, start: 0, sourceStart: 0, duration },
      { id: 'cm', sourceId: 'sm', track: 3, start: 0, sourceStart: 0, duration }
    ]
  };

  const res = core.suppressMicBleed(project, { minMarginDb: 12, guardSec: 0.2 });
  assert.equal(res.trackCount, 3);
  // Music clip completely untouched
  const musicClips = res.project.clips.filter(c => c.track === 3);
  assert.equal(musicClips.length, 1);
  assert.equal(musicClips[0].duration, duration);
  // S1 kept around [4 - guard, 8 + guard]
  const s1Clips = res.project.clips.filter(c => c.track === 1);
  assert.equal(s1Clips.length, 1);
  assert.ok(s1Clips[0].start <= 3.85, `expected guard before S1 onset at 4.0s, got ${s1Clips[0].start}`);
  assert.ok(s1Clips[0].start + s1Clips[0].duration >= 8.15, `expected guard after S1 end at 8.0s, got ${s1Clips[0].start + s1Clips[0].duration}`);
});

test('suppressMicBleed validates options, respects audioProcessing processedPeaks, and blocks during active review', () => {
  const project = makeRoomTwoTrackProject();
  assert.throws(() => core.suppressMicBleed(project, { minMarginDb: 2 }), /between 6 dB and 30 dB/);
  assert.throws(() => core.suppressMicBleed(project, { guardSec: 2 }), /between 0 and 1 seconds/);
  assert.throws(() => core.suppressMicBleed({ ...project, review: { cuts: [] } }), /Finish review before suppressing mic bleed/);

  // Single speaker project cannot suppress bleed
  const single = {
    version: 3,
    name: 'Single',
    mode: 'single',
    sources: [project.sources[0]],
    tracks: [project.tracks[0]],
    clips: [project.clips[0]]
  };
  assert.equal(core.canSuppressMicBleed(single), false);

  // Uses processedPeaks when audioProcessing.enabled is true
  const dur = 10;
  const flatPeaks = makePeaks(dur, 50, () => dbToLin(-20));
  const procA = makePeaks(dur, 50, t => dbToLin(t < 5 ? -15 : -38));
  const procB = makePeaks(dur, 50, t => dbToLin(t < 5 ? -38 : -15));
  const procProject = {
    version: 3,
    name: 'Processed',
    mode: 'multispeaker',
    sync: { method: 'aligned', locked: true },
    audioProcessing: { enabled: true },
    sources: [
      { id: 'sA', name: 'A', path: '/a.wav', duration: dur, sampleRate: 44100, channels: 1, peaks: flatPeaks, processedPeaks: procA, words: [] },
      { id: 'sB', name: 'B', path: '/b.wav', duration: dur, sampleRate: 44100, channels: 1, peaks: flatPeaks, processedPeaks: procB, words: [] }
    ],
    tracks: project.tracks,
    clips: [
      { id: 'cA', sourceId: 'sA', track: 0, start: 0, sourceStart: 0, duration: dur },
      { id: 'cB', sourceId: 'sB', track: 1, start: 0, sourceStart: 0, duration: dur }
    ]
  };
  const resProc = core.suppressMicBleed(procProject);
  assert.equal(resProc.trackCount, 2);
  assert.ok(resProc.removedSeconds > 8);
});

function createUIHarness(initialProject) {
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
      clientWidth: 800,
      offsetWidth: 800,
      offsetHeight: 24,
      children: [],
      attributes: {},
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k]; },
      removeAttribute(k) { delete this.attributes[k]; },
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
      getBoundingClientRect() { return { left: 100, right: 900, top: 0, bottom: 24 }; },
      set innerHTML(v) { this.html = v; this.children = []; },
      get innerHTML() { return this.html || ''; }
    };
    node.classList = makeClassList(node);
    return node;
  }

  const elements = new Map(elementIds.map(id => [id, makeNode()]));
  const el = id => { assert.ok(elements.has(id), `Unknown element ${id}`); return elements.get(id); };
  el('rate').value = '1';
  el('zoom').value = '25';
  el('silenceThresholdDb').value = '-40';
  el('silenceKeepGap').value = '0.35';
  el('silenceInPlaceThresholdDb').value = '-40';
  el('silenceInPlaceKeepGap').value = '0.35';
  el('bleedMarginDb').value = '12';
  el('bleedGuardSec').value = '0.15';

  const hostCalls = [];
  const tracksContainer = makeNode();
  const doc = {
    documentElement: { lang: 'en', style: {} },
    activeElement: null,
    body: makeNode('body'),
    getElementById: id => elements.get(id) || null,
    createElement: tag => makeNode(tag),
    querySelector(sel) {
      if (sel === '.tracks-container') return tracksContainer;
      if (sel === '.workspace') return el('workspace');
      if (sel === '.library') return makeNode('aside');
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '.lane') return el('timeline').children.filter(c => c.className?.split(/\s+/).includes('lane'));
      return [];
    },
    addEventListener() {}
  };
  const win = {
    document: doc,
    innerWidth: 1400,
    innerHeight: 900,
    StudioCore: core,
    StudioReview: review,
    StudioCutTiming: cutTiming,
    StudioI18n: i18n,
    devicePixelRatio: 1,
    getSelection: () => ({ isCollapsed: true, rangeCount: 0, removeAllRanges() {} }),
    requestAnimationFrame: fn => fn(),
    cancelAnimationFrame() {},
    setTimeout: () => 1,
    clearTimeout() {},
    addEventListener() {},
    webkit: {
      messageHandlers: {
        studio: {
          postMessage(msg) {
            hostCalls.push(msg);
          }
        }
      }
    }
  };
  const sandbox = vm.createContext({
    window: win,
    document: doc,
    StudioCore: core,
    StudioReview: review,
    StudioCutTiming: cutTiming,
    StudioI18n: i18n,
    console,
    Math, Date, JSON, Map, Set, WeakMap, Array, Object, Number, String, Boolean, Error, RegExp, Promise,
    Float32Array, Float64Array, Uint8Array, Int32Array, Uint16Array,
    setTimeout: win.setTimeout,
    clearTimeout: win.clearTimeout,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame
  });
  vm.runInContext(appSource, sandbox, { filename: 'app.js' });
  sandbox.__initProject = core.prepareEditorProject(initialProject);
  vm.runInContext('project = __initProject; scale = 20; renderedTracksSignature = ""; render();', sandbox);
  return {
    el,
    hostCalls,
    run: code => vm.runInContext(code, sandbox)
  };
}

test('UI shows Mic bleed suppression panel for multi-speaker projects, applies suppression, and supports Undo', () => {
  const project = makeRoomTwoTrackProject();
  const { el, run } = createUIHarness(project);

  assert.equal(el('bleedSuppressionPanel').hidden, false);
  assert.equal(el('suppressBleedBtn').disabled, false);

  el('suppressBleedBtn').onclick();
  assert.match(el('toast').textContent, /Suppressed \d+ mic bleed segments across 2 tracks/);
  assert.match(el('toast').textContent, /5 transcript words removed/);

  const after = run('project');
  assert.equal(core.projectWords(after).length, 9);

  // Undo restores all clips and transcript words
  run('history(true)');
  const undone = run('project');
  assert.equal(undone.clips.length, 2);
  assert.equal(core.projectWords(undone).length, 14);
});

test('Chinese i18n covers mic bleed suppression labels and dynamic toast messages', () => {
  i18n.setLanguage('zh');
  try {
    assert.equal(i18n.text('Mic bleed suppression'), '串音消除');
    assert.equal(i18n.text('Suppress mic bleed'), '消除串音');
    assert.equal(
      i18n.text('No high-confidence mic bleed found above 12 dB separation.'),
      '未发现高于 12 dB 电平差的高置信度串音。'
    );
    assert.equal(
      i18n.text('Suppressed 12 mic bleed segments across 2 tracks (45.3s, 180 transcript words removed). ⌘Z to undo.'),
      '已在 2 条轨道消除 12 段串音（共 45.3 秒，已移除 180 个转录词）。按 ⌘Z 撤销。'
    );
  } finally {
    i18n.setLanguage('en');
  }
});

test('sourceActiveRanges packs kept speech after debleed, merges short gaps, and skips packing on uncut tracks', () => {
  const project = makeRoomTwoTrackProject();
  // Before bleed suppression, full 24s clip covers 100% -> returns null (direct full-file path)
  assert.equal(core.sourceActiveRanges(project, 'sA'), null);
  assert.equal(core.sourceActiveRanges(project, 'sB'), null);

  // After bleed suppression, activeRanges covers only each speaker's kept intervals
  const res = core.suppressMicBleed(project, { minMarginDb: 12, guardSec: 0.15 });
  const rangesA = core.sourceActiveRanges(res.project, 'sA');
  const rangesB = core.sourceActiveRanges(res.project, 'sB');
  assert.ok(Array.isArray(rangesA) && rangesA.length === 2, `expected 2 active ranges for sA, got ${JSON.stringify(rangesA)}`);
  assert.ok(Array.isArray(rangesB) && rangesB.length === 1, `expected 1 active range for sB, got ${JSON.stringify(rangesB)}`);
  // sA kept [0..~10.15] and [~15.85..24], skipping [~10.15..~15.85]
  assert.ok(rangesA[0].start < 0.1 && rangesA[0].end > 10.0 && rangesA[0].end < 10.5);
  assert.ok(rangesA[1].start > 15.5 && rangesA[1].start < 16.0 && rangesA[1].end > 23.9);
  // sB kept [~5.85..~19.15], skipping both A-solo spans
  assert.ok(rangesB[0].start > 5.5 && rangesB[0].start < 6.0 && rangesB[0].end > 19.0 && rangesB[0].end < 19.5);

  // Short gaps (<= 0.5s) merge into continuous intervals; muted clips are excluded
  const custom = {
    version: 3,
    name: 'Merge Gap',
    mode: 'single',
    sources: [{ id: 's0', name: 'A', path: '/a.wav', duration: 20, peaks: [0.3], words: [] }],
    tracks: [{ id: 0, name: 'Voice', role: 'speaker', color: '#87b9c8', gain: 1, muted: false, solo: false, includeInExport: true }],
    clips: [
      { id: 'c1', sourceId: 's0', track: 0, start: 1, sourceStart: 1, duration: 2 },
      { id: 'c2', sourceId: 's0', track: 0, start: 3.4, sourceStart: 3.4, duration: 2 },
      { id: 'c3', sourceId: 's0', track: 0, start: 8, sourceStart: 8, duration: 2, muted: true },
      { id: 'c4', sourceId: 's0', track: 0, start: 12, sourceStart: 12, duration: 2 }
    ]
  };
  assert.deepEqual(core.sourceActiveRanges(custom, 's0'), [
    { start: 1, end: 5.4 },
    { start: 12, end: 14 }
  ]);
});

test('UI transcribe forwards activeRanges when source was debleeded before transcription', async () => {
  const project = makeRoomTwoTrackProject();
  // Clear words so tracks are untranscribed
  project.sources[0].words = [];
  project.sources[1].words = [];
  const { el, hostCalls, run } = createUIHarness(project);

  // Run mic bleed suppression first (before transcription!)
  el('suppressBleedBtn').onclick();
  assert.ok(run('project').clips.length >= 3);

  // Trigger runTranscription and inspect the native bridge payload
  const p = run(`(async () => {
    const src = project.sources[0];
    runTranscription(src, 'large-v3');
  })()`);
  await p;
  const txCall = hostCalls.find(c => c.action === 'transcribe');
  assert.ok(txCall, 'expected transcribe native bridge call');
  assert.ok(Array.isArray(txCall.payload.activeRanges), 'expected activeRanges in transcribe payload');
  assert.equal(txCall.payload.activeRanges.length, 2);
});

test('cutTimingNotice dismisses on click and schedules auto-hide', () => {
  const project = makeRoomTwoTrackProject();
  const { el, run } = createUIHarness(project);
  run(`timingIssues = [{ label: '然后', reason: 'Transcript timing lands mostly in quiet audio. Locate the spoken word in the waveform before cutting.' }]; renderTimingNotice(true);`);
  assert.equal(el('cutTimingNotice').hidden, false);
  assert.match(el('cutTimingNotice').textContent, /然后/);
  assert.ok(run('timingNoticeTimer !== null'), 'expected auto-hide timer to be scheduled');

  // Clicking the notice immediately dismisses it and clears the timer
  el('cutTimingNotice').onclick();
  assert.equal(el('cutTimingNotice').hidden, true);
  assert.equal(run('timingIssues.length'), 0);
  assert.equal(run('timingNoticeTimer'), null);
});
