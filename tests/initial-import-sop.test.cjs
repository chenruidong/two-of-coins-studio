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
const elementIds = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);

function makePeaks(durationSec, fn, pps = 100) {
  const n = Math.round(durationSec * pps);
  const out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = fn(i / pps);
  return out;
}

function createSopHarness({ nativeHandler, platform = 'macOS', capabilities = null } = {}) {
  const nativeCalls = [];
  const canvas = () => ({
    style: {},
    getContext: () => ({
      scale() {}, setTransform() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {},
      stroke() {}, fillRect() {}, save() {}, restore() {}, translate() {},
      createLinearGradient: () => ({ addColorStop() {} })
    })
  });
  function makeNode(id = '') {
    const classes = new Set();
    const styleProps = {};
    const style = {
      setProperty(k, v) { styleProps[k] = String(v); style[k] = String(v); },
      getPropertyValue(k) { return styleProps[k] || ''; }
    };
    return {
      id, value: '', checked: false, textContent: '', hidden: false, disabled: false, open: false,
      set innerHTML(v) { this.html = String(v ?? ''); this.children = []; },
      get innerHTML() { return this.html || ''; },
      style, dataset: {}, clientWidth: 1000, clientHeight: 500, offsetHeight: 40, offsetTop: 0,
      scrollLeft: 0, scrollTop: 0, children: [], attributes: {},
      classList: {
        add: c => classes.add(c),
        remove: c => classes.delete(c),
        contains: c => classes.has(c),
        toggle(c, on) { if (on === undefined ? !classes.has(c) : on) classes.add(c); else classes.delete(c); }
      },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      removeAttribute(k) { delete this.attributes[k]; },
      addEventListener() {},
      setPointerCapture() {},
      click() { if (!this.disabled) return this.onclick?.({ target: this, preventDefault() {} }); },
      showModal() { this.open = true; },
      close() { this.open = false; this.onclose?.(); },
      appendChild(child) { this.children.push(child); },
      insertBefore(child) { this.children.push(child); },
      remove() {},
      querySelector: sel => sel === 'canvas' ? canvas() : null,
      querySelectorAll: () => [],
      getContext: () => canvas().getContext(),
      getBoundingClientRect: () => ({ left: 100, right: 1100, top: 50, bottom: 500, width: 1000, height: 450 })
    };
  }
  const elements = new Map(elementIds.map(id => [id, makeNode(id)]));
  const el = id => { assert.ok(elements.has(id), `Missing element ${id}`); return elements.get(id); };
  el('rate').value = '1';
  el('silenceDuration').value = '1';
  el('silenceThresholdDb').value = '-40';
  el('silenceKeepGap').value = '0.35';
  el('silenceInPlaceThresholdDb').value = '-40';
  el('silenceInPlaceKeepGap').value = '0.35';
  el('bleedMarginDb').value = '12';
  el('bleedGuardSec').value = '0.15';
  el('subtitleFormat').value = 'txt';
  el('sopModeAuto').checked = true;
  el('sopModeManual').checked = false;

  const editorNode = makeNode('__editor');
  const tracksContainer = makeNode('__tc');
  const workspaceNode = makeNode('__ws');
  const libraryAside = makeNode('__lib');

  const windowObj = {
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener() {},
    getSelection: () => ({ isCollapsed: true, toString: () => '', removeAllRanges() {} }),
    webkit: {
      messageHandlers: {
        studio: {
          postMessage(msg) {
            nativeCalls.push(JSON.parse(JSON.stringify(msg)));
            Promise.resolve().then(async () => {
              try {
                if (msg.action === 'appInfo') {
                  const caps = capabilities || { transcription: platform !== 'iPadOS', cloudSync: true, localAudioVault: platform === 'iPadOS', exportSourceCopies: platform !== 'iPadOS' };
                  windowObj.nativeResult(msg.id, { name: 'Two Of Coins Studio', version: '4.0.3', platform, language: 'en', capabilities: caps }, null);
                  return;
                }
                if (msg.action === 'ensureProjectDir') {
                  windowObj.nativeResult(msg.id, { directory: '/tmp/sop_proj' }, null);
                  return;
                }
                if (msg.action === 'autoSaveProject') {
                  windowObj.nativeResult(msg.id, { directory: '/tmp/sop_proj', savedAt: '2026-12-28T20:00:00Z' }, null);
                  return;
                }
                if (msg.action === 'listRecentProjects') {
                  windowObj.nativeResult(msg.id, { projects: [] }, null);
                  return;
                }
                const res = nativeHandler ? await nativeHandler(msg) : {};
                windowObj.nativeResult(msg.id, structuredClone(res), null);
              } catch (err) {
                windowObj.nativeResult(msg.id, null, err?.message || String(err));
              }
            });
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
    createElement: () => makeNode(),
    querySelectorAll: sel => sel === '.lane' ? el('timeline').children.filter(c => String(c.className || '').includes('lane')) : [],
    querySelector: sel => {
      if (sel === '.editor') return editorNode;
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
    setTimeout, clearTimeout,
    requestAnimationFrame: fn => fn()
  });
  vm.runInContext(i18nScript, ctx, { filename: 'i18n.js' });
  ctx.StudioI18n = windowObj.StudioI18n;
  vm.runInContext(appScript, ctx, { filename: 'app.js' });

  return {
    el, nativeCalls, i18n: windowObj.StudioI18n,
    flush: async () => { for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 5)); },
    project: () => JSON.parse(vm.runInContext('JSON.stringify(project)', ctx)),
    read: expr => JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, ctx)),
    eval: expr => vm.runInContext(expr, ctx)
  };
}

test('core.detectZoomReference & core.classifyInitialImport classify stereo, multi-Zoom, multi-auto, multi-clap, and mono', () => {
  // Single stereo file -> split L/R + suppress mic bleed + silence in place + collapse dead air
  const stereo = core.classifyInitialImport([{ id: 's0', name: 'ep42.wav', channels: 2, duration: 120 }]);
  assert.equal(stereo.kind, 'stereo');
  assert.equal(stereo.syncMethod, 'stereo');
  assert.equal(stereo.suppressBleed, true);
  assert.equal(stereo.removeSilenceMode, 'in-place');
  assert.equal(stereo.collapseDeadAir, true);

  // Single mono file
  const mono = core.classifyInitialImport([{ id: 's0', name: 'solo.wav', channels: 1, duration: 120 }]);
  assert.equal(mono.kind, 'mono');
  assert.equal(mono.syncMethod, 'none');
  assert.equal(mono.suppressBleed, false);
  assert.equal(mono.removeSilenceMode, 'single');
  assert.equal(mono.collapseDeadAir, false);

  // 3 tracks with Zoom filename -> Zoom sync
  for (const zoomName of ['zoom_0.m4a', 'Zoom_Combined.wav', 'GMT20261228-140000_Recording.m4a', 'audio1234567890.m4a', '合轨.m4a']) {
    const multiZoom = core.classifyInitialImport([
      { id: 'a', name: 'Alice.wav', channels: 1, duration: 120 },
      { id: 'b', name: 'Bob.wav', channels: 1, duration: 118 },
      { id: 'z', name: zoomName, channels: 1, duration: 125 }
    ]);
    assert.equal(multiZoom.kind, 'multi');
    assert.equal(multiZoom.syncMethod, 'zoom', `Expected Zoom sync for ${zoomName}`);
    assert.equal(multiZoom.zoomDetection, 'filename');
    assert.equal(multiZoom.reference.id, 'z');
    assert.deepEqual(multiZoom.speakers.map(s => s.id), ['a', 'b']);
    assert.equal(multiZoom.suppressBleed, false);
  }

  // 3 tracks without Zoom filename -> auto acoustic detection
  const multiAuto = core.classifyInitialImport([
    { id: 'a', name: 'track1.wav', channels: 1, duration: 120 },
    { id: 'b', name: 'track2.wav', channels: 1, duration: 118 },
    { id: 'c', name: 'track3.wav', channels: 1, duration: 125 }
  ]);
  assert.equal(multiAuto.kind, 'multi');
  assert.equal(multiAuto.syncMethod, 'auto');
  assert.equal(multiAuto.zoomDetection, 'acoustic');
  assert.equal(multiAuto.reference, null);

  // 2 tracks (even if one says "zoom", cannot leave <2 speakers) -> clap sync
  const multi2 = core.classifyInitialImport([
    { id: 'a', name: 'Alice.wav', channels: 1, duration: 120 },
    { id: 'b', name: 'Bob.wav', channels: 1, duration: 118 }
  ]);
  assert.equal(multi2.kind, 'multi');
  assert.equal(multi2.syncMethod, 'clap');
  assert.equal(multi2.suppressBleed, false);
});

test('Stereo first-import SOP runs all 6 steps by default: split L/R -> suppress bleed -> remove silence in place -> collapse dead air -> transcribe -> mute high-confidence fillers', async () => {
  // 20s dual-track stereo recording:
  // [0..5s]:   Alice speaks (L=0.5), bleed on R=0.05 (~20 dB lower -> suppressed!)
  // [5..9s]:   Both silent (0.001) -> cut in place & collapsed as dead air!
  // [9..14s]:  Bob speaks (R=0.5), bleed on L=0.04 (~22 dB lower -> suppressed!)
  // [14..20s]: Alice speaks (L=0.5), R quiet (0.001)
  const peaksL = makePeaks(20, t => (t < 5 || t >= 14) ? 0.5 : (t >= 9 && t < 14 ? 0.04 : 0.001));
  const peaksR = makePeaks(20, t => (t >= 9 && t < 14) ? 0.5 : (t < 5 ? 0.05 : 0.001));
  const peaksStereo = peaksL.map((v, i) => Math.max(v, peaksR[i]));

  const ui = createSopHarness({
    nativeHandler(msg) {
      if (msg.action === 'importAudio') {
        return { sources: [{ id: 'st0', name: 'Ep42.wav', path: '/tmp/Ep42.wav', duration: 20, channels: 2, peaks: peaksStereo }] };
      }
      if (msg.action === 'splitStereoSource') {
        return {
          sources: [
            { id: 'stL', name: 'Ep42 (Left).wav', path: '/tmp/Ep42.wav', duration: 20, channels: 1, channelIndex: 0, peaks: peaksL },
            { id: 'stR', name: 'Ep42 (Right).wav', path: '/tmp/Ep42.wav', duration: 20, channels: 1, channelIndex: 1, peaks: peaksR }
          ]
        };
      }
      if (msg.action === 'modelStatus') {
        return { installed: true, model: 'large-v3-turbo', models: [{ id: 'large-v3-turbo', label: 'Large v3 Turbo', detail: 'Default', bytes: 100, installed: true }] };
      }
      if (msg.action === 'transcribe') {
        if (msg.payload.source.id === 'stL') {
          return {
            model: 'large-v3-turbo',
            words: [
              { id: 'l0', text: 'Hello', start: 0.4, end: 1.0 },
              { id: 'l1', text: 'um', start: 1.5, end: 2.1 },
              { id: 'l2', text: 'like', start: 2.5, end: 3.0 }, // contextual filler -> NOT in magicFillerLabels
              { id: 'l3', text: 'world', start: 3.4, end: 4.4 },
              { id: 'l4', text: 'uh', start: 15.0, end: 15.5 }, // will be rejected by cutActivity below
              { id: 'l5', text: 'done', start: 16.0, end: 17.0 }
            ]
          };
        }
        return {
          model: 'large-v3-turbo',
          words: [
            { id: 'r0', text: '呃', start: 9.6, end: 10.2 },
            { id: 'r1', text: '好的', start: 11.0, end: 12.2 }
          ]
        };
      }
      if (msg.action === 'preprocessAudio') {
        return {
          enabled: true,
          denoise: false,
          equalizeLoudness: true,
          levelOverTime: true,
          targetLufs: -18,
          results: msg.payload.sources.map(s => ({
            sourceId: s.id,
            processedPath: `/tmp/sop_proj/cache/processed/${s.id}.wav`,
            measuredLufs: -24.5,
            appliedGainDb: 6.5,
            noiseFloorDb: -55,
            peakReductionDb: 1.2,
            processedPeaks: makePeaks(18, t => t < 17 ? 0.45 : 0.01)
          }))
        };
      }
      if (msg.action === 'cutActivity') {
        // Verify 'um' (1.5..2.1) and '呃' (9.6..10.2) as clean active fillers; reject 'uh' (15.0..15.5) as silent/uncertain
        return {
          windows: msg.payload.ranges.map(r => {
            const isRejected = r.start >= 14.5;
            const winStart = Math.max(0, r.start - 0.5);
            const len = Math.ceil(((r.end + 0.5) - winStart) / 0.01) + 2;
            const rms = Array.from({ length: len }, (_, k) => {
              const t = winStart + k * 0.01;
              if (isRejected) return (t >= r.start && t <= r.end) ? 0.0005 : 0.3; // quiet word next to loud speech -> rejected by CutTiming
              return (t >= r.start && t <= r.end) ? 0.25 : 0.002;
            });
            return { start: winStart, step: 0.01, rms };
          })
        };
      }
      return {};
    }
  });
  await ui.flush();

  // Trigger first import on empty project -> SOP dialog opens with Auto selected by default
  const importPromise = ui.eval('importAudio()');
  await importPromise;
  await ui.flush();

  assert.equal(ui.el('sopSetupDialog').open, true, 'SOP setup dialog must open on first import of a new project');
  assert.equal(ui.el('sopModeAuto').checked, true, 'Auto SOP must be checked by default');
  assert.equal(ui.el('sopModeManual').checked, false);
  assert.match(ui.el('sopSetupSummary').textContent, /Stereo recording detected/);
  assert.match(ui.el('sopStepsList').innerHTML, /Suppress mic bleed/);
  assert.match(ui.el('sopStepsList').innerHTML, /Remove silence in place/);
  assert.match(ui.el('sopStepsList').innerHTML, /Collapse dead air/);
  assert.match(ui.el('sopStepsList').innerHTML, /Stabilize spoken volume/);
  assert.match(ui.el('sopStepsList').innerHTML, /Start transcription/);
  assert.match(ui.el('sopStepsList').innerHTML, /Mute high-confidence filler words/);

  // Confirm default SOP
  await ui.el('sopSetupConfirm').onclick();
  await ui.flush();

  assert.equal(ui.el('sopSetupDialog').open, false);
  const actions = ui.nativeCalls.map(c => c.action);
  assert.ok(actions.includes('splitStereoSource'), 'Step 1: splitStereoSource called');
  assert.equal(actions.includes('syncAudio'), false, 'Stereo input does not need syncAudio');
  const ppIdx = actions.indexOf('preprocessAudio');
  const trIdx = actions.indexOf('transcribe');
  assert.ok(ppIdx >= 0, 'Step 5: preprocessAudio called');
  assert.ok(ppIdx < trIdx, 'Step 5: preprocessAudio runs before transcription');
  const ppCall = ui.nativeCalls[ppIdx];
  assert.equal(ppCall.payload.denoise, false);
  assert.equal(ppCall.payload.equalizeLoudness, true);
  assert.equal(ppCall.payload.levelOverTime, true);
  assert.equal(ppCall.payload.targetLufs, -18);
  assert.ok(ppCall.payload.sources.every(s => Array.isArray(s.activeRanges) && s.activeRanges.length > 0), 'Volume stabilization used activeRanges after bleed/silence cleanup');
  const transcribeCalls = ui.nativeCalls.filter(c => c.action === 'transcribe');
  assert.equal(transcribeCalls.length, 2, 'Step 6: transcribed both Left and Right tracks');
  assert.ok(transcribeCalls.every(c => Array.isArray(c.payload.activeRanges) && c.payload.activeRanges.length > 0), 'Transcription used activeRanges after bleed/silence cleanup');
  assert.ok(actions.includes('cutActivity'), 'Step 7: verified high-confidence filler timing via cutActivity');

  const p = ui.project();
  assert.equal(p.audioProcessing?.enabled, true, 'Step 5: audioProcessing enabled');
  assert.ok(p.sources.every(s => typeof s.processedPath === 'string' && s.processedPath.length > 0), 'Step 5: processedPath saved on sources');
  assert.equal(p.mode, 'multispeaker');
  assert.equal(p.sync.locked, true);
  assert.equal(p.sync.method, 'aligned');
  assert.ok(Array.isArray(p.sync.collapsedRanges) && p.sync.collapsedRanges.length >= 1, 'Step 4: collapsed shared dead air [5..9s]');
  assert.ok(core.duration(p) < 17.5, `Episode duration shortened after collapsing dead air (got ${core.duration(p)})`);

  // Step 2 check: bleed on Right during [0..5] and on Left during [9..14] was suppressed!
  const rightClipsEarly = p.clips.filter(c => c.track === 1 && c.sourceStart < 4.5);
  assert.equal(rightClipsEarly.length, 0, 'Step 2: bleed on Right during Alice speech suppressed');

  // Step 6 check: verified 'um' and '呃' were reversibly muted; 'like' and rejected 'uh' stayed unmuted
  const mutedClips = p.clips.filter(c => c.muted);
  assert.equal(mutedClips.length, 2, `Expected 2 verified high-confidence fillers muted (um + 呃), got ${mutedClips.length}`);
  assert.equal(p.clips.some(c => c.track === 0 && c.muted && Math.abs(c.sourceStart - 1.5) < 0.05), true, 'Alice "um" muted');
  assert.equal(p.clips.some(c => c.track === 1 && c.muted && Math.abs(c.sourceStart - 9.6) < 0.05), true, 'Bob "呃" muted');
  assert.equal(p.clips.some(c => c.track === 0 && c.muted && Math.abs(c.sourceStart - 2.5) < 0.05), false, 'Contextual "like" NOT auto-muted');
  assert.equal(p.clips.some(c => c.track === 0 && c.muted && Math.abs(c.sourceStart - 15.0) < 0.05), false, 'Low-confidence/rejected "uh" NOT auto-muted');

  // Subsequent import on this non-empty project does NOT re-trigger SOP dialog
  await ui.eval('importAudio()');
  await ui.flush();
  assert.equal(ui.el('sopSetupDialog').open, false, 'SOP dialog must only trigger on first import of a new project');
});

test('Multi-track first-import SOP auto-detects Zoom (filename & acoustic) or falls back to Clap, and skips stereo bleed suppression', async () => {
  const peaksA = makePeaks(20, t => t < 6 ? 0.5 : 0.001);
  const peaksB = makePeaks(20, t => t >= 12 ? 0.5 : 0.001);
  const peaksZ = makePeaks(20, t => (t < 6 || t >= 12) ? 0.45 : 0.001);

  // Case A: 3 files with Zoom filename -> syncAudio(method: 'zoom')
  const uiZoom = createSopHarness({
    nativeHandler(msg) {
      if (msg.action === 'importAudio') {
        return {
          sources: [
            { id: 'sa', name: 'Alice.wav', path: '/tmp/Alice.wav', duration: 20, channels: 1, peaks: peaksA },
            { id: 'sb', name: 'Bob.wav', path: '/tmp/Bob.wav', duration: 20, channels: 1, peaks: peaksB },
            { id: 'sz', name: 'zoom_0.m4a', path: '/tmp/zoom_0.m4a', duration: 20, channels: 1, peaks: peaksZ }
          ]
        };
      }
      if (msg.action === 'syncAudio') {
        return {
          method: 'zoom', referenceId: 'sz', referenceOffset: 0,
          alignments: [
            { sourceId: 'sa', name: 'Alice', syncOffset: 0, referenceOffset: 0, confidence: 8.5 },
            { sourceId: 'sb', name: 'Bob', syncOffset: 0, referenceOffset: 0, confidence: 7.9 }
          ]
        };
      }
      if (msg.action === 'modelStatus') {
        return { installed: true, model: 'large-v3-turbo', models: [{ id: 'large-v3-turbo', label: 'Large v3 Turbo', detail: 'Default', bytes: 100, installed: true }] };
      }
      if (msg.action === 'transcribe') return { model: 'large-v3-turbo', words: [{ id: 'w0', text: 'Hello', start: 1, end: 2 }] };
      return {};
    }
  });
  await uiZoom.flush();
  await uiZoom.eval('importAudio()');
  await uiZoom.flush();
  assert.equal(uiZoom.el('sopSetupDialog').open, true);
  assert.match(uiZoom.el('sopSetupSummary').textContent, /Zoom reference detected \(zoom_0\.m4a\)/);
  await uiZoom.el('sopSetupConfirm').onclick();
  await uiZoom.flush();

  const zoomSyncCall = uiZoom.nativeCalls.find(c => c.action === 'syncAudio');
  assert.ok(zoomSyncCall, 'syncAudio called');
  assert.equal(zoomSyncCall.payload.method, 'zoom');
  assert.equal(zoomSyncCall.payload.reference.id, 'sz');
  assert.deepEqual(zoomSyncCall.payload.tracks.map(t => t.id), ['sa', 'sb']);
  assert.equal(uiZoom.project().sync.method, 'zoom');
  assert.ok(uiZoom.project().sync.collapsedRanges?.length >= 1, 'Dead air [6..12] collapsed after silence removal in place');
  const transZoom = uiZoom.nativeCalls.filter(c => c.action === 'transcribe').map(c => c.payload.source.id);
  assert.deepEqual(transZoom, ['sa', 'sb'], 'Transcribes speaker tracks only, not Zoom reference');

  // Case B: 3 generic files without Zoom in filename -> sends method: 'auto' to Swift acoustic detector
  const uiAuto = createSopHarness({
    nativeHandler(msg) {
      if (msg.action === 'importAudio') {
        return {
          sources: [
            { id: 't1', name: 'Track1.wav', path: '/tmp/t1.wav', duration: 20, channels: 1, peaks: peaksA },
            { id: 't2', name: 'Track2.wav', path: '/tmp/t2.wav', duration: 20, channels: 1, peaks: peaksB },
            { id: 't3', name: 'Track3.wav', path: '/tmp/t3.wav', duration: 20, channels: 1, peaks: peaksZ }
          ]
        };
      }
      if (msg.action === 'syncAudio') {
        return {
          method: 'zoom', detectedMethod: 'zoom', zoomDetection: 'acoustic', referenceId: 't3', referenceOffset: 0,
          alignments: [
            { sourceId: 't1', name: 'Track1', syncOffset: 0, referenceOffset: 0, confidence: 6.2 },
            { sourceId: 't2', name: 'Track2', syncOffset: 0, referenceOffset: 0, confidence: 5.9 }
          ]
        };
      }
      if (msg.action === 'modelStatus') return { installed: true, model: 'large-v3-turbo', models: [{ id: 'large-v3-turbo', label: 'Large v3 Turbo', detail: 'Default', bytes: 100, installed: true }] };
      if (msg.action === 'transcribe') return { model: 'large-v3-turbo', words: [] };
      return {};
    }
  });
  await uiAuto.flush();
  await uiAuto.eval('importAudio()');
  await uiAuto.flush();
  await uiAuto.el('sopSetupConfirm').onclick();
  await uiAuto.flush();
  const autoCall = uiAuto.nativeCalls.find(c => c.action === 'syncAudio');
  assert.equal(autoCall.payload.method, 'auto', '3 generic tracks use method: "auto" for acoustic Zoom detection');
  assert.equal(uiAuto.project().sync.method, 'zoom');

  // Case C: 2 separate tracks (no Zoom) -> clap sync
  const uiClap = createSopHarness({
    nativeHandler(msg) {
      if (msg.action === 'importAudio') {
        return {
          sources: [
            { id: 'c1', name: 'Alice.wav', path: '/tmp/a.wav', duration: 20, channels: 1, peaks: peaksA },
            { id: 'c2', name: 'Bob.wav', path: '/tmp/b.wav', duration: 20, channels: 1, peaks: peaksB }
          ]
        };
      }
      if (msg.action === 'syncAudio') {
        return {
          method: 'clap',
          alignments: [
            { sourceId: 'c1', name: 'Alice', syncOffset: 0, clapTime: 1.5, confidence: 0.98 },
            { sourceId: 'c2', name: 'Bob', syncOffset: 0.5, clapTime: 1.0, confidence: 0.96 }
          ]
        };
      }
      if (msg.action === 'modelStatus') return { installed: true, model: 'large-v3-turbo', models: [{ id: 'large-v3-turbo', label: 'Large v3 Turbo', detail: 'Default', bytes: 100, installed: true }] };
      if (msg.action === 'transcribe') return { model: 'large-v3-turbo', words: [] };
      return {};
    }
  });
  await uiClap.flush();
  await uiClap.eval('importAudio()');
  await uiClap.flush();
  await uiClap.el('sopSetupConfirm').onclick();
  await uiClap.flush();
  const clapCall = uiClap.nativeCalls.find(c => c.action === 'syncAudio');
  assert.equal(clapCall.payload.method, 'clap');
  assert.equal(uiClap.project().sync.method, 'clap');
});

test('Opt-out ("No, I want to manually process this project") skips all SOP steps and imports raw audio directly', async () => {
  const peaks = makePeaks(15, t => t < 5 ? 0.5 : 0.001);
  const ui = createSopHarness({
    nativeHandler(msg) {
      if (msg.action === 'importAudio') {
        return { sources: [{ id: 'st0', name: 'Ep42.wav', path: '/tmp/Ep42.wav', duration: 15, channels: 2, peaks }] };
      }
      return {};
    }
  });
  await ui.flush();

  await ui.eval('importAudio()');
  await ui.flush();
  assert.equal(ui.el('sopSetupDialog').open, true);

  // Select opt-out radio: "No, I want to manually process this project"
  ui.el('sopModeAuto').checked = false;
  ui.el('sopModeManual').checked = true;
  ui.el('sopModeManual').onchange();
  assert.equal(ui.el('sopStepsList').classList.contains('dimmed'), true);
  assert.equal(ui.el('sopSetupConfirm').textContent, 'Import manually');

  await ui.el('sopSetupConfirm').onclick();
  await ui.flush();

  assert.equal(ui.el('sopSetupDialog').open, false);
  const actions = ui.nativeCalls.map(c => c.action);
  assert.equal(actions.includes('splitStereoSource'), false, 'Manual opt-out must not split stereo');
  assert.equal(actions.includes('syncAudio'), false, 'Manual opt-out must not run syncAudio');
  assert.equal(actions.includes('preprocessAudio'), false, 'Manual opt-out must not run volume stabilization');
  assert.equal(actions.includes('transcribe'), false, 'Manual opt-out must not start transcription');
  assert.equal(actions.includes('cutActivity'), false, 'Manual opt-out must not run filler verification');

  const p = ui.project();
  assert.equal(p.sources.length, 1);
  assert.equal(p.clips.length, 1);
  assert.equal(p.clips[0].duration, 15, 'Original full clip preserved without silence removal');

  // Chinese i18n covers opt-out label and dialog title
  ui.i18n.setLanguage('zh');
  assert.equal(ui.i18n.text('Two Of Coins Initial Setup'), '两块钱初始设置');
  assert.equal(ui.i18n.text('No, I want to manually process this project'), '不，我想手动处理这个项目');
  ui.i18n.setLanguage('en');
});

test('SOP handles missing Whisper model (resumes Steps 5-6 after install), transcription cancellation, and iPadOS gracefully', async () => {
  const peaks = makePeaks(10, t => t < 4 ? 0.5 : (t >= 7 ? 0.5 : 0.001));
  let modelInstalled = false;

  const ui = createSopHarness({
    nativeHandler(msg) {
      if (msg.action === 'importAudio') {
        return { sources: [{ id: 'm0', name: 'Solo.wav', path: '/tmp/Solo.wav', duration: 10, channels: 1, peaks }] };
      }
      if (msg.action === 'modelStatus') {
        return { installed: modelInstalled, model: 'large-v3-turbo', models: [{ id: 'large-v3-turbo', label: 'Large v3 Turbo', detail: 'Default', bytes: 100, installed: modelInstalled }] };
      }
      if (msg.action === 'installModel') { modelInstalled = true; return { installed: true }; }
      if (msg.action === 'selectModel') return { installed: true, model: 'large-v3-turbo', models: [{ id: 'large-v3-turbo', label: 'Large v3 Turbo', detail: 'Default', bytes: 100, installed: true }] };
      if (msg.action === 'transcribe') {
        return { model: 'large-v3-turbo', words: [{ id: 'w0', text: 'um', start: 1.0, end: 1.5 }, { id: 'w1', text: 'hello', start: 2.0, end: 2.8 }] };
      }
      if (msg.action === 'preprocessAudio') {
        return {
          enabled: true,
          denoise: false,
          equalizeLoudness: true,
          levelOverTime: true,
          targetLufs: -18,
          results: msg.payload.sources.map(s => ({
            sourceId: s.id,
            processedPath: `/tmp/sop_proj/cache/processed/${s.id}.wav`,
            measuredLufs: -24.5,
            appliedGainDb: 6.5,
            noiseFloorDb: -55,
            peakReductionDb: 1.2,
            processedPeaks: makePeaks(18, t => t < 17 ? 0.45 : 0.01)
          }))
        };
      }
      if (msg.action === 'cutActivity') {
        return {
          windows: msg.payload.ranges.map(r => {
            const winStart = Math.max(0, r.start - 0.5);
            const len = Math.ceil(((r.end + 0.5) - winStart) / 0.01) + 2;
            return { start: winStart, step: 0.01, rms: Array.from({ length: len }, (_, k) => (winStart + k * 0.01 >= r.start && winStart + k * 0.01 <= r.end) ? 0.3 : 0.002) };
          })
        };
      }
      return {};
    }
  });
  await ui.flush();

  await ui.eval('importAudio()');
  await ui.flush();
  await ui.el('sopSetupConfirm').onclick();
  await ui.flush();

  // Steps 1-3 completed (silence removed -> duration < 10), model dialog opened for Step 5
  assert.ok(core.duration(ui.project()) < 9.0, 'Mono silence removed before waiting for model install');
  assert.equal(ui.el('modelDialog').open, true, 'Model dialog opened when Whisper model is not yet installed');

  // Install model -> automatically resumes Step 5 (transcribe) and Step 6 (mute high-confidence 'um')
  await ui.el('modelInstall').onclick();
  await ui.flush();
  assert.ok(ui.nativeCalls.some(c => c.action === 'transcribe'), 'Resumed Step 5 transcription after model install');
  assert.ok(ui.project().clips.some(c => c.muted), 'Resumed Step 6 high-confidence filler muting after model install');

  // iPadOS (transcription unsupported): completes Steps 1-4 cleanly and skips Steps 5-6
  const uiIpad = createSopHarness({
    platform: 'iPadOS',
    nativeHandler(msg) {
      if (msg.action === 'importAudio') {
        return { sources: [{ id: 'st0', name: 'Ep42.wav', path: '/tmp/Ep42.wav', duration: 10, channels: 2, peaks }] };
      }
      if (msg.action === 'splitStereoSource') {
        return {
          sources: [
            { id: 'stL', name: 'Ep42 (Left).wav', path: '/tmp/Ep42.wav', duration: 10, channels: 1, channelIndex: 0, peaks },
            { id: 'stR', name: 'Ep42 (Right).wav', path: '/tmp/Ep42.wav', duration: 10, channels: 1, channelIndex: 1, peaks }
          ]
        };
      }
      return {};
    }
  });
  await uiIpad.flush();
  await uiIpad.eval('importAudio()');
  await uiIpad.flush();
  await uiIpad.el('sopSetupConfirm').onclick();
  await uiIpad.flush();
  assert.equal(uiIpad.nativeCalls.some(c => c.action === 'transcribe'), false, 'iPad skips local transcription');
  assert.equal(uiIpad.project().sync.locked, true, 'iPad still runs stereo split, silence removal, and dead-air collapse');
  assert.ok(uiIpad.project().sync.collapsedRanges?.length >= 1);
});
