const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const web = path.join(__dirname, '../Resources/web');
const core = require(path.join(web, 'core.js'));
const review = require(path.join(web, 'review.js'));
const cutTiming = require(path.join(web, 'cut-timing.js'));
const i18n = require(path.join(web, 'i18n.js'));
const html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(web, 'styles.css'), 'utf8');
const appSource = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
const elementIds = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);

const near = (a, b, eps = 1.5, msg) => assert.ok(Math.abs(a - b) <= eps, msg || `${a} !~= ${b}`);

function makeFixture() {
  const source = {
    id: 's0',
    name: 'Host.mp3',
    path: '/audio/host.mp3',
    duration: 200,
    peaks: Array(1000).fill(0.4),
    words: []
  };
  return core.prepareEditorProject({
    version: 3,
    name: 'Scrollbar Test',
    mode: 'single',
    sources: [source],
    tracks: [
      { id: 0, name: 'Voice', role: 'speaker', color: '#87b9c8', sourceId: 's0', gain: 1, muted: false, solo: false, includeInExport: true }
    ],
    clips: [
      { id: 'c1', sourceId: 's0', track: 0, start: 0, sourceStart: 0, duration: 200 }
    ]
  });
}

function createV388Harness(initialProject) {
  const callbacks = new Map();
  let capturedPointer = null;

  function makeClassList(node) {
    const classes = () => new Set((node.className || '').split(/\s+/).filter(Boolean));
    return {
      add(...names) { const s = classes(); names.forEach(n => s.add(n)); node.className = [...s].join(' '); },
      remove(...names) { const s = classes(); names.forEach(n => s.delete(n)); node.className = [...s].join(' '); },
      toggle(name, force) { const s = classes(); const on = force === undefined ? !s.has(name) : !!force; if (on) s.add(name); else s.delete(name); node.className = [...s].join(' '); return on; },
      contains(name) { return classes().has(name); }
    };
  }
  function makeCanvas() {
    const ctx = {
      save() {}, restore() {}, scale() {}, setTransform() {}, clearRect() {},
      beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fillRect() {},
      createLinearGradient() { return { addColorStop() {} }; }
    };
    return { style: {}, width: 0, height: 0, getContext: () => ctx };
  }
  function makeNode(tag = 'div') {
    const listeners = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      style: { setProperty(k, v) { this[k] = v; } },
      dataset: {},
      className: '',
      textContent: '',
      value: '',
      hidden: false,
      disabled: false,
      checked: false,
      scrollLeft: 0,
      scrollTop: 0,
      clientWidth: 800,
      offsetWidth: 800,
      offsetHeight: 24,
      children: [],
      attributes: {},
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k]; },
      removeAttribute(k) { delete this.attributes[k]; },
      setPointerCapture(id) { capturedPointer = id; },
      releasePointerCapture() {},
      addEventListener(type, fn) { listeners.set(type, fn); },
      dispatch(type, evt) { const fn = listeners.get(type); if (fn) fn(evt); },
      closest() { return null; },
      matches() { return false; },
      appendChild(child) { this.children.push(child); child.parentElement = this; return child; },
      insertBefore(child, ref) {
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        child.parentElement = this;
        return child;
      },
      remove() {
        if (this.parentElement) {
          const i = this.parentElement.children.indexOf(this);
          if (i >= 0) this.parentElement.children.splice(i, 1);
        }
      },
      querySelector: sel => sel === 'canvas' ? makeCanvas() : null,
      querySelectorAll: () => [],
      getContext: () => makeCanvas().getContext(),
      showModal() { this.open = true; },
      close() { this.open = false; },
      getBoundingClientRect() { return { left: 100, right: 900, top: 0, bottom: 24 }; },
      set innerHTML(v) { this.html = v; this.children = []; },
      get innerHTML() { return this.html || ''; }
    };
    node.classList = makeClassList(node);
    return node;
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
  el('cursorSnap').checked = true;
  el('segmentMagnet').checked = true;
  el('timelineScroll').clientWidth = 800;
  el('timelineHScroll').clientWidth = 800;
  el('timelineHScroll').getBoundingClientRect = () => ({ left: 100, right: 900, top: 400, bottom: 424 });

  const tracksContainer = makeNode();
  const document = {
    documentElement: { lang: 'en' },
    activeElement: null,
    getElementById: el,
    createElement: tag => makeNode(tag),
    addEventListener(type, fn) { callbacks.set(type, fn); },
    querySelector(sel) {
      if (sel === '.tracks-container') return tracksContainer;
      if (sel === '.workspace') return el('workspace');
      if (sel === '.library') return makeNode('aside');
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '.lane') return el('timeline').children.filter(c => c.className?.split(/\s+/).includes('lane'));
      return [];
    }
  };
  const windowObj = {
    document,
    innerWidth: 1400,
    innerHeight: 900,
    devicePixelRatio: 1,
    getSelection: () => ({ isCollapsed: true, rangeCount: 0, removeAllRanges() {} }),
    addEventListener() {}
  };
  const context = {
    window: windowObj,
    document,
    StudioCore: core,
    StudioReview: review,
    StudioCutTiming: cutTiming,
    StudioI18n: i18n,
    Math, Date, Number, String, Boolean, Array, Object, Set, Map, WeakMap, JSON, RegExp, Error, Promise, Float32Array, Int32Array, Uint16Array,
    setTimeout(fn) { return 1; },
    clearTimeout() {},
    requestAnimationFrame(fn) { fn(); },
    console
  };
  vm.createContext(context);
  vm.runInContext(appSource, context, { filename: 'app.js' });
  context.__initProject = initialProject;
  vm.runInContext('project = __initProject; scale = 20; renderedTracksSignature = ""; render();', context);

  return {
    el,
    capturedPointer: () => capturedPointer,
    run: code => vm.runInContext(code, context)
  };
}

test('v3.8.8: always-visible custom draggable scrollbar button replaces macOS auto-hiding overlay scrollbar', () => {
  // CSS disables native overlay scrollbar and styles explicit orange thumb button
  assert.match(css, /\.timeline-hscroll\{[^}]*overflow:hidden/);
  assert.match(css, /\.timeline-hscroll::-webkit-scrollbar\{[^}]*display:none/);
  assert.match(css, /\.timeline-hscroll-thumb\{[^}]*background:#ff5e1f/);
  assert.match(css, /\.timeline-hscroll-thumb\.dragging/);
  assert.match(html, /id="timelineHScrollThumb"/);

  const ui = createV388Harness(makeFixture());
  const bar = ui.el('timelineHScroll');
  const thumb = ui.el('timelineHScrollThumb');
  const sc = ui.el('timelineScroll');

  // At scale=20, 200s * 20 = 4000px (+ padding) >> 800px viewport -> scrollable!
  const metrics = ui.run('horizontalScrollMetrics()');
  assert.equal(metrics.scrollable, true);
  assert.ok(metrics.maxScroll >= 3200);
  assert.equal(thumb.classList.contains('full'), false);
  const initialWidth = Number(thumb.dataset.thumbWidth);
  assert.ok(initialWidth >= 48 && initialWidth < 300, `Proportional thumb width (${initialWidth}) should be visible and draggable`);
  near(Number(thumb.dataset.thumbLeft), 2, 0.5);

  // 1. Grab thumb button and drag right by 200px -> timelineScroll.scrollLeft moves proportionally & preserves grab offset!
  let prevented = false;
  bar.onpointerdown({
    button: 0, pointerId: 7, clientX: 140,
    target: thumb,
    preventDefault() { prevented = true; }
  });
  assert.equal(prevented, true);
  assert.equal(ui.capturedPointer(), 7);
  assert.equal(thumb.classList.contains('dragging'), true);
  assert.equal(sc.scrollLeft, 0, 'Grabbing the thumb must not jump before dragging');

  bar.onpointermove({ pointerId: 7, clientX: 340 }); // dx = +200px
  const expectedAfterDrag = (200 / metrics.maxThumbX) * metrics.maxScroll;
  near(sc.scrollLeft, expectedAfterDrag, 2);
  near(Number(thumb.dataset.thumbLeft), 202, 1);
  assert.equal(bar.scrollLeft, 0, 'Custom bar must never shift its own scrollLeft');

  // Drag past right edge clamps cleanly to maxScroll
  bar.onpointermove({ pointerId: 7, clientX: 2500 });
  near(sc.scrollLeft, metrics.maxScroll, 1);
  near(Number(thumb.dataset.thumbLeft), 2 + metrics.maxThumbX, 1);
  assert.equal(bar.getAttribute('aria-valuenow'), '100');

  // Drag past left edge clamps cleanly to 0
  bar.onpointermove({ pointerId: 7, clientX: -500 });
  near(sc.scrollLeft, 0, 1);
  near(Number(thumb.dataset.thumbLeft), 2, 1);
  assert.equal(bar.getAttribute('aria-valuenow'), '0');

  bar.onpointerup({ pointerId: 7 });
  assert.equal(thumb.classList.contains('dragging'), false);

  // 2. Clicking directly on the track (outside thumb) jumps thumb center to click point AND allows immediate drag!
  // Track rect.left = 100, click at clientX = 500 (center of 800px track)
  bar.onpointerdown({
    button: 0, pointerId: 8, clientX: 500,
    target: bar,
    preventDefault() {}
  });
  const afterClickScroll = sc.scrollLeft;
  near(afterClickScroll, metrics.maxScroll / 2, 50);
  // Continuing to drag right by +100px scrolls further right smoothly
  bar.onpointermove({ pointerId: 8, clientX: 600 });
  assert.ok(sc.scrollLeft > afterClickScroll + 200);
  bar.onpointerup({ pointerId: 8 });

  // 3. Direct timelineScroll scrolling (e.g. trackpad) keeps thumb synced
  sc.scrollLeft = metrics.maxScroll * 0.25;
  sc.onscroll();
  near(Number(thumb.dataset.thumbLeft), 2 + metrics.maxThumbX * 0.25, 2);
  assert.equal(bar.getAttribute('aria-valuenow'), '25');

  // 4. Wheel event on scrollbar scrolls timeline horizontally
  const beforeWheel = sc.scrollLeft;
  bar.dispatch('wheel', { deltaX: 0, deltaY: 120, preventDefault() {} });
  near(sc.scrollLeft, beforeWheel + 120, 1);

  // 5. Keyboard navigation on thumb button (End / Home / ArrowRight / ArrowLeft)
  thumb.onkeydown({ key: 'End', preventDefault() {} });
  near(sc.scrollLeft, metrics.maxScroll, 1);
  thumb.onkeydown({ key: 'Home', preventDefault() {} });
  near(sc.scrollLeft, 0, 1);
  thumb.onkeydown({ key: 'ArrowRight', preventDefault() {} });
  assert.ok(sc.scrollLeft > 0);
  thumb.onkeydown({ key: 'ArrowLeft', preventDefault() {} });
  near(sc.scrollLeft, 0, 1);

  // 6. When content fits inside the viewport, thumb stays visible spanning the full track (.full)
  ui.run('scale = 2; renderTimeline();');
  const fitMetrics = ui.run('horizontalScrollMetrics()');
  assert.equal(fitMetrics.scrollable, false);
  assert.equal(thumb.classList.contains('full'), true);
  near(Number(thumb.dataset.thumbWidth), fitMetrics.trackW, 1);
});

test('v3.8.8: version bumped to 3.8.8 and Chinese i18n covers scrollbar thumb label', () => {
  i18n.setLanguage('zh');
  assert.equal(i18n.text('Drag to scroll timeline'), '拖动以滚动时间线');
  i18n.setLanguage('en');

  for (const rel of [
    'packaging/Info.plist',
    'scripts/build-app.sh',
    'scripts/package-dmg.sh',
    'Sources/TwoOfCoinsStudio/App.swift',
    'Sources/TwoOfCoinsStudio/ProjectStore.swift'
  ]) {
    const content = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    assert.match(content, /(?:3\.(?:8|9)|4\.\d+)\.\d+/, `${rel} should be 3.8.x+`);
  }
});
