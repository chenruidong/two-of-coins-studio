const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const core = require('../Resources/web/core.js');
const review = require('../Resources/web/review.js');
const timing = require('../Resources/web/cut-timing.js');

const web = path.join(__dirname, '../Resources/web');
const i18nScript = fs.readFileSync(path.join(web, 'i18n.js'), 'utf8');
const appScript = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
const elementIds = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);

const near = (a, b, eps = 1e-4) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

function createV341Harness(initialProject, options = {}) {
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
      scrollIntoView() {},
      blur() {},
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
          const idx = this.parentNode.children.indexOf(this);
          if (idx >= 0) this.parentNode.children.splice(idx, 1);
          this.parentNode = null;
        }
      },
      querySelector: selector => selector === 'canvas' ? canvas() : null,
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
  el('timeline').getBoundingClientRect = () => ({ left: 100 - el('timelineScroll').scrollLeft });
  const tracksContainer = makeNode();
  const addTrackRadios = [
    Object.assign(makeNode('input'), { name: 'addTrackType', value: 'voice', checked: true }),
    Object.assign(makeNode('input'), { name: 'addTrackType', value: 'music', checked: false })
  ];
  const nativeCalls = [];

  const updateDynamicLanes = () => {
    const list = el('timeline').children.filter(c => c.classList?.contains('lane'));
    list.forEach((lane, i) => {
      const top = 32 + i * 122;
      lane.getBoundingClientRect = () => ({ top, bottom: top + 112 });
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
      return null;
    },
    querySelectorAll: selector => {
      if (selector === '.lane') return updateDynamicLanes();
      if (selector === 'input[name="addTrackType"]') return addTrackRadios;
      if (selector === '[data-ui-text]') return [...elements.values()].filter(node => Object.hasOwn(node.dataset, 'uiText'));
      return [];
    }
  };

  const context = vm.createContext({
    StudioCore: core, StudioReview: review, StudioCutTiming: timing,
    window: windowObj, document: documentObj, CSS: { escape: s => s },
    setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame: fn => fn()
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
    el, addTrackRadios, nativeCalls, read, context, updateDynamicLanes,
    project: () => read('project'),
    click: id => el(id).onclick(),
    press: (key, opts = {}) => {
      let prevented = false;
      callbacks.get('keydown')({
        key,
        code: opts.code || (key === ' ' ? 'Space' : undefined),
        shiftKey: !!opts.shiftKey,
        metaKey: !!opts.metaKey,
        ctrlKey: !!opts.ctrlKey,
        altKey: !!opts.altKey,
        target: { matches: () => !!opts.typing },
        preventDefault() { prevented = true; }
      });
      return prevented;
    },
    clickDeleteTrackButton: trackId => {
      const btn = { dataset: { deleteTrack: String(trackId) } };
      el('trackLabels').onclick({ target: { closest: s => s === '[data-delete-track]' ? btn : null } });
    }
  };
}

function makeEditedZoomProject() {
  // Start with a 2-speaker Zoom-synced project, trim pre-roll, make individual cuts + fades + local volume on Alice,
  // collapse a dead-air range, and open a 5s music gap!
  const sources = [
    { id: 'sA', name: 'Alice.wav', path: '/tmp/alice.wav', duration: 60, peaks: Array(600).fill(0.4), words: [{ id: 'w1', text: 'hello', start: 8, end: 9 }] },
    { id: 'sB', name: 'Bob.wav', path: '/tmp/bob.wav', duration: 60, peaks: Array(600).fill(0.4) },
    { id: 'sZ', name: 'Zoom.m4a', path: '/tmp/zoom.m4a', duration: 60, peaks: Array(600).fill(0.3) },
    { id: 'sM', name: 'Intro.wav', path: '/tmp/intro.wav', duration: 5, peaks: Array(50).fill(0.5) }
  ];
  // Alice started 5s before Zoom (rawOffset = -5), Bob started 2s after Zoom (rawOffset = +2)
  // Initial sync: minOffset = -5 -> refSyncOffset = +5, Alice syncOffset = 0, Bob syncOffset = +7
  let p = core.createMultiSpeakerProject({
    name: 'Edited Episode',
    sources,
    method: 'zoom',
    referenceSourceId: 'sZ',
    alignments: [
      { sourceId: 'sA', name: 'Alice', rawOffset: -5, syncOffset: 0, referenceOffset: 5, confidence: 8.0 },
      { sourceId: 'sB', name: 'Bob', rawOffset: 2, syncOffset: 7, referenceOffset: 5, confidence: 7.5 }
    ],
    trimPreRoll: true
  });
  // After trimPreRoll (commonStart = 7): Alice syncOffset = -7, Bob syncOffset = 0, Zoom ref syncOffset = -2.
  // Make individual edits on Alice: delete [3, 6] in place, add fade + gain, add local volume region.
  p = { ...p, clips: core.deleteProjectRanges(p, [{ start: 3, end: 6, track: 0 }]) };
  const aliceFirst = p.clips.find(c => c.track === 0 && c.start < 1);
  aliceFirst.fadeIn = 0.4;
  aliceFirst.gain = 1.35;
  p = core.upsertTrackVolumeRegion(p, 0, { id: 'vr1', start: 1, end: 2.5, gain: 0.6, ramp: 0.05 });
  // Collapse dead air [12, 16] across all synced tracks
  p = core.collapseSyncedRanges(p, [{ start: 12, end: 16 }]);
  // Open a 5s gap for music at timeline t = 21 (master time 25) and place Intro.wav
  p = core.splitSpeakersAndOpenGap(p, { time: 21, gapDuration: 5, fadeOut: 0.5, fadeIn: 0.5, musicSourceId: 'sM', musicFadeIn: 0.3, musicFadeOut: 0.3 });
  return p;
}

test('core: deleteTrack removes only target track, preserves other tracks and Zoom ref, and handles empty reset', () => {
  const p0 = makeEditedZoomProject();
  const aliceClipsBefore = JSON.stringify(p0.clips.filter(c => c.track === 0));
  const aliceRegionsBefore = JSON.stringify(p0.tracks.find(t => t.id === 0).volumeRegions);
  const musicClipsBefore = JSON.stringify(p0.clips.filter(c => c.track === 3));
  const refTrackBefore = JSON.stringify(p0.tracks.find(t => t.role === 'reference'));

  const p1 = core.deleteTrack(p0, 1); // delete Bob
  assert.equal(p1.tracks.some(t => t.id === 1), false);
  assert.equal(p1.clips.some(c => c.track === 1), false);
  assert.equal(JSON.stringify(p1.clips.filter(c => c.track === 0)), aliceClipsBefore);
  assert.equal(JSON.stringify(p1.tracks.find(t => t.id === 0).volumeRegions), aliceRegionsBefore);
  assert.equal(JSON.stringify(p1.clips.filter(c => c.track === 3)), musicClipsBefore);
  assert.equal(JSON.stringify(p1.tracks.find(t => t.role === 'reference')), refTrackBefore);
  assert.equal(core.isSyncLocked(p1), true);

  // Deleting all tracks in a single-mode project resets cleanly to a valid single-mode empty project
  const single = { version: 3, name: 'Solo', sources: [{ id: 's1', name: 'a.wav', path: '/tmp/a.wav', duration: 10 }], clips: [{ id: 'c1', sourceId: 's1', sourceStart: 0, duration: 10, start: 0, track: 0 }] };
  const afterMusicDel = core.deleteTrack(single, 1);
  assert.deepEqual(afterMusicDel.tracks.map(t => t.id), [0]);
  const afterVoiceDel = core.deleteTrack(afterMusicDel, 0);
  assert.equal(afterVoiceDel.tracks, undefined);
  assert.equal(afterVoiceDel.clips.length, 0);
  assert.equal(afterVoiceDel.mode, 'single');
});

test('core: replace voice track via Zoom keeps all other tracks edits, collapsedRanges, and insertedGaps intact (positive & negative new syncOffset)', () => {
  const p0 = makeEditedZoomProject();
  const aliceClipsBefore = JSON.stringify(p0.clips.filter(c => c.track === 0));
  const aliceTrackBefore = JSON.stringify(p0.tracks.find(t => t.id === 0));
  const musicClipsBefore = JSON.stringify(p0.clips.filter(c => c.track === 3));
  const refTrack = p0.tracks.find(t => t.role === 'reference');
  near(refTrack.syncOffset, -2); // sanity check

  // 1. Delete Bob
  const p1 = core.deleteTrack(p0, 1);

  // 2a. Add replacement Bob_v2 with positive syncOffset (rawOffset = +4 => syncOffset = -2 + 4 = +2)
  const bobV2 = { id: 'sB2', name: 'Bob_v2.wav', path: '/tmp/bob_v2.wav', duration: 60, peaks: Array(600).fill(0.4) };
  const added1 = core.addSyncedVoiceTrack(p1, { source: bobV2, name: 'Bob v2', rawOffset: 4, confidence: 9.2, driftPpm: -1.5 });
  const p2 = added1.project;
  assert.equal(JSON.stringify(p2.clips.filter(c => c.track === 0)), aliceClipsBefore, 'Alice clips must remain 100% intact');
  assert.equal(JSON.stringify(p2.tracks.find(t => t.id === 0)), aliceTrackBefore, 'Alice track settings & volumeRegions must remain 100% intact');
  assert.equal(JSON.stringify(p2.clips.filter(c => c.track === 3)), musicClipsBefore, 'Music clips must remain 100% intact');

  const bobTrack = p2.tracks.find(t => t.id === added1.trackId);
  assert.equal(bobTrack.role, 'speaker');
  near(bobTrack.syncOffset, 2);
  const bobClips = p2.clips.filter(c => c.track === bobTrack.id).sort((a, b) => a.start - b.start);
  // Master span [2, 62] minus collapsed [12, 16] => [2, 12] and [16, 62], split at inserted gap at master 25 (+5s) => [2, 12], [16, 25], [25, 62]
  assert.equal(bobClips.length, 3);
  near(bobClips[0].start, 2); near(bobClips[0].sourceStart, 0); near(bobClips[0].duration, 10);
  near(bobClips[1].start, 12); near(bobClips[1].sourceStart, 14); near(bobClips[1].duration, 9);
  near(bobClips[2].start, 26); near(bobClips[2].sourceStart, 23); near(bobClips[2].duration, 37);

  // 2b. Add another voice track Charlie that started BEFORE master 0 (rawOffset = -6 => syncOffset = -2 + -6 = -8)
  const charlie = { id: 'sC', name: 'Charlie.wav', path: '/tmp/charlie.wav', duration: 50, peaks: Array(500).fill(0.4) };
  const added2 = core.addSyncedVoiceTrack(p2, { source: charlie, name: 'Charlie', rawOffset: -6, confidence: 6.1 });
  const p3 = added2.project;
  const cTrack = p3.tracks.find(t => t.id === added2.trackId);
  near(cTrack.syncOffset, -8);
  const cClips = p3.clips.filter(c => c.track === cTrack.id).sort((a, b) => a.start - b.start);
  // Master span [0, 42] (sourceStart starts at 8 to trim pre-roll before master 0!) -> [0, 12], [16, 25], [25, 42]
  assert.equal(cClips.length, 3);
  near(cClips[0].start, 0); near(cClips[0].sourceStart, 8); near(cClips[0].duration, 12);
  near(cClips[1].start, 12); near(cClips[1].sourceStart, 24); near(cClips[1].duration, 9);
  near(cClips[2].start, 26); near(cClips[2].sourceStart, 33); near(cClips[2].duration, 17);
  assert.equal(JSON.stringify(p3.clips.filter(c => c.track === 0)), aliceClipsBefore);
});

test('core: adding voice track via Zoom to a clap-synced project or single-track project preserves all existing edits', () => {
  // Clap-synced project (no Zoom ref yet)
  const sources = [
    { id: 's0', name: 'A.wav', path: '/tmp/a.wav', duration: 40 },
    { id: 's1', name: 'B.wav', path: '/tmp/b.wav', duration: 40 }
  ];
  let clapProj = core.createMultiSpeakerProject({
    name: 'Clap Session',
    sources,
    method: 'clap',
    alignments: [
      { sourceId: 's0', name: 'Alice', syncOffset: 0, clapTime: 5 },
      { sourceId: 's1', name: 'Bob', syncOffset: 2, clapTime: 3 }
    ]
  });
  clapProj = { ...clapProj, clips: core.deleteProjectRanges(clapProj, [{ start: 10, end: 14, track: 0 }]) };
  const aliceBefore = JSON.stringify(clapProj.clips.filter(c => c.track === 0));

  const zoomRef = { id: 'sZ', name: 'Zoom.m4a', path: '/tmp/zoom.m4a', duration: 45 };
  const dave = { id: 's2', name: 'Dave.wav', path: '/tmp/dave.wav', duration: 40 };
  // Suppose Zoom started 1s after Alice (s0.rawOffset = -1), 1s before Bob (s1.rawOffset = +1), 2s before Dave (dave.rawOffset = +2)
  // Implied refSyncOffset from Alice: 0 - (-1) = +1; from Bob: 2 - 1 = +1! So Dave syncOffset = 1 + 2 = +3.
  const upgraded = core.addSyncedVoiceTrack(clapProj, {
    source: dave,
    name: 'Dave',
    rawOffset: 2,
    referenceSource: zoomRef,
    existingSpeakerAlignments: [
      { sourceId: 's0', rawOffset: -1 },
      { sourceId: 's1', rawOffset: 1 }
    ]
  });
  assert.equal(JSON.stringify(upgraded.project.clips.filter(c => c.track === 0)), aliceBefore);
  near(upgraded.project.tracks.find(t => t.role === 'reference').syncOffset, 1);
  near(upgraded.project.tracks.find(t => t.id === upgraded.trackId).syncOffset, 3);

  // Single-track project with ripple cut [10..15] and inserted gap [25..30]
  const single = {
    version: 3,
    name: 'Single Cut',
    sources: [{ id: 's0', name: 'Host.wav', path: '/tmp/host.wav', duration: 50 }],
    clips: [
      { id: 'c1', sourceId: 's0', sourceStart: 0, start: 0, duration: 10, track: 0, fadeIn: 0.2 },
      { id: 'c2', sourceId: 's0', sourceStart: 15, start: 10, duration: 10, track: 0, gain: 1.2 },
      { id: 'c3', sourceId: 's0', sourceStart: 25, start: 25, duration: 15, track: 0 }
    ]
  };
  const guest = { id: 'sG', name: 'Guest.wav', path: '/tmp/guest.wav', duration: 50 };
  const fromSingle = core.addSyncedVoiceTrack(single, {
    source: guest,
    name: 'Guest',
    rawOffset: 1,
    referenceSource: zoomRef,
    existingSpeakerAlignments: [{ sourceId: 's0', rawOffset: -1 }]
  });
  assert.equal(fromSingle.project.mode, 'multispeaker');
  assert.equal(core.isSyncLocked(fromSingle.project), true);
  assert.deepEqual(fromSingle.project.clips.filter(c => c.track === 0), single.clips);
  const gTrack = fromSingle.project.tracks.find(t => t.id === fromSingle.trackId);
  near(gTrack.syncOffset, 2); // refSyncOffset = 0 - (-1) = 1, guest = 1 + 1 = 2
});

test('core: addMusicTrack creates unlocked music track with user placement and fades', () => {
  const p0 = makeEditedZoomProject();
  const stinger = { id: 'sSting', name: 'Transition.wav', path: '/tmp/trans.wav', duration: 4.5 };
  const res = core.addMusicTrack(p0, { name: 'Transition SFX', source: stinger, start: 18.25, fadeIn: 0.4, fadeOut: 0.6 });
  const track = res.project.tracks.find(t => t.id === res.trackId);
  assert.equal(track.role, 'music');
  assert.equal(track.name, 'Transition SFX');
  assert.equal(core.isFreeTrack(res.project, res.trackId), true);
  assert.equal(core.isSyncedTrack(res.project, res.trackId), false);
  const clip = res.project.clips.find(c => c.id === res.clipId);
  near(clip.start, 18.25);
  near(clip.fadeIn, 0.4);
  near(clip.fadeOut, 0.6);

  // Also allows empty music track without a file
  const emptyRes = core.addMusicTrack(res.project, { name: 'Background Bed' });
  assert.equal(emptyRes.clipId, null);
  assert.equal(emptyRes.project.tracks.find(t => t.id === emptyRes.trackId).name, 'Background Bed');
});

test('GUI: all tracks show Delete track button requiring confirmation; cancel keeps track; confirm deletes and Cmd+Z restores', () => {
  const ui = createV341Harness(makeEditedZoomProject());
  const labelsHtml = ui.el('trackLabels').innerHTML;
  // Visible tracks: Alice (0), Bob (1), Music (3) — all three must have data-delete-track!
  assert.match(labelsHtml, /data-delete-track="0"/);
  assert.match(labelsHtml, /data-delete-track="1"/);
  assert.match(labelsHtml, /data-delete-track="3"/);

  // Clicking delete opens confirmation dialog without deleting yet
  ui.clickDeleteTrackButton(1);
  assert.equal(ui.el('deleteTrackDialog').open, true);
  assert.match(ui.el('deleteTrackMessage').textContent, /Bob/);
  assert.equal(ui.project().tracks.some(t => t.id === 1), true, 'Must not delete before confirmation');

  // Cancel keeps Bob intact
  ui.click('deleteTrackCancel');
  assert.equal(ui.el('deleteTrackDialog').open, false);
  assert.equal(ui.project().tracks.some(t => t.id === 1), true);

  // Confirm deletes Bob while preserving Alice edits
  const aliceBefore = JSON.stringify(ui.project().clips.filter(c => c.track === 0));
  ui.clickDeleteTrackButton(1);
  ui.click('deleteTrackConfirm');
  assert.equal(ui.el('deleteTrackDialog').open, false);
  assert.equal(ui.project().tracks.some(t => t.id === 1), false);
  assert.equal(JSON.stringify(ui.project().clips.filter(c => c.track === 0)), aliceBefore);
  assert.match(ui.el('toast').textContent, /Deleted track "Bob"/);

  // Cmd+Z restores Bob cleanly
  assert.equal(ui.press('z', { metaKey: true }), true);
  assert.equal(ui.project().tracks.some(t => t.id === 1), true);

  // Single-track mode also renders Delete track button on both Voice and Music tracks
  const singleUi = createV341Harness({
    version: 3, name: 'Single',
    sources: [{ id: 's0', name: 'v.wav', path: '/tmp/v.wav', duration: 10 }],
    clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration: 10, track: 0 }]
  });
  assert.match(singleUi.el('trackLabels').innerHTML, /data-delete-track="0"/);
  assert.match(singleUi.el('trackLabels').innerHTML, /data-delete-track="1"/);
});

test('GUI: Add new track supports Voice (synced via Zoom, preserving other tracks edits) and Music (user-picked placement)', async () => {
  const bobNew = { id: 'sBobNew', name: 'Bob_Retake.wav', path: '/tmp/bob_retake.wav', duration: 60, peaks: Array(600).fill(0.4) };
  const musicClip = { id: 'sTrans', name: 'Stinger.wav', path: '/tmp/stinger.wav', duration: 3.5, peaks: Array(35).fill(0.5) };
  let importQueue = [bobNew, musicClip];

  const ui = createV341Harness(makeEditedZoomProject(), {
    nativeHandler: msg => {
      if (msg.action === 'importAudio') {
        const next = importQueue.shift();
        return { sources: next ? [next] : [] };
      }
      if (msg.action === 'syncAudio') {
        assert.equal(msg.payload.method, 'zoom');
        assert.equal(msg.payload.reference.id, 'sZ');
        // Fast single-track Zoom sync sends ONLY the newly added voice track!
        assert.deepEqual(Array.from(msg.payload.tracks.map(t => t.id)), ['sBobNew']);
        return {
          method: 'zoom',
          referenceId: 'sZ',
          referenceOffset: 0,
          alignments: [{ sourceId: 'sBobNew', name: 'Bob_Retake', rawOffset: 3.0, syncOffset: 3.0, confidence: 8.8, driftPpm: 0.4 }]
        };
      }
      return {};
    }
  });

  const aliceBefore = JSON.stringify(ui.project().clips.filter(c => c.track === 0));

  // Step 1: Delete old Bob track
  ui.clickDeleteTrackButton(1);
  ui.click('deleteTrackConfirm');
  assert.equal(ui.project().tracks.some(t => t.id === 1), false);

  // Step 2: Click Add track -> Voice (default) -> Choose file -> Sync & add
  ui.click('addTrack');
  assert.equal(ui.el('addTrackDialog').open, true);
  assert.equal(ui.el('addTrackVoiceOptions').hidden, false);
  assert.equal(ui.el('addTrackMusicOptions').hidden, true);
  assert.match(ui.el('addTrackRefInfo').textContent, /Zoom\.m4a/);

  await ui.click('addTrackChooseFile');
  assert.equal(ui.el('addTrackName').value, 'Bob_Retake');
  await ui.click('addTrackConfirm');

  assert.equal(ui.el('addTrackDialog').open, false, `Expected dialog closed; toast=${ui.el('toast').textContent}`);
  const replacedTrack = ui.project().tracks.find(t => t.sourceId === 'sBobNew');
  assert.ok(replacedTrack);
  assert.equal(replacedTrack.role, 'speaker');
  near(replacedTrack.syncOffset, 1.0); // refSyncOffset (-2) + rawOffset (+3) = +1
  assert.equal(JSON.stringify(ui.project().clips.filter(c => c.track === 0)), aliceBefore, 'Alice edits preserved across delete + Zoom voice add');

  // Step 3: Click Add track -> switch to Music -> choose file -> pick placement at 21.5s with fades
  ui.click('addTrack');
  ui.addTrackRadios[1].checked = true;
  ui.addTrackRadios[1].onchange({ target: ui.addTrackRadios[1] });
  assert.equal(ui.el('addTrackVoiceOptions').hidden, true);
  assert.equal(ui.el('addTrackMusicOptions').hidden, false);

  await ui.click('addTrackChooseFile');
  ui.el('addTrackMusicStart').value = '21.5';
  ui.el('addTrackMusicFadeIn').value = '0.25';
  ui.el('addTrackMusicFadeOut').value = '0.5';
  await ui.click('addTrackConfirm');

  assert.equal(ui.el('addTrackDialog').open, false, `Expected dialog closed; toast=${ui.el('toast').textContent}`);
  const newMusicTrack = ui.project().tracks.find(t => t.name === 'Stinger');
  assert.ok(newMusicTrack);
  assert.equal(newMusicTrack.role, 'music');
  const placed = ui.project().clips.find(c => c.track === newMusicTrack.id);
  assert.ok(placed);
  near(placed.start, 21.5);
  near(placed.fadeIn, 0.25);
  near(placed.fadeOut, 0.5);
});
