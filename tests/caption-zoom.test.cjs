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
const elementIds = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);

function createCaptionHarness(initialProject, viewportWidth = 1000) {
  const canvas = () => ({ style: {}, getContext: () => ({ scale() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, clearRect() {} }) });
  function makeNode(tag = 'div') {
    const classes = new Set();
    return {
      tagName: tag.toUpperCase(),
      value: '', checked: false, textContent: '', hidden: false, disabled: false,
      style: {}, dataset: {}, clientWidth: viewportWidth, scrollLeft: 0, children: [], attributes: {},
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
      getBoundingClientRect() { return { left: 100, right: 100 + viewportWidth, top: 0, bottom: 500 }; },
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
  const tracksContainer = makeNode();

  const windowObj = {
    innerWidth: viewportWidth + 400, innerHeight: 900,
    addEventListener() {},
    getSelection: () => ({ isCollapsed: true, toString: () => '' }),
    webkit: {
      messageHandlers: {
        studio: {
          postMessage(message) {
            const result = message.action === 'appInfo' ? { language: 'zh' } : {};
            queueMicrotask(() => windowObj.nativeResult(message.id, structuredClone(result), null));
          }
        }
      }
    }
  };

  const documentObj = {
    activeElement: { matches: () => false },
    getElementById: el,
    addEventListener() {},
    createElement: makeNode,
    documentElement: { lang: 'zh' },
    querySelector: selector => {
      if (selector === '.workspace') return el('workspace');
      if (selector === '.tracks-container') return tracksContainer;
      return null;
    },
    querySelectorAll: selector => {
      if (selector === '.lane') return el('timeline').children.filter(c => c.classList?.contains('lane'));
      return [];
    }
  };

  const context = vm.createContext({
    StudioCore: core, StudioReview: review, StudioCutTiming: timing,
    window: windowObj, document: documentObj, CSS: { escape: s => s },
    setTimeout: () => 1, clearTimeout: () => {},
    requestAnimationFrame: fn => fn()
  });

  vm.runInContext(i18nScript, context);
  context.StudioI18n = windowObj.StudioI18n;
  vm.runInContext(appScript, context);
  context._init = structuredClone(initialProject);
  vm.runInContext('loadProject(_init)', context);

  return {
    context,
    renderAtScale(s) {
      vm.runInContext(`scale = ${s}; renderTimeline();`, context);
      const lane = el('timeline').children.filter(c => c.classList?.contains('lane'))[0];
      return lane.children.map(c => c.innerHTML).join('');
    }
  };
}

// Parse rendered .clip-caption buttons and ellipsis spans in visual left-to-right order.
function parseCaptionTokens(laneHtml) {
  const captionMatch = laneHtml.match(/<div class="clip-caption">([\s\S]*?)<\/div>/);
  assert.ok(captionMatch, 'Expected .clip-caption element');
  const inner = captionMatch[1];
  const tokens = [];
  const re = /<(button|span)\s+class="([^"]+)"[^>]*style="left:([\d.]+)px(?:;width:([\d.]+)px)?"[^>]*>([\s\S]*?)<\/\1>/g;
  let m;
  while ((m = re.exec(inner)) !== null) {
    tokens.push({
      tag: m[1],
      className: m[2],
      left: Number(m[3]),
      width: m[4] ? Number(m[4]) : null,
      text: m[5]
    });
  }
  return tokens;
}

// Group tokens into text runs separated by ellipses; verify every ellipsis is preceded by text.
function parseRuns(tokens) {
  const visible = tokens.filter(t => !t.className.includes('compact'));
  const runs = [];
  let current = '';
  for (const t of visible) {
    if (t.className.includes('caption-ellipsis')) {
      runs.push({ text: current, ellipsis: t.text, left: t.left });
      current = '';
    } else {
      current += t.text;
    }
  }
  if (current) runs.push({ text: current, ellipsis: null });
  return runs;
}

function makeChineseChunks(chunkStrings, chunkDur = 2.0, pauseDur = 0.8) {
  const words = [];
  let t = 0, id = 0;
  for (const str of chunkStrings) {
    const chars = Array.from(str);
    const step = chunkDur / chars.length;
    for (const ch of chars) {
      words.push({ id: String(id++), text: ch, start: t, end: t + step });
      t += step;
    }
    t += pauseDur;
  }
  return { words, duration: t + 2 };
}

test('zoomed-out Chinese single-char chunks show >=2 chars + exact "..." + next chunk >=2 chars across the window', () => {
  const phrases = [
    '大家好欢迎收听今天节目',
    '我们先来聊一下这个话题',
    '其实我觉得非常有意思的',
    '后来发生了一件很神奇事',
    '最后大家一起总结一下吧',
    '谢谢各位听众朋友的支持',
    '下期节目我们再继续讨论',
    '欢迎在评论区留言告诉我们',
    '今天的内容就先到这里啦',
    '祝大家每天都有好心情哦'
  ];
  const { words, duration } = makeChineseChunks(phrases, 2.0, 0.8);
  const project = {
    version: 3,
    name: 'Zoomed-out ZH',
    sources: [{ id: 's0', name: 'zh.wav', path: '/tmp/zh.wav', duration, peaks: Array(300).fill(0.4), words }],
    clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration, track: 0 }]
  };
  const ui = createCaptionHarness(project, 1000);

  // Test multiple zoomed-out scales where each 2s audio chunk is narrower than 2 Chinese chars (46px):
  // scale = 12 (2s = 24px), scale = 8 (2s = 16px), scale = 4 (2s = 8px)
  for (const s of [12, 8, 4]) {
    const htmlOut = ui.renderAtScale(s);
    assert.doesNotMatch(htmlOut, /…/, `scale=${s}: must use three dots "..." rather than Unicode ellipsis`);
    assert.doesNotMatch(htmlOut, /class="word compact"/, `scale=${s}: ordinary omitted words must not render compact bars`);

    const tokens = parseCaptionTokens(htmlOut);
    const runs = parseRuns(tokens);
    assert.ok(runs.length >= 2, `scale=${s}: expected multiple visible runs across timeline, got ${JSON.stringify(runs)}`);

    for (const run of runs) {
      const charCount = Array.from(run.text).length;
      assert.ok(charCount >= 2, `scale=${s}: every run must show >=2 Chinese chars, never bare ellipsis; got ${JSON.stringify(run)}`);
      if (run.ellipsis !== null) {
        assert.equal(run.ellipsis, '...', `scale=${s}: ellipsis must be exactly three dots`);
      }
    }

    // First run always starts with the opening two characters "大家"
    assert.ok(runs[0].text.startsWith('大家'), `scale=${s}: first run should start with 大家, got ${runs[0].text}`);
    assert.equal(runs[0].ellipsis, '...', `scale=${s}: first run must end with "..."`);

    // Ensure no overlapping adjacent visible tokens
    const visible = tokens.filter(t => !t.className.includes('compact'));
    for (let i = 1; i < visible.length; i++) {
      const prev = visible[i - 1];
      const prevRight = prev.left + (prev.width ?? 20);
      assert.ok(visible[i].left >= prevRight - 0.01, `scale=${s}: token overlap between ${JSON.stringify(prev)} and ${JSON.stringify(visible[i])}`);
    }
  }
});

test('extreme fit-to-hour zoom (audio chunk < 2px wide) still renders readable 2-char + "..." landmarks', () => {
  const words = [];
  const stems = ['大家', '今天', '其实', '然后', '但是', '所以', '我们', '这个', '因为', '最后'];
  let id = 0;
  // 200 chunks over 1000 seconds (~5s per chunk including 0.8s pause)
  for (let c = 0; c < 200; c++) {
    const base = c * 5;
    const text = stems[c % stems.length] + '欢迎收听今天的播客节目';
    const chars = Array.from(text);
    for (let k = 0; k < chars.length; k++) {
      words.push({ id: String(id++), text: chars[k], start: base + k * 0.3, end: base + (k + 1) * 0.3 });
    }
  }
  const project = {
    version: 3,
    name: 'Long ZH Podcast',
    sources: [{ id: 's0', name: 'long.wav', path: '/tmp/long.wav', duration: 1000, peaks: Array(500).fill(0.4), words }],
    clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration: 1000, track: 0 }]
  };
  const ui = createCaptionHarness(project, 1000);
  // Fit 1000s into ~980px -> scale = 0.98 px/s (each 5s chunk is < 5px wide!)
  const htmlOut = ui.renderAtScale(0.98);
  const tokens = parseCaptionTokens(htmlOut);
  const runs = parseRuns(tokens);

  assert.ok(runs.length >= 10, `Expected >=10 readable landmarks across 980px, got ${runs.length}`);
  for (const run of runs) {
    assert.ok(Array.from(run.text).length >= 2, `Expected >=2 chars per landmark, got ${JSON.stringify(run)}`);
    if (run.ellipsis !== null) assert.equal(run.ellipsis, '...');
  }
});

test('multi-character and long-phrase Chinese tokens truncate to >=2 chars + "..." when zoomed out', () => {
  const words = [
    { id: '0', text: '大家好欢迎收听', start: 0, end: 1.2 },
    { id: '1', text: '今天我们来聊聊播客', start: 2.0, end: 3.2 },
    { id: '2', text: '其实很有意思', start: 4.0, end: 5.2 },
    { id: '3', text: '最后总结一下', start: 10.0, end: 11.2 }
  ];
  const project = {
    version: 3,
    name: 'Multi-char ZH',
    sources: [{ id: 's0', name: 'mc.wav', path: '/tmp/mc.wav', duration: 25, peaks: Array(250).fill(0.4), words }],
    clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration: 25, track: 0 }]
  };
  const ui = createCaptionHarness(project, 1000);
  // At scale = 10, each chunk has 20px before next pause (previously produced bare "…"!)
  const htmlOut = ui.renderAtScale(10);
  const runs = parseRuns(parseCaptionTokens(htmlOut));

  assert.ok(runs.length >= 2, `Expected >=2 runs, got ${JSON.stringify(runs)}`);
  assert.equal(runs[0].text, '大家');
  assert.equal(runs[0].ellipsis, '...');
  // Next visible chunk after cursorRight (0 + 42 + 20 + 8 = 70px -> t=7.0s) is '最后总结一下' at t=10s (100px)
  const lastRun = runs.find(r => r.text.startsWith('最后'));
  assert.ok(lastRun, `Expected later chunk starting with 最后 in ${JSON.stringify(runs)}`);
  assert.ok(Array.from(lastRun.text).length >= 2);
});

test('1-character mid-chunk orphan tail skips cleanly to next chunk so >=2 chars appear', () => {
  // Chunk 1 at t=0..1.5s ('大','家','好','欢','迎'), pause,
  // Chunk 2 at t=5.0..6.0s ('前','中','尾') where cursorRight lands right before '尾' (t=5.8s),
  // Chunk 3 at t=6.6..8.0s ('下','一','段','内','容')
  const words = [
    { id: '0', text: '大', start: 0.0, end: 0.3 },
    { id: '1', text: '家', start: 0.3, end: 0.6 },
    { id: '2', text: '好', start: 0.6, end: 0.9 },
    { id: '3', text: '前', start: 5.0, end: 5.4 },
    { id: '4', text: '中', start: 5.4, end: 5.8 },
    { id: '5', text: '尾', start: 5.8, end: 6.0 },
    { id: '6', text: '下', start: 6.6, end: 6.9 },
    { id: '7', text: '一', start: 6.9, end: 7.2 },
    { id: '8', text: '段', start: 7.2, end: 7.5 }
  ];
  const project = {
    version: 3,
    name: 'Orphan Tail',
    sources: [{ id: 's0', name: 'orphan.wav', path: '/tmp/o.wav', duration: 20, peaks: Array(200).fill(0.4), words }],
    clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration: 20, track: 0 }]
  };
  const ui = createCaptionHarness(project, 1000);
  // At scale = 13: Chunk 1 '大家...' -> cursorRight = 46 + 20 + 8 = 74px -> t = 5.69s.
  // '中' is at 5.4*13=70.2px (<74, skipped); '尾' is at 5.8*13=75.4px (>=74, 1-char tail!);
  // Chunk 3 '下' starts at 6.6*13=85.8px (collides with '尾'!). Should skip '尾' and show '下一...'!
  const htmlOut = ui.renderAtScale(13);
  const runs = parseRuns(parseCaptionTokens(htmlOut));
  assert.equal(runs[0].text, '大家');
  assert.equal(runs[0].ellipsis, '...');
  assert.ok(runs[1].text.startsWith('下一'), `Expected orphan tail '尾' to yield to '下一', got ${JSON.stringify(runs)}`);
});

test('short complete Chinese phrases with room before next pause do not add spurious ellipsis', () => {
  const words = [
    { id: '0', text: '你', start: 0.0, end: 0.15 },
    { id: '1', text: '好', start: 0.15, end: 0.30 },
    { id: '2', text: '世', start: 2.0, end: 2.15 },
    { id: '3', text: '界', start: 2.15, end: 2.30 }
  ];
  const project = {
    version: 3,
    name: 'Complete Short Phrases',
    sources: [{ id: 's0', name: 'short.wav', path: '/tmp/short.wav', duration: 10, peaks: Array(100).fill(0.4), words }],
    clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration: 10, track: 0 }]
  };
  const ui = createCaptionHarness(project, 1000);
  // At scale = 50: '你' at 0, '好' at 7.5 (dense), packed 0..46px. '世' at 100px (>= 54px) -> nothing omitted!
  const htmlOut = ui.renderAtScale(50);
  const runs = parseRuns(parseCaptionTokens(htmlOut));
  assert.doesNotMatch(htmlOut, /caption-ellipsis/);
  assert.deepEqual(runs.map(r => r.text), ['你好世界']);
});

test('zoomed-out English transcript shows first word + "..." instead of bare ellipsis, and preserves locked markers', () => {
  const words = [
    { id: '0', text: 'Welcome', start: 0.0, end: 0.4 },
    { id: '1', text: 'back', start: 0.4, end: 0.7, locked: true },
    { id: '2', text: 'everyone', start: 0.7, end: 1.2 },
    { id: '3', text: 'Today', start: 2.0, end: 2.4 },
    { id: '4', text: 'we', start: 2.4, end: 2.6 },
    { id: '5', text: 'discuss', start: 2.6, end: 3.0 },
    { id: '6', text: 'Actually', start: 15.0, end: 15.5 },
    { id: '7', text: 'this', start: 15.5, end: 15.8 },
    { id: '8', text: 'works', start: 15.8, end: 16.2 }
  ];
  const project = {
    version: 3,
    name: 'Zoomed-out EN',
    sources: [{ id: 's0', name: 'en.wav', path: '/tmp/en.wav', duration: 40, peaks: Array(400).fill(0.4), words }],
    clips: [{ id: 'c0', sourceId: 's0', sourceStart: 0, start: 0, duration: 40, track: 0 }]
  };
  const ui = createCaptionHarness(project, 1000);
  // At scale = 8: Chunk 1 has 12px before pause -> previously bare "…"!
  const htmlOut = ui.renderAtScale(8);
  const tokens = parseCaptionTokens(htmlOut);
  const runs = parseRuns(tokens);

  assert.equal(runs[0].text, 'Welcome');
  assert.equal(runs[0].ellipsis, '...');
  assert.ok(runs.some(r => r.text.startsWith('Actually')), `Expected later English chunk in ${JSON.stringify(runs)}`);
  // Locked skipped word 'back' still preserves its compact marker
  assert.ok(tokens.some(t => t.className.includes('locked') && t.className.includes('compact')), 'Skipped locked word must keep compact marker');
});
