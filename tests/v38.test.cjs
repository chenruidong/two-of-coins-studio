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
const css = fs.readFileSync(path.join(web, 'styles.css'), 'utf8');
const i18nScript = fs.readFileSync(path.join(web, 'i18n.js'), 'utf8');
const appScript = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
const appSwift = fs.readFileSync(path.join(root, 'Sources/TwoOfCoinsStudio/App.swift'), 'utf8');
const projectStoreSwift = fs.readFileSync(path.join(root, 'Sources/TwoOfCoinsStudio/ProjectStore.swift'), 'utf8');
const infoPlist = fs.readFileSync(path.join(root, 'packaging/Info.plist'), 'utf8');
const buildAppSh = fs.readFileSync(path.join(root, 'scripts/build-app.sh'), 'utf8');
const packageDmgSh = fs.readFileSync(path.join(root, 'scripts/package-dmg.sh'), 'utf8');
const elementIds = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
const near = (a, b, eps = 1e-3) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

function createV38Harness(initialProject, options = {}) {
  const callbacks = new Map();
  const drawnColors = [];
  const makeCanvas = () => {
    const ctx = {
      strokeStyle: '',
      lineWidth: 1,
      scale() {},
      setTransform() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      stroke() { drawnColors.push(this.strokeStyle); },
      clearRect() {}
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
      offsetWidth: 240, offsetHeight: 160,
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
  el('subtitleFormat').value = 'txt';
  el('timeline').getBoundingClientRect = () => ({ left: 100 - el('timelineScroll').scrollLeft });
  const tracksContainer = makeNode();
  const libraryAside = makeNode('aside');
  const nativeCalls = [];

  const updateDynamicLanes = () => {
    const list = el('timeline').children.filter(c => c.classList?.contains('lane'));
    list.forEach((lane, i) => {
      const top = 32 + i * 154;
      lane.getBoundingClientRect = () => ({ top, bottom: top + 142 });
    });
    return list;
  };

  const windowObj = {
    innerWidth: 1400, innerHeight: 900,
    addEventListener() {},
    getSelection: () => ({ isCollapsed: true, toString: () => '' }),
    webkit: {
      messageHandlers: {
        studio: {
          postMessage(message) {
            nativeCalls.push(JSON.parse(JSON.stringify(message)));
            let result = {};
            if (message.action === 'appInfo') result = { language: options.language || 'en' };
            else if (message.action === 'play') result = { duration: 60, time: message.payload.time || 0, playing: true, rate: message.payload.rate || 1, playbackId: message.payload.playbackId };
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
      if (selector === '.workspace') return el('workspace');
      if (selector === '.library') return libraryAside;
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

  let nextTimerId = 1;
  const timers = new Map();
  const context = vm.createContext({
    StudioCore: core, StudioReview: review, StudioCutTiming: timing,
    window: windowObj, document: documentObj, CSS: { escape: s => s },
    setTimeout: (fn, ms) => { const id = nextTimerId++; timers.set(id, { fn, ms }); return id; },
    clearTimeout: id => { timers.delete(id); },
    requestAnimationFrame: fn => fn()
  });
  const flushShortTimers = () => {
    for (const [id, entry] of [...timers]) {
      if (entry.ms <= 300) { timers.delete(id); entry.fn(); }
    }
  };

  vm.runInContext(i18nScript, context);
  context.StudioI18n = windowObj.StudioI18n;
  vm.runInContext(appScript, context);
  if (initialProject) {
    context._init = structuredClone(initialProject);
    vm.runInContext('loadProject(_init)', context);
  }
  const read = expr => JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, context));
  const x = t => 100 + t * read('scale') - el('timelineScroll').scrollLeft;
  const y = laneIdx => 32 + laneIdx * 154 + 50;

  return {
    el, libraryAside, nativeCalls, drawnColors, read, context, updateDynamicLanes, flushShortTimers,
    project: () => read('project'),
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
    dragPlayhead: (toT, { keepOpen = false } = {}) => {
      const startX = x(read('time'));
      el('timeline').onpointerdown({ button: 0, pointerId: 2, clientX: startX, clientY: 50, target: { closest: s => s === '#playhead' ? el('playhead') : null } });
      el('timeline').onpointermove({ clientX: x(toT), clientY: 50 });
      if (!keepOpen) el('timeline').onpointerup({ pointerId: 2 });
    },
    dragMoveBar: (clipId, deltaSec, { keepOpen = false } = {}) => {
      const c = read('project.clips').find(k => k.id === clipId);
      const grabT = c.start + c.duration / 2;
      const barTarget = { closest: s => s === '[data-clip-move-bar]' ? { dataset: { clipMoveBar: clipId } } : null };
      el('timeline').onpointerdown({ button: 0, pointerId: 5, clientX: x(grabT), clientY: 40, target: barTarget });
      el('timeline').onpointermove({ clientX: x(grabT + deltaSec), clientY: 40 });
      if (!keepOpen) el('timeline').onpointerup({ pointerId: 5 });
    },
    rightClickClip: (clipId, clientX = 300, clientY = 200) => {
      el('timeline').oncontextmenu({
        clientX, clientY, preventDefault() {},
        target: { closest: s => s === '[data-clip]' ? { dataset: { clip: clipId } } : null }
      });
    },
    clickSegmentAction: (action, disabled = false) => {
      el('segmentContextMenu').onclick({
        target: { closest: s => s === '[data-segment-action]' ? { dataset: { segmentAction: action }, disabled } : null }
      });
    },
    laneNodes: (laneIdx = 0) => updateDynamicLanes()[laneIdx].children,
    laneHtml: (laneIdx = 0) => updateDynamicLanes()[laneIdx].children.map(c => c.innerHTML).join('')
  };
}

function makeMultiTrackFixture() {
  return {
    version: 3,
    name: 'Episode 38',
    mode: 'multispeaker',
    sync: { locked: true, method: 'zoom', referenceSourceId: 'sZ' },
    tracks: [
      { id: 0, name: 'Alice', role: 'speaker', color: '#87b9c8', sourceId: 'sA', syncOffset: 0, muted: false, solo: false, gain: 1, includeInExport: true },
      { id: 1, name: 'Bob', role: 'speaker', color: '#c89b7b', sourceId: 'sB', syncOffset: 0, muted: false, solo: false, gain: 1, includeInExport: true },
      { id: 2, name: 'Zoom Reference', role: 'reference', color: '#889499', sourceId: 'sZ', syncOffset: 0, muted: true, solo: false, gain: 1, includeInExport: false },
      { id: 3, name: 'Music', role: 'music', color: '#9b98bc', muted: false, solo: false, gain: 1, includeInExport: true }
    ],
    sources: [
      { id: 'sA', name: 'Alice.wav', path: '/tmp/a.wav', duration: 60, peaks: Array(600).fill(0.4), words: [{ id: 'w1', text: 'hello', start: 2, end: 2.5 }] },
      { id: 'sB', name: 'Bob.wav', path: '/tmp/b.wav', duration: 60, peaks: Array(600).fill(0.4), words: [{ id: 'w2', text: 'world', start: 10, end: 10.5 }] },
      { id: 'sZ', name: 'Zoom.m4a', path: '/tmp/z.m4a', duration: 60, peaks: Array(600).fill(0.3) },
      { id: 'sM', name: 'Music.wav', path: '/tmp/m.wav', duration: 20, peaks: Array(200).fill(0.3) }
    ],
    clips: [
      // Track 0 (locked): [0, 8], [13, 19], [28, 40]
      { id: 'a1', sourceId: 'sA', sourceStart: 0, start: 0, duration: 8, track: 0 },
      { id: 'a2', sourceId: 'sA', sourceStart: 13, start: 13, duration: 6, track: 0 },
      { id: 'a3', sourceId: 'sA', sourceStart: 28, start: 28, duration: 12, track: 0 },
      // Track 1 (locked): [10, 16], [23, 30]
      { id: 'b1', sourceId: 'sB', sourceStart: 10, start: 10, duration: 6, track: 1 },
      { id: 'b2', sourceId: 'sB', sourceStart: 23, start: 23, duration: 7, track: 1 },
      // Track 2 (hidden reference): [5.5, 11.5] — must NOT act as snap target!
      { id: 'z1', sourceId: 'sZ', sourceStart: 5.5, start: 5.5, duration: 6, track: 2 },
      // Track 3 (unlocked music): [34, 42]
      { id: 'm1', sourceId: 'sM', sourceStart: 0, start: 34, duration: 8, track: 3 }
    ]
  };
}

test('Req 1: Cursor drag snaps to closest segment boundary across any visible track; checkbox toggles it; keyboard navigation does NOT snap', () => {
  assert.match(html, /id="cursorSnap"[^>]*type="checkbox"/);
  const ui = createV38Harness(makeMultiTrackFixture());
  vm.runInContext('scale = 20; renderTimeline();', ui.context); // 10px threshold = 0.5s
  assert.equal(ui.el('cursorSnap').checked, true);

  // Drag playhead near Track 1 onset (10.0) -> snaps to 10.0 and shows #snapGuide
  ui.dragPlayhead(10.25, { keepOpen: true });
  near(ui.read('time'), 10.0);
  assert.equal(ui.el('snapGuide').hidden, false);
  assert.equal(ui.el('snapGuide').style.left, 10.0 * 20 + 'px');
  ui.el('timeline').onpointerup({ pointerId: 2 });
  assert.equal(ui.el('snapGuide').hidden, true);

  // Drag playhead near Track 3 music onset (34.0) -> snaps across tracks to 34.0
  ui.dragPlayhead(33.7);
  near(ui.read('time'), 34.0);

  // Hidden reference track boundary (5.5) must NOT attract snap
  ui.dragPlayhead(5.6);
  near(ui.read('time'), 5.6);

  // Keyboard navigation ('d' / 'a') must NEVER snap even when landing near a boundary
  vm.runInContext('time = 9.85; scale = 100; renderTimeline();', ui.context); // baseStep = 16/100 = 0.16 -> 9.85 + 0.16 = 10.01 (0.01s from 10.0!)
  assert.equal(ui.press('d'), true);
  near(ui.read('time'), 10.01, 1e-4);

  // Turning Cursor snap OFF disables mouse-drag snapping
  ui.el('cursorSnap').checked = false;
  ui.el('cursorSnap').onchange({ target: ui.el('cursorSnap') });
  ui.el('timelineScroll').scrollLeft = 0;
  vm.runInContext('time = 5; scale = 20; renderTimeline();', ui.context);
  ui.dragPlayhead(10.2);
  near(ui.read('time'), 10.2);
  assert.equal(ui.el('snapGuide').hidden, true);
});

test('Req 2: Segment dragbar magnetically attaches all onset/offset × same/other-track combinations and toggles via Magnet checkbox', () => {
  assert.match(html, /id="segmentMagnet"[^>]*type="checkbox"/);
  const ui = createV38Harness(makeMultiTrackFixture());
  vm.runInContext('scale = 20; renderTimeline();', ui.context); // 10px = 0.5s
  assert.equal(ui.el('segmentMagnet').checked, true);

  // 1) Dragged onset close to OTHER track's onset (b1.start = 10.0): a2 [13..19] -> 10.2 => snaps to 10.0
  ui.dragMoveBar('a2', -2.8, { keepOpen: true });
  assert.equal(ui.el('snapGuide').hidden, false);
  assert.equal(ui.el('snapGuide').style.left, 10.0 * 20 + 'px');
  ui.el('timeline').onpointerup({ pointerId: 5 });
  near(ui.project().clips.find(c => c.id === 'a2').start, 10.0);
  assert.equal(ui.el('snapGuide').hidden, true);

  // 2) Dragged onset close to SAME track's offset (a1.end = 8.0): a2 [10..16] -> 8.2 => snaps to 8.0
  ui.dragMoveBar('a2', -1.8);
  near(ui.project().clips.find(c => c.id === 'a2').start, 8.0);

  // 3) Dragged onset close to OTHER track's offset (b1.end = 16.0): a2 [8..14] -> 16.25 => snaps to 16.0
  ui.dragMoveBar('a2', 8.25);
  near(ui.project().clips.find(c => c.id === 'a2').start, 16.0);

  // 4) Dragged offset close to OTHER track's onset (b2.start = 23.0): a2 dur 6, target start 17.2 -> offset 23.2 => snaps start to 17.0 (offset = 23.0)
  ui.dragMoveBar('a2', 1.2);
  near(ui.project().clips.find(c => c.id === 'a2').start, 17.0);

  // 5) Dragged offset close to SAME track's onset (a3.start = 28.0): a2 dur 6, target start 21.8 -> offset 27.8 => snaps start to 22.0 (offset = 28.0)
  ui.dragMoveBar('a2', 4.8);
  near(ui.project().clips.find(c => c.id === 'a2').start, 22.0);

  // 6) Dragged offset close to OTHER track's offset (b2.end = 30.0) on unlocked music clip m1 (dur 8) at [34..42]:
  // Drag m1 to target start 22.2 -> offset 30.2 => snaps start to 22.0 (offset = 30.0)
  ui.dragMoveBar('m1', -11.8);
  near(ui.project().clips.find(c => c.id === 'm1').start, 22.0);

  // 7) Turning Segment magnet OFF disables snapping
  ui.el('segmentMagnet').checked = false;
  ui.el('segmentMagnet').onchange({ target: ui.el('segmentMagnet') });
  ui.dragMoveBar('a2', -11.8); // from 22.0 -> 10.2 (0.2s from b1.start=10.0, should NOT snap)
  near(ui.project().clips.find(c => c.id === 'a2').start, 10.2);

  // Core unit test: unlocked same-track onset-to-onset and offset-to-offset
  const singleProj = {
    version: 3, name: 'Single',
    sources: [{ id: 's', name: 'a.wav', path: '/tmp/a.wav', duration: 30, peaks: Array(300).fill(0.3) }],
    clips: [
      { id: 'c1', sourceId: 's', sourceStart: 0, start: 10, duration: 8, track: 0 },
      { id: 'c2', sourceId: 's', sourceStart: 0, start: 22, duration: 4, track: 0 }
    ]
  };
  const onsetSnap = core.snapSegmentStart(singleProj, 'c2', 10.15, 0.5);
  assert.equal(onsetSnap.snapped, true);
  near(onsetSnap.start, 10.0);
  const offsetSnap = core.snapSegmentStart(singleProj, 'c2', 13.85, 0.5); // 13.85 + 4 = 17.85 close to c1.end = 18
  assert.equal(offsetSnap.snapped, true);
  near(offsetSnap.start, 14.0);
});

test('Req 3: Segment right-click context menu supports Mute/Unmute (playback-only + dim), Copy/Paste, and Star/Un-star (red salience)', async () => {
  const ui = createV38Harness(makeMultiTrackFixture());

  // Right-clicking segment a2 opens #segmentContextMenu and selects a2
  ui.rightClickClip('a2');
  assert.equal(ui.el('segmentContextMenu').hidden, false);
  assert.equal(ui.read('selectedClip'), 'a2');
  assert.match(ui.el('segmentContextMenu').innerHTML, /data-segment-action="mute"/);
  assert.match(ui.el('segmentContextMenu').innerHTML, /data-segment-action="copy"/);
  assert.match(ui.el('segmentContextMenu').innerHTML, /data-segment-action="paste" disabled/);
  assert.match(ui.el('segmentContextMenu').innerHTML, /data-segment-action="star"/);

  // a) Mute segment: dims clip, excludes from both playback and export renderableClips
  ui.clickSegmentAction('mute');
  assert.equal(ui.el('segmentContextMenu').hidden, true);
  assert.equal(ui.project().clips.find(c => c.id === 'a2').muted, true);
  const a2NodeMuted = ui.laneNodes(0).find(n => n.dataset?.clip === 'a2');
  assert.equal(a2NodeMuted.classList.contains('muted'), true);
  assert.match(a2NodeMuted.innerHTML, /clip-badge muted/);
  assert.equal(core.renderableClips(ui.project(), { forExport: false }).some(c => c.id === 'a2'), false);
  assert.equal(core.renderableClips(ui.project(), { forExport: true }).some(c => c.id === 'a2'), false);

  // Play sends only unmuted clips to native audio engine
  await ui.el('play').onclick();
  const playCall = ui.nativeCalls.filter(c => c.action === 'play').at(-1);
  assert.equal(playCall.payload.clips.some(c => c.id === 'a2'), false);
  await ui.el('play').onclick(); // stop

  // b) Right-click muted segment shows Unmute; clicking Unmute restores playback & removes dim
  ui.rightClickClip('a2');
  assert.match(ui.el('segmentContextMenu').innerHTML, /data-segment-action="unmute"/);
  ui.clickSegmentAction('unmute');
  assert.equal(ui.project().clips.find(c => c.id === 'a2').muted, undefined);
  assert.equal(core.renderableClips(ui.project(), { forExport: false }).some(c => c.id === 'a2'), true);

  // e) Star segment: makes segment red (class .starred, clears inline borderColor, draws red waveform, shows ★ badge)
  ui.drawnColors.length = 0;
  ui.rightClickClip('a2');
  ui.clickSegmentAction('star');
  assert.equal(ui.project().clips.find(c => c.id === 'a2').starred, true);
  const a2NodeStarred = ui.laneNodes(0).find(n => n.dataset?.clip === 'a2');
  assert.equal(a2NodeStarred.classList.contains('starred'), true);
  assert.equal(a2NodeStarred.style.borderColor, '');
  assert.match(a2NodeStarred.innerHTML, /clip-badge star/);
  assert.ok(ui.drawnColors.includes('#f07575'), 'Starred clip waveform must draw in red');

  // f) Right-click starred segment shows Un-star; clicking Un-star restores track color
  ui.rightClickClip('a2');
  assert.match(ui.el('segmentContextMenu').innerHTML, /data-segment-action="unstar"/);
  ui.clickSegmentAction('unstar');
  assert.equal(ui.project().clips.find(c => c.id === 'a2').starred, undefined);
  const a2NodeUnstarred = ui.laneNodes(0).find(n => n.dataset?.clip === 'a2');
  assert.equal(a2NodeUnstarred.classList.contains('starred'), false);
  assert.equal(a2NodeUnstarred.style.borderColor, '#87b9c8');

  // c & d) Copy & Paste via segment context menu on unlocked music track
  ui.rightClickClip('m1');
  ui.clickSegmentAction('copy');
  assert.equal(ui.read('copiedClip.id'), 'm1');

  const countBefore = ui.project().clips.filter(c => c.track === 3).length;
  vm.runInContext('time = 10;', ui.context);
  ui.rightClickClip('m1');
  assert.doesNotMatch(ui.el('segmentContextMenu').innerHTML, /data-segment-action="paste" disabled/);
  ui.clickSegmentAction('paste');
  const musicClipsAfter = ui.project().clips.filter(c => c.track === 3);
  assert.equal(musicClipsAfter.length, countBefore + 1);
  assert.ok(musicClipsAfter.some(c => Math.abs(c.start - 10) < 0.01));

  // Validation rejects non-boolean muted/starred in core.js and Swift checks them
  const badMuted = structuredClone(ui.project());
  badMuted.clips[0].muted = 'yes';
  assert.throws(() => core.validate(badMuted), /Invalid timeline segment/);
  const badStarred = structuredClone(ui.project());
  badStarred.clips[0].starred = 1;
  assert.throws(() => core.validate(badStarred), /Invalid timeline segment/);
  const validatorSwift = fs.readFileSync(path.join(__dirname, '../Sources/TwoOfCoinsStudio/ProjectValidator.swift'), 'utf8');
  assert.match(validatorSwift, /for optionalFlagKey in \["muted", "starred"\]/);
});

test('Req 4: Left Resource Library panel has hide/restore controls and L shortcut; hiding both panels yields full workspace', () => {
  assert.match(css, /\.workspace\.library-hidden\.transcript-hidden\{grid-template-columns:28px minmax\(410px,1fr\) 28px\}/);
  const ui = createV38Harness(makeMultiTrackFixture());
  assert.equal(ui.el('showLibrary').hidden, true);
  assert.equal(ui.libraryAside.hidden, false);

  // Hide left library panel
  ui.el('hideLibrary').onclick();
  assert.equal(ui.el('workspace').classList.contains('library-hidden'), true);
  assert.equal(ui.libraryAside.hidden, true);
  assert.equal(ui.el('showLibrary').hidden, false);

  // Hide right transcript panel too -> both hidden!
  ui.el('hideTranscript').onclick();
  assert.equal(ui.el('workspace').classList.contains('library-hidden'), true);
  assert.equal(ui.el('workspace').classList.contains('transcript-hidden'), true);
  assert.equal(ui.el('transcriptPanel').hidden, true);
  assert.equal(ui.el('showTranscript').hidden, false);

  // Restore via button and toggle via L key
  ui.el('showLibrary').onclick();
  assert.equal(ui.el('workspace').classList.contains('library-hidden'), false);
  assert.equal(ui.libraryAside.hidden, false);
  assert.equal(ui.el('showLibrary').hidden, true);

  assert.equal(ui.press('l'), true);
  assert.equal(ui.el('workspace').classList.contains('library-hidden'), true);
  assert.equal(ui.press('l'), true);
  assert.equal(ui.el('workspace').classList.contains('library-hidden'), false);

  // uiState persistence restores libraryHidden, cursorSnap, segmentMagnet
  const saved = makeMultiTrackFixture();
  saved.uiState = { libraryHidden: true, transcriptHidden: true, cursorSnap: false, segmentMagnet: false };
  const ui2 = createV38Harness(saved);
  assert.equal(ui2.el('workspace').classList.contains('library-hidden'), true);
  assert.equal(ui2.el('workspace').classList.contains('transcript-hidden'), true);
  assert.equal(ui2.el('cursorSnap').checked, false);
  assert.equal(ui2.el('segmentMagnet').checked, false);
});

test('Req 5: Zoom-to-level button replaces Fit to text, displays visible window in seconds while dragging zoom slider, copies on click, and resets zoom back', () => {
  // #zoomPreset must replace #fitText and sit BEFORE #zoomOut, #zoom, #zoomIn, #fit inside .zoom
  const zoomMatch = html.match(/<div class="zoom">([\s\S]*?)<\/div>/);
  assert.ok(zoomMatch);
  const zoomHtml = zoomMatch[1];
  assert.equal(zoomHtml.includes('id="fitText"'), false, 'Old fitText button must be replaced');
  const zoomPresetPos = zoomHtml.indexOf('id="zoomPreset"');
  const zoomOutPos = zoomHtml.indexOf('id="zoomOut"');
  const zoomReadoutPos = zoomHtml.indexOf('id="zoomReadout"');
  const zoomInputPos = zoomHtml.indexOf('id="zoom"');
  const fitPos = zoomHtml.indexOf('id="fit"');
  assert.ok(
    zoomPresetPos >= 0 && zoomOutPos > zoomPresetPos && zoomReadoutPos > zoomOutPos && zoomInputPos > zoomReadoutPos && fitPos > zoomInputPos,
    'Zoom preset button must be on the left of the zoom bar and readout must be paired with the zoom slider'
  );

  const ui = createV38Harness(makeMultiTrackFixture(), { viewportWidth: 1000 });
  // Default preset is 10 sec; readout starts hidden
  assert.equal(ui.el('zoomPreset').textContent, '10 sec');
  assert.equal(ui.el('zoomReadout').hidden, true);

  // Drag zoom slider to 200 px/s -> visible window = 1000 / 200 = 5 sec
  const sliderFor5Sec = (Math.log2(200) + 3) / 0.13;
  ui.el('zoom').onpointerdown();
  assert.equal(ui.el('zoomReadout').hidden, false);
  ui.el('zoom').value = String(sliderFor5Sec);
  ui.el('zoom').oninput({ target: ui.el('zoom') });
  ui.el('zoom').onchange({ target: ui.el('zoom') });
  assert.equal(ui.el('zoomReadout').hidden, false);
  assert.equal(ui.el('zoomReadout').textContent, '5 sec');
  assert.equal(ui.el('zoomReadout').dataset.seconds, '5');

  // Clicking the readout copies 5 sec into the left button and hides the readout
  ui.el('zoomReadout').onclick();
  assert.equal(ui.el('zoomPreset').textContent, '5 sec');
  assert.equal(ui.el('zoomReadout').hidden, true);
  assert.equal(ui.read('zoomPresetSeconds'), 5);
  assert.match(ui.el('toast').textContent, /5 sec/);

  // Change zoom to a different level (e.g. 25 px/s -> 40 sec visible window)
  const sliderFor40Sec = (Math.log2(25) + 3) / 0.13;
  ui.el('zoom').value = String(sliderFor40Sec);
  ui.el('zoom').oninput({ target: ui.el('zoom') });
  near(ui.read('scale'), 25, 0.2);
  assert.equal(ui.el('zoomReadout').textContent, '40 sec');
  // Left button still says 5 sec
  assert.equal(ui.el('zoomPreset').textContent, '5 sec');

  // Click the left preset button -> resets zoom back to 5 sec visible window (scale = 1000 / 5 = 200 px/s)
  ui.el('zoomPreset').onclick();
  near(ui.read('scale'), 200, 0.1);
  near(ui.el('timelineScroll').clientWidth / ui.read('scale'), 5, 1e-3);
  assert.equal(ui.el('zoomReadout').hidden, true);

  // Adaptability: if viewport narrows to 800px (e.g. panels resized), clicking 5 sec sets scale = 800 / 5 = 160 px/s
  ui.el('timelineScroll').clientWidth = 800;
  ui.el('zoomPreset').onclick();
  near(ui.read('scale'), 160, 0.1);
  near(ui.el('timelineScroll').clientWidth / ui.read('scale'), 5, 1e-3);

  // Fractional seconds below 10s (e.g. 2.5 sec) and dismissal via Escape
  ui.el('timelineScroll').clientWidth = 1000;
  const sliderFor25Sec = (Math.log2(400) + 3) / 0.13; // 1000 / 400 = 2.5 sec
  ui.el('zoom').value = String(sliderFor25Sec);
  ui.el('zoom').oninput({ target: ui.el('zoom') });
  assert.equal(ui.el('zoomReadout').hidden, false);
  assert.equal(ui.el('zoomReadout').textContent, '2.5 sec');
  ui.press('Escape');
  assert.equal(ui.el('zoomReadout').hidden, true);

  // uiState persistence restores zoomPresetSeconds
  const saved = makeMultiTrackFixture();
  saved.uiState = { zoomPresetSeconds: 5 };
  const uiSaved = createV38Harness(saved, { viewportWidth: 1000 });
  assert.equal(uiSaved.el('zoomPreset').textContent, '5 sec');
  assert.equal(uiSaved.read('currentUiState().zoomPresetSeconds'), 5);

  // Chinese localization updates button and readout to 秒
  vm.runInContext("applyLanguage('zh')", uiSaved.context);
  assert.equal(uiSaved.el('zoomPreset').textContent, '5 秒');
  uiSaved.el('zoom').value = String(sliderFor5Sec);
  uiSaved.el('zoom').oninput({ target: uiSaved.el('zoom') });
  assert.equal(uiSaved.el('zoomReadout').textContent, '5 秒');
});

test('Version bump: all version locations updated to 3.8.x', () => {
  assert.match(infoPlist, /<key>CFBundleShortVersionString<\/key><string>(?:3\.(?:8|9)|4\.\d+)\.\d+<\/string>/);
  assert.match(buildAppSh, /VERSION="\$\{PODCAST_VERSION:-(?:3\.(?:8|9)|4\.\d+)\.\d+\}"/);
  assert.match(packageDmgSh, /VERSION="\$\{PODCAST_VERSION:-(?:3\.(?:8|9)|4\.\d+)\.\d+\}"/);
  assert.match(appSwift, /"(?:3\.(?:8|9)|4\.\d+)\.\d+"/);
  assert.match(projectStoreSwift, /studioVersion = "(?:3\.(?:8|9)|4\.\d+)\.\d+"/);
});
