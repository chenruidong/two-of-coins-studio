const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const core = require(path.join(root, 'Resources/web/core.js'));
const review = require(path.join(root, 'Resources/web/review.js'));
const i18n = require(path.join(root, 'Resources/web/i18n.js'));
const cutTiming = require(path.join(root, 'Resources/web/cut-timing.js'));
const appSource = fs.readFileSync(path.join(root, 'Resources/web/app.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(root, 'Resources/web/index.html'), 'utf8');
const infoPlist = fs.readFileSync(path.join(root, 'packaging/Info.plist'), 'utf8');
const buildAppSh = fs.readFileSync(path.join(root, 'scripts/build-app.sh'), 'utf8');
const packageDmgSh = fs.readFileSync(path.join(root, 'scripts/package-dmg.sh'), 'utf8');
const appSwift = fs.readFileSync(path.join(root, 'Sources/TwoOfCoinsStudio/App.swift'), 'utf8');
const projectStoreSwift = fs.readFileSync(path.join(root, 'Sources/TwoOfCoinsStudio/ProjectStore.swift'), 'utf8');

function near(a, b, tol = 1e-4) {
  assert.ok(Math.abs(a - b) <= tol, `Expected ${a} ≈ ${b} (diff=${Math.abs(a - b)})`);
}

function createV382Harness(initialProject, { language = 'en', nativeHandler = null } = {}) {
  const nativeCalls = [];
  const listeners = new Map();
  const elements = new Map();

  function makeClassList(owner) {
    const set = new Set();
    return {
      add(...xs) { xs.forEach(x => set.add(x)); owner._cls = [...set].join(' '); },
      remove(...xs) { xs.forEach(x => set.delete(x)); owner._cls = [...set].join(' '); },
      toggle(x, on) { const next = on === undefined ? !set.has(x) : Boolean(on); if (next) set.add(x); else set.delete(x); owner._cls = [...set].join(' '); return next; },
      contains(x) { return set.has(x); },
      syncFrom(str) { set.clear(); for (const t of String(str || '').split(/\s+/).filter(Boolean)) set.add(t); owner._cls = [...set].join(' '); }
    };
  }

  function makeCanvas() {
    const ctx = {
      strokeStyle: '', fillStyle: '', lineWidth: 1, globalAlpha: 1,
      fillRectCalls: 0, strokeCalls: 0,
      scale() {}, setTransform() {}, clearRect() {}, save() {}, restore() {},
      fillRect() { this.fillRectCalls++; },
      beginPath() {}, moveTo() {}, lineTo() {},
      stroke() { this.strokeCalls++; }
    };
    return {
      tagName: 'CANVAS', style: {}, width: 0, height: 0,
      clientWidth: 270,
      setAttribute() {},
      getContext: () => ctx,
      _ctx: ctx
    };
  }

  function makeNode(tag = 'div', id = '') {
    const node = {
      tagName: tag.toUpperCase(),
      id,
      hidden: false,
      disabled: false,
      checked: false,
      value: '',
      _text: '',
      _html: '',
      _cls: '',
      style: {},
      dataset: {},
      children: [],
      parentElement: null,
      clientWidth: 1000,
      clientHeight: 500,
      scrollLeft: 0,
      scrollTop: 0,
      offsetWidth: 220,
      offsetHeight: 180,
      offsetTop: 0,
      open: false,
      get className() { return this._cls; },
      set className(v) { this._cls = String(v || ''); this.classList.syncFrom(this._cls); },
      get textContent() { return this._text; },
      set textContent(v) { this._text = String(v ?? ''); },
      get innerHTML() { return this._html; },
      set innerHTML(v) {
        this._html = String(v ?? '');
        if (this._html === '') this.children = [];
        else if (this._html === '<canvas></canvas>') {
          const c = makeCanvas();
          c.parentElement = this;
          this.children = [c];
        } else if (this._html.includes('clip-header')) {
          const hdr = makeNode('div'); hdr.className = 'clip-header'; hdr.parentElement = this;
          const tools = makeNode('div'); tools.className = 'clip-tools'; tools.parentElement = this;
          this._tools = tools;
          if (this._html.includes('<canvas>')) {
            const c = makeCanvas(); c.parentElement = this;
            this.children = [hdr, c, tools];
          } else {
            this.children = [hdr, tools];
          }
        }
      },
      get firstElementChild() { return this.children[0] || null; },
      get lastElementChild() { return this.children[this.children.length - 1] || null; },
      get nextElementSibling() {
        if (!this.parentElement) return null;
        const idx = this.parentElement.children.indexOf(this);
        return idx >= 0 ? (this.parentElement.children[idx + 1] || null) : null;
      },
      appendChild(child) { child.parentElement = this; this.children.push(child); return child; },
      insertBefore(child, ref) {
        if (child.parentElement) {
          const prevIdx = child.parentElement.children.indexOf(child);
          if (prevIdx >= 0) child.parentElement.children.splice(prevIdx, 1);
        }
        child.parentElement = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
      },
      remove() {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
      },
      insertAdjacentHTML(pos, html) {
        this._html += String(html || '');
        if (pos === 'beforeend' && html) {
          const band = makeNode('div');
          band._html = String(html);
          this.appendChild(band);
        }
      },
      setAttribute(k, v) {
        if (k === 'class') this.className = v;
        if (k.startsWith('data-')) {
          const prop = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          this.dataset[prop] = String(v);
        }
      },
      getAttribute() { return ''; },
      removeAttribute() {},
      showModal() { this.open = true; },
      close() { this.open = false; },
      focus() {},
      blur() {},
      scrollIntoView() {},
      setPointerCapture() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 142, bottom: 142 }),
      matches() { return false; },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (sel === '.lane' && cur.classList.contains('lane')) return cur;
          if (sel === '[data-clip]' && cur.dataset.clip) return cur;
          if (sel === '[data-segment-action]' && cur.dataset.segmentAction) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) {
        if (sel === 'canvas') return this.children.find(c => c.tagName === 'CANVAS') || makeCanvas();
        if (sel === '.clip-tools') {
          if (!this._tools) this._tools = makeNode('div');
          return this._tools;
        }
        return null;
      },
      querySelectorAll() { return []; },
      click() { if (typeof this.onclick === 'function') return this.onclick({ target: this, preventDefault() {} }); }
    };
    node.classList = makeClassList(node);
    return node;
  }

  function el(id) {
    if (!elements.has(id)) {
      const n = makeNode('div', id);
      if (id === 'timelineScroll') { n.clientWidth = 1000; n.scrollLeft = 0; }
      if (id === 'transcript') { n.insertAdjacentHTML = undefined; }
      if (id === 'voiceLane') { n.className = 'lane'; n.dataset.track = '0'; }
      if (id === 'musicLane') { n.className = 'lane music-lane'; n.dataset.track = '1'; }
      if (id === 'zoom') n.value = '50';
      if (id === 'rate') n.value = '1';
      if (id === 'cursorSnap' || id === 'segmentMagnet') n.checked = true;
      if (id === 'subtitleFormat') n.value = 'srt';
      if (id === 'reviewWave') return elements.set(id, makeCanvas()).get(id);
      elements.set(id, n);
    }
    return elements.get(id);
  }

  let dynamicLanes = [];
  const doc = {
    documentElement: { lang: language === 'zh' ? 'zh-CN' : 'en' },
    activeElement: null,
    getElementById: el,
    createElement: tag => makeNode(tag),
    querySelector(sel) {
      if (sel === '.workspace') return el('__workspace');
      if (sel === '.library') return el('__library');
      if (sel === 'dialog[open]') return [...elements.values()].find(n => n.open) || null;
      if (sel === '[name="format"]:checked') return { value: 'wav' };
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '.lane') return dynamicLanes.length ? dynamicLanes : [el('voiceLane'), el('musicLane')];
      return [];
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    }
  };

  const trackLanesContainer = el('trackLanes');
  Object.defineProperty(trackLanesContainer, 'innerHTML', {
    get() { return this._html || ''; },
    set(v) {
      this._html = String(v || '');
      dynamicLanes = [];
      const re = /data-track="(\d+)"/g;
      let m;
      while ((m = re.exec(this._html)) !== null) {
        const lane = makeNode('div');
        lane.className = 'lane';
        lane.dataset.track = m[1];
        lane.parentElement = this;
        dynamicLanes.push(lane);
      }
    }
  });

  const windowObj = {
    innerWidth: 1400, innerHeight: 860, devicePixelRatio: 1,
    StudioCore: core, StudioReview: review, StudioI18n: i18n,
    addEventListener() {},
    getSelection: () => ({ isCollapsed: true, rangeCount: 0, removeAllRanges() {} }),
    webkit: {
      messageHandlers: {
        studio: {
          postMessage(msg) {
            nativeCalls.push(msg);
            let res = {};
            if (nativeHandler) res = nativeHandler(msg);
            else if (msg.action === 'appInfo') res = { language, version: '3.8.2' };
            else if (msg.action === 'cutActivity') {
              res = { windows: msg.payload.ranges.map(r => ({ start: r.start, step: 0.01, rms: Array(Math.max(10, Math.ceil((r.end - r.start) / 0.01) + 4)).fill(0.12) })) };
            } else if (msg.action === 'play') {
              res = { duration: core.duration({ clips: msg.payload.clips || [] }), time: msg.payload.time || 0 };
            } else if (msg.action === 'exportAudio') {
              res = { path: '/tmp/out.wav' };
            } else if (msg.action === 'exportSubtitles') {
              res = { path: '/tmp/out.srt' };
            } else if (msg.action === 'saveProject' || msg.action === 'autoSaveProject') {
              res = { path: '/tmp/proj/project.podcaststudio', directory: '/tmp/proj', savedAt: '2026-12-16T12:00:00Z' };
            }
            if (msg.id) {
              Promise.resolve().then(() => windowObj.nativeResult(msg.id, res, null));
            }
          }
        }
      }
    }
  };

  const context = vm.createContext({
    window: windowObj, document: doc, console, Math, Date, Map, Set, WeakMap, Array, Object, Number, String, Boolean, JSON, Promise, RegExp, Error, Float32Array, Uint16Array, ArrayBuffer,
    StudioCore: core, StudioReview: review, StudioI18n: i18n, StudioCutTiming: cutTiming,
    atob: b64 => Buffer.from(b64, 'base64').toString('binary'),
    btoa: bin => Buffer.from(bin, 'binary').toString('base64'),
    setTimeout, clearTimeout,
    requestAnimationFrame: fn => fn(),
    cancelAnimationFrame: () => {},
    performance: { now: () => Date.now() },
    navigator: { userAgent: 'test' }
  });
  vm.runInContext(appSource, context);

  if (initialProject) {
    vm.runInContext(`loadProject(${JSON.stringify({ project: initialProject, directory: '/tmp/proj' })});`, context);
  }

  return {
    el, doc, context, nativeCalls,
    read: expr => vm.runInContext(expr, context),
    project: () => vm.runInContext('project', context),
    lanes: () => dynamicLanes.length ? dynamicLanes : [el('voiceLane'), el('musicLane')],
    lane: trackId => (dynamicLanes.length ? dynamicLanes : [el('voiceLane'), el('musicLane')]).find(l => Number(l.dataset.track) === trackId),
    keydown(key, opts = {}) {
      let prevented = false;
      const ev = {
        key,
        code: opts.code || (key === ' ' ? 'Space' : 'Key' + key.toUpperCase()),
        metaKey: Boolean(opts.metaKey),
        ctrlKey: Boolean(opts.ctrlKey),
        altKey: Boolean(opts.altKey),
        shiftKey: Boolean(opts.shiftKey),
        isComposing: false,
        target: { matches: () => false, isContentEditable: false },
        preventDefault() { prevented = true; }
      };
      for (const fn of listeners.get('keydown') || []) fn(ev);
      return prevented;
    }
  };
}

test('Sub-sample sliver protection: review.derive, core.deleteRanges, core.split, and core.muteProjectRanges never emit clips < 1/48000s', () => {
  const minDur = core.MIN_CLIP_DURATION;
  assert.equal(minDur, 1 / 48000);

  // Reproduce the exact HP PREVIEW EDITOR2 boundary condition: 19.14 us leftover after a review cut
  const base = {
    version: 3,
    name: 'Sliver Repro',
    mode: 'multispeaker',
    sources: [{ id: 's1', name: 'sp.m4a', path: '/tmp/sp.m4a', duration: 6000, peaks: [0.2, 0.3] }],
    tracks: [{ id: 0, name: 'Sp1', role: 'speaker', sourceId: 's1', syncOffset: 0, gain: 1, muted: false, solo: false, includeInExport: true }],
    sync: { locked: true, method: 'zoom' },
    clips: [{ id: 'c1', sourceId: 's1', sourceStart: 5550.0, start: 5550.0, duration: 7.970019140741642, track: 0 }]
  };
  const reviewed = review.create(base, [{
    label: '嗯',
    reason: 'filler',
    ranges: [{ start: 5556.0, end: 5557.97, track: 0, clipId: 'c1' }]
  }]);
  assert.ok(reviewed.clips.every(c => c.duration >= minDur), 'review.derive must not emit sub-sample slivers');
  assert.doesNotThrow(() => review.validate(reviewed));

  // deleteRanges drops a 10 us trailing sliver cleanly
  const afterDel = core.deleteRanges(base.clips, [{ start: 5556.0, end: 5557.97001, track: 0, clipId: 'c1' }], false);
  assert.ok(afterDel.every(c => c.duration >= minDur));

  // split refuses to create a 10 us sliver
  const afterSplit = core.split(base.clips, 'c1', 5550.00001);
  assert.equal(afterSplit.length, 1);

  // muteProjectRanges snaps a 10 us edge sliver instead of creating a sub-sample clip
  const afterMute = core.muteProjectRanges(base, [{ start: 5550.00001, end: 5552.0, track: 0, clipId: 'c1' }]);
  assert.ok(afterMute.project.clips.every(c => c.duration >= minDur));
  assert.equal(afterMute.project.clips[0].muted, true);
  near(afterMute.project.clips[0].start, 5550.0, 1e-6);
});

test('v3.8.2 Filler removal segments and mutes matches (reversible), and muted segments are excluded from playback, audio export, and subtitle export', async () => {
  const fixture = {
    version: 3,
    name: 'Filler Mute Test',
    mode: 'multispeaker',
    sources: [
      {
        id: 's0', name: 'Alice.m4a', path: '/tmp/alice.m4a', duration: 20, peaks: Array(200).fill(0.4),
        words: [
          { id: 'w0', text: '今天', start: 1.0, end: 2.0 },
          { id: 'w1', text: '嗯', start: 3.0, end: 3.5 },
          { id: 'w2', text: '聊聊', start: 5.0, end: 6.0 }
        ]
      },
      {
        id: 's1', name: 'Bob.m4a', path: '/tmp/bob.m4a', duration: 20, peaks: Array(200).fill(0.4),
        words: [{ id: 'b0', text: '对', start: 7.0, end: 7.5 }]
      }
    ],
    tracks: [
      { id: 0, name: 'Alice', role: 'speaker', sourceId: 's0', syncOffset: 0, gain: 1, muted: false, solo: false, includeInExport: true },
      { id: 1, name: 'Bob', role: 'speaker', sourceId: 's1', syncOffset: 0, gain: 1, muted: false, solo: false, includeInExport: true }
    ],
    sync: { locked: true, method: 'zoom' },
    clips: [
      { id: 'a0', sourceId: 's0', sourceStart: 0, start: 0, duration: 20, track: 0 },
      { id: 'b0', sourceId: 's1', sourceStart: 0, start: 0, duration: 20, track: 1 }
    ]
  };

  const ui = createV382Harness(fixture);
  // Select filler chip '嗯' and click #bulkRemoveNow ("Mute all matches")
  vm.runInContext("filterLabels.add('嗯'); renderTranscript(); renderTimeline();", ui.context);
  assert.equal(ui.read('matches.length'), 1);

  await ui.el('bulkRemoveNow').onclick();
  await new Promise(r => setTimeout(r, 10));

  const after = ui.project();
  assert.doesNotThrow(() => core.validate(after));
  const aliceClips = after.clips.filter(c => c.track === 0).sort((a, b) => a.start - b.start);
  assert.equal(aliceClips.length, 3, 'Clip must be segmented into [before, muted filler, after]');
  assert.equal(aliceClips[0].muted, undefined);
  assert.equal(aliceClips[1].muted, true);
  near(aliceClips[1].start, 3.0);
  near(aliceClips[1].duration, 0.5);
  assert.equal(aliceClips[2].muted, undefined);
  near(aliceClips[2].start, 3.5);

  // Muted filler no longer counted in remaining matches or fillerCount
  assert.equal(ui.read('matches.length'), 0);
  assert.equal(ui.el('fillerCount').textContent, '0');

  // Playback renderableClips excludes the muted filler
  const playClips = core.renderableClips(after, { forExport: false });
  assert.equal(playClips.some(c => c.id === aliceClips[1].id), false);

  // Export renderableClips & exportAudio native call BOTH exclude the muted filler
  const exportClips = core.renderableClips(after, { forExport: true });
  assert.equal(exportClips.some(c => c.id === aliceClips[1].id), false);
  await ui.el('exportConfirm').onclick();
  await ui.el('exportAckConfirm').onclick();
  await new Promise(r => setTimeout(r, 10));
  const exportCall = ui.nativeCalls.filter(c => c.action === 'exportAudio').at(-1);
  assert.equal(exportCall.payload.clips.some(c => c.id === aliceClips[1].id), false);

  // Subtitle export excludes muted filler words
  await ui.el('exportSubtitles').onclick();
  await new Promise(r => setTimeout(r, 10));
  const subCall = ui.nativeCalls.filter(c => c.action === 'exportSubtitles').at(-1);
  assert.doesNotMatch(subCall.payload.text, /嗯/);
  assert.match(subCall.payload.text, /今天/);
  assert.match(subCall.payload.text, /聊聊/);
});

test('v3.8.2 Pressing R while playing unmutes the currently selected muted segment and keeps playback running', async () => {
  const fixture = {
    version: 3,
    name: 'R Shortcut Unmute Test',
    sources: [{ id: 's0', name: 'Voice.wav', path: '/tmp/v.wav', duration: 15, peaks: Array(150).fill(0.4) }],
    clips: [
      { id: 'c1', sourceId: 's0', sourceStart: 0, start: 0, duration: 5, track: 0 },
      { id: 'c2', sourceId: 's0', sourceStart: 5, start: 5, duration: 2, track: 0, muted: true },
      { id: 'c3', sourceId: 's0', sourceStart: 7, start: 7, duration: 8, track: 0 }
    ]
  };
  const ui = createV382Harness(fixture);

  // Start playback and simulate playhead moving to 4.5s while user selects muted segment c2
  await ui.el('play').onclick();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(ui.read('playing'), true);
  vm.runInContext("time = 4.5; selectedClip = 'c2';", ui.context);

  const playCountBefore = ui.nativeCalls.filter(c => c.action === 'play').length;
  const handled = ui.keydown('r');
  assert.equal(handled, true, 'Pressing R with a selected muted segment must be handled');
  await new Promise(r => setTimeout(r, 10));

  // c2 is now unmuted
  assert.equal(ui.project().clips.find(c => c.id === 'c2').muted, undefined);
  assert.equal(core.renderableClips(ui.project(), { forExport: true }).some(c => c.id === 'c2'), true);

  // Playback seamlessly restarted from ~4.5s and now includes c2
  const playCallsAfter = ui.nativeCalls.filter(c => c.action === 'play');
  assert.equal(playCallsAfter.length, playCountBefore + 1);
  const latestPlay = playCallsAfter.at(-1).payload;
  near(latestPlay.time, 4.5);
  assert.equal(latestPlay.clips.some(c => c.id === 'c2'), true);

  // Pressing R again when c2 is already unmuted is a no-op
  const handledAgain = ui.keydown('r');
  assert.equal(handledAgain, false);
});

test('v3.8.2 Dense lane overview renders 2000 clips onto a single canvas instead of 2000 DOM clip elements and supports click hit-testing', () => {
  const clips = [];
  for (let i = 0; i < 2000; i++) {
    clips.push({
      id: 'c' + i,
      sourceId: 's0',
      sourceStart: i * 1.5,
      start: i * 1.5,
      duration: 1.0,
      track: 0,
      ...(i % 5 === 0 ? { muted: true } : {})
    });
  }
  const fixture = {
    version: 3,
    name: 'Dense Project',
    sources: [{ id: 's0', name: 'Long.wav', path: '/tmp/long.wav', duration: 4000, peaks: Array(4000).fill(0.5) }],
    clips
  };
  const ui = createV382Harness(fixture);
  const lane0 = ui.lane(0);
  const clipNodes = lane0.children.filter(c => c.dataset?.clip);
  const overviewNode = lane0.children.find(c => c.className === 'lane-overview');
  assert.ok(overviewNode, 'Dense lane (>150 visible clips) must render via .lane-overview canvas');
  assert.equal(clipNodes.length, 0, 'Dense lane must not mount 2000 individual clip DOM nodes when none is selected');
  assert.ok(overviewNode.overviewCanvas._ctx.fillRectCalls > 0);
  assert.ok(overviewNode.overviewCanvas._ctx.strokeCalls > 0);

  // Hit-testing finds the exact clip at timeline position 300.5s (clip #200: [300, 301])
  const hit = vm.runInContext('clipAtTimelinePoint(0, 300.5)', ui.context);
  assert.equal(hit.id, 'c200');

  // Selecting that clip mounts ONLY that 1 interactive clip node on top of the overview
  vm.runInContext("selectedClip = 'c200'; renderTimeline({ layout: false });", ui.context);
  const clipNodesSelected = lane0.children.filter(c => c.dataset?.clip);
  assert.equal(clipNodesSelected.length, 1);
  assert.equal(clipNodesSelected[0].dataset.clip, 'c200');
});

test('v3.8.2 Compact peaksU16 bridge payload decodes cleanly to Float32Array and works with silence detection & save', async () => {
  const raw = new Uint16Array(1200);
  for (let i = 0; i < raw.length; i++) raw[i] = (i >= 400 && i < 800) ? 0 : Math.round(0.6 * 65535);
  const b64 = Buffer.from(raw.buffer).toString('base64');
  const fixture = {
    version: 3,
    name: 'Bridge Peaks Test',
    sources: [{ id: 's0', name: 'Voice.wav', path: '/tmp/v.wav', duration: 12, peaksU16: b64 }],
    clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration: 12, track: 0 }]
  };
  const ui = createV382Harness(fixture);
  const src = ui.project().sources[0];
  assert.equal(src.peaksU16, undefined);
  assert.ok(src.peaks instanceof Float32Array || ArrayBuffer.isView(src.peaks));
  assert.equal(src.peaks.length, 1200);
  near(src.peaks[0], 0.6, 0.001);
  assert.equal(src.peaks[500], 0);

  // Silence detection works directly on decoded Float32Array peaks
  const silences = core.findSingleTrackSilences(ui.project(), { thresholdDb: -40, keepGap: 0.35 });
  assert.equal(silences.length, 1);

  // Save As serializes Float32Array back to plain JSON Array (never {"0": ...})
  await vm.runInContext('saveCurrentProject(true)', ui.context);
  const saveCall = ui.nativeCalls.filter(c => c.action === 'saveProject').at(-1);
  assert.ok(Array.isArray(saveCall.payload.project.sources[0].peaks));
  assert.equal(saveCall.payload.project.sources[0].peaks.length, 1200);
});

test('Version bump & i18n: all version locations updated to 3.8.x and new UI strings translated', () => {
  assert.match(infoPlist, /<key>CFBundleShortVersionString<\/key><string>(?:3\.(?:8|9)|4\.\d+)\.\d+<\/string>/);
  assert.match(buildAppSh, /VERSION="\$\{PODCAST_VERSION:-(?:3\.(?:8|9)|4\.\d+)\.\d+\}"/);
  assert.match(packageDmgSh, /VERSION="\$\{PODCAST_VERSION:-(?:3\.(?:8|9)|4\.\d+)\.\d+\}"/);
  assert.match(appSwift, /"(?:3\.(?:8|9)|4\.\d+)\.\d+"/);
  assert.match(projectStoreSwift, /studioVersion = "(?:3\.(?:8|9)|4\.\d+)\.\d+"/);
  assert.match(indexHtml, /data-i18n="Mute all matches"/);
  assert.match(indexHtml, /data-i18n="Unmute selected muted segment"/);
  i18n.setLanguage('zh');
  assert.equal(i18n.text('Mute all matches'), '静音全部匹配项');
  assert.equal(i18n.text('Muted 3 matches. ⌘Z to undo.'), '已静音 3 个匹配项。按 ⌘Z 撤销。');
  assert.equal(i18n.text('Unmute selected muted segment'), '取消静音选中的静音片段');
  i18n.setLanguage('en');
});
