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

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

function makeMultiFixture() {
  const sources = [
    {
      id: 'sp0', name: 'Alice.wav', path: '/tmp/alice.wav', duration: 60, channels: 1,
      peaks: Array(600).fill(0.3),
      words: [
        { id: 'w0', text: 'Intro', start: 1.0, end: 2.0 },
        { id: 'w1', text: 'um', start: 10.0, end: 11.0 },
        { id: 'w2', text: 'after', start: 30.0, end: 31.0 }
      ]
    },
    {
      id: 'sp1', name: 'Bob.wav', path: '/tmp/bob.wav', duration: 60, channels: 1,
      peaks: Array(600).fill(0.3),
      words: [
        { id: 'b0', text: 'Reply', start: 28.0, end: 29.0 }
      ]
    },
    {
      id: 'zref', name: 'Zoom.m4a', path: '/tmp/zoom.m4a', duration: 65, channels: 2,
      peaks: Array(650).fill(0.2)
    }
  ];
  return core.createMultiSpeakerProject({
    name: 'v32 Episode',
    sources,
    alignments: [
      { sourceId: 'sp0', name: 'Alice', syncOffset: 0.0, referenceOffset: 0.5 },
      { sourceId: 'sp1', name: 'Bob', syncOffset: 1.5, referenceOffset: 0.5 }
    ],
    method: 'zoom',
    referenceSourceId: 'zref'
  });
}

function v32Editor(initialProject = null, options = {}) {
  const callbacks = new Map();
  const canvas = () => ({ style: {}, getContext: () => ({ scale() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, clearRect() {} }) });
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
      appendChild(child) { this.children.push(child); return child; },
      insertBefore(child, ref) {
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
      },
      remove() {},
      querySelector(selector) {
        if (selector === 'canvas') return canvas();
        if (selector === 'span') return this._span || (this._span = makeNode('span'));
        return null;
      },
      getContext: () => canvas().getContext(),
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
  el('gapDuration').value = '5';
  el('gapFadeOutEnabled').checked = true;
  el('gapFadeInEnabled').checked = true;
  el('gapFadeOut').value = '0.5';
  el('gapFadeIn').value = '0.5';
  el('gapMusicFadeIn').value = '0.5';
  el('gapMusicFadeOut').value = '0.5';
  el('timeline').getBoundingClientRect = () => ({ left: 100 - el('timelineScroll').scrollLeft });
  const tracksContainer = makeNode();
  const syncRadios = ['clap', 'zoom'].map(v => Object.assign(makeNode('input'), { name: 'syncMethod', value: v, checked: v === 'clap' }));
  const nativeCalls = [];

  const updateDynamicLanes = () => {
    const list = el('timeline').children.filter(c => c.classList?.contains('lane'));
    list.forEach((lane, i) => {
      const top = 32 + i * 160;
      lane.getBoundingClientRect = () => ({ top, bottom: top + 148 });
    });
    return list;
  };

  const windowObj = {
    addEventListener() {},
    getSelection: () => ({ isCollapsed: true, toString: () => '' }),
    webkit: {
      messageHandlers: {
        studio: {
          postMessage(message) {
            nativeCalls.push(JSON.parse(JSON.stringify(message)));
            let result = {};
            if (message.action === 'appInfo') result = { language: options.language || 'en' };
            else if (message.action === 'setLanguage') result = { language: message.payload.language };
            else if (message.action === 'setRate') result = { time: 0, playing: true, rate: message.payload.rate };
            else if (options.nativeHandler) result = options.nativeHandler(message);
            queueMicrotask(() => windowObj.nativeResult(message.id, structuredClone(result), null));
          }
        }
      }
    }
  };

  const documentObj = {
    activeElement: { matches: () => false },
    getElementById: el,
    addEventListener(name, cb) { callbacks.set(name, cb); },
    createElement: makeNode,
    documentElement: { lang: 'en' },
    querySelector: selector => {
      if (selector === '.tracks-container') return tracksContainer;
      if (selector === '[name="format"]:checked') return { value: 'wav' };
      if (selector === 'dialog[open]') return [...elements.values()].find(e => e.open) || null;
      if (selector === 'input[name="syncMethod"][value="zoom"]') return syncRadios[1];
      return null;
    },
    querySelectorAll: selector => {
      if (selector === '.lane') return updateDynamicLanes();
      if (selector === 'input[name="syncMethod"]') return syncRadios;
      if (selector === '[data-ui-text]') return [...elements.values()].filter(node => Object.hasOwn(node.dataset, 'uiText'));
      return [];
    }
  };

  const context = vm.createContext({
    StudioCore: core, StudioReview: review, StudioCutTiming: timing,
    window: windowObj, document: documentObj, CSS: { escape: s => s },
    setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame: fn => fn()
  });
  vm.runInContext(i18nScript, context, { filename: 'i18n.js' });
  context.StudioI18n = windowObj.StudioI18n;
  vm.runInContext(appScript, context, { filename: 'app.js' });
  if (initialProject) {
    context.fixture = structuredClone(initialProject);
    vm.runInContext('loadProject(fixture)', context);
  }
  const read = expr => JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, context));
  return {
    el, elements, nativeCalls, read, context, windowObj,
    project: () => read('project'),
    click: id => el(id).onclick(),
    key: k => callbacks.get('keydown')({ key: k, code: k === ' ' ? 'Space' : '', target: { matches: () => false }, preventDefault() {} }),
    playbackEvent: (t, playing, rate = 1) => {
      const pid = nativeCalls.filter(c => c.action === 'play').at(-1)?.payload.playbackId;
      windowObj.nativeEvent('playback', { time: t, playing, rate, playbackId: pid });
    },
    dragClipHeader: (clipId, deltaSec, targetTrackId = null) => {
      const clip = read('project.clips').find(c => c.id === clipId);
      assert.ok(clip, `Missing clip ${clipId}`);
      const lanes = updateDynamicLanes();
      const srcLane = lanes.find(l => Number(l.dataset.track) === clip.track);
      const dstLane = lanes.find(l => Number(l.dataset.track) === (targetTrackId ?? clip.track));
      const scale = read('scale');
      const x = t => 100 + t * scale - el('timelineScroll').scrollLeft;
      const srcY = (srcLane.getBoundingClientRect().top + srcLane.getBoundingClientRect().bottom) / 2;
      const dstY = (dstLane.getBoundingClientRect().top + dstLane.getBoundingClientRect().bottom) / 2;
      const grab = clip.start + Math.min(1, clip.duration / 2);
      const clipEl = { dataset: { clip: clipId } };
      el('timeline').onpointerdown({
        button: 0, pointerId: 1, clientX: x(grab), clientY: srcY,
        target: { closest: s => (s === '.lane' ? srcLane : s === '[data-clip]' || s === '.clip-header' ? clipEl : null) }
      });
      el('timeline').onpointermove({ clientX: x(grab + deltaSec), clientY: dstY });
      el('timeline').onpointerup({ pointerId: 1 });
    }
  };
}

test('playback speed control offers 0.5, 0.75, 1, 1.1, 1.2, 1.25, 1.5, 2x and keeps timeline synced on live speed changes', async () => {
  const rateSelectMatch = indexHtml.match(/<select id="rate"[^>]*>([\s\S]*?)<\/select>/);
  assert.ok(rateSelectMatch, 'Missing #rate select');
  const values = [...rateSelectMatch[1].matchAll(/<option value="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(values, ['0.5', '0.75', '1', '1.1', '1.2', '1.25', '1.5', '2']);
  assert.match(rateSelectMatch[1], /<option value="1" selected>1×<\/option>/);

  const ui = v32Editor(makeMultiFixture());
  ui.el('rate').value = '1.2';
  await ui.click('play');
  const playCall = ui.nativeCalls.find(c => c.action === 'play');
  assert.equal(playCall.payload.rate, 1.2);

  // Switch speed live while playing — must use live setRate without restarting or losing playhead sync
  const pauseCountBefore = ui.nativeCalls.filter(c => c.action === 'pause').length;
  for (const nextRate of ['0.5', '0.75', '1.1', '1.25', '1.5', '2']) {
    ui.el('rate').value = nextRate;
    ui.el('rate').onchange();
  }
  const setRateCalls = ui.nativeCalls.filter(c => c.action === 'setRate').map(c => c.payload.rate);
  assert.deepEqual(setRateCalls, [0.5, 0.75, 1.1, 1.25, 1.5, 2]);
  assert.equal(ui.nativeCalls.filter(c => c.action === 'pause').length, pauseCountBefore);

  // Playback events drive playhead pixel position and time display in lockstep
  const scale = ui.read('scale');
  ui.playbackEvent(1.5, true, 1.5);
  near(ui.read('time'), 1.5);
  assert.equal(ui.el('playhead').style.left, 1.5 * scale + 'px');
  assert.equal(ui.el('currentTime').textContent, '00:01.50');
  assert.equal(ui.read('playingKeys.size'), 1);

  ui.playbackEvent(30.4, true, 2.0);
  near(ui.read('time'), 30.4);
  assert.equal(ui.el('playhead').style.left, 30.4 * scale + 'px');
  assert.equal(ui.el('currentTime').textContent, '00:30.40');
});

test('unlocked music track imports without speaker lock and moves freely to any timeline position', async () => {
  const sp0 = { id: 'sp0', name: 'Alice.wav', path: '/tmp/a.wav', duration: 40, channels: 1, peaks: [0.3] };
  const sp1 = { id: 'sp1', name: 'Bob.wav', path: '/tmp/b.wav', duration: 40, channels: 1, peaks: [0.3] };
  const mus = { id: 'mus0', name: 'Intro.mp3', path: '/tmp/intro.mp3', duration: 8, channels: 2, peaks: [0.4] };
  const mus2 = { id: 'mus1', name: 'Break.mp3', path: '/tmp/break.mp3', duration: 5, channels: 2, peaks: [0.4] };

  // Core: createMultiSpeakerProject with musicSources creates an unlocked music track unaffected by trimPreRoll
  const proj = core.createMultiSpeakerProject({
    name: 'With Music',
    sources: [sp0, sp1, mus],
    alignments: [
      { sourceId: 'sp0', name: 'Alice', syncOffset: 3.0 },
      { sourceId: 'sp1', name: 'Bob', syncOffset: 0.0 }
    ],
    method: 'clap',
    musicSources: [{ sourceId: 'mus0', start: 12.5 }],
    trimPreRoll: true
  });
  assert.doesNotThrow(() => core.validate(proj));
  const musicTrack = proj.tracks.find(t => t.role === 'music');
  assert.ok(musicTrack);
  assert.equal(core.isSyncedTrack(proj, musicTrack.id), false);
  assert.equal(core.isFreeTrack(proj, musicTrack.id), true);
  const mClip = proj.clips.find(c => c.track === musicTrack.id);
  near(mClip.start, 12.5); // Untouched by speaker pre-roll trim!
  // Export includes both speakers and unmuted music
  const exported = core.renderableClips(proj, { forExport: true });
  assert.equal(exported.some(c => c.id === mClip.id), true);

  // Core free move: dragging/moving music clip places at exact arbitrary timestamp without snapping to 0
  const opts = {
    validTracks: core.validTrackIds(proj),
    lockedTracks: new Set([0, 1]),
    freeTracks: new Set([musicTrack.id])
  };
  const movedFree = core.moveClip(proj.clips, mClip.id, 27.35, musicTrack.id, opts);
  near(movedFree.find(c => c.id === mClip.id).start, 27.35);
  assert.doesNotThrow(() => core.validate({ ...proj, clips: movedFree }));
  // Trying to drag music onto a locked speaker track is rejected
  assert.throws(() => core.moveClip(proj.clips, mClip.id, 10, 0, opts), /Sync lock is active/);

  // GUI: Import music directly into a sync-locked project that had no music track, then drag freely
  const ui = v32Editor(makeMultiFixture(), {
    nativeHandler(msg) {
      if (msg.action === 'importAudio') return { sources: [mus, mus2] };
      if (msg.action === 'ensureProjectDir') return { directory: '/tmp/p', path: '/tmp/p/project.podcaststudio' };
      if (msg.action === 'autoSaveProject') return { directory: '/tmp/p', path: '/tmp/p/project.podcaststudio', savedAt: '2026-12-15T05:00:00Z' };
      return {};
    }
  });
  // Before music exists, moveTool is disabled because all tracks are locked
  assert.equal(ui.el('moveTool').disabled, true);
  await ui.click('importMusic');
  const afterImport = ui.project();
  const mt = afterImport.tracks.find(t => t.role === 'music');
  assert.ok(mt, 'importMusic creates an unlocked Music track automatically');
  assert.equal(ui.el('moveTool').disabled, false, 'Move tool unlocks once an unlocked Music track exists');
  const musicClips = afterImport.clips.filter(c => c.track === mt.id).sort((a, b) => a.start - b.start);
  assert.equal(musicClips.length, 2);
  near(musicClips[0].start, 0);
  near(musicClips[1].start, 8);

  // Drag second music clip freely forward by +14.5s (to 22.5s) — first music clip stays at 0, speakers unchanged!
  ui.dragClipHeader(musicClips[1].id, 14.5);
  const afterDrag = ui.project();
  near(afterDrag.clips.find(c => c.id === musicClips[1].id).start, 22.5, 0.05);
  near(afterDrag.clips.find(c => c.id === musicClips[0].id).start, 0);
  assert.doesNotThrow(() => core.validate(afterDrag));

  // Numeric positioning moves music clip to exact timestamp
  ui.el('clipStart').value = '33.25';
  ui.click('applyPosition');
  near(ui.project().clips.find(c => c.id === musicClips[1].id).start, 33.25);

  // Multi-speaker setup dialog supports importing unlocked music alongside speakers
  let batch = 0;
  const ui2 = v32Editor(null, {
    nativeHandler(msg) {
      if (msg.action === 'importAudio') {
        batch++;
        return batch === 1 ? { sources: [sp0, sp1] } : { sources: [mus] };
      }
      if (msg.action === 'syncAudio') {
        return {
          method: 'clap',
          alignments: [
            { sourceId: 'sp0', name: 'Alice', syncOffset: 1.0, clapTime: 2.0, confidence: 0.99 },
            { sourceId: 'sp1', name: 'Bob', syncOffset: 0.0, clapTime: 3.0, confidence: 0.99 }
          ]
        };
      }
      if (msg.action === 'ensureProjectDir') return { directory: '/tmp/p2', path: '/tmp/p2/project.podcaststudio' };
      if (msg.action === 'autoSaveProject') return { directory: '/tmp/p2', path: '/tmp/p2/project.podcaststudio', savedAt: '2026-12-15T05:00:00Z' };
      return {};
    }
  });
  ui2.click('multiSpeakerSetup');
  await ui2.click('msAddSpeakers');
  await ui2.click('msAddMusic');
  await ui2.click('msApply');
  const p2 = ui2.project();
  assert.equal(p2.tracks.length, 3);
  assert.equal(p2.tracks[2].role, 'music');
  assert.equal(core.isSyncedTrack(p2, 2), false);
  assert.equal(p2.clips.filter(c => c.track === 2).length, 1);
});

test('splitSpeakersAndOpenGap keeps all speakers sync-locked, applies transition fades, interacts cleanly with collapse and Cut Review', () => {
  let proj = makeMultiFixture();
  // Add a local volume region on Alice spanning [15, 25] to verify gap remapping
  proj = core.upsertTrackVolumeRegion(proj, 0, { id: 'vr1', start: 15, end: 25, gain: 1.5, ramp: 0.05 });

  // 1. Split all speakers at t=20, open 6s gap with fadeOut=0.8s, fadeIn=0.6s
  const opened = core.splitSpeakersAndOpenGap(proj, {
    time: 20.0,
    gapDuration: 6.0,
    fadeOut: 0.8,
    fadeIn: 0.6
  });
  assert.doesNotThrow(() => core.validate(opened));
  assert.deepEqual(opened.sync.insertedGaps, [{ at: 20.0, duration: 6.0 }]);

  // Check Alice (track 0, offset 0), Bob (track 1, offset 1.5), Zoom ref (track 2, offset 0.5)
  for (const tid of [0, 1, 2]) {
    const pieces = opened.clips.filter(c => c.track === tid).sort((a, b) => a.start - b.start);
    assert.equal(pieces.length, 2, `Track ${tid} should split into 2 pieces`);
    near(pieces[0].start + pieces[0].duration, 20.0);
    near(pieces[1].start, 26.0);
    // Relative sync between speakers preserved identically after opening!
    near(pieces[1].sourceStart + opened.tracks[tid].syncOffset, 20.0);
    if (tid < 2) {
      near(pieces[0].fadeOut, 0.8);
      near(pieces[1].fadeIn, 0.6);
    }
  }
  // Volume region split around [20, 26] -> [15, 20] and [26, 31]
  assert.deepEqual(opened.tracks[0].volumeRegions.map(r => [r.start, r.end]), [[15, 20], [26, 31]]);
  // Words after the opening shift by +6s
  const wordsAfter = core.projectWords(opened);
  near(wordsAfter.find(w => w.text === 'after').start, 36.0);
  near(wordsAfter.find(w => w.text === 'Reply').start, 35.5); // 28 + 1.5 + 6

  // 2. Validation rejects a clip straddling the synced opening
  const badStraddle = structuredClone(opened);
  badStraddle.clips = badStraddle.clips.filter(c => c.track !== 0).concat([
    { id: 'bad', sourceId: 'sp0', sourceStart: 0, start: 0, duration: 60, track: 0 }
  ]);
  assert.throws(() => core.validate(badStraddle), /straddles a synced opening gap/);

  // 3. Intro opening at t=0 shifts all speakers right cleanly
  const withIntro = core.splitSpeakersAndOpenGap(opened, { time: 0, gapDuration: 4.0, fadeIn: 0.5 });
  assert.doesNotThrow(() => core.validate(withIntro));
  assert.deepEqual(withIntro.sync.insertedGaps, [{ at: 0, duration: 4.0 }, { at: 20.0, duration: 6.0 }]);
  near(withIntro.clips.find(c => c.track === 0).start, 4.0);
  near(withIntro.clips.find(c => c.track === 0).fadeIn, 0.5);

  // 4. Expanding an existing opening from inside it merges cleanly
  const expanded = core.splitSpeakersAndOpenGap(opened, { time: 22.0, gapDuration: 3.0 });
  assert.doesNotThrow(() => core.validate(expanded));
  assert.deepEqual(expanded.sync.insertedGaps, [{ at: 20.0, duration: 9.0 }]);
  const aliceExp = expanded.clips.filter(c => c.track === 0).sort((a, b) => a.start - b.start);
  near(aliceExp[1].start, 29.0);

  // 5. Collapsing synced filler silence AFTER an opening preserves sync invariant
  const collapsedAfter = core.collapseSyncedRanges(opened, [{ start: 30.0, end: 32.0 }]);
  assert.doesNotThrow(() => core.validate(collapsedAfter));
  assert.deepEqual(collapsedAfter.sync.collapsedRanges, [{ start: 24.0, end: 26.0 }]);

  // 6. Collapsing synced filler silence BEFORE an opening preserves sync invariant
  const collapsedBefore = core.collapseSyncedRanges(opened, [{ start: 10.0, end: 11.0 }]);
  assert.doesNotThrow(() => core.validate(collapsedBefore));
  assert.deepEqual(collapsedBefore.sync.collapsedRanges, [{ start: 10.0, end: 11.0 }]);
  const aliceCB = collapsedBefore.clips.filter(c => c.track === 0).sort((a, b) => a.start - b.start);
  near(aliceCB.at(-1).start, 25.0); // 20 - 1 + 6 = 25

  // 7. Cut Review works cleanly on a project with synced openings
  const filler = core.projectWords(opened).find(w => w.text === 'after');
  const reviewed = review.create(opened, [{
    label: filler.text,
    reason: 'Check after opening',
    ranges: [{ start: filler.start, end: filler.end, track: filler.track, clipId: filler.clipId }]
  }]);
  assert.doesNotThrow(() => review.validate(reviewed));
  const committed = review.commit(review.approveAll(reviewed));
  assert.doesNotThrow(() => core.validate(committed));
});

test('GUI Split & Open Gap dialog splits all speakers, places optional music with fades, and undoes in one step', async () => {
  const mus = { id: 'mus0', name: 'Sting.mp3', path: '/tmp/sting.mp3', duration: 7.5, channels: 2, peaks: [0.5] };
  const base = makeMultiFixture();
  base.sources.push(mus);

  const ui = v32Editor(base, {
    nativeHandler(msg) {
      if (msg.action === 'ensureProjectDir') return { directory: '/tmp/p3', path: '/tmp/p3/project.podcaststudio' };
      if (msg.action === 'autoSaveProject') return { directory: '/tmp/p3', path: '/tmp/p3/project.podcaststudio', savedAt: '2026-12-15T05:00:00Z' };
      return {};
    }
  });

  // Move playhead to t = 18.0 and press 'g' to open Split & Open Gap dialog
  vm.runInContext('time = 18.0; updatePlayback();', ui.context);
  ui.key('g');
  assert.equal(ui.el('splitGapDialog').open, true);

  // Pick music source, match opening length to music, set speaker & music fades, confirm
  ui.el('gapMusicSource').value = 'mus0';
  ui.el('gapMusicSource').onchange();
  assert.equal(ui.el('gapMusicOptions').hidden, false);
  ui.click('gapFitMusic');
  assert.equal(ui.el('gapDuration').value, '7.5');
  ui.el('gapFadeOut').value = '0.7';
  ui.el('gapFadeIn').value = '0.9';
  ui.el('gapMusicFadeIn').value = '0.4';
  ui.el('gapMusicFadeOut').value = '0.6';
  ui.click('splitGapConfirm');

  assert.equal(ui.el('splitGapDialog').open, false);
  const after = ui.project();
  assert.doesNotThrow(() => core.validate(after));
  assert.deepEqual(after.sync.insertedGaps, [{ at: 18.0, duration: 7.5 }]);
  const alicePieces = after.clips.filter(c => c.track === 0).sort((a, b) => a.start - b.start);
  near(alicePieces[0].fadeOut, 0.7);
  near(alicePieces[1].start, 25.5);
  near(alicePieces[1].fadeIn, 0.9);
  const musicTrack = after.tracks.find(t => t.role === 'music');
  assert.ok(musicTrack);
  const mClip = after.clips.find(c => c.track === musicTrack.id);
  near(mClip.start, 18.0);
  near(mClip.duration, 7.5);
  near(mClip.fadeIn, 0.4);
  near(mClip.fadeOut, 0.6);

  // Single undo restores the entire project cleanly
  ui.click('undo');
  assert.deepEqual(ui.project().clips, base.clips);
  assert.equal(ui.project().sync.insertedGaps, undefined);
});
