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
const elementIds = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
const near = (a, b, eps = 1e-3) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

function createV35Harness(initialProject, options = {}) {
  const callbacks = new Map();
  const canvas = () => ({ style: {}, getContext: () => ({ scale() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, clearRect() {} }) });
  function makeNode(tag = 'div') {
    const classes = new Set();
    return {
      tagName: tag.toUpperCase(),
      value: '', checked: false, textContent: '', hidden: false, disabled: false,
      style: {}, dataset: {}, clientWidth: 800, scrollLeft: 0, children: [], attributes: {},
      offsetWidth: 240, offsetHeight: 140,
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
            else if (message.action === 'play') result = { duration: 40, time: message.payload.time || 0, playing: true, rate: message.payload.rate || 1, playbackId: message.payload.playbackId };
            else if (message.action === 'setRate') result = { rate: message.payload.rate };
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
    el, nativeCalls, read, context, updateDynamicLanes, flushShortTimers,
    project: () => read('project'),
    menu: cmd => windowObj.nativeEvent('command', { command: cmd }),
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
    clickClip: (clipId, laneIdx = 0) => {
      const lanes = updateDynamicLanes();
      const c = read('project.clips').find(k => k.id === clipId);
      const t = c.start + c.duration / 2;
      const target = { closest: s => s === '.lane' ? lanes[laneIdx] : s === '[data-clip]' ? { dataset: { clip: clipId } } : null };
      el('timeline').onpointerdown({ button: 0, pointerId: 1, clientX: x(t), clientY: y(laneIdx), detail: 1, target });
      el('timeline').onpointerup({ pointerId: 1 });
      flushShortTimers();
    },
    fullDoubleClickLane: (t, laneIdx = 0, clipId = null) => {
      const lanes = updateDynamicLanes();
      const target = { closest: s => s === '.lane' ? lanes[laneIdx] : (clipId && s === '[data-clip]') ? { dataset: { clip: clipId } } : null };
      el('timeline').onpointerdown({ button: 0, pointerId: 1, clientX: x(t), clientY: y(laneIdx), detail: 1, target });
      el('timeline').onpointerup({ pointerId: 1 });
      el('timeline').onpointerdown({ button: 0, pointerId: 1, clientX: x(t), clientY: y(laneIdx), detail: 2, target });
      el('timeline').onpointerup({ pointerId: 1 });
      el('timeline').ondblclick({ clientX: x(t), clientY: y(laneIdx), target });
      flushShortTimers();
    },
    dragMoveBar: (clipId, deltaSec) => {
      const c = read('project.clips').find(k => k.id === clipId);
      const grabT = c.start + c.duration / 2;
      const barTarget = { closest: s => s === '[data-clip-move-bar]' ? { dataset: { clipMoveBar: clipId } } : null };
      el('timeline').onpointerdown({ button: 0, pointerId: 5, clientX: x(grabT), clientY: 40, target: barTarget });
      el('timeline').onpointermove({ clientX: x(grabT + deltaSec), clientY: 40 });
      el('timeline').onpointerup({ pointerId: 5 });
    },
    laneHtml: (laneIdx = 0) => updateDynamicLanes()[laneIdx].children.map(c => c.innerHTML).join('')
  };
}

function makeLockedMultiFixture() {
  return {
    version: 3,
    name: 'Episode 35',
    mode: 'multispeaker',
    sync: { locked: true, method: 'zoom', referenceSourceId: 'sZ' },
    tracks: [
      { id: 0, name: 'Alice', role: 'speaker', color: '#87b9c8', sourceId: 'sA', syncOffset: 0, muted: false, solo: false, gain: 1, includeInExport: true },
      { id: 1, name: 'Bob', role: 'speaker', color: '#c89b7b', sourceId: 'sB', syncOffset: 0, muted: false, solo: false, gain: 1, includeInExport: true },
      { id: 2, name: 'Zoom Reference', role: 'reference', color: '#889499', sourceId: 'sZ', syncOffset: 0, muted: true, solo: false, gain: 1, includeInExport: false },
      { id: 3, name: 'Music', role: 'music', color: '#9b98bc', muted: false, solo: false, gain: 1, includeInExport: true }
    ],
    sources: [
      { id: 'sA', name: 'Alice.wav', path: '/tmp/a.wav', duration: 60, peaks: Array(600).fill(0.4), words: [{ id: 'w1', text: '你好', start: 2, end: 2.5 }] },
      { id: 'sB', name: 'Bob.wav', path: '/tmp/b.wav', duration: 60, peaks: Array(600).fill(0.4), words: [{ id: 'w2', text: '世界', start: 4, end: 4.5 }] },
      { id: 'sZ', name: 'Zoom.m4a', path: '/tmp/z.m4a', duration: 60, peaks: Array(600).fill(0.3) },
      { id: 'sUnused', name: 'UnusedTake.wav', path: '/tmp/unused.wav', duration: 15, peaks: Array(150).fill(0.2) }
    ],
    clips: [
      { id: 'a1', sourceId: 'sA', sourceStart: 0, start: 0, duration: 8, track: 0 },
      { id: 'a2', sourceId: 'sA', sourceStart: 12, start: 12, duration: 6, track: 0 },
      { id: 'a3', sourceId: 'sA', sourceStart: 24, start: 24, duration: 16, track: 0 },
      { id: 'b1', sourceId: 'sB', sourceStart: 0, start: 0, duration: 40, track: 1 },
      { id: 'z1', sourceId: 'sZ', sourceStart: 0, start: 0, duration: 40, track: 2 }
    ]
  };
}

test('Reqs 1, 2, 3: top editor chrome deleted; Add track and Collapse dead air moved to left sidebar below Import music', () => {
  assert.doesNotMatch(html, /class="project-heading"|class="timeline-top"/);
  assert.doesNotMatch(html, /id="(projectName|saveState|selectTool|moveTool|editTrack|preprocessBtn|preprocessPill|syncLockBar|openSyncDialog|trimPreRoll|timelineGuide)"/);
  const asideMatch = html.match(/<aside class="library">([\s\S]*?)<\/aside>/);
  assert.ok(asideMatch, 'Left library aside exists');
  const libHtml = asideMatch[1];
  const importMusicPos = libHtml.indexOf('id="importMusic"');
  const addTrackPos = libHtml.indexOf('id="addTrack"');
  const collapsePos = libHtml.indexOf('id="collapseDeadAir"');
  assert.ok(importMusicPos >= 0 && addTrackPos > importMusicPos && collapsePos > addTrackPos,
    'Add track and Collapse dead air must be placed in left sidebar below Import music');
});

test('Req 4: Help dropdown includes Show Cheatsheet and opens cheatsheet dialog with all shortcuts', () => {
  assert.match(appSwift, /NSMenu\(title: StudioLanguage\.text\("Help"\)\)/);
  assert.match(appSwift, /Show Cheatsheet/);
  assert.match(appSwift, /showCheatsheetCommand/);
  assert.match(appSwift, /NSApp\.helpMenu = helpMenu/);

  const ui = createV35Harness(makeLockedMultiFixture());
  assert.equal(ui.el('cheatsheetDialog').open, undefined);
  ui.menu('cheatsheet');
  assert.equal(ui.el('cheatsheetDialog').open, true);
  assert.match(html, /<kbd>Q<\/kbd>/);
  assert.match(html, /<kbd>E<\/kbd>/);
  assert.match(html, /<kbd>T<\/kbd>/);
  assert.match(html, /<kbd>X<\/kbd>/);
  assert.match(html, /<kbd>Z<\/kbd>/);
  ui.el('cheatsheetClose').onclick();
  assert.equal(ui.el('cheatsheetDialog').open, false);
});

test('Req 5: Hide transcript panel to the right with restore arrow and T keyboard shortcut', () => {
  const ui = createV35Harness(makeLockedMultiFixture());
  assert.equal(ui.el('transcriptPanel').hidden, false);
  assert.equal(ui.el('showTranscript').hidden, true);

  ui.el('hideTranscript').onclick();
  assert.equal(ui.el('transcriptPanel').hidden, true);
  assert.equal(ui.el('showTranscript').hidden, false);
  assert.equal(ui.el('workspace').classList.contains('transcript-hidden'), true);

  ui.el('showTranscript').onclick();
  assert.equal(ui.el('transcriptPanel').hidden, false);
  assert.equal(ui.el('showTranscript').hidden, true);
  assert.equal(ui.el('workspace').classList.contains('transcript-hidden'), false);

  assert.equal(ui.press('t'), true);
  assert.equal(ui.el('transcriptPanel').hidden, true);
  assert.equal(ui.press('t'), true);
  assert.equal(ui.el('transcriptPanel').hidden, false);
});

test('Req 6: Speed slider coupled with E (+0.1x) and Q (-0.1x) shortcuts taking effect immediately', async () => {
  const ui = createV35Harness(makeLockedMultiFixture());
  await ui.el('play').onclick();
  await new Promise(r => setTimeout(r, 10));

  assert.equal(ui.el('rate').value, '1');
  assert.equal(ui.el('rateValue').textContent, '1.0×');

  assert.equal(ui.press('e'), true);
  assert.equal(ui.el('rate').value, '1.1');
  assert.equal(ui.el('rateValue').textContent, '1.1×');
  assert.equal(ui.nativeCalls.filter(c => c.action === 'setRate').at(-1).payload.rate, 1.1);

  assert.equal(ui.press('e'), true);
  assert.equal(ui.el('rate').value, '1.2');
  assert.equal(ui.el('rateValue').textContent, '1.2×');
  assert.equal(ui.nativeCalls.filter(c => c.action === 'setRate').at(-1).payload.rate, 1.2);

  assert.equal(ui.press('q'), true);
  assert.equal(ui.el('rate').value, '1.1');
  assert.equal(ui.el('rateValue').textContent, '1.1×');
  assert.equal(ui.nativeCalls.filter(c => c.action === 'setRate').at(-1).payload.rate, 1.1);

  // Clamp at bounds 0.5 and 2.0
  for (let i = 0; i < 20; i++) ui.press('q');
  assert.equal(ui.el('rate').value, '0.5');
  assert.equal(ui.el('rateValue').textContent, '0.5×');

  for (let i = 0; i < 20; i++) ui.press('e');
  assert.equal(ui.el('rate').value, '2');
  assert.equal(ui.el('rateValue').textContent, '2.0×');
});

test('Req 7: Right-click context menu in resource library deletes unused items only and blocks in-use items', () => {
  const ui = createV35Harness(makeLockedMultiFixture());

  // In-use speaker source & Zoom reference source cannot be deleted
  assert.equal(core.isSourceInUse(ui.project(), 'sA'), true);
  assert.equal(core.isSourceInUse(ui.project(), 'sZ'), true);
  assert.equal(core.isSourceInUse(ui.project(), 'sUnused'), false);
  assert.throws(() => core.deleteSource(ui.project(), 'sA'), /currently used/);
  assert.throws(() => core.deleteSource(ui.project(), 'sZ'), /currently used/);

  // Right-click in-use source -> context menu shows disabled delete button
  ui.el('sources').oncontextmenu({
    clientX: 120, clientY: 220, preventDefault() {},
    target: { closest: s => s === '[data-source]' ? { dataset: { source: 'sA' } } : null }
  });
  assert.equal(ui.el('sourceContextMenu').hidden, false);
  assert.match(ui.el('sourceContextMenu').innerHTML, /data-source-action="delete" disabled/);

  // Right-click unused source -> context menu shows enabled delete button and removes from library
  ui.el('sources').oncontextmenu({
    clientX: 120, clientY: 280, preventDefault() {},
    target: { closest: s => s === '[data-source]' ? { dataset: { source: 'sUnused' } } : null }
  });
  assert.equal(ui.el('sourceContextMenu').hidden, false);
  assert.doesNotMatch(ui.el('sourceContextMenu').innerHTML, /data-source-action="delete" disabled/);

  ui.el('sourceContextMenu').onclick({
    target: { closest: s => s === '[data-source-action]' ? { dataset: { sourceAction: 'delete' }, disabled: false } : null }
  });
  assert.equal(ui.project().sources.some(s => s.id === 'sUnused'), false);
  assert.equal(ui.el('sourceContextMenu').hidden, true);

  // Undo restores the deleted unused source
  ui.menu('undo');
  assert.equal(ui.project().sources.some(s => s.id === 'sUnused'), true);
});

test('Req 8: Transcript export supports .txt and makes it default across UI, core, and Swift', async () => {
  assert.match(html, /<option value="txt" selected data-i18n="TXT">TXT<\/option>/);
  assert.match(appSwift, /\["txt", "srt", "vtt"\]\.contains\(format\)/);
  assert.match(appSwift, /UTType\.plainText/);

  const multi = makeLockedMultiFixture();
  const txt = core.exportSubtitles(core.projectWords(multi), 'txt', multi.tracks);
  assert.equal(txt, 'Alice: 你好\n\nBob: 世界\n');

  // Single speaker plain text has no SRT timestamps and no HTML escaping
  const singleWords = [
    { text: 'Q&A', start: 0, end: 0.5, track: 0, sourceId: 's', _index: 0, sourceWordStart: 0, sourceWordEnd: 0.5 },
    { text: 'time.', start: 0.6, end: 1.0, track: 0, sourceId: 's', _index: 1, sourceWordStart: 0.6, sourceWordEnd: 1.0 },
    { text: '你', start: 2.5, end: 2.7, track: 0, sourceId: 's', _index: 2, sourceWordStart: 2.5, sourceWordEnd: 2.7 },
    { text: '好。', start: 2.7, end: 3.0, track: 0, sourceId: 's', _index: 3, sourceWordStart: 2.7, sourceWordEnd: 3.0 }
  ];
  assert.equal(core.exportSubtitles(singleWords, 'txt'), 'Q&A time.\n你好。\n');

  const ui = createV35Harness(multi);
  await ui.el('exportSubtitles').onclick();
  const call = ui.nativeCalls.filter(c => c.action === 'exportSubtitles').at(-1);
  assert.equal(call.payload.format, 'txt');
  assert.equal(call.payload.text, 'Alice: 你好\n\nBob: 世界\n');
});

test('Reqs 9 & 10: Single-click ruler does not seek; double-click anywhere moves cursor without changing selection state', () => {
  const ui = createV35Harness(makeLockedMultiFixture());
  ui.clickClip('a2', 0);
  assert.equal(ui.read('activeTrack'), 0);
  assert.equal(ui.read('selectedClip'), 'a2');
  assert.equal(ui.read('time'), 0);

  // Single-clicking the ruler MUST NOT move the playhead
  const scale = ui.read('scale');
  ui.el('timeline').onpointerdown({
    button: 0, pointerId: 2, clientX: 100 + 10 * scale, clientY: 10,
    target: { closest: s => s === '.ruler' ? ui.el('ruler') : null }
  });
  ui.el('timeline').onpointerup({ pointerId: 2 });
  assert.equal(ui.read('time'), 0, 'Single-click on ruler must not move cursor');
  assert.equal(ui.read('selectedClip'), 'a2');

  // Full double-click on Bob's lane (track 1) moves cursor to 20s WITHOUT changing activeTrack or selectedClip!
  ui.fullDoubleClickLane(20.0, 1, 'b1');
  near(ui.read('time'), 20.0);
  assert.equal(ui.read('activeTrack'), 0, 'Double-clicking track 1 to move cursor must NOT change activeTrack');
  assert.equal(ui.read('selectedClip'), 'a2', 'Double-clicking track 1 to move cursor must NOT change selectedClip');

  // Double-clicking empty space in #timelineScroll below lanes also moves cursor without changing selection
  ui.el('timelineScroll').ondblclick({
    clientX: 100 + 5.5 * scale, clientY: 450,
    target: { closest: () => null }
  });
  near(ui.read('time'), 5.5);
  assert.equal(ui.read('activeTrack'), 0);
  assert.equal(ui.read('selectedClip'), 'a2');

  // Moving cursor via A/D keys preserves selection state
  ui.press('d');
  assert.ok(ui.read('time') > 5.5);
  assert.equal(ui.read('activeTrack'), 0);
  assert.equal(ui.read('selectedClip'), 'a2');
});

test('Req 11: Selected segment shows top-center draggable bar that moves segment in time even on locked tracks', () => {
  const ui = createV35Harness(makeLockedMultiFixture());
  ui.clickClip('a2', 0); // a2 is [12, 18] between a1 [0, 8] and a3 [24, 40] on LOCKED track 0
  const html0 = ui.laneHtml(0);
  assert.match(html0, /class="clip-move-bar" data-clip-move-bar="a2"/);

  // Drag top-center bar left by -2.5s (to 9.5s, inside the [8, 24] gap)
  ui.dragMoveBar('a2', -2.5);
  const afterLeft = ui.project();
  const a2Moved = afterLeft.clips.find(c => c.id === 'a2');
  near(a2Moved.start, 9.5, 0.05);
  assert.equal(a2Moved.manualPosition, true);
  // Neighbor clips on locked track 0 stay untouched!
  near(afterLeft.clips.find(c => c.id === 'a1').start, 0);
  near(afterLeft.clips.find(c => c.id === 'a3').start, 24);
  assert.doesNotThrow(() => core.validate(afterLeft));

  // Dragging too far left into a1 [0, 8] clamps cleanly to 8.0 without overlapping a1
  ui.dragMoveBar('a2', -5.0);
  const clamped = ui.project();
  near(clamped.clips.find(c => c.id === 'a2').start, 8.0, 0.05);
  assert.doesNotThrow(() => core.validate(clamped));

  // Cut review preserves manually positioned clips on locked tracks
  const reviewed = review.create(clamped, [{
    label: 'cut', reason: 'test',
    ranges: [{ start: 9.0, end: 10.0, track: 0, clipId: 'a2' }]
  }]);
  assert.doesNotThrow(() => review.validate(reviewed));
  assert.ok(reviewed.clips.some(c => c.track === 0 && Math.abs(c.start - 8.0) < 0.05));

  // Swift validateProject honors manualPosition (shared in ProjectValidator.swift)
  const validatorSwift = fs.readFileSync(path.join(__dirname, '../Sources/TwoOfCoinsStudio/ProjectValidator.swift'), 'utf8');
  assert.match(validatorSwift, /data\["manualPosition"\]/);
  assert.match(validatorSwift, /if !entry\.manualPosition/);
});

test('Req 12: Single-track silence detection & removal shows editable threshold and keep-gap and shortens silences cleanly', () => {
  // Build a 10s single-track recording (100 peaks/sec = 1000 bins):
  // Speech [1.0..2.5] (amp 0.5), long silence [2.5..6.5] (4.0s, amp 0.002), speech [6.5..8.0] (amp 0.5), trailing silence [8.0..10.0] (2.0s)
  const peaks = Array(1000).fill(0.002);
  for (let i = 100; i < 250; i++) peaks[i] = 0.5;
  for (let i = 650; i < 800; i++) peaks[i] = 0.5;
  const singleProj = {
    version: 3,
    name: 'Exported Episode',
    sources: [{ id: 's0', name: 'Final.wav', path: '/tmp/final.wav', duration: 10, peaks }],
    clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration: 10, track: 0 }]
  };

  // Hidden in multi-speaker mode
  const multiUi = createV35Harness(makeLockedMultiFixture());
  assert.equal(multiUi.el('silenceRemovalPanel').hidden, true);

  // Shown in single-track mode with editable defaults (-40 dB, 0.35 s)
  const ui = createV35Harness(singleProj);
  assert.equal(ui.el('silenceRemovalPanel').hidden, false);
  assert.equal(ui.el('silenceThresholdDb').value, '-40');
  assert.equal(ui.el('silenceKeepGap').value, '0.35');

  // Edit keepGap to 0.40s and run Remove silence
  ui.el('silenceKeepGap').value = '0.40';
  ui.el('removeSilenceBtn').onclick();

  const after = ui.project();
  // Leading 1.0s -> 0.40s (cut 0.60s), interior 4.0s -> 0.40s (cut 3.60s), trailing 2.0s -> 0.40s (cut 1.60s)
  // Total remaining = 10.0 - 5.8 = 4.2s
  near(core.duration(after), 4.2, 0.05);
  assert.doesNotThrow(() => core.validate(after));

  // Running again with same settings is idempotent (no remaining silence > 0.40s)
  const beforeSecond = JSON.stringify(after);
  ui.el('removeSilenceBtn').onclick();
  assert.equal(JSON.stringify(ui.project()), beforeSecond);

  // Undo restores full 10s recording
  ui.menu('undo');
  near(core.duration(ui.project()), 10.0, 0.01);
});

test('Req 13 & 14: Zoomed-out Chinese subtitles show first few chars + ellipsis without vertical lines or blue bar artifacts, and UI sizes are larger', () => {
  // CSS has NO inset 1px left line on words, and .word.compact stays 4px at bottom AFTER .word 44px height rule
  assert.doesNotMatch(css, /inset 1px 0 #94c2cd42/);
  const wordHeightIdx = css.indexOf('.clip-caption .word{height:44px');
  const compactHeightIdx = css.indexOf('.clip-caption .word.compact{height:4px');
  assert.ok(wordHeightIdx > 0 && compactHeightIdx > wordHeightIdx, '.word.compact height:4px must come after .word height:44px');

  // Larger tracks, subtitles, and track labels (Req 14)
  assert.match(css, /\.lane\{height:164px/);
  assert.match(css, /\.tracks-container\.multispeaker \.lane\{height:142px/);
  assert.match(css, /\.clip-caption\{[^}]*height:44px[^}]*font-size:19px/);
  assert.match(css, /\.track-labels,\.tracks-container\.multispeaker \.track-labels\{width:192px/);

  // Zoomed-out Chinese subtitles: show first few chars + "..." with ZERO ordinary .compact vertical bars!
  const chars = ['你', '是', '一', '个', '很', '好', '的', '朋', '友', '吧'];
  const p = {
    version: 3,
    name: 'ZH Subtitles',
    sources: [{
      id: 's0', name: 'zh.wav', path: '/tmp/zh.wav', duration: 20, peaks: Array(200).fill(0.4),
      words: chars.map((ch, i) => ({ id: String(i), text: ch, start: i * 0.15, end: (i + 1) * 0.15 }))
    }],
    clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration: 20, track: 0 }]
  };
  const ui = createV35Harness(p);
  // Set zoom to 40 px/s -> 10 chars span 1.5s = 60px (cannot fit all 10 chars at 19px each!)
  vm.runInContext('scale = 40; renderTimeline();', ui.context);
  const laneHtml = ui.laneHtml(0);
  assert.match(laneHtml, /class="caption-ellipsis"[^>]*>\.\.\.<\/span>/, 'Zoomed-out Chinese subtitles must show three-dot ellipsis');
  assert.doesNotMatch(laneHtml, /class="word compact"/, 'Ordinary omitted Chinese chars must NOT render as .compact vertical bars');
  assert.match(laneHtml, />你<\/button>/, 'First character of dense cluster must be visible');
  assert.match(laneHtml, />是<\/button>/, 'At least two characters of dense cluster must be visible');
});
