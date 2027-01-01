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
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = fn(i / pps);
  return out;
}

function makeProbs(durationSec, fn, hop = 0.032) {
  const n = Math.ceil(durationSec / hop);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = fn(i * hop);
  return out;
}

function encodeProbsU8(probs) {
  const bytes = Buffer.alloc(probs.length);
  for (let i = 0; i < probs.length; i++) {
    bytes[i] = Math.max(0, Math.min(255, Math.round(probs[i] * 255)));
  }
  return bytes.toString('base64');
}

function createStudioHarness({ platform = 'macOS', capabilities = null, nativeHandler = null } = {}) {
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
      scrollLeft: 0, scrollTop: 0, children: [], attributes: {}, parentElement: { classList: { toggle() {} } },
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
  el('silenceMode').value = 'speech';
  el('silenceInPlaceThresholdDb').value = '-40';
  el('silenceInPlaceKeepGap').value = '0.35';
  el('silenceInPlaceMode').value = 'speech';
  el('bleedMarginDb').value = '12';
  el('bleedGuardSec').value = '0.15';
  el('subtitleFormat').value = 'txt';
  el('sopModeAuto').checked = true;
  el('sopModeManual').checked = false;

  const editorNode = makeNode('__editor');
  const tracksContainer = makeNode('__tc');
  const workspaceNode = makeNode('__ws');
  const libraryAside = makeNode('__lib');

  const resolvedCaps = capabilities || (platform === 'iPadOS'
    ? { transcription: true, transcriptionMode: 'draft', speechDetection: true, recording: true, cloudSync: true, localAudioVault: true, exportSourceCopies: false }
    : { transcription: true, transcriptionMode: 'full', speechDetection: true, recording: false, cloudSync: true, localAudioVault: false, exportSourceCopies: true });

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
                  windowObj.nativeResult(msg.id, {
                    name: 'Two Of Coins Studio', version: '4.1.1', platform,
                    deviceName: platform === 'iPadOS' ? 'iPad Pro' : 'Mac mini',
                    language: 'en', capabilities: resolvedCaps
                  }, null);
                  return;
                }
                if (msg.action === 'ensureProjectDir') {
                  windowObj.nativeResult(msg.id, { directory: '/tmp/vad_proj' }, null);
                  return;
                }
                if (msg.action === 'autoSaveProject') {
                  windowObj.nativeResult(msg.id, { directory: '/tmp/vad_proj', savedAt: '2026-12-29T22:00:00Z' }, null);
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
    window: windowObj, document: docObj, console, Math, Date, Map, Set, WeakMap,
    Array, Object, Number, String, Boolean, JSON, Promise, RegExp, Error,
    Float32Array, Uint16Array, Uint8Array, ArrayBuffer,
    confirm: () => true,
    CSS: { escape: s => s },
    setTimeout, clearTimeout,
    requestAnimationFrame: fn => fn()
  });
  vm.runInContext(i18nScript, ctx, { filename: 'i18n.js' });
  ctx.StudioI18n = windowObj.StudioI18n;
  vm.runInContext(appScript, ctx, { filename: 'app.js' });

  return {
    el, nativeCalls, window: windowObj,
    flush: async () => { for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 5)); },
    load: data => { ctx._fixture = structuredClone(data); vm.runInContext('loadProject(_fixture)', ctx); },
    project: () => JSON.parse(vm.runInContext('JSON.stringify(project)', ctx)),
    read: expr => JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, ctx)),
    eval: expr => vm.runInContext(expr, ctx)
  };
}

test('core Silero VAD silence detection cuts room noise and desk bumps while preserving quiet speech', () => {
  // 14 s recording with -32 dB room noise floor (0.025 > -40 dB = 0.01) and a -20 dB desk bump at 7.0s,
  // plus quiet speech (-46 dB = 0.005) on [1..3s] and normal speech on [10..12s].
  const peaks = makePeaks(14, t => {
    if (t >= 1 && t <= 3) return 0.005; // quiet speech below -40 dB!
    if (t >= 6.8 && t <= 7.2) return 0.10; // loud non-speech desk bump!
    if (t >= 10 && t <= 12) return 0.35; // normal speech
    return 0.025; // -32 dB room noise (above -40 dB threshold!)
  });
  const probs = makeProbs(14, t => {
    if (t >= 1.0 && t <= 3.0) return 0.82; // quiet speech clearly detected by Silero
    if (t >= 10.0 && t <= 12.0) return 0.90;
    return 0.02; // room noise + desk bump rejected by Silero
  });
  const proj = {
    version: 3, name: 'Noisy Studio', mode: 'single',
    sources: [{ id: 's0', name: 'host.wav', path: '/tmp/host.wav', duration: 14, peaks, speechProbs: probs, speechProbHop: 0.032 }],
    clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration: 14, track: 0 }]
  };

  // Amplitude mode (-40 dB) mistakes the -32 dB room noise for speech and mistakenly cuts the quiet speech [1..3s]!
  const ampRes = core.removeSingleTrackSilences(proj, { thresholdDb: -40, keepGap: 0.35, mode: 'amplitude' });
  assert.equal(ampRes.usedSpeechDetection, false);
  const ampActive = core.sourceActiveRanges(ampRes.project, 's0');
  assert.ok(!ampActive.some(r => r.start <= 1.2 && r.end >= 2.8), 'Amplitude -40 dB mistakenly cuts quiet speech [1..3s]');
  assert.ok(ampActive.some(r => r.start <= 7.0 && r.end >= 7.0), 'Amplitude -40 dB fails to cut the -32 dB noise + desk bump at 7.0s');

  // Speech AI (VAD) mode cuts leading, middle (including desk bump!), and trailing non-speech while keeping [1..3s] quiet speech!
  const vadRes = core.removeSingleTrackSilences(proj, { thresholdDb: -40, keepGap: 0.35, mode: 'speech' });
  assert.equal(vadRes.usedSpeechDetection, true);
  assert.equal(vadRes.count, 3, 'Silero VAD cuts leading, interior (over bump), and trailing silence');
  assert.ok(vadRes.removedSeconds > 7.5 && vadRes.removedSeconds < 9.5, `Expected ~8.4s removed, got ${vadRes.removedSeconds}`);
  assert.doesNotThrow(() => core.validate(vadRes.project));

  // Verify quiet speech [1..3s] is 100% preserved inside retained clips!
  const active = core.sourceActiveRanges(vadRes.project, 's0');
  assert.ok(active.some(r => r.start <= 1.0 && r.end >= 3.0), 'Quiet speech [1..3s] must stay completely intact');
  assert.ok(active.some(r => r.start <= 10.0 && r.end >= 12.0), 'Speech [10..12s] must stay completely intact');
  assert.ok(!active.some(r => r.start <= 7.0 && r.end >= 7.0), 'Non-speech desk bump at 7.0s must be cut');

  // Fallback: when speechProbs is missing, mode='speech' falls back seamlessly to peaks
  const noVadProj = { ...proj, sources: [{ id: 's0', name: 'host.wav', path: '/tmp/host.wav', duration: 14, peaks }] };
  const fallbackRes = core.removeSingleTrackSilences(noVadProj, { thresholdDb: -40, keepGap: 0.35, mode: 'speech' });
  assert.equal(fallbackRes.usedSpeechDetection, false);
});

test('core draft transcript helpers and transferWordLocks preserve locks across TinyASR -> Whisper replacement', () => {
  const draftSource = {
    id: 's0', name: 'Host.wav', path: '/tmp/h.wav', duration: 10,
    transcriptionModel: 'tinyasr-zh', transcriptionEngine: 'tinyasr', transcriptionQuality: 'draft',
    words: [
      { id: 'd0', text: '大家好', start: 1.00, end: 1.50 },
      { id: 'd1', text: '欢迎', start: 1.52, end: 2.00, locked: true },
      { id: 'd2', text: '收听', start: 2.04, end: 2.50 }
    ]
  };
  const whisperSource = {
    id: 's1', name: 'Guest.wav', path: '/tmp/g.wav', duration: 10,
    transcriptionModel: 'large-v3', transcriptionEngine: 'whisper', transcriptionQuality: 'full',
    words: [{ id: 'w0', text: 'Hello', start: 0.5, end: 1.0 }]
  };
  assert.equal(core.isDraftTranscript(draftSource), true);
  assert.equal(core.isDraftTranscript(whisperSource), false);
  const proj = { version: 3, name: 'Ep', sources: [draftSource, whisperSource], clips: [] };
  assert.equal(core.hasDraftTranscripts(proj), true);
  assert.deepEqual(core.draftTranscriptSources(proj).map(s => s.id), ['s0']);

  // Whisper timing shifted slightly (~40 ms) vs TinyASR 40 ms grid + inserted filler word
  const whisperWords = [
    { id: 'n0', text: '大家', start: 0.98, end: 1.32 },
    { id: 'n1', text: '好', start: 1.33, end: 1.51 },
    { id: 'n2', text: '欢迎', start: 1.54, end: 1.98 }, // overlaps locked d1 (1.52..2.00)
    { id: 'n3', text: '呃', start: 2.00, end: 2.05 },   // edge-touching only -> must NOT steal lock
    { id: 'n4', text: '收听', start: 2.06, end: 2.48 }
  ];
  const transferred = core.transferWordLocks(draftSource.words, whisperWords);
  assert.equal(Boolean(transferred[0].locked), false);
  assert.equal(Boolean(transferred[1].locked), false);
  assert.equal(transferred[2].locked, true, 'Overlapping Whisper word must inherit lock from TinyASR draft');
  assert.equal(Boolean(transferred[3].locked), false, 'Adjacent non-overlapping filler must NOT inherit lock');
  assert.equal(Boolean(transferred[4].locked), false);
});

test('iPad SOP runs Silero VAD in Step 3, runs TinyASR draft transcription in Step 5, skips Step 6 auto-filler muting, and caches speechProbsU8', async () => {
  // Noisy studio stereo recording (-32 dB noise floor on both channels during quiet gap [5..10s])
  const peaksL = makePeaks(16, t => t < 5 ? 0.5 : (t >= 10 ? 0.04 : 0.025));
  const peaksR = makePeaks(16, t => t >= 10 ? 0.5 : (t < 5 ? 0.04 : 0.025));
  const peaksStereo = makePeaks(16, t => Math.max(peaksL[Math.min(peaksL.length - 1, Math.floor(t * 100))], peaksR[Math.min(peaksR.length - 1, Math.floor(t * 100))]));
  const probsL = makeProbs(16, t => t < 5 ? 0.90 : 0.02);
  const probsR = makeProbs(16, t => t >= 10 ? 0.90 : 0.02);

  const ui = createStudioHarness({
    platform: 'iPadOS',
    nativeHandler(msg) {
      if (msg.action === 'importAudio') {
        return { sources: [{ id: 'st0', name: 'Ep50.wav', path: '/ipad/Ep50.wav', duration: 16, channels: 2, peaks: Array.from(peaksStereo) }] };
      }
      if (msg.action === 'splitStereoSource') {
        return {
          sources: [
            { id: 'stL', name: 'Ep50 (Left).wav', path: '/ipad/Ep50.wav', duration: 16, channels: 1, channelIndex: 0, peaks: Array.from(peaksL) },
            { id: 'stR', name: 'Ep50 (Right).wav', path: '/ipad/Ep50.wav', duration: 16, channels: 1, channelIndex: 1, peaks: Array.from(peaksR) }
          ]
        };
      }
      if (msg.action === 'detectSpeech') {
        return {
          engine: 'silero-vad', hopSeconds: 0.032,
          results: msg.payload.sources.map(s => ({
            sourceId: s.id,
            speechProbsU8: encodeProbsU8(s.id === 'stL' ? probsL : probsR),
            speechProbHop: 0.032
          }))
        };
      }
      if (msg.action === 'modelStatus') {
        return {
          supported: true, engine: 'tinyasr', quality: 'draft', installed: true, downloading: false,
          model: 'tinyasr-bilingual',
          models: [{ id: 'tinyasr-bilingual', label: 'Auto (ZH + EN)', detail: 'Offline iPad draft', bytes: 74_527_388, installed: true }]
        };
      }
      if (msg.action === 'transcribe') {
        return {
          model: 'tinyasr-zh', engine: 'tinyasr', quality: 'draft', language: 'zh-Hans',
          words: msg.payload.source.id === 'stL'
            ? [{ id: 'l0', text: '大家好', start: 0.5, end: 1.5 }, { id: 'l1', text: '嗯', start: 2.0, end: 2.5 }]
            : [{ id: 'r0', text: '你好', start: 10.5, end: 11.5 }]
        };
      }
      return {};
    }
  });
  await ui.flush();

  // iPad transcribe row must be visible and threshold hidden when Speech AI is selected
  assert.equal(ui.el('transcribeRow').hidden, false, 'iPad must show transcription controls when TinyASR capability is enabled');
  assert.equal(ui.el('silenceInPlaceThresholdField').hidden, true, 'dB threshold hidden in Speech AI mode');

  await ui.eval('importAudio()');
  await ui.flush();
  assert.equal(ui.el('sopSetupDialog').open, true);
  assert.match(ui.el('sopStepsList').innerHTML, /Generate offline draft transcript on iPad/);
  assert.match(ui.el('sopStepsList').innerHTML, /Skipped for draft transcripts/);

  await ui.el('sopSetupConfirm').onclick();
  await ui.flush();

  const actions = ui.nativeCalls.map(c => c.action);
  assert.ok(actions.includes('detectSpeech'), 'SOP Step 3 must call native detectSpeech');
  const transCalls = ui.nativeCalls.filter(c => c.action === 'transcribe');
  assert.equal(transCalls.length, 2, 'SOP Step 5 must run TinyASR draft transcription on both tracks');
  assert.equal(actions.includes('cutActivity'), false, 'SOP Step 6 auto-filler muting must be skipped for iPad draft transcripts');

  const p = ui.project();
  assert.ok(p.sync.collapsedRanges?.length >= 1, 'Silero VAD cut noisy [5..10s] gap so Step 4 collapsed dead air!');
  assert.ok(core.duration(p) < 13.0, `Expected dead air collapsed via VAD (got duration=${core.duration(p)})`);
  assert.equal(p.sources.every(s => s.transcriptionEngine === 'tinyasr' && s.transcriptionQuality === 'draft'), true);
  assert.equal(p.clips.some(c => c.muted), false, 'No auto-filler mutes applied on draft transcript');

  // Draft banner is visible on iPad, but Replace with Whisper button is hidden on iPad
  assert.equal(ui.el('draftTranscriptBanner').hidden, false);
  assert.equal(ui.el('replaceDraftTranscriptBtn').hidden, true);
  assert.match(ui.el('sources').innerHTML, /Draft transcript \(iPad\)/);

  // Auto-save persisted speechProbsU8 to ProjectStore
  const saveWithVad = ui.nativeCalls.find(c => c.action === 'autoSaveProject' && c.payload?.project?.sources?.some(s => typeof s.speechProbsU8 === 'string' && s.speechProbsU8.length > 0));
  assert.ok(saveWithVad, 'autoSaveProject must serialize speechProbsU8 for .vad.u8 caching');
});

test('Mac detects synced iPad draft transcripts and one-click Replace with Whisper upgrades them while preserving edits & word locks', async () => {
  const peaksL = makePeaks(12, t => t < 6 ? 0.4 : 0.01);
  const probsL = makeProbs(12, t => t < 6 ? 0.9 : 0.02);

  const syncedFromIPad = {
    directory: '/icloud/projects/ep_50',
    path: '/icloud/projects/ep_50/project.podcaststudio',
    isCloud: true,
    project: {
      version: 3,
      name: 'Ep 50',
      mode: 'single',
      sources: [{
        id: 's0',
        name: 'Host.wav',
        path: '/Users/rc/Podcasts/Host.wav',
        duration: 12,
        channels: 1,
        peaks: Array.from(peaksL),
        speechProbsU8: encodeProbsU8(probsL),
        speechProbHop: 0.032,
        transcriptionModel: 'tinyasr-zh',
        transcriptionEngine: 'tinyasr',
        transcriptionQuality: 'draft',
        transcriptionLanguage: 'zh-Hans',
        words: [
          { id: 'd0', text: '欢迎', start: 0.50, end: 1.10, locked: true },
          { id: 'd1', text: '收听', start: 1.20, end: 1.80 }
        ]
      }],
      clips: [
        { id: 'c0', sourceId: 's0', sourceStart: 0.0, start: 0.0, duration: 2.5, track: 0 },
        { id: 'c1', sourceId: 's0', sourceStart: 2.5, start: 2.5, duration: 1.5, track: 0, muted: true },
        { id: 'c2', sourceId: 's0', sourceStart: 4.0, start: 4.0, duration: 2.0, track: 0, starred: true }
      ]
    }
  };

  const ui = createStudioHarness({
    platform: 'macOS',
    nativeHandler(msg) {
      if (msg.action === 'modelStatus') {
        return {
          supported: true, engine: 'whisper', quality: 'full', installed: true, downloading: false,
          model: 'large-v3',
          models: [{ id: 'large-v3', label: 'Large v3', detail: 'Full accuracy', bytes: 3_095_033_483, installed: true }]
        };
      }
      if (msg.action === 'transcribe') {
        return {
          model: 'large-v3', engine: 'whisper', quality: 'full', language: 'zh',
          words: [
            { id: 'w0', text: '欢迎', start: 0.48, end: 1.12 },
            { id: 'w1', text: '呃', start: 1.14, end: 1.20 },
            { id: 'w2', text: '收听', start: 1.22, end: 1.84 }
          ]
        };
      }
      return {};
    }
  });
  await ui.flush();

  ui.load(syncedFromIPad);

  // Verify bridge unpacked speechProbsU8 -> Float32Array and Mac shows Replace with Whisper banner
  assert.ok(ui.read('project.sources[0].speechProbs.length') > 0, 'Bridge unpack must decode speechProbsU8 into speechProbs');
  assert.equal(ui.el('draftTranscriptBanner').hidden, false, 'Mac must surface draft transcript upgrade banner');
  assert.equal(ui.el('replaceDraftTranscriptBtn').hidden, false, 'Mac must show Replace with Whisper CTA');
  assert.match(ui.el('draftTranscriptText').textContent, /Replace with Whisper/);

  // Click Replace with Whisper
  await ui.el('replaceDraftTranscriptBtn').onclick();
  await ui.flush();

  const transCall = ui.nativeCalls.find(c => c.action === 'transcribe');
  assert.ok(transCall, 'Replace with Whisper must invoke native Whisper transcribe');
  assert.equal(transCall.payload.model, 'large-v3');
  assert.ok(Array.isArray(transCall.payload.activeRanges) && transCall.payload.activeRanges.length > 0, 'Whisper replacement respects existing activeRanges');

  const after = ui.project();
  // 1. Transcript upgraded cleanly to Whisper full
  assert.equal(after.sources[0].transcriptionEngine, 'whisper');
  assert.equal(after.sources[0].transcriptionQuality, 'full');
  assert.equal(after.sources[0].transcriptionModel, 'large-v3');
  assert.equal(after.sources[0].words.length, 3);
  assert.equal(after.sources[0].words[1].text, '呃', 'Whisper recovered vocal filler stripped by TinyASR');

  // 2. Word lock transferred cleanly from iPad draft to Whisper word
  assert.equal(after.sources[0].words[0].locked, true, 'Locked word from iPad draft must stay locked after Whisper replacement');
  assert.equal(Boolean(after.sources[0].words[1].locked), false);

  // 3. 100% of iPad timeline edits (splits, mute, star) preserved untouched!
  assert.equal(after.clips.length, 3);
  assert.equal(after.clips[1].muted, true, 'iPad muted clip must be preserved');
  assert.equal(after.clips[2].starred, true, 'iPad starred clip must be preserved');

  // 4. Draft banner disappears and source badge switches to Transcript ready
  assert.equal(ui.el('draftTranscriptBanner').hidden, true);
  assert.match(ui.el('sources').innerHTML, /Transcript ready/);
  assert.doesNotMatch(ui.el('sources').innerHTML, /Draft transcript/);

  // 5. Auto-save sends upgraded words + provenance (replace_draft_transcript bypasses omitCachedWords!)
  const saveCall = ui.nativeCalls.filter(c => c.action === 'autoSaveProject').at(-1);
  assert.ok(saveCall, 'Replaced transcript must auto-save to sync back to iCloud');
  assert.equal(saveCall.payload.historyEntry?.action, 'replace_draft_transcript');
  assert.equal(saveCall.payload.project.sources[0].transcriptionQuality, 'full');
  assert.equal(saveCall.payload.project.sources[0].words?.length, 3, 'Upgraded Whisper words must be included in save payload');
});

test('iPad direct recording streams live meter, saves to timeline, and immediately runs TinyASR transcription on stop (plus handles model install & cancel)', async () => {
  // Verify iPad Info.plist declares microphone permission so iPadOS never crashes on mic access
  const ipadPlist = fs.readFileSync(path.join(root, 'packaging/iPad/Info.plist'), 'utf8');
  assert.match(ipadPlist, /<key>NSMicrophoneUsageDescription<\/key>/);

  // Mac must keep recording UI hidden
  const macUi = createStudioHarness({ platform: 'macOS' });
  await macUi.flush();
  assert.equal(macUi.el('recordAudioBtn').hidden, true);
  assert.equal(macUi.el('emptyRecord').hidden, true);
  assert.equal(macUi.el('ipadRecordBtn').hidden, true);

  // Case A: iPad with TinyASR model already installed -> Stop immediately runs transcription
  let takeNum = 0;
  const ui = createStudioHarness({
    platform: 'iPadOS',
    nativeHandler(msg) {
      if (msg.action === 'startRecording') {
        return { state: 'recording', elapsed: 0, level: 0.1, peak: 0.15, inputName: 'iPad Microphone', fileName: `Recording_${takeNum + 1}.wav` };
      }
      if (msg.action === 'pauseRecording') {
        return { state: 'paused', elapsed: 4.5, level: 0, peak: 0, inputName: 'iPad Microphone' };
      }
      if (msg.action === 'resumeRecording') {
        return { state: 'recording', elapsed: 4.5, level: 0.2, peak: 0.3, inputName: 'iPad Microphone' };
      }
      if (msg.action === 'stopRecording') {
        takeNum++;
        const id = `rec_${takeNum}`;
        const dur = takeNum === 1 ? 6.0 : 4.0;
        return {
          projectKey: 'proj-rec-1',
          duration: dur,
          fileName: `Recording_${takeNum}.wav`,
          source: {
            id, name: `Recording_${takeNum}.wav`, path: `/ipad/LocalMedia/proj-rec-1/Recording_${takeNum}.wav`,
            duration: dur, channels: 1, peaks: Array.from(makePeaks(dur, () => 0.35)), localCopyCached: true
          }
        };
      }
      if (msg.action === 'cancelRecording') {
        return { cancelled: true };
      }
      if (msg.action === 'modelStatus') {
        return {
          supported: true, engine: 'tinyasr', quality: 'draft', installed: true, downloading: false,
          model: 'tinyasr-bilingual',
          models: [{ id: 'tinyasr-bilingual', label: 'Auto (ZH + EN)', detail: 'Offline iPad draft', bytes: 74_527_388, installed: true }]
        };
      }
      if (msg.action === 'transcribe') {
        return {
          model: 'tinyasr-zh', engine: 'tinyasr', quality: 'draft', language: 'zh-Hans',
          words: msg.payload.source.id === 'rec_1'
            ? [{ id: 'w0', text: '测试录音', start: 0.4, end: 1.5 }, { id: 'w1', text: '立刻转录', start: 1.6, end: 2.8 }]
            : [{ id: 'w2', text: '第二段', start: 0.5, end: 1.4 }]
        };
      }
      return {};
    }
  });
  await ui.flush();

  assert.equal(ui.el('ipadRecordBtn').hidden, false, 'iPad toolbar Record button must be visible');
  assert.equal(ui.el('emptyRecord').hidden, false, 'iPad empty onboarding Record button must be visible');
  assert.equal(ui.el('recordAudioBtn').hidden, false, 'iPad library Record button must be visible');

  // Hide transcript panel first to verify stopping recording automatically reveals it
  ui.eval('setTranscriptHidden(true)');
  assert.equal(ui.read('transcriptHidden'), true);

  // Start recording from empty onboarding button
  await ui.el('emptyRecord').onclick();
  await ui.flush();
  assert.equal(ui.el('recordingBar').hidden, false, 'Live recording bar must appear');
  assert.equal(ui.el('ipadRecordBtn').classList.contains('recording'), true);
  assert.equal(ui.el('play').disabled, true, 'Playback disabled while recording');

  // Live 15 Hz meter event updates timer, meter fill, and input name
  ui.window.nativeEvent('recordingStatus', { state: 'recording', elapsed: 4.5, level: 0.62, peak: 0.78, inputName: 'USB-C Mic' });
  assert.equal(ui.el('recordingTimer').textContent, '00:04.5');
  assert.equal(ui.el('recordingMeterFill').style.width, '62%');
  assert.equal(ui.el('recordingInputName').textContent, 'USB-C Mic');

  // Pause & Resume recording
  await ui.el('recordingPauseBtn').onclick();
  await ui.flush();
  assert.equal(ui.el('recordingStateLabel').textContent, 'Paused');
  assert.equal(ui.el('recordingPauseBtn').textContent, 'Resume');
  await ui.el('recordingPauseBtn').onclick();
  await ui.flush();
  assert.equal(ui.el('recordingStateLabel').textContent, 'Recording');

  // Stop & Transcribe -> saves WAV clip onto timeline AND immediately runs TinyASR transcription
  await ui.el('recordingStopBtn').onclick();
  await ui.flush();

  assert.equal(ui.el('recordingBar').hidden, true);
  assert.equal(ui.read('transcriptHidden'), false, 'Transcript panel should reveal automatically when recording finishes');
  const p1 = ui.project();
  assert.equal(p1.sources.length, 1);
  assert.equal(p1.clips.length, 1);
  assert.equal(p1.clips[0].sourceId, 'rec_1');
  assert.equal(p1.sources[0].transcriptionEngine, 'tinyasr');
  assert.equal(p1.sources[0].transcriptionQuality, 'draft');
  assert.equal(p1.sources[0].words.length, 2);
  assert.equal(p1.sources[0].words[0].text, '测试录音');
  assert.equal(ui.el('sopSetupDialog').open, false, 'Direct recording must skip multi-file SOP dialog and transcribe immediately');

  // Record a second take via the iPad toolbar Record button -> appends after clip 1 and auto-transcribes
  await ui.el('ipadRecordBtn').onclick();
  await ui.flush();
  assert.equal(ui.el('recordingBar').hidden, false);
  // Tapping the toolbar button again while active stops & transcribes
  await ui.el('ipadRecordBtn').onclick();
  await ui.flush();
  const p2 = ui.project();
  assert.equal(p2.sources.length, 2);
  assert.equal(p2.clips.length, 2);
  assert.equal(p2.clips[1].start, 6.0, 'Second take must append directly after first take');
  assert.equal(p2.sources[1].words?.[0]?.text, '第二段', 'Second take must also auto-transcribe immediately on stop');

  // Cancel recording leaves project untouched and does NOT invoke transcribe
  const transCountBeforeCancel = ui.nativeCalls.filter(c => c.action === 'transcribe').length;
  await ui.el('ipadRecordBtn').onclick();
  await ui.flush();
  await ui.el('recordingCancelBtn').onclick();
  await ui.flush();
  assert.equal(ui.el('recordingBar').hidden, true);
  assert.equal(ui.project().sources.length, 2, 'Cancelled recording must not add a source');
  assert.equal(ui.nativeCalls.filter(c => c.action === 'transcribe').length, transCountBeforeCancel);
  assert.equal(ui.el('toast').textContent, 'Recording discarded.');

  // Case B: iPad with TinyASR model not yet downloaded -> stopping opens model dialog and resumes auto-transcription after download
  let installed = false;
  const uiFresh = createStudioHarness({
    platform: 'iPadOS',
    nativeHandler(msg) {
      if (msg.action === 'startRecording') return { state: 'recording', elapsed: 0, level: 0.1, peak: 0.1, inputName: 'iPad Microphone' };
      if (msg.action === 'stopRecording') {
        return {
          projectKey: 'proj-fresh', duration: 3.0, fileName: 'Recording_1.wav',
          source: { id: 'fresh_1', name: 'Recording_1.wav', path: '/ipad/LocalMedia/proj-fresh/Recording_1.wav', duration: 3.0, channels: 1, peaks: Array.from(makePeaks(3, () => 0.3)) }
        };
      }
      if (msg.action === 'modelStatus') {
        return {
          supported: true, engine: 'tinyasr', quality: 'draft', installed, downloading: false,
          model: 'tinyasr-bilingual',
          models: [{ id: 'tinyasr-bilingual', label: 'Auto (ZH + EN)', detail: 'Offline iPad draft', bytes: 74_527_388, installed }]
        };
      }
      if (msg.action === 'installModel') { installed = true; return { installed: true }; }
      if (msg.action === 'selectModel') {
        return {
          supported: true, engine: 'tinyasr', quality: 'draft', installed: true, downloading: false,
          model: 'tinyasr-bilingual',
          models: [{ id: 'tinyasr-bilingual', label: 'Auto (ZH + EN)', detail: 'Offline iPad draft', bytes: 74_527_388, installed: true }]
        };
      }
      if (msg.action === 'transcribe') {
        return { model: 'tinyasr-en', engine: 'tinyasr', quality: 'draft', language: 'en', words: [{ id: 'e0', text: 'Hello', start: 0.3, end: 0.9 }] };
      }
      return {};
    }
  });
  await uiFresh.flush();
  await uiFresh.el('ipadRecordBtn').onclick();
  await uiFresh.flush();
  await uiFresh.el('recordingStopBtn').onclick();
  await uiFresh.flush();
  assert.equal(uiFresh.project().clips.length, 1, 'Recording saved to timeline before model download');
  assert.equal(uiFresh.el('modelDialog').open, true, 'Model dialog opens when draft model is not yet installed');

  await uiFresh.el('modelInstall').onclick();
  await uiFresh.flush();
  assert.equal(uiFresh.project().sources[0].words?.[0]?.text, 'Hello', 'Installing model automatically transcribes the just-recorded take');
});

test('iPad default stereo recording shows L/R meters, splits into 2 synced tracks, transcribes both, and supports Mono toggle', async () => {
  const startPayloads = [];
  let savedStereoPref = true;
  const ui = createStudioHarness({
    platform: 'iPadOS',
    nativeHandler(msg) {
      if (msg.action === 'setRecordingStereo') {
        savedStereoPref = Boolean(msg.payload.stereo);
        return { recordStereo: savedStereoPref };
      }
      if (msg.action === 'startRecording') {
        startPayloads.push(msg.payload);
        const isStereo = msg.payload.stereo !== false;
        return {
          state: 'recording', elapsed: 0,
          level: 0.4, peak: 0.5, levelL: 0.4, levelR: 0.25,
          channels: isStereo ? 2 : 1, stereo: isStereo, stereoFallback: false,
          inputName: 'iPad Microphone', fileName: 'Recording_Stereo.wav'
        };
      }
      if (msg.action === 'stopRecording') {
        const dur = 5.0;
        const left = {
          id: 'rec_L', name: 'Recording_Stereo (Left)', path: '/ipad/LocalMedia/proj-st/Recording_Stereo.wav',
          duration: dur, channels: 1, channelIndex: 0, sourceChannels: 2,
          peaks: Array.from(makePeaks(dur, () => 0.45)), localCopyCached: true
        };
        const right = {
          id: 'rec_R', name: 'Recording_Stereo (Right)', path: '/ipad/LocalMedia/proj-st/Recording_Stereo.wav',
          duration: dur, channels: 1, channelIndex: 1, sourceChannels: 2,
          peaks: Array.from(makePeaks(dur, () => 0.25)), localCopyCached: true
        };
        return {
          projectKey: 'proj-st', duration: dur, fileName: 'Recording_Stereo.wav',
          channels: 2, stereo: true, stereoFallback: false,
          source: left, sources: [left, right]
        };
      }
      if (msg.action === 'modelStatus') {
        return {
          supported: true, engine: 'tinyasr', quality: 'draft', installed: true, downloading: false,
          model: 'tinyasr-bilingual',
          models: [{ id: 'tinyasr-bilingual', label: 'Auto (ZH + EN)', detail: 'Offline iPad draft', bytes: 74_527_388, installed: true }]
        };
      }
      if (msg.action === 'transcribe') {
        return {
          model: 'tinyasr-en', engine: 'tinyasr', quality: 'draft', language: 'en',
          words: msg.payload.source.id === 'rec_L'
            ? [{ id: 'wl0', text: 'LeftHost', start: 0.2, end: 0.9 }]
            : [{ id: 'wr0', text: 'RightGuest', start: 1.2, end: 1.9 }]
        };
      }
      return {};
    }
  });
  await ui.flush();

  // Default recording requests stereo: true and shows dual L/R meters + Stereo L/R badge
  await ui.el('emptyRecord').onclick();
  await ui.flush();
  assert.equal(startPayloads[0].stereo, true, 'Default iPad recording must request stereo: true');
  assert.equal(ui.el('recordingBar').hidden, false);
  assert.equal(ui.el('recordingModeBadge').textContent, 'Stereo L/R');
  assert.equal(ui.el('recordingStereoMeters').hidden, false);
  assert.equal(ui.el('recordingMeterSingle').hidden, true);
  assert.equal(ui.el('recordingMeterFillL').style.width, '40%');
  assert.equal(ui.el('recordingMeterFillR').style.width, '25%');

  // Stop & transcribe -> creates sync-locked 2-track multispeaker project and transcribes both L & R
  await ui.el('recordingStopBtn').onclick();
  await ui.flush();

  const proj = ui.project();
  assert.equal(proj.mode, 'multispeaker', 'Stereo recording on empty project must create multispeaker mode');
  assert.equal(proj.sync?.locked, true, 'Stereo 2-track recording must be sync-locked');
  assert.equal(proj.sync?.method, 'aligned', 'Stereo 2-track recording must use aligned method');
  assert.equal(proj.sources.length, 2);
  assert.equal(proj.sources[0].channelIndex, 0);
  assert.equal(proj.sources[1].channelIndex, 1);
  assert.equal(proj.clips.length, 2);
  assert.equal(proj.clips[0].track, 0);
  assert.equal(proj.clips[1].track, 1);
  assert.equal(proj.sources[0].words?.[0]?.text, 'LeftHost', 'Left track should be auto-transcribed');
  assert.equal(proj.sources[1].words?.[0]?.text, 'RightGuest', 'Right track should be auto-transcribed');

  // Toggling stereo mode to Mono persists via setRecordingStereo and passes stereo: false on next start
  await ui.eval('toggleRecordingStereoMode()');
  await ui.flush();
  assert.equal(savedStereoPref, false);
  assert.equal(ui.read('recordStereo'), false);
  await ui.el('ipadRecordBtn').onclick();
  await ui.flush();
  assert.equal(startPayloads[1].stereo, false);
  assert.equal(ui.el('recordingModeBadge').textContent, 'Mono');
  assert.equal(ui.el('recordingStereoMeters').hidden, true);
  assert.equal(ui.el('recordingMeterSingle').hidden, false);
});
