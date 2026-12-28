const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const core = require('../Resources/web/core.js');
const review = require('../Resources/web/review.js');
const timing = require('../Resources/web/cut-timing.js');

const root = path.join(__dirname, '..');
const web = path.join(root, 'Resources/web');
const html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
const i18nScript = fs.readFileSync(path.join(web, 'i18n.js'), 'utf8');
const appScript = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
const appSwift = fs.readFileSync(path.join(root, 'Sources/TwoOfCoinsStudio/App.swift'), 'utf8');
const projectStoreSwift = fs.readFileSync(path.join(root, 'Sources/TwoOfCoinsStudio/ProjectStore.swift'), 'utf8');
const infoPlist = fs.readFileSync(path.join(root, 'packaging/Info.plist'), 'utf8');
const buildAppSh = fs.readFileSync(path.join(root, 'scripts/build-app.sh'), 'utf8');
const packageDmgSh = fs.readFileSync(path.join(root, 'scripts/package-dmg.sh'), 'utf8');
const elementIds = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
const near = (a, b, eps = 1e-3) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

function createV381Harness(initialProject, options = {}) {
  const callbacks = new Map();
  const makeCanvas = () => {
    const ctx = {
      strokeStyle: '', lineWidth: 1,
      scale() {}, setTransform() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, clearRect() {}
    };
    return { style: {}, width: 0, height: 0, getContext: () => ctx };
  };
  function makeNode(tag = 'div') {
    const classes = new Set();
    const cnv = makeCanvas();
    return {
      tagName: tag.toUpperCase(),
      value: '', checked: false, textContent: '', hidden: false, disabled: false,
      style: {}, dataset: {}, clientWidth: options.viewportWidth || 1000, scrollLeft: 0, children: [], attributes: {},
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
      setPointerCapture() {}, scrollIntoView() {}, blur() {},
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
      querySelector: selector => selector === 'canvas' ? cnv : null,
      getContext: () => cnv.getContext(),
      querySelectorAll: () => [],
      showModal() { this.open = true; },
      close() { this.open = false; },
      getBoundingClientRect() { return { left: 100, right: 100 + (options.viewportWidth || 1000), top: 0, bottom: 500 }; },
      set innerHTML(v) { this.html = v; this.children = []; },
      get innerHTML() { return this.html || ''; }
    };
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
  el('timeline').getBoundingClientRect = () => ({ left: 100 - el('timelineScroll').scrollLeft });
  const tracksContainer = makeNode();
  const libraryAside = makeNode('aside');

  const windowObj = {
    innerWidth: 1400, innerHeight: 900,
    addEventListener() {},
    getSelection: () => ({ isCollapsed: true, toString: () => '' }),
    webkit: {
      messageHandlers: {
        studio: {
          postMessage(message) {
            const result = message.action === 'appInfo' ? { language: options.language || 'en' } : {};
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
      if (selector === '.workspace') return el('workspace');
      if (selector === '.library') return libraryAside;
      if (selector === '.tracks-container') return tracksContainer;
      if (selector === '[name="format"]:checked') return { value: 'wav' };
      if (selector === 'dialog[open]') return [...elements.values()].find(e => e.open) || null;
      return null;
    },
    querySelectorAll: selector => {
      if (selector === '.lane') return el('timeline').children.filter(c => c.classList?.contains('lane'));
      return [];
    }
  };

  const context = vm.createContext({
    window: windowObj, document: documentObj,
    StudioCore: core, StudioReview: review, StudioCutTiming: timing,
    devicePixelRatio: 1,
    requestAnimationFrame: fn => fn(), cancelAnimationFrame() {},
    setTimeout: () => 1, clearTimeout() {},
    structuredClone, URL, Map, Set, Math, Number, String, Array, Object, JSON, Date, RegExp, Error, Promise
  });
  windowObj.window = windowObj;
  windowObj.document = documentObj;
  vm.runInContext(i18nScript, context);
  context.StudioI18n = windowObj.StudioI18n;
  vm.runInContext(appScript, context);
  if (initialProject) {
    context._init = structuredClone(initialProject);
    vm.runInContext('loadProject(_init)', context);
  }
  const read = expr => JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, context));
  return {
    el, context,
    project: () => read('project'),
    read,
    menu: command => windowObj.nativeEvent('command', { command })
  };
}

function makePeaks(durationSec, activeSpans, pps = 100, quiet = 0.002, loud = 0.5) {
  const n = Math.round(durationSec * pps);
  const peaks = Array(n).fill(quiet);
  for (const [a, b] of activeSpans) {
    const i0 = Math.max(0, Math.floor(a * pps));
    const i1 = Math.min(n, Math.ceil(b * pps));
    for (let i = i0; i < i1; i++) peaks[i] = loud;
  }
  return peaks;
}

function makeMultiSpeakerSilenceFixture({ withRef = true, withMusic = true, bobOffset = 0 } = {}) {
  // 12s timeline:
  // Alice (track 0): speaks [1.0, 2.5] and [6.5, 8.0]; silent [0,1.0], [2.5,6.5], [8.0,12.0]
  // Bob (track 1): speaks [3.0, 5.5] and [9.5, 11.0] (in source time, shifted by bobOffset on timeline)
  // Zoom Reference (track 2): role='reference' (must NEVER be cut)
  // Music (track 3): role='music' (must NEVER be cut)
  const pAlice = makePeaks(12, [[1.0, 2.5], [6.5, 8.0]]);
  const pBob = makePeaks(12, [[3.0, 5.5], [9.5, 11.0]]);
  const pRef = makePeaks(12, [[1.0, 2.5]]);
  const pMusic = makePeaks(12, [[10.0, 12.0]]);
  const tracks = [
    { id: 0, name: 'Alice', role: 'speaker', color: '#39bed5', muted: false, solo: false, gain: 1, includeInExport: true, sourceId: 'sA', syncOffset: 0 },
    { id: 1, name: 'Bob', role: 'speaker', color: '#edc16e', muted: false, solo: false, gain: 1, includeInExport: true, sourceId: 'sB', syncOffset: bobOffset }
  ];
  const sources = [
    { id: 'sA', name: 'Alice.wav', path: '/tmp/a.wav', duration: 12, peaks: pAlice },
    { id: 'sB', name: 'Bob.wav', path: '/tmp/b.wav', duration: 12, peaks: pBob }
  ];
  const clips = [
    { id: 'a0', sourceId: 'sA', sourceStart: 0, start: 0, duration: 12, track: 0 },
    { id: 'b0', sourceId: 'sB', sourceStart: 0, start: bobOffset, duration: 12, track: 1 }
  ];
  if (withRef) {
    tracks.push({ id: 2, name: 'Zoom Reference', role: 'reference', color: '#889499', muted: true, solo: false, gain: 1, includeInExport: false, sourceId: 'sZ', syncOffset: 0 });
    sources.push({ id: 'sZ', name: 'Zoom.m4a', path: '/tmp/z.m4a', duration: 12, peaks: pRef });
    clips.push({ id: 'z0', sourceId: 'sZ', sourceStart: 0, start: 0, duration: 12, track: 2 });
  }
  if (withMusic) {
    const musicTrackId = tracks.length;
    tracks.push({ id: musicTrackId, name: 'Music', role: 'music', color: '#9b98bc', muted: false, solo: false, gain: 1, includeInExport: true });
    sources.push({ id: 'sM', name: 'Intro.wav', path: '/tmp/m.wav', duration: 12, peaks: pMusic });
    clips.push({ id: 'm0', sourceId: 'sM', sourceStart: 0, start: 0, duration: 12, track: musicTrackId });
  }
  return {
    version: 3,
    name: 'Multi Silence Test',
    mode: 'multispeaker',
    sync: { locked: true, method: 'zoom', referenceSourceId: withRef ? 'sZ' : null },
    tracks,
    sources,
    clips
  };
}

test('UI placement: Remove silence in place panel is directly under Collapse dead air in left library', () => {
  const asideMatch = html.match(/<aside class="library">([\s\S]*?)<\/aside>/);
  assert.ok(asideMatch);
  const libHtml = asideMatch[1];
  const collapsePos = libHtml.indexOf('id="collapseDeadAir"');
  const inPlacePanelPos = libHtml.indexOf('id="silenceInPlacePanel"');
  const inPlaceBtnPos = libHtml.indexOf('id="removeSilenceInPlaceBtn"');
  const singlePanelPos = libHtml.indexOf('id="silenceRemovalPanel"');
  assert.ok(collapsePos >= 0, 'collapseDeadAir must exist');
  assert.ok(inPlacePanelPos > collapsePos, 'silenceInPlacePanel must come after collapseDeadAir');
  assert.ok(inPlaceBtnPos > inPlacePanelPos, 'removeSilenceInPlaceBtn must be inside silenceInPlacePanel');
  assert.ok(singlePanelPos > inPlaceBtnPos, 'single-track silenceRemovalPanel remains separate after in-place panel');
});

test('Core removeSilencesInPlace applies exact single-track silence detection to every speaker track without shifting clips in time', () => {
  const proj = makeMultiSpeakerSilenceFixture({ withRef: true, withMusic: true });
  const keepGap = 0.40;
  const thresholdDb = -40;

  // Compare detected cuts on track 0 against single-track silence detection on Alice's track alone
  const singleAlice = {
    version: 3, name: 'Alice Solo',
    sources: [proj.sources[0]],
    clips: [{ id: 'a0', sourceId: 'sA', sourceStart: 0, start: 0, duration: 12, track: 0 }]
  };
  const expectedAliceCuts = core.findSingleTrackSilences(singleAlice, { thresholdDb, keepGap });
  const inPlaceCuts = core.findInPlaceSilences(proj, { thresholdDb, keepGap });
  const aliceInPlaceCuts = inPlaceCuts.filter(c => c.track === 0);
  assert.deepEqual(aliceInPlaceCuts, expectedAliceCuts, 'Track 0 cuts must match single-track silence detection exactly');

  // Execute in-place silence removal across all speaker tracks
  const res = core.removeSilencesInPlace(proj, { thresholdDb, keepGap });
  assert.equal(res.trackCount, 2, 'Both speaker tracks should be cut');
  assert.equal(res.count, 6, '3 cuts on Alice + 3 cuts on Bob');
  assert.doesNotThrow(() => core.validate(res.project), 'Sync lock must remain strictly valid');

  // Check Alice (track 0): speech [1.0, 2.5] -> [0.60, 2.70], speech [6.5, 8.0] -> [6.30, 8.40]
  const aliceClips = res.project.clips.filter(c => c.track === 0).sort((a, b) => a.start - b.start);
  assert.equal(aliceClips.length, 2);
  near(aliceClips[0].start, 0.60, 0.02);
  near(aliceClips[0].sourceStart, 0.60, 0.02);
  near(aliceClips[0].start + aliceClips[0].duration, 2.70, 0.02);
  near(aliceClips[1].start, 6.30, 0.02);
  near(aliceClips[1].sourceStart, 6.30, 0.02);
  near(aliceClips[1].start + aliceClips[1].duration, 8.40, 0.02);

  // Check Bob (track 1): speech [3.0, 5.5] -> [2.60, 5.70], speech [9.5, 11.0] -> [9.30, 11.40]
  const bobClips = res.project.clips.filter(c => c.track === 1).sort((a, b) => a.start - b.start);
  assert.equal(bobClips.length, 2);
  near(bobClips[0].start, 2.60, 0.02);
  near(bobClips[0].sourceStart, 2.60, 0.02);
  near(bobClips[0].start + bobClips[0].duration, 5.70, 0.02);
  near(bobClips[1].start, 9.30, 0.02);
  near(bobClips[1].sourceStart, 9.30, 0.02);
  near(bobClips[1].start + bobClips[1].duration, 11.40, 0.02);

  // Zoom Reference (track 2) and Music (track 3) are completely untouched
  const refClips = res.project.clips.filter(c => c.track === 2);
  assert.equal(refClips.length, 1);
  near(refClips[0].start, 0);
  near(refClips[0].duration, 12);

  const musicClips = res.project.clips.filter(c => c.track === 3);
  assert.equal(musicClips.length, 1);
  near(musicClips[0].start, 0);
  near(musicClips[0].duration, 12);

  // Idempotent on second run: no further cuts found
  const second = core.removeSilencesInPlace(res.project, { thresholdDb, keepGap });
  assert.equal(second.count, 0);
  assert.equal(second.trackCount, 0);
  assert.equal(second.removedSeconds, 0);
  assert.deepEqual(second.project.clips, res.project.clips);
});

test('Core removeSilencesInPlace handles non-zero syncOffset, preserves volume regions, and chains cleanly with Collapse dead air', () => {
  const proj = makeMultiSpeakerSilenceFixture({ withRef: false, withMusic: false, bobOffset: 2.0 });
  // Bob clip starts at timeline 2.0 (syncOffset=2.0), speech at source [3.0, 5.5] -> timeline [5.0, 7.5], and [9.5, 11.0] -> [11.5, 13.0]
  proj.tracks[0].volumeRegions = [{ id: 'vr1', start: 6.0, end: 8.0, gain: 1.5, ramp: 0.05 }];

  const res = core.removeSilencesInPlace(proj, { thresholdDb: -40, keepGap: 0.40 });
  assert.doesNotThrow(() => core.validate(res.project));

  // Bob's first surviving clip starts at timeline 4.60, sourceStart 2.60 (4.60 === 2.60 + 2.0 syncOffset)
  const bobClips = res.project.clips.filter(c => c.track === 1).sort((a, b) => a.start - b.start);
  assert.equal(bobClips.length, 2);
  near(bobClips[0].start, 4.60, 0.02);
  near(bobClips[0].sourceStart, 2.60, 0.02);
  near(bobClips[1].start, 11.30, 0.02);
  near(bobClips[1].sourceStart, 9.30, 0.02);

  // Volume regions do NOT shift because clips did not move in time
  assert.deepEqual(res.project.tracks[0].volumeRegions, proj.tracks[0].volumeRegions);

  // Chaining Collapse dead air collapses the gaps where BOTH speakers are silent ([0, 0.60], [2.70, 4.60], [8.40, 11.30])
  // without collapsing where either Alice or Bob is speaking!
  const gaps = core.findCollapsibleEditGaps(res.project);
  assert.ok(gaps.length >= 2, `Expected shared dead-air gaps after in-place removal, got ${JSON.stringify(gaps)}`);
  assert.ok(gaps.some(g => g.start <= 2.8 && g.end >= 4.5), 'Gap between Alice (2.70) and Bob (4.60) should be collapsible');
  assert.ok(gaps.some(g => g.start <= 8.5 && g.end >= 11.2), 'Gap between Alice (8.40) and Bob (11.30) should be collapsible');
  const collapsed = core.collapseSyncedRanges(res.project, gaps);
  assert.doesNotThrow(() => core.validate(collapsed));
});

test('GUI visibility, click execution, idempotency, undo, review block, and Chinese localization for Remove silence in place', () => {
  // 1. Multi-speaker mode: silenceInPlacePanel visible, silenceRemovalPanel hidden
  const multi = makeMultiSpeakerSilenceFixture({ withRef: true, withMusic: true });
  const ui = createV381Harness(multi);
  assert.equal(ui.el('collapseDeadAir').hidden, false);
  assert.equal(ui.el('silenceInPlacePanel').hidden, false);
  assert.equal(ui.el('removeSilenceInPlaceBtn').disabled, false);
  assert.equal(ui.el('silenceRemovalPanel').hidden, true);

  // Edit keepGap to 0.40 and click Remove silence in place
  ui.el('silenceInPlaceKeepGap').value = '0.40';
  ui.el('removeSilenceInPlaceBtn').onclick();
  const after = ui.project();
  assert.doesNotThrow(() => core.validate(after));
  assert.equal(after.clips.filter(c => c.track === 0).length, 2);
  assert.equal(after.clips.filter(c => c.track === 1).length, 2);
  assert.match(ui.el('toast').textContent, /Removed 6 silences in place across 2 tracks/);

  // Clicking again is idempotent and reports no silences found
  const snapshotAfter = JSON.stringify(after);
  ui.el('removeSilenceInPlaceBtn').onclick();
  assert.equal(JSON.stringify(ui.project()), snapshotAfter);
  assert.equal(ui.el('toast').textContent, 'No silences longer than 0.40s found below -40 dB.');

  // Undo restores original uncut clips on all tracks in one step
  ui.menu('undo');
  assert.equal(ui.project().clips.filter(c => c.track === 0).length, 1);
  assert.equal(ui.project().clips.filter(c => c.track === 1).length, 1);
  near(ui.project().clips.find(c => c.track === 0).duration, 12);

  // 2. Active Cut Review disables Remove silence in place and core throws if called directly
  const reviewed = review.create(multi, [{
    label: 'cut', reason: 'test',
    ranges: [{ start: 1.0, end: 1.5, track: 0, clipId: 'a0' }]
  }]);
  assert.throws(() => core.removeSilencesInPlace(reviewed), /Finish review before removing silence/);
  const reviewUi = createV381Harness(reviewed);
  assert.equal(reviewUi.el('removeSilenceInPlaceBtn').disabled, true);

  // 3. Single-track mode hides silenceInPlacePanel and shows silenceRemovalPanel
  const singleProj = {
    version: 3, name: 'Solo',
    sources: [{ id: 's0', name: 'Solo.wav', path: '/tmp/s0.wav', duration: 10, peaks: makePeaks(10, [[1, 2], [6, 8]]) }],
    clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration: 10, track: 0 }]
  };
  const singleUi = createV381Harness(singleProj);
  assert.equal(singleUi.el('silenceInPlacePanel').hidden, true);
  assert.equal(singleUi.el('silenceRemovalPanel').hidden, false);

  // 4. Non-sync-locked Voice + Music project shows silenceInPlacePanel and cuts Voice in place without touching Music
  const voiceMusicProj = {
    version: 3, name: 'Voice + Music',
    sources: [
      { id: 's0', name: 'Voice.wav', path: '/tmp/v.wav', duration: 10, peaks: makePeaks(10, [[1, 2.5], [6.5, 8]]) },
      { id: 's1', name: 'Song.wav', path: '/tmp/m.wav', duration: 10, peaks: makePeaks(10, [[0, 10]]) }
    ],
    clips: [
      { id: 'v0', sourceId: 's0', sourceStart: 0, start: 0, duration: 10, track: 0 },
      { id: 'm0', sourceId: 's1', sourceStart: 0, start: 0, duration: 10, track: 1 }
    ]
  };
  const vmUi = createV381Harness(voiceMusicProj);
  assert.equal(vmUi.el('silenceInPlacePanel').hidden, false);
  assert.equal(vmUi.el('removeSilenceInPlaceBtn').disabled, false);
  vmUi.el('silenceInPlaceKeepGap').value = '0.40';
  vmUi.el('removeSilenceInPlaceBtn').onclick();
  const vmAfter = vmUi.project();
  const vClips = vmAfter.clips.filter(c => c.track === 0).sort((a, b) => a.start - b.start);
  assert.equal(vClips.length, 2);
  near(vClips[0].start, 0.60, 0.02);
  near(vClips[1].start, 6.30, 0.02);
  assert.equal(vmAfter.clips.filter(c => c.track === 1).length, 1);

  // 5. Chinese localization translates toast accurately
  const zhUi = createV381Harness(multi, { language: 'zh' });
  vm.runInContext("applyLanguage('zh')", zhUi.context);
  zhUi.el('silenceInPlaceKeepGap').value = '0.40';
  zhUi.el('removeSilenceInPlaceBtn').onclick();
  assert.match(zhUi.el('toast').textContent, /已在 2 条轨道原地移除 6 段静音/);
});

test('Version bump: all version locations updated to 3.8.x', () => {
  assert.match(infoPlist, /<key>CFBundleShortVersionString<\/key><string>(?:3\.(?:8|9)|4\.\d+)\.\d+<\/string>/);
  assert.match(buildAppSh, /VERSION="\$\{PODCAST_VERSION:-(?:3\.(?:8|9)|4\.\d+)\.\d+\}"/);
  assert.match(packageDmgSh, /VERSION="\$\{PODCAST_VERSION:-(?:3\.(?:8|9)|4\.\d+)\.\d+\}"/);
  assert.match(appSwift, /"(?:3\.(?:8|9)|4\.\d+)\.\d+"/);
  assert.match(projectStoreSwift, /studioVersion = "(?:3\.(?:8|9)|4\.\d+)\.\d+"/);
});
