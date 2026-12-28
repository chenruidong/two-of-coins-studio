const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const core = require('../Resources/web/core.js');
const review = require('../Resources/web/review.js');
const timing = require('../Resources/web/cut-timing.js');
const i18n = require('../Resources/web/i18n.js');

const root = path.join(__dirname, '..');
const web = path.join(root, 'Resources/web');
const i18nScript = fs.readFileSync(path.join(web, 'i18n.js'), 'utf8');
const appScript = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
const elementIds = [...indexHtml.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);

function createEditor(initialProject = null, options = {}) {
  const callbacks = new Map();
  const canvas = () => ({ style: {}, getContext: () => ({ scale() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, clearRect() {}, fillRect() {} }) });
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
      querySelectorAll: () => [],
      getContext: () => canvas().getContext(),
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
  const syncRadios = ['clap', 'zoom', 'aligned'].map(v => Object.assign(makeNode('input'), { name: 'syncMethod', value: v, checked: v === 'clap' }));
  const nativeCalls = [];

  const windowObj = {
    addEventListener() {},
    getSelection: () => ({ isCollapsed: true, toString: () => '' }),
    webkit: {
      messageHandlers: {
        studio: {
          postMessage(message) {
            nativeCalls.push(JSON.parse(JSON.stringify(message)));
            let result = {};
            if (message.action === 'appInfo') result = { language: options.language || 'en', version: '3.9.0' };
            else if (message.action === 'setLanguage') result = { language: message.payload.language };
            else if (message.action === 'modelStatus') result = { model: 'large-v3', installed: true, models: [{ id: 'large-v3', label: 'Large v3', installed: true }] };
            else if (message.action === 'cutActivity') {
              result = options.cutActivityHandler
                ? options.cutActivityHandler(message.payload)
                : { windows: message.payload.ranges.map(r => ({ start: r.start, step: 0.01, rms: Array(Math.ceil((r.end - r.start) / 0.01)).fill(0.1) })) };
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
      if (selector === '.lane') return el('timeline').children.filter(c => c.classList?.contains('lane'));
      if (selector === 'input[name="syncMethod"]') return syncRadios;
      if (selector === '[data-ui-text]') return [...elements.values()].filter(node => Object.hasOwn(node.dataset, 'uiText'));
      return [];
    }
  };

  const context = vm.createContext({
    window: windowObj,
    document: documentObj,
    localStorage: { getItem: () => null, setItem() {} },
    navigator: { language: 'en' },
    console, setTimeout, clearTimeout, queueMicrotask, structuredClone,
    Math, Date, JSON, Map, Set, Array, Object, Number, String, Boolean, Error, RegExp, Promise, Float32Array, Uint16Array, Uint8Array,
    atob: s => Buffer.from(s, 'base64').toString('binary'),
    StudioCore: core,
    StudioReview: review,
    StudioCutTiming: timing,
    requestAnimationFrame: fn => fn(0),
    cancelAnimationFrame: () => {},
    devicePixelRatio: 1
  });
  windowObj.StudioCore = core;
  windowObj.StudioReview = review;
  windowObj.StudioCutTiming = timing;

  vm.runInContext(i18nScript, context);
  context.StudioI18n = windowObj.StudioI18n;
  vm.runInContext(appScript, context);
  if (initialProject) {
    vm.runInContext(`loadProject(${JSON.stringify({ project: initialProject })});`, context);
  }
  return {
    el,
    syncRadios,
    nativeCalls,
    project: () => vm.runInContext('project', context),
    read: expr => vm.runInContext(expr, context),
    run: code => vm.runInContext(code, context),
    async click(id) { await el(id).onclick?.(); await new Promise(r => setTimeout(r, 10)); },
    selectSyncMethod(val) {
      const radio = syncRadios.find(r => r.value === val);
      assert.ok(radio, `Missing syncMethod radio ${val}`);
      radio.checked = true;
      radio.onchange?.({ target: radio });
    }
  };
}

test('v3.9.0 core: areSourcesSameDuration, aligned sync method, and source channelIndex validation', () => {
  assert.equal(core.areSourcesSameDuration([{ duration: 60.0 }, { duration: 60.0 }]), true);
  assert.equal(core.areSourcesSameDuration([{ duration: 60.0 }, { duration: 60.15 }]), true);
  assert.equal(core.areSourcesSameDuration([{ duration: 60.0 }, { duration: 62.0 }]), false);
  assert.equal(core.areSourcesSameDuration([{ duration: 60.0 }]), false);

  const sources = [
    { id: 'sL', name: 'Episode (Left)', path: '/tmp/ep.wav', duration: 40, channels: 1, sourceChannels: 2, channelIndex: 0, peaks: [0.3, 0.1] },
    { id: 'sR', name: 'Episode (Right)', path: '/tmp/ep.wav', duration: 40, channels: 1, sourceChannels: 2, channelIndex: 1, peaks: [0.1, 0.4] }
  ];
  const p = core.createMultiSpeakerProject({
    name: 'Split Stereo Show',
    sources,
    alignments: [
      { sourceId: 'sL', name: 'Host L', syncOffset: 0 },
      { sourceId: 'sR', name: 'Host R', syncOffset: 0 }
    ],
    method: 'aligned'
  });
  assert.equal(p.mode, 'multispeaker');
  assert.equal(p.sync.locked, true);
  assert.equal(p.sync.method, 'aligned');
  assert.equal(p.tracks[0].syncOffset, 0);
  assert.equal(p.tracks[1].syncOffset, 0);
  assert.doesNotThrow(() => core.validate(p));

  // Invalid channelIndex must be rejected
  assert.throws(() => core.validate({
    ...p,
    sources: [{ ...sources[0], channelIndex: -1 }, sources[1]]
  }), /Invalid source media/);
  assert.throws(() => core.validate({
    ...p,
    sources: [{ ...sources[0], channelIndex: 1.5 }, sources[1]]
  }), /Invalid source media/);
});

test('v3.9.0 UI: Split stereo (L/R) imports both channels, skips syncAudio, locks aligned tracks, and preserves method on reopen', async () => {
  const ui = createEditor(null, {
    nativeHandler(msg) {
      if (msg.action === 'importSplitStereo') {
        return {
          sources: [
            { id: 'stL', name: 'Interview (Left)', path: '/tmp/Interview.wav', duration: 120, channels: 1, sourceChannels: 2, channelIndex: 0, peaks: [0.4, 0.1] },
            { id: 'stR', name: 'Interview (Right)', path: '/tmp/Interview.wav', duration: 120, channels: 1, sourceChannels: 2, channelIndex: 1, peaks: [0.1, 0.5] }
          ]
        };
      }
      return {};
    }
  });

  await ui.click('multiSpeakerSetup');
  assert.equal(ui.el('multiSpeakerDialog').open, true);
  await ui.click('msSplitStereo');

  assert.equal(ui.read('msDraft.method'), 'aligned');
  assert.equal(ui.el('msAnalyze').hidden, true);
  assert.equal(ui.el('msTrimPreRollRow').hidden, true);
  assert.equal(ui.el('msClapOptions').hidden, true);
  assert.match(ui.el('msResults').innerHTML, /Natively aligned/);
  assert.match(ui.el('msSpeakerRows').innerHTML, /Left ch/);
  assert.match(ui.el('msSpeakerRows').innerHTML, /Right ch/);

  // Apply directly without running syncAudio
  await ui.click('msApply');
  assert.equal(ui.nativeCalls.filter(c => c.action === 'syncAudio').length, 0, 'Already-aligned stereo split must skip syncAudio');

  const p = ui.project();
  assert.equal(p.mode, 'multispeaker');
  assert.equal(p.sync.locked, true);
  assert.equal(p.sync.method, 'aligned');
  assert.equal(p.sources.length, 2);
  assert.equal(p.sources[0].channelIndex, 0);
  assert.equal(p.sources[1].channelIndex, 1);
  assert.equal(p.tracks[0].syncOffset, 0);
  assert.equal(p.tracks[1].syncOffset, 0);
  assert.match(ui.el('sources').innerHTML, /Left ch/);
  assert.match(ui.el('sources').innerHTML, /Right ch/);

  // Reopening Multi-speaker dialog preserves 'aligned' method
  await ui.click('multiSpeakerSetup');
  assert.equal(ui.read('msDraft.method'), 'aligned');
  assert.equal(ui.el('msAnalyze').hidden, true);
});

test('v3.9.0 UI: two separate files of same duration auto-select Already aligned and skip syncAudio', async () => {
  const ui = createEditor(null, {
    nativeHandler(msg) {
      if (msg.action === 'importAudio') {
        return {
          sources: [
            { id: 'a1', name: 'HostA.wav', path: '/tmp/HostA.wav', duration: 180.0, channels: 1, peaks: [0.3, 0.4] },
            { id: 'b1', name: 'HostB.wav', path: '/tmp/HostB.wav', duration: 180.05, channels: 1, peaks: [0.2, 0.5] }
          ]
        };
      }
      return {};
    }
  });

  await ui.click('multiSpeakerSetup');
  await ui.click('msAddSpeakers');
  assert.equal(ui.read('msDraft.method'), 'aligned');
  assert.equal(ui.el('msAnalyze').hidden, true);
  assert.match(ui.el('msSyncStatus').textContent, /Same duration detected/);

  await ui.click('msApply');
  assert.equal(ui.nativeCalls.filter(c => c.action === 'syncAudio').length, 0);
  const p = ui.project();
  assert.equal(p.mode, 'multispeaker');
  assert.equal(p.sync.method, 'aligned');
  assert.equal(p.tracks[0].syncOffset, 0);
  assert.equal(p.tracks[1].syncOffset, 0);
});

test('v3.9.0 UI: inline Split L/R button converts an imported stereo speaker row into two aligned speaker tracks', async () => {
  const ui = createEditor(null, {
    nativeHandler(msg) {
      if (msg.action === 'importAudio') {
        return {
          sources: [
            { id: 'rawSt', name: 'DualMic.wav', path: '/tmp/DualMic.wav', duration: 90, channels: 2, peaks: [0.4, 0.5] }
          ]
        };
      }
      if (msg.action === 'splitStereoSource') {
        assert.equal(msg.payload.path, '/tmp/DualMic.wav');
        return {
          sources: [
            { id: 'rawL', name: 'DualMic (Left)', path: '/tmp/DualMic.wav', duration: 90, channels: 1, sourceChannels: 2, channelIndex: 0, peaks: [0.4, 0.0] },
            { id: 'rawR', name: 'DualMic (Right)', path: '/tmp/DualMic.wav', duration: 90, channels: 1, sourceChannels: 2, channelIndex: 1, peaks: [0.0, 0.5] }
          ]
        };
      }
      return {};
    }
  });

  await ui.click('multiSpeakerSetup');
  await ui.click('msAddSpeakers');
  assert.match(ui.el('msSpeakerRows').innerHTML, /data-ms-split="0"/);

  // Trigger inline Split L/R click
  await ui.el('msSpeakerRows').onclick({
    target: {
      closest: sel => sel === '[data-ms-split]' ? { dataset: { msSplit: '0' } } : null
    }
  });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(ui.read('msDraft.speakers.length'), 2);
  assert.equal(ui.read('msDraft.method'), 'aligned');
  assert.equal(ui.read('msDraft.speakers[0].source.channelIndex'), 0);
  assert.equal(ui.read('msDraft.speakers[1].source.channelIndex'), 1);
});

test('v3.9.0 native bridge forwarding: play, exportAudio, transcribe, preprocessAudio, and cutActivity carry channelIndex', async () => {
  const cutCalls = [];
  const p = core.createMultiSpeakerProject({
    name: 'Split Bridge Check',
    sources: [
      {
        id: 'sL', name: 'Show (Left)', path: '/tmp/show.wav', duration: 20, channels: 1, sourceChannels: 2, channelIndex: 0, peaks: [0.3, 0.3],
        words: [{ id: 'wL0', text: 'um', start: 2.0, end: 2.5 }]
      },
      {
        id: 'sR', name: 'Show (Right)', path: '/tmp/show.wav', duration: 20, channels: 1, sourceChannels: 2, channelIndex: 1, peaks: [0.3, 0.3],
        words: [{ id: 'wR0', text: 'um', start: 2.0, end: 2.5 }]
      }
    ],
    alignments: [
      { sourceId: 'sL', name: 'Alice', syncOffset: 0 },
      { sourceId: 'sR', name: 'Bob', syncOffset: 0 }
    ],
    method: 'aligned'
  });

  const ui = createEditor(p, {
    cutActivityHandler(payload) {
      cutCalls.push(payload);
      // Left channel active, Right channel quiet -> must NOT share cache key despite identical path & time!
      const amp = payload.channelIndex === 0 ? 0.15 : 0.0;
      return {
        windows: payload.ranges.map(r => ({
          start: r.start, step: 0.01, rms: Array(Math.ceil((r.end - r.start) / 0.01)).fill(amp)
        }))
      };
    },
    nativeHandler(msg) {
      if (msg.action === 'transcribe') {
        return { model: 'large-v3', words: [{ id: 't0', text: 'Hello', start: 1.0, end: 1.4 }] };
      }
      if (msg.action === 'preprocessAudio') {
        return {
          results: msg.payload.sources.map(s => ({
            sourceId: s.id, processedPath: `/tmp/proc_${s.id}.wav`, measuredLufs: -18, appliedGainDb: 2, noiseFloorDb: -50, peakReductionDb: 0, processedPeaks: [0.3, 0.3]
          }))
        };
      }
      return {};
    }
  });

  // 1. Play payload forwards channelIndex on both sources
  await ui.click('play');
  const playCall = ui.nativeCalls.filter(c => c.action === 'play').at(-1);
  assert.equal(playCall.payload.sources.find(s => s.id === 'sL').channelIndex, 0);
  assert.equal(playCall.payload.sources.find(s => s.id === 'sR').channelIndex, 1);

  // 2. Transcribe forwards channelIndex on source
  await ui.run("runTranscription(project.sources[1], 'large-v3')");
  await new Promise(r => setTimeout(r, 10));
  const txCall = ui.nativeCalls.filter(c => c.action === 'transcribe').at(-1);
  assert.equal(txCall.payload.source.id, 'sR');
  assert.equal(txCall.payload.source.channelIndex, 1);

  // 3. Preprocess forwards channelIndex on each speaker source
  await ui.click('ppRun');
  const ppCall = ui.nativeCalls.filter(c => c.action === 'preprocessAudio').at(-1);
  assert.equal(ppCall.payload.sources.find(s => s.id === 'sL').channelIndex, 0);
  assert.equal(ppCall.payload.sources.find(s => s.id === 'sR').channelIndex, 1);

  // 4. Cut activity separates cache keys and batches by (path, channelIndex)
  const keyL = ui.run("activityCacheKey({ source: project.sources[0], start: 2.0, end: 2.5 })");
  const keyR = ui.run("activityCacheKey({ source: project.sources[1], start: 2.0, end: 2.5 })");
  assert.notEqual(keyL, keyR);
  await ui.run(`checkTextProposals([
    { label: 'um L', ranges: [{ start: 2.0, end: 2.5, track: 0, clipId: project.clips.find(c => c.track === 0).id }] },
    { label: 'um R', ranges: [{ start: 2.0, end: 2.5, track: 1, clipId: project.clips.find(c => c.track === 1).id }] }
  ])`);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(cutCalls.length, 2);
  assert.deepEqual(cutCalls.map(c => c.channelIndex).sort(), [0, 1]);
});

test('v3.9.0: minor version bumped to 3.9.0 across all release files and Chinese i18n covers new UI strings', () => {
  for (const rel of [
    'packaging/Info.plist',
    'scripts/build-app.sh',
    'scripts/package-dmg.sh',
    'Sources/TwoOfCoinsStudio/App.swift',
    'Sources/TwoOfCoinsStudio/ProjectStore.swift'
  ]) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.match(content, /(?:3\.9|4\.\d+)\.\d+/, `${rel} should be 3.9.0+`);
  }
  i18n.setLanguage('zh');
  assert.equal(i18n.text('⇄ Split stereo (L/R)'), '⇄ 拆分立体声 (左/右)');
  assert.equal(i18n.text('Already aligned (skip sync)'), '已对齐（跳过同步）');
  assert.equal(i18n.text('Left ch'), '左声道');
  assert.equal(i18n.text('Right ch'), '右声道');
  assert.equal(i18n.text('Natively aligned'), '原生已对齐');
  i18n.setLanguage('en');
});
