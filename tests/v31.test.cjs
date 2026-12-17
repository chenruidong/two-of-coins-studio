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
const elementIds = [...fs.readFileSync(path.join(web, 'index.html'), 'utf8').matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);

function v31Editor(initialProject = null, options = {}) {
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
  el('ppDenoise').checked = true;
  el('ppDenoiseStrength').value = '0.65';
  el('ppEqualize').checked = true;
  el('ppTargetLufs').value = '-18';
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
            else if (message.action === 'cutActivity') {
              result = { windows: message.payload.ranges.map(r => ({ start: r.start, step: 0.01, rms: Array(Math.max(1, Math.ceil((r.end - r.start) / 0.01))).fill(0.1) })) };
            } else if (options.nativeHandler) {
              result = options.nativeHandler(message);
            }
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
    el, elements, nativeCalls, read, syncRadios, context,
    project: () => read('project'),
    click: id => el(id).onclick(),
    setTrackGain: (trackId, pct, commit = true) => {
      const target = { dataset: { trackGain: String(trackId) }, value: String(pct), parentElement: { querySelector: () => null } };
      el('trackLabels').oninput({ target });
      if (commit) el('trackLabels').onchange({ target });
    },
    clickLocalVol: trackId => el('trackLabels').onclick({ target: { closest: s => s === '[data-local-vol]' ? { dataset: { localVol: String(trackId) } } : null } }),
    lockWord: key => {
      el('transcript').oncontextmenu({ clientX: 300, clientY: 200, preventDefault() {}, target: { closest: s => s === '[data-key]' ? { dataset: { key } } : null } });
      el('wordContextMenu').onclick({ target: { closest: s => s === '[data-menu-action]' ? { dataset: { menuAction: 'lock' } } : null } });
    },
    selectFillerChip: label => el('fillerChips').onclick({ target: { closest: s => s === '[data-label]' ? { dataset: { label } } : null } })
  };
}

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

test('core track volume math: raised-cosine edge tapers, 0-400% boost, overlap splitting, and removal remapping', () => {
  const reg = { id: 'r1', start: 2.0, end: 4.0, gain: 2.5, ramp: 0.1 };
  near(core.regionMultiplierAt(reg, 1.9), 1.0);
  near(core.regionMultiplierAt(reg, 2.0), 1.0);
  near(core.regionMultiplierAt(reg, 2.05), 1.75); // midpoint of cosine ramp: 1 + 0.5*(2.5-1)
  near(core.regionMultiplierAt(reg, 2.1), 2.5);
  near(core.regionMultiplierAt(reg, 3.0), 2.5);
  near(core.regionMultiplierAt(reg, 3.95), 1.75);
  near(core.regionMultiplierAt(reg, 4.0), 1.0);

  let proj = {
    version: 3,
    name: 'Vol test',
    sources: [{ id: 's0', name: 'A.wav', path: '/tmp/a.wav', duration: 20, peaks: [0.5] }],
    clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration: 20, track: 0 }]
  };
  proj = core.setTrackGain(proj, 0, 2.0);
  assert.equal(proj.tracks[0].gain, 2.0);
  assert.throws(() => core.setTrackGain(proj, 0, 4.5), /0% and 400%/);

  proj = core.upsertTrackVolumeRegion(proj, 0, { id: 'r1', start: 2, end: 6, gain: 0.5, ramp: 0.05 });
  // Overlapping region [4, 8] trims r1 to [2, 4]
  proj = core.upsertTrackVolumeRegion(proj, 0, { id: 'r2', start: 4, end: 8, gain: 1.8, ramp: 0.05 });
  assert.deepEqual(proj.tracks[0].volumeRegions.map(r => [r.start, r.end, r.gain]), [[2, 4, 0.5], [4, 8, 1.8]]);
  near(core.trackGainAt(proj.tracks[0], 3.0), 1.0); // 2.0 * 0.5
  near(core.trackGainAt(proj.tracks[0], 6.0), 3.6); // 2.0 * 1.8

  // Remapping across ripple removal [3, 5] splits/shifts cleanly
  const remapped = core.remapVolumeRegionsForRemovals(proj.tracks[0].volumeRegions, [{ start: 3, end: 5 }]);
  assert.deepEqual(remapped.map(r => [r.start, r.end, r.gain]), [[2, 3, 0.5], [3, 6, 1.8]]);
});

test('core sync-locked filler-only silence collapse removes dead air across all speakers while protecting active speech', () => {
  const sources = [
    {
      id: 's0', name: 'Alice.wav', path: '/tmp/a.wav', duration: 20,
      peaks: Array(200).fill(0).map((_, i) => (i >= 10 && i <= 25) || (i >= 80 && i <= 110) || (i >= 140 && i <= 160) ? 0.5 : 0.001),
      words: [
        { id: 'w0', text: 'Hello', start: 1.0, end: 2.5 },
        { id: 'w1', text: 'um', start: 5.0, end: 6.0 },
        { id: 'w2', text: 'world', start: 8.0, end: 11.0 },
        { id: 'w3', text: 'uh', start: 12.0, end: 13.0 },
        { id: 'w4', text: 'done.', start: 14.0, end: 16.0 }
      ]
    },
    {
      id: 's1', name: 'Bob.wav', path: '/tmp/b.wav', duration: 20,
      peaks: Array(200).fill(0).map((_, i) => (i >= 120 && i <= 135) ? 0.6 : 0.001),
      words: [
        // Bob speaks during [12.0, 13.5] overlapping Alice's second filler "uh" at [12.0, 13.0]
        { id: 'b0', text: 'Right!', start: 12.0, end: 13.5 }
      ]
    }
  ];
  const proj = core.createMultiSpeakerProject({
    name: 'Filler Collapse',
    sources,
    alignments: [
      { sourceId: 's0', name: 'Alice', syncOffset: 0.0 },
      { sourceId: 's1', name: 'Bob', syncOffset: 0.0 }
    ],
    method: 'clap'
  });

  // Remove Alice's two fillers [5, 6] and [12, 13] non-ripple
  const removedRanges = [
    { start: 5.0, end: 6.0, track: 0, clipId: proj.clips[0].id },
    { start: 12.0, end: 13.0, track: 0, clipId: proj.clips[0].id }
  ];
  const afterFiller = { ...proj, clips: core.deleteProjectRanges(proj, removedRanges) };
  const collapseSpans = core.findFillerOnlySilences(afterFiller, removedRanges);
  // [5, 6] is filler-only across ALL speakers -> should be collapsed!
  // [12, 13] overlaps Bob's "Right!" -> MUST NOT be collapsed!
  assert.equal(collapseSpans.length, 1);
  near(collapseSpans[0].start, 5.0);
  near(collapseSpans[0].end, 6.0);

  const collapsed = core.collapseSyncedRanges(afterFiller, collapseSpans);
  assert.doesNotThrow(() => core.validate(collapsed));
  assert.deepEqual(collapsed.sync.collapsedRanges, [{ start: 5.0, end: 6.0 }]);
  // Bob's clip after [5, 6] is shifted left by 1.0s, so "Right!" is now at [11.0, 12.5]
  const bobAfter = collapsed.clips.filter(c => c.track === 1).sort((a, b) => a.start - b.start);
  assert.equal(bobAfter.length, 2);
  near(bobAfter[1].start, 5.0);
  near(bobAfter[1].sourceStart, 6.0);
  const aliceWords = core.projectWords(collapsed).filter(w => w.track === 0);
  const bobWords = core.projectWords(collapsed).filter(w => w.track === 1);
  near(aliceWords.find(w => w.text === 'world').start, 7.0);
  near(bobWords.find(w => w.text === 'Right!').start, 11.0);
});

test('GUI Magic Edit defaults to Zoom sync, trims pre-roll, transcribes without removing fillers, and respects locked words on bulk filler removal', async () => {
  const sp1 = { id: 'sp1', name: 'Alice.wav', path: '/tmp/alice.wav', duration: 20, channels: 1, peaks: Array(200).fill(0.01) };
  const sp2 = { id: 'sp2', name: 'Bob.wav', path: '/tmp/bob.wav', duration: 20, channels: 1, peaks: Array(200).fill(0.01) };
  const zoomRef = { id: 'zref', name: 'Zoom.m4a', path: '/tmp/zoom.m4a', duration: 22, channels: 2, peaks: Array(220).fill(0.2) };
  // Give Alice speech peaks at [3..4] and [8..10], Bob silence everywhere except [12..13]
  for (let i = 30; i < 40; i++) sp1.peaks[i] = 0.5;
  for (let i = 80; i < 100; i++) sp1.peaks[i] = 0.5;
  for (let i = 120; i < 130; i++) sp2.peaks[i] = 0.5;

  let importBatch = 0;
  const ui = v31Editor(null, {
    nativeHandler(msg) {
      if (msg.action === 'ensureProjectDir') return { directory: '/tmp/projects/new_project', path: '/tmp/projects/new_project/project.podcaststudio' };
      if (msg.action === 'autoSaveProject') return { directory: '/tmp/projects/new_project', path: '/tmp/projects/new_project/project.podcaststudio', savedAt: '2026-12-14T23:10:00Z', historyCount: 1 };
      if (msg.action === 'importAudio') {
        importBatch++;
        return importBatch === 1 ? { sources: [sp1, sp2] } : { sources: [zoomRef] };
      }
      if (msg.action === 'modelStatus') return { installed: true, model: 'large-v3-turbo', models: [{ id: 'large-v3-turbo', label: 'Large v3 Turbo', detail: 'Default', bytes: 100, installed: true }] };
      if (msg.action === 'syncAudio') {
        assert.equal(msg.payload.method, 'zoom');
        return {
          method: 'zoom', referenceId: 'zref', referenceOffset: 0.5,
          alignments: [
            { sourceId: 'sp1', name: 'Alice', syncOffset: 2.0, referenceOffset: 0.5, confidence: 10.2 },
            { sourceId: 'sp2', name: 'Bob', syncOffset: 0.0, referenceOffset: 0.5, confidence: 9.8 }
          ]
        };
      }
      if (msg.action === 'transcribe') {
        if (msg.payload.source.id === 'sp1') {
          return {
            model: 'large-v3-turbo',
            words: [
              { id: 'w0', text: 'Hello', start: 3.0, end: 4.0 },
              { id: 'w1', text: 'um', start: 5.0, end: 6.0 },
              { id: 'w2', text: 'uh', start: 6.5, end: 7.2 },
              { id: 'w3', text: 'world.', start: 8.0, end: 10.0 }
            ]
          };
        }
        return {
          model: 'large-v3-turbo',
          words: [{ id: 'b0', text: 'Yeah.', start: 12.0, end: 13.0 }]
        };
      }
      return {};
    }
  });

  await ui.click('multiSpeakerSetup');
  await ui.click('msAddSpeakers');
  await ui.click('msChooseReference');
  assert.equal(ui.read('msDraft.method'), 'zoom');
  ui.el('msTrimPreRoll').checked = true;
  await ui.click('msApply');
  await new Promise(r => setTimeout(r, 20));
  await ui.click('transcribe');
  await new Promise(r => setTimeout(r, 20));

  const p = ui.project();
  assert.equal(p.mode, 'multispeaker');
  assert.equal(p.sync.locked, true);
  assert.equal(p.sync.method, 'zoom');
  // Pre-roll (2.0s) was trimmed!
  assert.equal(p.tracks[0].syncOffset, 0);
  assert.equal(p.tracks[1].syncOffset, -2.0);
  assert.equal(p.sync.collapsedRanges, undefined);
  assert.deepEqual(ui.read('words.filter(w=>w.track===0).map(w=>w.text)'), ['Hello', 'um', 'uh', 'world.']);
  assert.doesNotThrow(() => core.validate(p));

  const autoSave = ui.nativeCalls.filter(c => c.action === 'autoSaveProject').at(-1);
  assert.ok(autoSave);
  assert.equal(ui.read('dirty'), false);

  // Now lock "uh" via right-click context menu, select both filler chips ("um" + "uh"), and bulk remove:
  // "uh" stays protected, while "um" [5, 6] is removed and its filler-only silence is collapsed across all speakers!
  const uhWord = ui.read('words').find(w => w.text === 'uh');
  ui.lockWord(uhWord.key);
  ui.selectFillerChip('um');
  ui.selectFillerChip('uh');
  assert.equal(ui.el('matchCount').textContent, '1 match · 1 locked');
  await ui.click('bulkRemoveNow');
  await new Promise(r => setTimeout(r, 10));

  const afterBulk = ui.project();
  assert.deepEqual(ui.read('words.filter(w=>w.track===0&&!w.mutedClip).map(w=>w.text)'), ['Hello', 'uh', 'world.']);
  const mutedUm = afterBulk.clips.find(c => c.track === 0 && c.muted);
  assert.ok(mutedUm, 'Matched filler "um" must be segmented and marked muted');
  near(mutedUm.start, 5.0);
  near(mutedUm.duration, 1.0);
  assert.equal(core.renderableClips(afterBulk, { forExport: true }).some(c => c.id === mutedUm.id), false);
  assert.doesNotThrow(() => core.validate(afterBulk));
});

test('GUI track global & local volume controls highlight window, apply cosine regions, and send tracks to play/export', async () => {
  const fixture = {
    version: 3,
    name: 'Mix test',
    sources: [{ id: 's0', name: 'Voice.wav', path: '/tmp/v.wav', duration: 20, peaks: Array(200).fill(0.5) }],
    clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration: 20, track: 0 }]
  };
  const ui = v31Editor(fixture);

  // Global track volume boost to 180%
  ui.setTrackGain(0, 180);
  assert.equal(ui.project().tracks[0].gain, 1.8);

  // Activate local volume control on track 0 -> immediately highlights window & shows bar
  ui.clickLocalVol(0);
  assert.equal(ui.el('localVolumeBar').hidden, false);
  assert.equal(ui.el('localVolOverlay').hidden, false);

  ui.el('localVolStart').value = '2.00';
  ui.el('localVolEnd').value = '6.00';
  ui.el('localVolGain').value = '220';
  ui.el('localVolRamp').value = '60';
  ui.click('localVolApply');

  const p = ui.project();
  assert.equal(p.tracks[0].volumeRegions.length, 1);
  near(p.tracks[0].volumeRegions[0].start, 2.0);
  near(p.tracks[0].volumeRegions[0].end, 6.0);
  near(p.tracks[0].volumeRegions[0].gain, 2.2);
  near(p.tracks[0].volumeRegions[0].ramp, 0.06);

  // Play & Export include tracks with global gain and local volumeRegions
  await ui.click('play');
  const playCall = ui.nativeCalls.filter(c => c.action === 'play').at(-1);
  assert.equal(playCall.payload.tracks[0].gain, 1.8);
  assert.equal(playCall.payload.tracks[0].volumeRegions.length, 1);

  await ui.click('exportConfirm');
  await ui.click('exportAckConfirm');
  const exportCall = ui.nativeCalls.filter(c => c.action === 'exportAudio').at(-1);
  assert.equal(exportCall.payload.tracks[0].gain, 1.8);
  assert.equal(exportCall.payload.tracks[0].volumeRegions.length, 1);

  // Undo reverts local volume region
  vm.runInContext("window.nativeEvent('command', { command: 'undo' })", ui.context);
  assert.equal(ui.project().tracks[0].volumeRegions?.length ?? 0, 0);
  assert.equal(ui.el('localVolOverlay').hidden, true);
});

test('GUI audio preprocessing updates sources, enables processed audio in playback/export, and toggles bypass pill', async () => {
  const fixture = {
    version: 3,
    name: 'Preprocess test',
    sources: [{ id: 's0', name: 'Speaker.wav', path: '/tmp/s0.wav', duration: 10, peaks: Array(100).fill(0.2) }],
    clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration: 10, track: 0 }]
  };
  const ui = v31Editor(fixture, {
    nativeHandler(msg) {
      if (msg.action === 'ensureProjectDir') return { directory: '/tmp/projects/pp', path: '/tmp/projects/pp/project.podcaststudio' };
      if (msg.action === 'preprocessAudio') {
        return {
          enabled: true, denoise: true, denoiseStrength: 0.65, equalizeLoudness: true, targetLufs: -18,
          results: [{
            sourceId: 's0', processedPath: '/tmp/projects/pp/cache/processed/s0.wav',
            measuredLufs: -25.0, targetLufs: -18.0, appliedGainDb: 7.0, noiseFloorDb: -48.0, peakReductionDb: 0.0,
            processedPeaks: Array(100).fill(0.45)
          }]
        };
      }
      if (msg.action === 'autoSaveProject') return { directory: '/tmp/projects/pp', path: '/tmp/projects/pp/project.podcaststudio', savedAt: '2026-12-14T23:12:00Z' };
      return {};
    }
  });

  vm.runInContext("window.nativeEvent('command', { command: 'preprocess' })", ui.context);
  assert.equal(ui.el('preprocessDialog').open, true);
  await ui.click('ppRun');
  await new Promise(r => setTimeout(r, 10));

  assert.equal(ui.project().audioProcessing.enabled, true);
  assert.equal(ui.project().sources[0].processedPath, '/tmp/projects/pp/cache/processed/s0.wav');

  await ui.click('play');
  const play1 = ui.nativeCalls.filter(c => c.action === 'play').at(-1);
  assert.equal(play1.payload.sources[0].useProcessed, true);
  assert.equal(play1.payload.sources[0].processedPath, '/tmp/projects/pp/cache/processed/s0.wav');

  // Toggle to Original via preprocess dialog bypass button
  vm.runInContext("window.nativeEvent('command', { command: 'preprocess' })", ui.context);
  assert.equal(ui.el('ppBypass').hidden, false);
  await ui.click('ppBypass');
  assert.equal(ui.project().audioProcessing.enabled, false);
});
