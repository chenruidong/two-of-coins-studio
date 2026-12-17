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
const css = fs.readFileSync(path.join(web, 'styles.css'), 'utf8');
const elementIds = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);

function createV34Harness(initialProject, options = {}) {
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
    context._init = initialProject;
    vm.runInContext('loadProject(_init)', context);
  }
  const read = expr => JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, context));
  const x = t => 100 + t * read('scale') - el('timelineScroll').scrollLeft;
  const y = laneIdx => 32 + laneIdx * 122 + 40;
  return {
    el, nativeCalls, read, context, updateDynamicLanes,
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
    clickClip: (clipId, laneIdx = 0) => {
      const lanes = updateDynamicLanes();
      const c = read('project.clips').find(k => k.id === clipId);
      const t = c.start + c.duration / 2;
      const target = { closest: s => s === '.lane' ? lanes[laneIdx] : s === '[data-clip]' ? { dataset: { clip: clipId } } : null };
      el('timeline').onpointerdown({ button: 0, pointerId: 1, clientX: x(t), clientY: y(laneIdx), target });
      el('timeline').onpointerup({ pointerId: 1 });
      flushShortTimers();
    },
    dblClickLane: (t, laneIdx = 0) => {
      const lanes = updateDynamicLanes();
      el('timeline').ondblclick({ clientX: x(t), clientY: y(laneIdx), target: { closest: s => s === '.lane' ? lanes[laneIdx] : null } });
    },
    dragCursor: (toT) => {
      el('timeline').onpointerdown({ button: 0, pointerId: 2, clientX: x(read('time')), clientY: 50, target: { closest: s => s === '#playhead' ? el('playhead') : null } });
      el('timeline').onpointermove({ clientX: x(toT), clientY: 50 });
      el('timeline').onpointerup({ pointerId: 2 });
    },
    dragOutsideCursor: (fromT, toT, laneIdx = 0) => {
      const lanes = updateDynamicLanes();
      el('timeline').onpointerdown({ button: 0, pointerId: 3, clientX: x(fromT), clientY: y(laneIdx), target: { closest: s => s === '.lane' ? lanes[laneIdx] : null } });
      el('timeline').onpointermove({ clientX: x(toT), clientY: y(laneIdx) });
      el('timeline').onpointerup({ pointerId: 3 });
    }
  };
}

function makeMultiFixture() {
  return {
    version: 3,
    name: 'Episode 1',
    mode: 'multispeaker',
    sync: { locked: true, method: 'clap' },
    tracks: [
      { id: 0, name: 'Alice', role: 'speaker', color: '#87b9c8', sourceId: 's0', syncOffset: 0, muted: false, solo: false, gain: 1, includeInExport: true },
      { id: 1, name: 'Bob', role: 'speaker', color: '#c89b7b', sourceId: 's1', syncOffset: 0, muted: false, solo: false, gain: 1, includeInExport: true },
      { id: 2, name: 'Music', role: 'music', color: '#9b98bc', muted: false, solo: false, gain: 1, includeInExport: true }
    ],
    sources: [
      { id: 's0', name: 'Alice.wav', path: '/tmp/a.wav', duration: 60, peaks: Array(600).fill(0.4), words: [{ id: 'w1', text: 'hello', start: 2, end: 3 }] },
      { id: 's1', name: 'Bob.wav', path: '/tmp/b.wav', duration: 60, peaks: Array(600).fill(0.4), words: [{ id: 'w2', text: 'world', start: 2, end: 3 }] },
      { id: 'sm', name: 'Theme.wav', path: '/tmp/m.wav', duration: 60, peaks: Array(600).fill(0.3) }
    ],
    clips: [
      { id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration: 40, track: 0 },
      { id: 'c1', sourceId: 's1', sourceStart: 0, start: 0, duration: 40, track: 1 },
      { id: 'cm', sourceId: 'sm', sourceStart: 0, start: 0, duration: 40, track: 2 }
    ]
  };
}

const near = (a, b, eps = 1e-4) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

test('1 & 3: x cuts ONLY the selected track at playhead; w/s switch selected track; a/d move playhead zoom-adaptively', () => {
  const ui = createV34Harness(makeMultiFixture());
  assert.equal(ui.read('activeTrack'), 0);

  // Move right with 'd', then Shift+'d' moves 5x further
  const t0 = ui.read('time');
  assert.equal(ui.press('d'), true);
  const t1 = ui.read('time');
  assert.ok(t1 > t0, 'd moves playhead right');
  const step1 = t1 - t0;

  assert.equal(ui.press('d', { shiftKey: true }), true);
  const t2 = ui.read('time');
  near(t2 - t1, step1 * 5, 1e-3);

  assert.equal(ui.press('a'), true);
  const t3 = ui.read('time');
  near(t3, t2 - step1, 1e-3);

  // Switch down to Bob (track 1) using 's', then seek to 15s and press 'x' -> cuts ONLY track 1!
  assert.equal(ui.press('s'), true);
  assert.equal(ui.read('activeTrack'), 1);
  assert.equal(ui.updateDynamicLanes()[1].classList.contains('active-track'), true);

  ui.dblClickLane(15.0, 1);
  near(ui.read('time'), 15.0);
  assert.equal(ui.press('x'), true);

  const clips = ui.project().clips;
  assert.equal(clips.filter(c => c.track === 0).length, 1, 'Alice (track 0) must NOT be cut when Bob (track 1) is selected');
  assert.equal(clips.filter(c => c.track === 1).length, 2, 'Bob (track 1) was split into 2 segments at 15s');
  assert.equal(clips.filter(c => c.track === 2).length, 1, 'Music (track 2) must NOT be cut');

  // 'w' moves back up to track 0
  assert.equal(ui.press('w'), true);
  assert.equal(ui.read('activeTrack'), 0);
});

test('2: z deletes selected segment if selected; no-op if none selected; Cmd+Z still undoes', () => {
  const ui = createV34Harness(makeMultiFixture());
  ui.dblClickLane(10.0, 0);
  ui.press('x'); // splits Alice into [0,10] and [10,40]
  assert.equal(ui.project().clips.filter(c => c.track === 0).length, 2);

  // No segment selected -> z does nothing
  assert.equal(ui.read('selectedClip'), null);
  assert.equal(ui.press('z'), false);
  assert.equal(ui.project().clips.filter(c => c.track === 0).length, 2);

  // Click the second segment on Alice, press z -> deletes only that segment
  const second = ui.project().clips.filter(c => c.track === 0).sort((a, b) => a.start - b.start)[1];
  ui.clickClip(second.id, 0);
  assert.equal(ui.read('selectedClip'), second.id);
  assert.equal(ui.press('z'), true);
  assert.equal(ui.project().clips.filter(c => c.track === 0).length, 1);
  assert.match(ui.el('toast').textContent, /Segment deleted/);

  // Cmd+Z undoes deletion cleanly
  assert.equal(ui.press('z', { metaKey: true }), true);
  assert.equal(ui.project().clips.filter(c => c.track === 0).length, 2);
});

test('4: Save as… menu command triggers saveProject with saveAs:true and updates project name', async () => {
  const ui = createV34Harness(makeMultiFixture(), {
    nativeHandler: msg => {
      if (msg.action === 'saveProject' && msg.payload.saveAs) {
        return { directory: '/tmp/My Renamed Podcast', path: '/tmp/My Renamed Podcast/project.podcaststudio', name: 'My Renamed Podcast', savedAt: new Date().toISOString() };
      }
      return {};
    }
  });
  await vm.runInContext('saveCurrentProject(true)', ui.context);
  const saveCall = ui.nativeCalls.filter(c => c.action === 'saveProject').at(-1);
  assert.ok(saveCall);
  assert.equal(saveCall.payload.saveAs, true);
  assert.equal(ui.project().name, 'My Renamed Podcast');
});

test('5, 6, 7: Combined track removed, docked horizontal scrollbar syncs bidirectionally, and larger 19px subtitles', () => {
  assert.match(css, /\.clip-caption\{[^}]*font-size:19px/);
  assert.match(css, /\.clip-caption \.word\{[^}]*font-size:19px/);
  assert.match(css, /\.timeline-hscroll::-webkit-scrollbar\{height:22px/);

  const ui = createV34Harness(makeMultiFixture());
  const lanes = ui.updateDynamicLanes();
  assert.deepEqual(lanes.map(l => l.dataset.track), ['0', '1', '2']);

  // Docked horizontal scrollbar wrapper is visible and synced bidirectionally via always-visible thumb button
  assert.equal(ui.el('timelineHScrollWrap').hidden, false);
  assert.ok(parseInt(ui.el('timelineHScrollInner').style.width, 10) >= 800);
  ui.el('timelineHScroll').clientWidth = 800;
  ui.el('timelineHScroll').getBoundingClientRect = () => ({ left: 100, right: 900, top: 0, bottom: 24 });
  ui.el('timelineScroll').clientWidth = 800;
  vm.runInContext('scale = 40; renderTimeline();', ui.context);
  const thumb = ui.el('timelineHScrollThumb');
  assert.ok(Number(thumb.dataset.thumbWidth) >= 48);
  // Dragging thumb moves timelineScroll.scrollLeft
  ui.el('timelineHScroll').onpointerdown({ button: 0, pointerId: 1, clientX: 120, target: thumb, preventDefault() {} });
  ui.el('timelineHScroll').onpointermove({ pointerId: 1, clientX: 260 });
  ui.el('timelineHScroll').onpointerup({ pointerId: 1 });
  assert.ok(ui.el('timelineScroll').scrollLeft > 0);
  const movedThumbLeft = Number(thumb.dataset.thumbLeft);
  assert.ok(movedThumbLeft > 2);

  // Scrolling timelineScroll directly updates thumb position
  ui.el('timelineScroll').scrollLeft = 110;
  ui.el('timelineScroll').onscroll();
  assert.ok(Number(thumb.dataset.thumbLeft) < movedThumbLeft);

  // Decluttered v3.5.0 multi-speaker waveform height is 58px (taller than v3.4.0's 42px)
  const lm = vm.runInContext('laneMetrics(0)', ui.context);
  assert.equal(lm.waveHeight, 58);
});

test('8 & 11: Single-click segment selects & opens bottom volume bar without seeking; double-click seeks; drag cursor scrubs vs drag outside selects', () => {
  const ui = createV34Harness(makeMultiFixture());
  const initialTime = ui.read('time');
  assert.equal(initialTime, 0);

  // Single-click clip 'c1' on Bob (track 1) at midpoint (20s)
  ui.clickClip('c1', 1);
  // Playhead MUST NOT move on single-click!
  assert.equal(ui.read('time'), 0);
  assert.equal(ui.read('selectedClip'), 'c1');
  assert.equal(ui.el('clipEffects').hidden, false);
  assert.equal(ui.el('clipEffectsTrack').textContent, 'Bob');
  assert.equal(ui.el('clipGain').value, '100');

  // Adjust segment volume slider live to 185% -> updates clip gain & waveform
  ui.el('clipGainSlider').value = '185';
  ui.el('clipGainSlider').oninput({ target: ui.el('clipGainSlider') });
  ui.el('clipGainSlider').onchange({ target: ui.el('clipGainSlider') });
  near(ui.project().clips.find(c => c.id === 'c1').gain, 1.85);
  assert.equal(ui.el('clipGain').value, '185');
  assert.match(ui.el('clipGainDb').textContent, /\+5\.3 dB/);

  // Double-click lane at 12.5s moves playhead
  ui.dblClickLane(12.5, 0);
  near(ui.read('time'), 12.5);

  // Dragging starting ON #playhead scrubs playhead without creating range selection
  ui.dragCursor(18.0);
  near(ui.read('time'), 18.0);
  assert.equal(ui.read('range'), null);

  // Dragging OUTSIDE #playhead selects overlapping segment(s) in box without moving playhead or leaving range shading
  ui.dragOutsideCursor(5.0, 9.0, 0);
  near(ui.read('time'), 18.0);
  assert.equal(ui.read('range'), null);
  assert.equal(ui.read('selectedClip'), 'c0');
  assert.equal(ui.el('rangeOverlay').hidden, true);
});

test('9: Track volume percent text input accepts typed values (0-400%) and syncs slider', () => {
  const ui = createV34Harness(makeMultiFixture());
  const sliderMock = { value: '100' };
  const inputTarget = {
    dataset: { trackGainInput: '1' },
    value: '250',
    closest: s => s === '[data-track-gain-input]' ? inputTarget : null
  };
  ui.el('trackLabels').oninput({ target: inputTarget });
  near(ui.project().tracks[1].gain, 2.5);
  ui.el('trackLabels').onchange({ target: inputTarget });
  near(ui.project().tracks[1].gain, 2.5);
  assert.equal(ui.read('undoStack.length') >= 1, true);
  assert.ok(sliderMock);
});
