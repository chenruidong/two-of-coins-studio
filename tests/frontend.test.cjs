const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const core = require('../Resources/web/core.js');
const review = require('../Resources/web/review.js');
const timing = require('../Resources/web/cut-timing.js');
const i18nScript = fs.readFileSync(path.join(__dirname, '../Resources/web/i18n.js'), 'utf8');

const web = path.join(__dirname, '../Resources/web');
const appScript = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
const elementIds = [...fs.readFileSync(path.join(web, 'index.html'), 'utf8').matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);

// Run the unmodified app and its actual editing and rendering handlers. Replace
// only browser layout/canvas/timers and the native message transport. These are
// state/interaction regressions; they do not assert pixel layout or native audio.
function editor(fixture, options = {}) {
  const callbacks = new Map();
  const canvas = () => ({style: {}, getContext: () => ({scale() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, clearRect() {}})});
  function node() {
    const classes = new Set();
    return {
      value: '', checked: false, textContent: '', hidden: false,
      set innerHTML(value) {this.html=value; this.children=[];}, get innerHTML() {return this.html||'';},
      style: {}, dataset: {}, clientWidth: 800, scrollLeft: 0, children: [],
      classList: {add: c => classes.add(c), remove: c => classes.delete(c), toggle(c, on) {if(on) classes.add(c); else classes.delete(c);}},
      setAttribute(name,value) {this.attributes[name]=String(value);}, getAttribute(name) {return this.attributes[name]??null;}, removeAttribute(name) {delete this.attributes[name];}, attributes: {}, setPointerCapture() {},
      click() {if (!this.disabled) return this.onclick?.();},
      appendChild(child) {this.children.push(child);},
      querySelector: selector => selector === 'canvas' ? canvas() : null,
      getContext: () => canvas().getContext(),
      querySelectorAll: () => [],
      showModal() {this.open = true;}, close() {this.open = false;},
      getBoundingClientRect() {return {left: 100, right: 900, top: 0, bottom: 400};}
    };
  }
  const elements = new Map(elementIds.map(id => [id, node()]));
  const element = id => {assert.ok(elements.has(id), `Unknown element: ${id}`); return elements.get(id);};
  element('rate').value = '1';
  element('silenceDuration').value = '1';
  element('timeline').getBoundingClientRect = () => ({left: 100 - element('timelineScroll').scrollLeft});
  const lanes = [0, 1].map(track => Object.assign(node(), {dataset: {track: String(track)},
    getBoundingClientRect: () => ({top: track === 0 ? 32 : 252, bottom: track === 0 ? 232 : 352})}));
  const nativeCalls = [];
  const window = {
    addEventListener() {}, getSelection: () => ({isCollapsed: true, toString: () => ''}),
    webkit: {messageHandlers: {studio: {postMessage(message) {
      nativeCalls.push(JSON.parse(JSON.stringify(message)));
      if(options.deferPlay && message.action === 'play') return;
      if(options.deferActivity && message.action === 'cutActivity') return;
      const result = message.action === 'appInfo' ? {language: options.language || 'en'} : message.action === 'setLanguage' ? {language: message.payload.language} : message.action === 'cutActivity' ? {windows: message.payload.ranges.map(r => options.activity ? options.activity(r, message.payload.path) : {start: r.start, step: .01, rms: Array(Math.ceil((r.end-r.start)/.01)).fill(.1)})} : {};
      queueMicrotask(() => {
        const reply = options.nativeReply ? options.nativeReply(message) : {result, error: options.activityError && message.action === 'cutActivity' ? options.activityError : null};
        window.nativeResult(message.id, structuredClone(reply.result || {}), reply.error || null);
      });
    }}}}
  };
  const document = {
    activeElement: {matches: () => false}, getElementById: element,
    addEventListener(name, callback) {callbacks.set(name, callback);},
    createElement: node,
    documentElement: {lang: 'en'},
    querySelectorAll: selector => selector === '.lane' ? lanes : selector === '[data-ui-text]' ? [...elements.values()].filter(el => Object.hasOwn(el.dataset,'uiText')) : [],
    querySelector: selector => selector === '[name="format"]:checked' ? {value: 'wav'} : selector==='dialog[open]' ? [...elements.values()].find(e=>e.open) : null
  };
  let toastTimeouts = 0, nextTimerId = 1;
  const timers = new Map();
  const context = vm.createContext({StudioCore: core, StudioReview: review, StudioCutTiming: timing, window, document,
    CSS: {escape: s => s},
    setTimeout: (fn, ms) => {
      if (ms >= 5000) toastTimeouts++;
      const id = nextTimerId++;
      timers.set(id, {fn, ms});
      return id;
    },
    clearTimeout: id => { timers.delete(id); },
    requestAnimationFrame: fn => fn()});
  const flushShortTimers = () => {
    for (const [id, entry] of [...timers]) {
      if (entry.ms <= 300) { timers.delete(id); entry.fn(); }
    }
  };
  vm.runInContext(i18nScript, context, {filename: 'i18n.js'});
  context.StudioI18n = window.StudioI18n;
  vm.runInContext(appScript, context, {filename: 'app.js'});
  context.fixture = structuredClone(fixture);
  vm.runInContext('loadProject(fixture)', context);
  const read = expression => JSON.parse(vm.runInContext(`JSON.stringify(${expression})`, context));
  const x = at => 100 + at * read('scale') - element('timelineScroll').scrollLeft;
  const y = track => track === 0 ? 90 : 290;
  const target = map => ({closest: selector => map[selector] || null});
  function begin(id, at, edge) {
    const clip = read('project.clips').find(c => c.id === id);
    assert.ok(clip, `Missing clip ${id}`);
    const clipEl = {dataset: {clip: id}};
    const map = {'.lane': lanes[clip.track], '[data-clip]': clipEl};
    if(edge) map['[data-edge]'] = {dataset: {edge}};
    else map['.clip-header'] = clipEl;
    element('timeline').onpointerdown({button: 0, pointerId: 1, clientX: x(at), clientY: y(clip.track), target: target(map)});
  }
  return {
    element, nativeCalls, read, project: () => read('project'), toastTimeouts: () => toastTimeouts,
    load(value) {context.fixture = structuredClone(value); vm.runInContext('loadProject(fixture)', context);},
    playbackEvent(time, playing, playbackId) {window.nativeEvent('playback', {time, playing, playbackId: playbackId ?? nativeCalls.filter(c => c.action === 'play').at(-1)?.payload.playbackId});},
    resolveActivity(result) {const call = nativeCalls.filter(c => c.action === 'cutActivity').at(-1); window.nativeResult(call.id, result, null);},
    selectWords(keys) {context.keys = keys; vm.runInContext('selected = new Set(keys); updateSelection()', context);},
    resolvePlay(index) {const call = nativeCalls.filter(c => c.action === 'play')[index]; window.nativeResult(call.id, {}, null);},
    reviewCut(id) {element('reviewList').onclick({target: target({'[data-review-id]': {dataset: {reviewId: id}}})});},
    search(value) {element('search').value = value; element('search').oninput();},
    key(value,typing=false) {let prevented=false; callbacks.get('keydown')({key:value,target:{matches:()=>typing},preventDefault(){prevented=true;}});return prevented;},
    selectWaveform(start, end, track = 0) {
      vm.runInContext(`selected.clear();setSelectedClips([]);range={start:${Number(start)},end:${Number(end)},track:${Number(track)}};activeTrack=${Number(track)};updateSelection();`, context);
    },
    click(id) {
      const menuCmd = {undo:'history(true)',redo:'history(false)',copy:'copySegment()',paste:'pasteSegment()',silence:'openSilenceDialog()',split:'split()',delete:'deleteSelection()',open:'openCurrentProject()',save:'saveCurrentProject(false)',saveAs:'saveCurrentProject(true)',export:'openExportDialog()',languageToggle:'toggleLanguage()'};
      if (menuCmd[id]) return vm.runInContext(menuCmd[id], context);
      return element(id).onclick();
    },
    select(id) {const c = read('project.clips').find(c => c.id === id); begin(id, c.start + c.duration / 2); element('timeline').onpointerup({pointerId: 1}); flushShortTimers();},
    begin,
    move(at, track = 0) {element('timeline').onpointermove({clientX: x(at), clientY: track === null ? 500 : y(track)});},
    moveClient(clientX, track = 0) {element('timeline').onpointermove({clientX, clientY: y(track)});},
    end() {element('timeline').onpointerup({pointerId: 1});},
    cancel() {element('timeline').onpointercancel();},
    ruler(at) {element('timeline').ondblclick({clientX: x(at), clientY: 10, target: target({'.ruler': element('ruler')})});},
    track(track) {vm.runInContext(`activeTrack = ${Number(track)}; renderTimeline();`, context);},
    zoom(value) {element('zoom').value = String(value); element('zoom').oninput({target: element('zoom')});},
    sentence(at) {element('transcript').onclick({target: target({'[data-time]': {dataset: {time: String(at)}}})});},
    lane(track=0) {return lanes[track].children.map(el=>el.innerHTML).join('');},
    label(label) {element('fillerChips').onclick({target:target({'[data-label]':{dataset:{label}}})});},
    nudge(boundary,ms) {element('reviewBoundaries').onclick({target:target({'[data-boundary]':{dataset:{boundary,ms:String(ms)}}})});},
    doubleClick(wordKey) {return element('timeline').ondblclick({target:target({'[data-word-key]':{dataset:{wordKey}}})});},
    caption(at,wordKey) {element('timeline').onpointerdown({button: 0, pointerId: 2, clientX: x(at), clientY: 90,
      target: target({'.lane': lanes[0], '[data-word-time]': {dataset: {wordTime: String(at),wordKey}}})}); flushShortTimers();},
    contextMenuWord(wordKey, clientX = 300, clientY = 200) {
      let prevented = false;
      element('transcript').oncontextmenu({clientX, clientY, preventDefault() {prevented = true;},
        target: target(wordKey ? {'[data-key]': {dataset: {key: wordKey}}} : {})});
      return prevented;
    },
    contextMenuCaption(wordKey, clientX = 300, clientY = 200) {
      let prevented = false;
      element('timeline').oncontextmenu({clientX, clientY, preventDefault() {prevented = true;},
        target: target(wordKey ? {'[data-word-key]': {dataset: {wordKey}}} : {})});
      return prevented;
    },
    contextMenuAction(action) {
      element('wordContextMenu').onclick({target: target({'[data-menu-action]': {dataset: {menuAction: action}}})});
    },
    pointerDownOutside() {callbacks.get('pointerdown')?.({target: target({})});},
    nativeClipboard(name, textInput = false) {
      document.activeElement = {matches: () => textInput};
      const handled = window.studioWantsClipClipboard(name);
      if (handled) window.nativeEvent('command', {command: name});
      document.activeElement = {matches: () => false};
      return handled;
    },
    clipboard(name, textInput = false) {
      let prevented = false;
      document.activeElement = {matches: () => textInput};
      callbacks.get(name)({preventDefault() {prevented = true;}});
      document.activeElement = {matches: () => false};
      return prevented;
    }
  };
}

function fixture() {
  return {version: 1, name: 'Interaction fixture', sources: [{id: 'source', name: 'Recording', path: '/recording.wav', duration: 100,
    peaks: [.1, .8, .2, .6], words: [{id: 'one', text: 'Hello.', start: 1, end: 2}, {id: 'two', text: 'Again.', start: 11, end: 12}, {id: 'three', text: 'Goodbye.', start: 21, end: 22}]}],
    clips: [
      {id: 'a', sourceId: 'source', sourceStart: 0, start: 0, duration: 10, track: 0},
      {id: 'b', sourceId: 'source', sourceStart: 10, start: 10, duration: 10, track: 0},
      {id: 'c', sourceId: 'source', sourceStart: 20, start: 20, duration: 10, track: 0},
      {id: 'music', sourceId: 'source', sourceStart: 0, start: 0, duration: 60, track: 1}
    ]};
}
const positions = ui => ui.project().clips.filter(c => c.track === 0).sort((a, b) => a.start - b.start).map(c => [c.id, c.start]);
const clip = (ui, id) => ui.project().clips.find(c => c.id === id);
const audibleClips = clips => clips.map(({id, reviewBaselineClipId, reviewSourceStart, ...clip}) => clip);
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} != ${expected}`);

test('title drags insert in both directions, retain the grab offset, and undo/redo one edit', async () => {
  for(const [id, start, end, expected] of [
    ['b', 18, 28, [['a', 0], ['c', 10], ['b', 20]]],
    ['c', 29, 18, [['a', 0], ['c', 10], ['b', 20]]],
    ['c', 28, 8, [['c', 0], ['a', 10], ['b', 20]]]
  ]) {
    const original = fixture(), ui = editor(original);
    ui.begin(id, start); ui.move(end);
    assert.deepEqual(ui.project(), original, 'Preview must not mutate the saved project');
    assert.equal(ui.read('undoStack.length'), 0);
    assert.equal(ui.element('insertionMarker').hidden, false);
    ui.end();
    assert.deepEqual(positions(ui), expected);
    assert.deepEqual(clip(ui, 'music'), original.clips[3]);
    assert.equal(ui.read('undoStack.length'), 1);
    const moved = ui.project();
    ui.click('undo'); assert.deepEqual(ui.project(), original);
    ui.click('redo'); assert.deepEqual(ui.project(), moved);
    assert.equal(ui.element('insertionMarker').hidden, true);
  }
});

test('same-slot drag and unchanged numeric position do not create edits', async () => {
  const original = fixture(), ui = editor(original);
  ui.begin('b', 15); ui.move(15.4); ui.end();
  assert.deepEqual(ui.project(), original);
  assert.equal(ui.read('undoStack.length'), 0);
  assert.equal(ui.read('dirty'), false);
  ui.element('clipStart').value = '10'; ui.click('applyPosition');
  assert.deepEqual(ui.project(), original);
  assert.equal(ui.read('undoStack.length'), 0);
});

test('cancelled or outside-track drops preserve project, dirty state, and redo', async () => {
  const original = fixture(), ui = editor(original);
  ui.select('b'); ui.element('clipStart').value = '30'; ui.click('applyPosition'); ui.click('undo');
  const dirty = ui.read('dirty');
  for(const cancel of [true, false]) {
    ui.begin('c', 28); ui.move(8);
    if(cancel) ui.cancel(); else {ui.move(8, null); ui.end();}
    assert.deepEqual(ui.project(), original);
    assert.equal(ui.read('undoStack.length'), 0);
    assert.equal(ui.read('redoStack.length'), 1);
    assert.equal(ui.read('dirty'), dirty);
    assert.equal(ui.element('insertionMarker').hidden, true);
  }
  ui.click('redo');
  assert.deepEqual(positions(ui), [['a', 0], ['c', 10], ['b', 20]]);
});

test('numeric Move uses insertion and the selected destination track', async () => {
  const ui = editor(fixture());
  ui.select('b'); ui.element('clipStart').value = '28'; ui.click('applyPosition');
  assert.deepEqual(positions(ui), [['a', 0], ['c', 10], ['b', 20]]);
  ui.track(1); ui.element('clipStart').value = '0'; ui.click('applyPosition');
  assert.deepEqual(positions(ui), [['a', 0], ['c', 10]]);
  assert.equal(clip(ui, 'b').track, 1); assert.equal(clip(ui, 'b').start, 0);
  assert.equal(clip(ui, 'music').start, 10);
});

test('edge dragbars preview without mutation, adjust cut boundaries, clamp fades safely, and cancel/undo cleanly', async () => {
  const original = fixture(); original.clips[0].fadeOut = 2;
  const ui = editor(original);
  // Segment a is [0..10] adjacent to b [10..20] from same 30s source; dragging right handle moves shared boundary.
  ui.begin('a', 10, 'right'); ui.move(12);
  assert.deepEqual(ui.project(), original);
  assert.match(ui.element('selectionInfo').textContent, /00:12\.00/);
  ui.end();
  near(clip(ui, 'a').duration, 12); near(clip(ui, 'b').start, 12); near(clip(ui, 'b').duration, 8);
  near(clip(ui, 'a').fadeOut, 2);
  assert.equal(ui.read('undoStack.length'), 1);
  const rolled = ui.project();
  // Drag left handle of a right to trim open left edge, then cancel cleanly.
  ui.begin('a', 0, 'left'); ui.move(3); ui.cancel();
  assert.deepEqual(ui.project(), rolled); assert.equal(ui.read('undoStack.length'), 1);
  ui.click('undo'); assert.deepEqual(ui.project(), original);
});

test('numeric fade and gain controls clamp combined duration and reject invalid values without undo', async () => {
  const ui = editor(fixture()); ui.select('a');
  ui.element('fadeIn').value = '8'; ui.element('fadeOut').value = '8'; ui.element('clipGain').value = '45'; ui.click('applyEffects');
  near(clip(ui, 'a').fadeIn, 5); near(clip(ui, 'a').fadeOut, 5); near(clip(ui, 'a').gain, .45);
  const edited = ui.project();
  for(const [field, value] of [['fadeIn', '-1'], ['fadeOut', 'NaN'], ['clipGain', '401'], ['clipGain', '-1']]) {
    ui.select('a'); ui.element(field).value = value; ui.click('applyEffects');
    assert.deepEqual(ui.project(), edited); assert.equal(ui.read('undoStack.length'), 1);
    assert.match(ui.element('toast').textContent, /nonnegative.*400%/);
  }
  ui.select('a'); ui.element('clipGain').value = '200'; ui.click('applyEffects');
  near(clip(ui, 'a').gain, 2.0);
  ui.click('undo'); ui.click('undo'); assert.deepEqual(ui.project(), fixture());
});

test('clipboard paste creates a distinct source occurrence; silence and both edits undo independently', async () => {
  const original = fixture(); original.clips[0] = {...original.clips[0], fadeIn: 1, fadeOut: 2, gain: .5};
  const ui = editor(original); ui.select('a');
  assert.equal(ui.clipboard('copy', true), false, 'Text editing keeps the native clipboard');
  assert.equal(ui.clipboard('copy'), true);
  ui.ruler(20); assert.equal(ui.clipboard('paste'), true);
  const pasted = ui.project(), added = pasted.clips.find(c => !original.clips.some(o => o.id === c.id));
  assert.ok(added); assert.notEqual(added.id, 'a');
  assert.deepEqual({...added, id: 'a', start: 0}, original.clips[0]);
  assert.equal(added.start, 20); assert.equal(clip(ui, 'c').start, 30);
  assert.equal(new Set(ui.read('words').map(w => w.key)).size, ui.read('words.length'));
  assert.ok(ui.read('words').some(w => w.clipId === added.id && w.start === 21));
  ui.ruler(10); ui.click('silence'); assert.equal(ui.element('silenceDialog').open, true);
  ui.element('silenceDuration').value = '2'; ui.click('silenceConfirm');
  const blank = ui.project().clips.find(c => c.kind === 'silence');
  assert.ok(blank); assert.equal(blank.start, 10); assert.equal(blank.duration, 2);
  assert.equal(clip(ui, 'b').start, 12); assert.equal(clip(ui, added.id).start, 22);
  assert.deepEqual(ui.project().sources, original.sources);
  assert.equal(ui.read('undoStack.length'), 2);
  ui.click('undo'); assert.deepEqual(ui.project(), pasted);
  ui.click('undo'); assert.deepEqual(ui.project(), original);
});

test('invalid silence duration leaves dialog open and does not alter the timeline', async () => {
  const original = fixture(), ui = editor(original); ui.click('silence');
  for(const value of ['0', '-1', 'NaN', '3601']) {
    ui.element('silenceDuration').value = value; ui.click('silenceConfirm');
    assert.deepEqual(ui.project(), original); assert.equal(ui.read('undoStack.length'), 0);
    assert.equal(ui.element('silenceDialog').open, true);
  }
});

test('sentence timestamps and inline transcript words seek and reveal an offscreen destination', async () => {
  const ui = editor(fixture()); ui.zoom(80); ui.element('timelineScroll').scrollLeft = 0;
  ui.sentence(21);
  assert.equal(ui.read('time'), 21);
  near(ui.element('timelineScroll').scrollLeft, 21 * ui.read('scale') - 70);
  ui.sentence(1);
  assert.equal(ui.read('time'), 1);
  near(ui.element('timelineScroll').scrollLeft, Math.max(0, ui.read('scale') - 70));
  assert.equal(ui.read('undoStack.length'), 0); assert.equal(ui.read('dirty'), false);
});


test('drag destinations include timeline scrolling since pointer down', async () => {
  const ui = editor(fixture()); ui.zoom(60); ui.element('timelineScroll').scrollLeft = 0;
  ui.begin('a', 5); ui.move(5.2);
  const clientX = 100 + 5.2 * ui.read('scale');
  ui.element('timelineScroll').scrollLeft = 20 * ui.read('scale');
  ui.moveClient(clientX); ui.end();
  assert.deepEqual(positions(ui), [['b', 0], ['c', 10], ['a', 20]]);
  assert.equal(ui.read('undoStack.length'), 1);
});

test('native clipboard command gate preserves text editing and routes clip copy/paste once', async () => {
  const original = fixture(), ui = editor(original);
  assert.equal(ui.nativeClipboard('copy'), false);
  assert.equal(ui.nativeClipboard('paste'), false);
  ui.select('a');
  assert.equal(ui.nativeClipboard('copy', true), false);
  assert.equal(ui.nativeClipboard('copy'), true);
  ui.ruler(20);
  assert.equal(ui.nativeClipboard('paste', true), false);
  assert.deepEqual(ui.project(), original);
  assert.equal(ui.nativeClipboard('paste'), true);
  assert.equal(ui.project().clips.length, original.clips.length + 1);
  assert.equal(ui.read('undoStack.length'), 1);
});


test('dragging a leading edge to a neighboring boundary does not subtract the source gap twice', async () => {
  for (const [lengths, id, grabOffset, destination, expected] of [
    [[3, 3, 3], 'a', 0, 3, [['b', 0], ['a', 3], ['c', 6]]],
    [[3, 3, 3], 'a', 2.4, 3, [['b', 0], ['a', 3], ['c', 6]]],
    [[3, 3, 3], 'b', 1.8, 6, [['a', 0], ['c', 3], ['b', 6]]],
    [[2, 5, 3], 'a', 1.7, 5, [['b', 0], ['a', 5], ['c', 7]]],
    [[2, 5, 3], 'b', 4.1, 5, [['a', 0], ['c', 2], ['b', 5]]],
    [[2, 5, 3], 'c', 2.4, 2, [['a', 0], ['c', 2], ['b', 5]]]
  ]) {
    const original = fixture();
    let start = 0;
    for (let index = 0; index < 3; index++) {
      Object.assign(original.clips[index], {start, sourceStart: start, duration: lengths[index]});
      start += lengths[index];
    }
    const ui = editor(original), moving = original.clips.find(c => c.id === id);
    ui.begin(id, moving.start + grabOffset);
    ui.move(destination + grabOffset);
    near(ui.read('drag.point.start'), destination);
    assert.deepEqual(ui.project(), original, 'Boundary preview must remain uncommitted');
    ui.end();
    assert.deepEqual(positions(ui), expected, `${lengths}, ${id}, grab offset ${grabOffset}`);
    assert.equal(clip(ui, id).sourceStart, moving.sourceStart);
    assert.equal(clip(ui, id).duration, moving.duration);
    assert.deepEqual(clip(ui, 'music'), original.clips[3]);
    assert.equal(ui.read('undoStack.length'), 1);
    const moved = ui.project();
    ui.click('undo'); assert.deepEqual(ui.project(), original);
    ui.click('redo'); assert.deepEqual(ui.project(), moved);
  }
});

function reviewFixture() {
  return {version: 1, name: 'Cut review fixture', sources: [{id: 'speech', name: 'Speech recording', path: '/speech.wav', duration: 12,
    peaks: [.1, .2, .7, .3, .8, .4, .2, .1], words: [
      {id: 'um-1', text: 'um', start: 1, end: 1.5},
      {id: 'keep', text: 'keep this sentence.', start: 3, end: 4},
      {id: 'um-2', text: 'um', start: 7, end: 7.5}
    ]}], clips: [{id: 'speech-clip', sourceId: 'speech', sourceStart: 0, start: 0, duration: 12, track: 0}]};
}
test('silent transcript matches keep audio, transcript and undo state intact', async () => {
  const original=reviewFixture(),ui=editor(original,{activity:r=>({start:r.start,step:.01,rms:Array(100).fill(0)})});
  ui.search('um');await ui.click('bulkDelete');
  assert.deepEqual(ui.project(),original);assert.equal(ui.read('undoStack.length'),0);
  assert.equal(ui.element('cutTimingNotice').hidden,false);assert.match(ui.element('cutTimingNotice').textContent,/quiet audio/);
  assert.equal(ui.read('busy'),false);
});
test('only activity-checked transcript candidates enter review; rejected candidates remain audible', async () => {
  const original=reviewFixture(),ui=editor(original,{activity:r=>({start:r.start,step:.01,rms:Array(100).fill(r.start<2?0:.1)})});
  ui.search('um');await ui.click('bulkDelete');
  assert.equal(ui.project().review.cuts.length,1);
  assert.deepEqual(ui.project().review.cuts[0].ranges,[{clipId:'speech-clip',sourceStart:7,sourceEnd:7.5}]);
  assert.equal(core.duration(ui.project()),11.5);
  assert.deepEqual(ui.project().sources,original.sources);
});
test('text selection and Delete share the quiet-audio veto; manual waveform ranges remain deliberate edits', async () => {
  for(const action of ['reviewSelection','delete']){
    const original=reviewFixture(),ui=editor(original,{activity:r=>({start:r.start,step:.01,rms:Array(100).fill(0)})});
    ui.selectWords(['speech-clip:um-1']);await ui.click(action);
    assert.deepEqual(ui.project(),original);
    ui.selectWaveform(1,1.5);await ui.click(action);
    near(core.duration(ui.project()),11.5);
    near(ui.project().clips.find(c=>c.sourceStart===1.5).start,1);
  }
});
test('native activity failures do not fall back to trusting transcript offsets', async () => {
  const original=reviewFixture(),ui=editor(original,{activityError:'Missing source audio'});
  ui.search('um');await ui.click('bulkDelete');
  assert.deepEqual(ui.project(),original);assert.equal(ui.read('busy'),false);
  assert.match(ui.element('toast').textContent,/Missing source/);
});
test('an activity reply for a replaced project cannot apply stale cut suggestions', async () => {
  const ui=editor(reviewFixture(),{deferActivity:true});ui.search('um');const pending=ui.click('bulkDelete');
  const replacement=fixture();ui.load(replacement);
  ui.resolveActivity({windows:[1,7].map(start=>({start,step:.01,rms:Array(100).fill(.1)}))});
  await pending;assert.deepEqual(ui.project(),replacement);assert.match(ui.element('toast').textContent,/project changed/);
});
async function batchReview(options) {
  const ui = editor(reviewFixture(), options);
  ui.search('um'); await ui.click('bulkDelete');
  assert.equal(ui.project().review.cuts.length, 2);
  return ui;
}

test('waveform selection creates a persistent pending cut without a transcript and restores exact baseline', async () => {
  const original = reviewFixture(); original.sources[0].words = [];
  original.clips[0] = {...original.clips[0], fadeIn: .3, gain: .6};
  const ui = editor(original);
  ui.selectWaveform(2, 3); ui.click('reviewSelection');
  const edited = ui.project(), cut = edited.review.cuts[0];
  assert.equal(cut.status, 'pending');
  assert.deepEqual(cut.ranges, [{clipId: 'speech-clip', sourceStart: 2, sourceEnd: 3}]);
  assert.deepEqual(edited.review.baselineClips, original.clips);
  assert.deepEqual(edited.sources, original.sources);
  near(core.duration(edited), 11);
  assert.equal(ui.element('reviewPane').hidden, false);
  assert.match(ui.element('reviewSpan').textContent, /Source 00:02.00–00:03.00/);
  assert.match(ui.element('reviewWaveMarkers').innerHTML, /removed.*selected/);
  ui.click('reviewRestore');
  assert.equal(ui.project().review.cuts[0].status, 'restored');
  assert.deepEqual(audibleClips(ui.project().clips), audibleClips(original.clips));
  ui.click('reviewRestore');
  assert.equal(ui.project().review.cuts[0].status, 'pending');
  near(core.duration(ui.project()), 11);
  ui.click('reviewClear');
  assert.deepEqual(ui.project(), original);
  ui.click('undo');
  assert.equal(ui.project().review.cuts[0].status, 'pending');
});

test('batch proposals remain individually reversible after approval, undo/redo, and save/open', async () => {
  const ui = await batchReview(), [first, second] = ui.project().review.cuts;
  ui.reviewCut(first.id); ui.click('reviewApprove');
  const approved = ui.project();
  ui.reviewCut(second.id); ui.click('reviewRestore');
  const reviewed = ui.project();
  assert.equal(reviewed.review.cuts[0].status, 'approved');
  assert.equal(reviewed.review.cuts[1].status, 'restored');
  near(core.duration(reviewed), 11.5);
  ui.click('undo'); assert.deepEqual(ui.project(), approved);
  ui.click('redo'); assert.deepEqual(ui.project(), reviewed);
  await ui.click('save');
  assert.deepEqual(ui.nativeCalls.find(c => c.action === 'saveProject').payload.project, reviewed);
  const reopened = editor(JSON.parse(JSON.stringify(reviewed)));
  assert.deepEqual(reopened.project(), reviewed);
  assert.equal(reopened.element('reviewPane').hidden, false);
  reopened.reviewCut(first.id); reopened.click('reviewRestore');
  assert.deepEqual(audibleClips(reopened.project().clips), audibleClips(reviewFixture().clips));
  assert.equal(reopened.read('undoStack.length'), 1);
});

test('boundary changes use source time, reject overlap without mutation, and invalidate prior approval', async () => {
  const ui = await batchReview(), [first] = ui.project().review.cuts;
  ui.reviewCut(first.id); ui.click('reviewApprove');
  const approved = ui.project(), historySize = ui.read('undoStack.length');
  assert.equal(ui.read('selectedReviewId'),approved.review.cuts[1].id);
  ui.reviewCut(first.id);
  ui.element('reviewStart').value = '0.8'; ui.element('reviewEnd').value = '1.7'; ui.click('reviewApplyBounds');
  const adjusted = ui.project();
  assert.equal(adjusted.review.cuts[0].status, 'pending');
  assert.deepEqual(adjusted.review.cuts[0].ranges, [{clipId: 'speech-clip', sourceStart: .8, sourceEnd: 1.7}]);
  assert.equal(ui.element('exportConfirm').disabled, true);
  ui.click('undo'); assert.deepEqual(ui.project(), approved);
  ui.click('redo'); assert.deepEqual(ui.project(), adjusted);
  const beforeInvalid = ui.project(), invalidHistory = ui.read('undoStack.length');
  for(const [a, b] of [['', '1.7'], ['NaN', '1.7'], ['1.1', '7.4'], ['1.9', '1.1']]) {
    ui.element('reviewStart').value = a; ui.element('reviewEnd').value = b; ui.click('reviewApplyBounds');
    assert.deepEqual(ui.project(), beforeInvalid);
    assert.equal(ui.read('undoStack.length'), invalidHistory);
  }
  assert.equal(invalidHistory, historySize + 1);
});

test('active review guards arrangement mutations and routes Delete into another reversible proposal', async () => {
  const ui = await batchReview(), before = ui.project(), historySize = ui.read('undoStack.length');
  ui.select(before.clips[0].id); ui.click('copy');
  for(const id of ['import', 'paste', 'silence', 'split', 'applyEffects', 'applyPosition']) await ui.click(id);
  assert.deepEqual(ui.project(), before);
  assert.equal(ui.read('undoStack.length'), historySize);
  assert.equal(ui.nativeCalls.some(c => c.action === 'importAudio'), false);
  ui.begin(before.clips[0].id, .2); ui.move(.8); ui.end();
  assert.deepEqual(ui.project(), before, 'Dragging during review can select time but cannot rearrange clips');
  ui.selectWaveform(3, 3.4); ui.click('delete');
  assert.equal(ui.project().review.cuts.length, 3);
  assert.deepEqual(ui.project().review.baselineClips, before.review.baselineClips);
  assert.equal(ui.read('undoStack.length'), historySize + 1);
});

test('pending cuts can be saved and auditioned but require approval or restore before export', async () => {
  const ui = await batchReview();
  ui.click('export');
  assert.equal(ui.element('exportDialog').open, true);
  assert.equal(ui.element('exportConfirm').disabled, true);
  assert.match(ui.element('exportReviewNotice').textContent, /2 pending cuts/);
  await ui.click('exportConfirm');
  assert.equal(ui.nativeCalls.some(c => c.action === 'exportAudio'), false);
  const cuts = ui.project().review.cuts;
  ui.reviewCut(cuts[0].id); ui.click('reviewApprove');
  ui.reviewCut(cuts[1].id); ui.click('reviewRestore');
  assert.equal(ui.element('exportConfirm').disabled, false);
  assert.equal(ui.element('exportReviewNotice').hidden, true);
  await ui.click('exportConfirm');
  assert.equal(ui.element('exportAckDialog').open, true);
  assert.equal(ui.nativeCalls.some(c => c.action === 'exportAudio'), false);
  await ui.click('exportAckConfirm');
  const exported = ui.nativeCalls.find(c => c.action === 'exportAudio');
  assert.deepEqual(exported.payload.clips, ui.project().clips);
  assert.deepEqual(exported.payload.sources.map(s => s.path), ['/speech.wav']);
});

test('rapid original/edited audition ignores stale replies and ticks without moving main timeline time', async () => {
  const ui = await batchReview({deferPlay: true});
  ui.ruler(4); const mainTime = ui.read('time');
  const original = ui.click('reviewOriginal'), firstCall = ui.nativeCalls.filter(c => c.action === 'play')[0];
  const edited = ui.click('reviewEdited'), secondCall = ui.nativeCalls.filter(c => c.action === 'play')[1];
  assert.notEqual(firstCall.payload.playbackId, secondCall.payload.playbackId);
  assert.equal(firstCall.payload.time, 0); assert.equal(secondCall.payload.time, 0);
  assert.ok(core.duration({clips: firstCall.payload.clips}) > core.duration({clips: secondCall.payload.clips}));
  ui.playbackEvent(.7, true, firstCall.payload.playbackId);
  assert.equal(ui.read('previewPlayback.time'), 0);
  ui.resolvePlay(0); await original;
  assert.equal(ui.read('playPending'), true);
  ui.resolvePlay(1); await edited;
  ui.playbackEvent(.8, true, secondCall.payload.playbackId);
  assert.equal(ui.read('previewPlayback.time'), .8);
  assert.equal(ui.read('time'), mainTime);
  const calls = ui.nativeCalls.length;
  ui.click('reviewStop');
  assert.ok(ui.nativeCalls.slice(calls).some(c => c.action === 'pause'));
  ui.playbackEvent(1.2, true, secondCall.payload.playbackId);
  assert.equal(ui.read('playing'), false);
  assert.equal(ui.read('previewPlayback'), null);
  assert.equal(ui.read('time'), mainTime);
});

test('a stopped or replaced audition pauses native playback even after an initial false tick', async () => {
  const ui = await batchReview();
  await ui.click('reviewOriginal');
  ui.playbackEvent(0, false);
  assert.equal(ui.read('playing'), false);
  assert.equal(ui.read('wantsPlayback'), true);
  const count = ui.nativeCalls.filter(c => c.action === 'pause').length;
  ui.click('reviewStop');
  assert.equal(ui.nativeCalls.filter(c => c.action === 'pause').length, count + 1);
  for(const action of [() => ui.reviewCut(ui.project().review.cuts[1].id), () => ui.click('undo'), () => ui.load(reviewFixture())]) {
    await ui.click('reviewOriginal');
    const before = ui.nativeCalls.filter(c => c.action === 'pause').length;
    action();
    assert.equal(ui.nativeCalls.filter(c => c.action === 'pause').length, before + 1);
    assert.equal(ui.read('previewPlayback'), null);
    if(!ui.project().review){ui.search('um');await ui.click('bulkDelete');}
  }
});

test('empty-track and gap selections do not create an empty review or lock the arrangement', async () => {
  const original = reviewFixture();
  original.clips = [{...original.clips[0], duration: 3}, {...original.clips[0], id: 'later', sourceStart: 8, start: 8, duration: 4}];
  for(const [start, end, track] of [[1, 2, 1], [4, 6, 0]]) {
    const ui = editor(original);
    ui.selectWaveform(start, end, track); ui.click('reviewSelection');
    assert.deepEqual(ui.project(), original);
    assert.equal(ui.read('undoStack.length'), 0);
    assert.equal(ui.element('import').disabled, false);
    assert.match(ui.element('toast').textContent, /No audio in this selection/);
  }
  const imported = editor(review.create(original, []));
  assert.equal(imported.element('reviewEndActions').hidden, false);
  assert.equal(imported.element('reviewClear').disabled, false);
  imported.click('reviewClear');
  assert.deepEqual(imported.project(), original);
});

test('inserted silence supports review, virtual source boundaries, and individual restore without crashing', async () => {
  const original = reviewFixture();
  original.clips.push({id: 'pause', kind: 'silence', sourceStart: 0, start: 0, duration: 4, track: 1});
  const ui = editor(original);
  ui.selectWaveform(1, 2, 1); ui.click('reviewSelection');
  assert.equal(ui.project().review.cuts.length, 1);
  assert.match(ui.element('reviewSource').textContent, /Inserted silence/);
  assert.equal(ui.element('reviewWaveTitle').textContent, 'Inserted silence · segment seconds');
  assert.match(ui.element('reviewWaveLegend').textContent, /no waveform/);
  ui.element('reviewStart').value = '.8'; ui.element('reviewEnd').value = '2.1'; ui.click('reviewApplyBounds');
  assert.deepEqual(ui.project().review.cuts[0].ranges, [{clipId: 'pause', sourceStart: .8, sourceEnd: 2.1}]);
  ui.click('reviewRestore');
  assert.deepEqual(audibleClips(ui.project().clips), audibleClips(original.clips));
  ui.click('reviewClear');
  assert.deepEqual(ui.project(), original);
});


test('precise time labels round to hundredths and carry across minute boundaries', async () => {
  const ui = editor(reviewFixture());
  assert.equal(ui.read('fmt(18.65, true)'), '00:18.65');
  assert.equal(ui.read('fmt(36.959333, true)'), '00:36.96');
  assert.equal(ui.read('fmt(59.999, true)'), '01:00.00');
  assert.equal(ui.read('fmt(59.999)'), '00:59');
});

if(process.env.PODCAST_ACTIVITY_FIXTURE)test('actual recording silent proposals are blocked through the production Review matches handler after ripple edits', async () => {
  const windows=JSON.parse(fs.readFileSync(process.env.PODCAST_ACTIVITY_FIXTURE)).windows;
  const ranges=[[17.28,17.89],[26.43,27.03]];
  const original={version:1,name:'Actual recording timing regression',sources:[{id:'speech',path:'/actual-recording.m4a',duration:39.50933333333333,words:ranges.map(([start,end],i)=>({id:String(i),text:'然后',start,end}))}],clips:[{id:'retained',sourceId:'speech',sourceStart:15,start:7,duration:15,track:0}]};
  const ui=editor(original,{activity:r=>windows[ranges.findIndex(([a,b])=>Math.abs(a-r.start)<1e-8&&Math.abs(b-r.end)<1e-8)]});
  ui.search('然后');await ui.click('bulkDelete');
  assert.deepEqual(ui.project(),original);assert.equal(ui.read('undoStack.length'),0);
  const request=ui.nativeCalls.find(c=>c.action==='cutActivity');
  request.payload.ranges.forEach((r,i)=>{near(r.start,ranges[i][0]);near(r.end,ranges[i][1]);});
});
function modelsEditor(options = {}) {
  const status = {model: 'large-v3-turbo', models: [
    {id: 'tiny', label: 'Tiny', detail: 'Quick drafts', bytes: 77691713, installed: true},
    {id: 'large-v3-turbo', label: 'Large v3 Turbo', detail: 'Default', bytes: 1624555275, installed: options.turboInstalled !== false},
    {id: 'large-v3', label: 'Large v3', detail: 'Full large model', bytes: 3095033483, installed: false}
  ]};
  const ui = editor(reviewFixture(), {nativeReply(message) {
    const {action, payload} = message;
    const model = status.models.find(m => m.id === payload.model);
    if(action === 'installModel') {
      if(options.failDownload) return {error: 'Model verification failed.'};
      model.installed = true;
    }
    if(action === 'selectModel') {
      assert.ok(model.installed); status.model = model.id;
    }
    if(action === 'transcribe') return {result: {model: payload.model, words: [{id: 'word', text: 'hello', start: 1, end: 2}]}};
    if(['modelStatus', 'selectModel', 'installModel'].includes(action)) return {result: {...status, installed: status.models.find(m => m.id === status.model).installed}};
    return {result: {}};
  }});
  return ui;
}
function chooseModel(ui, id) { ui.element('modelChoice').value = id; ui.element('modelChoice').onchange(); }

test('model manager switches installed models without downloading or changing the project', async () => {
  const ui = modelsEditor(), original = ui.project();
  await ui.click('modelManage');
  assert.equal(ui.element('modelDialog').open, true);
  assert.match(ui.element('modelChoice').innerHTML, /Tiny.*Installed/);
  chooseModel(ui, 'tiny');
  assert.equal(ui.element('modelInstall').textContent, 'Use model');
  await ui.click('modelInstall');
  assert.equal(ui.nativeCalls.some(c => c.action === 'installModel'), false);
  assert.equal(ui.nativeCalls.find(c => c.action === 'selectModel').payload.model, 'tiny');
  assert.match(ui.element('modelManage').textContent, /Tiny/);
  assert.deepEqual(ui.project(), original); assert.equal(ui.read('dirty'), false);
  assert.equal(ui.nativeCalls.some(c => c.action === 'transcribe'), false);
  await ui.click('transcribe');
  assert.equal(ui.nativeCalls.find(c => c.action === 'transcribe').payload.model, 'tiny');
  assert.equal(ui.project().sources[0].transcriptionModel, 'tiny');
});

test('model download uses the chosen model and resumes only the requesting recording', async () => {
  const ui = modelsEditor({turboInstalled: false});
  await ui.click('transcribe');
  assert.equal(ui.element('modelDialog').open, true);
  chooseModel(ui, 'large-v3');
  assert.equal(ui.element('modelInstall').textContent, 'Download & use');
  assert.match(ui.element('modelSize').textContent, /3.10 GB/);
  await ui.click('modelInstall');
  const actions = ui.nativeCalls.filter(c => ['installModel', 'selectModel', 'transcribe'].includes(c.action));
  assert.deepEqual(actions.map(c => [c.action, c.payload.model]), [['installModel', 'large-v3'], ['selectModel', 'large-v3'], ['transcribe', 'large-v3']]);
  assert.equal(actions[2].payload.source.id, 'speech');
  assert.equal(ui.read('busy'), false);
});

test('failed downloads retain the current model and transcript; cancelling clears pending transcription', async () => {
  const ui = modelsEditor({failDownload: true}), original = ui.project();
  const timersBefore = ui.toastTimeouts();
  await ui.click('modelManage'); chooseModel(ui, 'large-v3'); await ui.click('modelInstall');
  assert.equal(ui.nativeCalls.some(c => c.action === 'selectModel'), false);
  assert.match(ui.element('modelManage').textContent, /Large v3 Turbo/);
  assert.deepEqual(ui.project(), original); assert.equal(ui.read('busy'), false);
  assert.equal(ui.element('toast').hidden, false);
  assert.match(ui.element('toast').textContent, /Model verification failed/);
  assert.equal(ui.toastTimeouts(), timersBefore, 'Download errors must stay visible until dismissed');
  await ui.click('modelManage');
  assert.equal(ui.element('modelError').hidden, false);
  assert.match(ui.element('modelError').textContent, /Model verification failed/);
  const pending = modelsEditor({turboInstalled: false});
  await pending.click('transcribe'); pending.click('modelCancel');
  await pending.click('modelManage'); chooseModel(pending, 'tiny'); await pending.click('modelInstall');
  assert.equal(pending.nativeCalls.some(c => c.action === 'transcribe'), false);
  assert.equal(pending.read('pendingTranscribe'), null);
});

test('partial model download shows resume state and real errors mentioning cancel are not swallowed', async () => {
  let shouldFail = true;
  const status = {model: 'large-v3-turbo', models: [
    {id: 'large-v3-turbo', label: 'Large v3 Turbo', detail: 'Default', bytes: 1624555275, installed: false, partialBytes: 0}
  ]};
  const ui = editor(reviewFixture(), {nativeReply(message) {
    const {action} = message;
    if(action === 'installModel') {
      if(shouldFail) {
        status.models[0].partialBytes = 812277638;
        return {error: 'The model download timed out at 50%. Your progress was saved; click Resume download to continue.'};
      }
      status.models[0].installed = true; status.models[0].partialBytes = 0;
    }
    if(action === 'selectModel') { assert.ok(status.models[0].installed); }
    if(action === 'transcribe') return {result: {model: 'large-v3-turbo', words: [{id: 'w0', text: 'ok', start: 1, end: 2}]}};
    if(['modelStatus', 'selectModel', 'installModel'].includes(action)) return {result: {...status, installed: status.models[0].installed}};
    return {result: {}};
  }});
  await ui.click('transcribe');
  await ui.click('modelInstall');
  assert.equal(ui.element('toast').hidden, false);
  assert.match(ui.element('toast').textContent, /timed out at 50%/);
  await ui.click('transcribe');
  assert.equal(ui.element('modelInstall').textContent, 'Resume download');
  assert.match(ui.element('modelState').textContent, /Partially downloaded \(50%\)/);
  assert.equal(ui.element('modelError').hidden, false);
  shouldFail = false;
  await ui.click('modelInstall');
  assert.equal(ui.element('modelError').hidden, true);
  assert.equal(ui.nativeCalls.filter(c => c.action === 'transcribe').length, 1);
  ui.read('(fail(Error("Finish or cancel the current operation before opening another project.")), true)');
  assert.match(ui.element('toast').textContent, /Finish or cancel/);
  ui.element('toast').hidden = true;
  ui.read('(fail(Error("Cancelled.")), true)');
  assert.equal(ui.element('toast').hidden, true);
});

test('language toggle preserves project, text, selection, playback time, and undo history', async () => {
  const ui = editor(fixture());
  ui.select('a'); ui.element('fadeIn').value = '1'; ui.element('fadeOut').value = '0'; ui.element('clipGain').value = '100'; ui.click('applyEffects');
  ui.ruler(4); ui.select('b');
  const before = ui.project(), time = ui.read('time'), selected = ui.read('selectedClip'), history = ui.read('undoStack.length');
  await ui.click('languageToggle');
  assert.equal(ui.read('displayLanguage'), 'zh');
  assert.equal(ui.element('toast').textContent, '');
  assert.deepEqual(ui.project(), before); assert.equal(ui.read('time'), time);
  assert.equal(ui.read('selectedClip'), selected); assert.equal(ui.read('undoStack.length'), history);
  assert.ok(ui.read('words').every(w => before.sources.flatMap(s => s.words).some(original => original.text === w.text)));
  await ui.click('languageToggle');
  assert.equal(ui.read('displayLanguage'), 'en');
  assert.deepEqual(ui.project(), before); assert.equal(ui.read('undoStack.length'), history);
  assert.deepEqual(ui.nativeCalls.filter(c => c.action === 'setLanguage').map(c => c.payload.language), ['zh','en']);
});

test('Chinese review status and model picker retain semantic states and selected model', async () => {
  const ui = editor(reviewFixture());
  ui.selectWaveform(1, 1.5); ui.click('reviewSelection');
  const before = ui.project(); await ui.click('languageToggle');
  assert.deepEqual(ui.project(), before);
  assert.match(ui.element('reviewSummary').textContent, /1 处待确认/);
  assert.match(ui.element('reviewList').innerHTML, /review-status pending/);
  assert.match(ui.element('reviewList').innerHTML, /待确认/);
  assert.equal(ui.element('reviewApprove').textContent, '确认剪切');
  const models = modelsEditor(); await models.click('modelManage'); chooseModel(models,'tiny');
  await models.click('languageToggle');
  assert.equal(models.read('modelChoice'), 'tiny');
  assert.equal(models.element('modelInstall').textContent, '使用此模型');
  assert.match(models.element('modelState').textContent, /已下载/);
  assert.equal(models.nativeCalls.some(c => ['selectModel','installModel'].includes(c.action)),false);
});


test('Delete keyboard shortcut and comparison playback work in Chinese', async () => {
  const ui = editor(reviewFixture());
  await ui.click('languageToggle');
  ui.selectWaveform(1,1.5);
  assert.equal(ui.key('Delete'),true);
  assert.equal(core.duration(ui.project()),11.5);
  ui.click('undo');
  ui.selectWaveform(1,1.5);ui.click('reviewSelection');
  await ui.click('reviewOriginal');
  assert.equal(ui.nativeCalls.filter(c=>c.action==='play').at(-1).payload.clips.length,1);
  assert.match(ui.element('reviewPlayback').textContent,/原音频/);
  await ui.click('languageToggle');
  assert.match(ui.element('reviewPlayback').textContent,/Original/);
  assert.equal(ui.read('previewPlayback.mode'),'original');
});


test('Chinese startup localizes the empty default title while retaining imported project titles', async () => {
  const blank=editor({version:1,name:'Untitled episode',sources:[],clips:[]},{language:'zh'});
  await Promise.resolve();await Promise.resolve();
  assert.equal(blank.project().name,'未命名节目');
  const existing=editor(fixture(),{language:'zh'});
  await Promise.resolve();await Promise.resolve();
  assert.equal(existing.project().name,'Interaction fixture');
  assert.equal(existing.read('displayLanguage'),'zh');
});

test('800 px/s lane renders only buffered words at clip-relative positions near 40.87 s',async()=>{
  const project=fixture();
  project.clips=[{...project.clips[0],start:30,sourceStart:5,duration:60},project.clips[3]];
  project.sources[0].words=[
    {id:'early',text:'early',start:5,end:6},
    {id:'straddle',text:'edge',start:14.5,end:15},
    {id:'current',text:'嗯',start:15.87,end:16.02},
    {id:'next',text:'next',start:16.1,end:16.38},
    {id:'late',text:'late',start:17,end:18}
  ];
  const ui=editor(project),scroll=ui.element('timelineScroll');
  ui.zoom((Math.log2(800)+3)/.13);near(ui.read('scale'),800);
  scroll.scrollLeft=40.37*800;scroll.onscroll();
  const html=ui.lane();
  assert.deepEqual([...html.matchAll(/data-word-key="([^"]+)"/g)].map(m=>m[1]),['a:straddle','a:current','a:next']);
  assert.doesNotMatch(ui.lane(1),/clip-caption/);
  const button=html.match(/<button [^>]*data-word-key="a:current"[^>]*>/)[0];
  near(Number(button.match(/data-word-time="([^"]+)"/)[1]),40.87);
  near(Number(button.match(/data-word-end="([^"]+)"/)[1]),41.02);
  near(Number(button.match(/left:([.\d]+)px/)[1]),(40.87-30)*800);
  near(Number(button.match(/width:([.\d]+)px/)[1]),120);
  ui.label('嗯');assert.match(ui.lane(),/word match filler/);
  ui.caption(40.87,'a:current');
  assert.deepEqual(ui.read('[...selected]'),['a:current']);assert.equal(ui.read('anchor'),'a:current');
  near(parseFloat(ui.element('rangeOverlay').style.left),40.87*800);
  near(parseFloat(ui.element('rangeOverlay').style.width),120);
  assert.match(ui.element('selectionInfo').textContent,/1 word/);
  await ui.doubleClick('a:current');
  near(ui.read('time'),40.87);
  await ui.click('play');
  near(ui.nativeCalls.find(c=>c.action==='play').payload.time,40.87);
  scroll.onscroll();assert.match(ui.lane(),/word selected match filler playing/);
  ui.click('fillersToggle');assert.match(ui.element('transcript').innerHTML,/word selected match filler playing/);
  scroll.scrollLeft=0;ui.click('play');scroll.onscroll();assert.doesNotMatch(ui.lane(),/a:current/);
});

test('zoomed-out lane thins ordinary labels but keeps priority markers',()=>{
  const p=reviewFixture();
  p.sources[0].words=Array.from({length:200},(_,i)=>({id:String(i),text:i===2?'嗯':'词',start:i*.05,end:(i+1)*.05}));
  const ui=editor(p);ui.zoom(35);ui.label('嗯');
  assert.ok((ui.lane().match(/data-word-key/g)||[]).length<50);
  assert.match(ui.lane(),/word match filler compact"[^>]*data-word-key="speech-clip:2"/);
  ui.selectWords(['speech-clip:3']);ui.element('timelineScroll').onscroll();
  assert.match(ui.lane(),/word selected compact"[^>]*data-word-key="speech-clip:3"/);
});

test('shared tokens and adjacent chips produce one review cut, directly removable and undoable',async()=>{
  const original=reviewFixture();
  original.sources[0].words=[{text:'就是然后，',start:1,end:1.5},{text:'那个。',start:1.5,end:2},{text:'保留',start:2,end:3}];
  const ui=editor(original);
  for(const label of ['就是','然后','那个'])ui.label(label);
  await ui.click('bulkRemoveNow');
  assert.equal(core.duration(ui.project()),12);assert.equal(ui.project().review,undefined);
  assert.deepEqual(ui.read('words.filter(w=>!w.mutedClip).map(w=>w.text)'),['保留']);
  assert.ok(ui.project().clips.some(c=>c.muted===true));
  assert.deepEqual(ui.nativeCalls.find(c=>c.action==='cutActivity').payload.ranges,[{start:1,end:1.5},{start:1.5,end:2}]);
  assert.equal(ui.element('toast').textContent,'Muted 3 matches. ⌘Z to undo.');
  ui.click('undo');assert.deepEqual(ui.project(),original);
  await ui.click('bulkDelete');
  assert.equal(ui.project().review.cuts.length,1);assert.equal(ui.element('bulkRemoveNow').disabled,true);
  ui.click('reviewRestore');await ui.click('bulkDelete');
  assert.equal(ui.project().review.cuts.length,1);
  assert.match(ui.element('cutTimingNotice').textContent,/Reapply cut/);
  ui.click('reviewClear');assert.deepEqual(ui.project(),original);
});

test('direct removal retains unverified audio and partial speech and reports skipped matches',async()=>{
  const p=reviewFixture(),ui=editor(p,{activity:r=>({start:r.start,step:.01,rms:Array(60).fill(r.start<2?0:.1)})});
  ui.search('um');await ui.click('bulkRemoveNow');
  assert.equal(core.duration(ui.project()),12);
  assert.equal(ui.read('words.filter(w=>!w.mutedClip)[0].text'),'um');
  assert.equal(ui.project().clips.filter(c=>c.muted).length,1);
  assert.match(ui.element('toast').textContent,/Kept 1/);assert.match(ui.element('cutTimingNotice').textContent,/quiet/);
  ui.click('undo');ui.search('keep');await ui.click('bulkRemoveNow');
  assert.deepEqual(ui.project(),p);assert.equal(ui.read('undoStack.length'),0);
  assert.match(ui.element('cutTimingNotice').textContent,/other speech/);
});

test('review keyboard, original waveform labels, nudges, auto-advance and finish share undo history',async()=>{
  const ui=await batchReview(),[first,second]=ui.project().review.cuts;
  assert.match(ui.element('reviewWaveWords').innerHTML,/class="focus" style="left:33\.33[^"]*".*>um<\/span>/);
  assert.equal(ui.key('a',true),false);
  ui.click('export');assert.equal(ui.key('a'),false);ui.click('exportCancel');
  assert.equal(ui.key(']'),true);assert.equal(ui.read('selectedReviewId'),second.id);
  assert.equal(ui.key('['),true);assert.equal(ui.read('selectedReviewId'),first.id);
  assert.equal(ui.key('o'),true);assert.equal(ui.read('previewPlayback.mode'),'original');
  assert.equal(ui.key('e'),true);assert.equal(ui.read('previewPlayback.mode'),'edited');
  ui.nudge('reviewStart',-50);ui.nudge('reviewEnd',10);
  const range=ui.project().review.cuts[0].ranges[0];
  near(range.sourceStart,.95);near(range.sourceEnd,1.51);assert.equal(ui.read('previewPlayback'),null);
  ui.click('undo');near(ui.project().review.cuts[0].ranges[0].sourceEnd,1.5);
  assert.equal(ui.key('r'),true);assert.equal(ui.read('selectedReviewId'),second.id);
  assert.equal(ui.key('a'),true);
  assert.deepEqual(ui.project().review.cuts.map(c=>c.status),['restored','approved']);
  ui.nudge('reviewEnd',-10);assert.equal(ui.project().review.cuts[1].status,'pending');
  ui.click('reviewApproveAll');
  const approved=ui.project();assert.deepEqual(approved.review.cuts.map(c=>c.status),['restored','approved']);
  ui.click('reviewCommit');assert.equal(ui.project().review,undefined);
  assert.equal(ui.element('import').disabled,false);assert.equal(ui.key('v'),false);
  near(core.duration(ui.project()),11.51);
  ui.click('undo');assert.deepEqual(ui.project(),approved);assert.equal(ui.read('sidebarMode'),'review');
  ui.click('redo');assert.equal(ui.project().review,undefined);
});

test('subtitle export uses the edited timeline regardless of search, holds pending reviews and preserves the project',async()=>{
  const ui=await batchReview();
  await ui.click('exportSubtitles');
  assert.ok(!ui.nativeCalls.some(c=>c.action==='exportSubtitles'));
  ui.click('reviewApproveAll');ui.click('reviewCommit');
  const before=ui.project();
  for(const format of ['srt','vtt']){
    ui.element('subtitleFormat').value=format;await ui.click('exportSubtitles');
    const payload=ui.nativeCalls.filter(c=>c.action==='exportSubtitles').at(-1).payload;
    assert.deepEqual(payload,{format,name:before.name,text:core.exportSubtitles(core.projectWords(before),format)});
    assert.match(payload.text,/00:00:02[.,]500 --> 00:00:03[.,]500\nkeep this sentence\./);
    assert.deepEqual(ui.project(),before);
  }
});

test('adjacent fillers are verified independently, with retained audio explained in both languages',async()=>{
  const p=reviewFixture();
  p.sources[0].words=[{text:'嗯',start:1,end:1.3},{text:'然后',start:1.3,end:1.6}];
  for(const action of ['bulkRemoveNow','bulkDelete']){
    const ui=editor(p,{activity:r=>({start:r.start,step:.01,rms:Array(35).fill(r.start===1?0:.1)})});
    ui.label('嗯');ui.label('然后');
    await ui.click(action);
    assert.deepEqual(ui.read('words.filter(w=>!w.mutedClip).map(w=>w.text)'),['嗯']);
    assert.match(ui.element('toast').textContent,/Kept 1 match\./);
    assert.match(ui.element('cutTimingNotice').textContent,/quiet audio/);
    await ui.click('languageToggle');
    assert.match(ui.element('toast').textContent,/保留 1 个/);
    assert.match(ui.element('cutTimingNotice').textContent,/静音/);
    ui.click('undo');assert.deepEqual(ui.project(),p);
  }
});

test('right-click context menu locks a transcript word, changes its state, protects it from bulk removal, and survives earlier cuts',async()=>{
  const p={version:1,name:'Lock test',sources:[{id:'s',name:'v.wav',path:'/tmp/v.wav',duration:10,channels:1,peaks:[.2,.2],words:[
    {id:'0',text:'um',start:.5,end:1.0},
    {id:'1',text:'wow',start:1.5,end:2.0},
    {id:'2',text:'uh',start:2.5,end:3.0},
    {id:'3',text:'really',start:3.5,end:4.0},
    {id:'4',text:'uh',start:5.0,end:5.5},
    {id:'5',text:'done.',start:6.0,end:6.5}
  ]}],clips:[{id:'c1',sourceId:'s',sourceStart:0,start:0,duration:10,track:0}]};
  const ui=editor(p);
  ui.label('uh');
  assert.equal(ui.element('fillerCount').textContent,'3');
  assert.equal(ui.element('matchCount').textContent,'2 matches');
  assert.equal(ui.element('wordContextMenu').hidden,true);

  // Right-clicking the first 'uh' opens the context menu with Lock word.
  assert.equal(ui.contextMenuWord('c1:2',420,260),true);
  assert.equal(ui.element('wordContextMenu').hidden,false);
  assert.match(ui.element('wordContextMenu').innerHTML,/data-menu-action="lock"/);
  assert.match(ui.element('wordContextMenu').innerHTML,/Lock word/);

  // Lock it: menu closes, word turns locked in transcript & timeline, sentence stays visible, counts update.
  ui.contextMenuAction('lock');
  assert.equal(ui.element('wordContextMenu').hidden,true);
  assert.equal(ui.project().sources[0].words[2].locked,true);
  assert.match(ui.element('transcript').innerHTML,/class="word locked" data-key="c1:2" data-locked="true"/);
  assert.match(ui.lane(),/class="word locked[^"]*"[^>]*data-word-key="c1:2" data-locked="true"/);
  assert.equal(ui.element('fillerCount').textContent,'2');
  assert.equal(ui.element('matchCount').textContent,'1 match · 1 locked');
  assert.match(ui.element('toast').textContent,/Locked 1 word from bulk removal\./);

  // First bulk-mute 'um' so the trailing clip gets a brand-new clip ID; verify 'uh' stays locked.
  ui.label('uh');ui.label('um');
  await ui.click('bulkRemoveNow');
  assert.deepEqual(ui.read('words.filter(w=>!w.mutedClip).map(w=>w.text)'),['wow','uh','really','uh','done.']);
  assert.equal(ui.read('words.filter(w=>!w.mutedClip)[1].locked'),true);

  // Now bulk-mute 'uh': only the unlocked second 'uh' is segmented & muted; the locked reaction 'uh' is protected!
  ui.label('um');ui.label('uh');
  assert.equal(ui.element('matchCount').textContent,'1 match · 1 locked');
  await ui.click('bulkRemoveNow');
  assert.deepEqual(ui.read('words.filter(w=>!w.mutedClip).map(w=>w.text)'),['wow','uh','really','done.']);
  assert.equal(ui.read('words.filter(w=>!w.mutedClip)[1].locked'),true);
  assert.equal(ui.element('matchCount').textContent,'0 matches · 1 locked');
  assert.equal(ui.element('bulkRemoveNow').disabled,true);
  assert.equal(ui.element('bulkDelete').disabled,true);

  // Undo restores the muted 'uh' while keeping the lock intact; second undo restores 'um'; third undo unlocks.
  ui.click('undo');
  assert.deepEqual(ui.read('words.filter(w=>!w.mutedClip).map(w=>w.text)'),['wow','uh','really','uh','done.']);
  assert.equal(ui.read('words.filter(w=>!w.mutedClip)[1].locked'),true);
  ui.click('undo');ui.click('undo');
  assert.equal(ui.project().sources[0].words[2].locked,undefined);
});

test('context menu supports multi-word, mixed, timeline caption unlock, Escape/outside close, bulk review protection, and Chinese localization',async()=>{
  const p={version:1,name:'Multi lock',sources:[{id:'s',name:'v.wav',path:'/tmp/v.wav',duration:10,channels:1,peaks:[.2,.2],words:[
    {id:'0',text:'you',start:1.0,end:1.4},
    {id:'1',text:'know',start:1.4,end:1.8},
    {id:'2',text:'uh',start:3.0,end:3.4},
    {id:'3',text:'fine.',start:4.0,end:4.5}
  ]}],clips:[{id:'c1',sourceId:'s',sourceStart:0,start:0,duration:10,track:0}]};
  const ui=editor(p);

  // Select 'you' and 'know', right-click 'know' (already in selection) -> preserves both words.
  ui.selectWords(['c1:0','c1:1']);
  assert.equal(ui.contextMenuWord('c1:1'),true);
  assert.match(ui.element('wordContextMenu').innerHTML,/Lock 2 words/);

  // Escape closes the menu without clearing the word selection.
  assert.equal(ui.key('Escape'),true);
  assert.equal(ui.element('wordContextMenu').hidden,true);
  assert.deepEqual(ui.read('[...selected]'),['c1:0','c1:1']);

  // Reopen via right-click on transcript background while selection is active, then lock both words.
  assert.equal(ui.contextMenuWord(null),true);
  ui.contextMenuAction('lock');
  assert.equal(ui.project().sources[0].words[0].locked,true);
  assert.equal(ui.project().sources[0].words[1].locked,true);

  // Bulk review ('Review matches') also skips locked 'you know' and only proposes unlocked 'uh'.
  ui.label('you know');ui.label('uh');
  assert.equal(ui.element('matchCount').textContent,'1 match · 1 locked');
  await ui.click('bulkDelete');
  assert.equal(ui.project().review.cuts.length,1);
  assert.equal(ui.project().review.cuts[0].label,'uh');
  ui.click('reviewClear');

  // Mixed selection ('know' locked + 'uh' unlocked) shows BOTH Lock and Unlock actions.
  ui.selectWords(['c1:1','c1:2']);
  assert.equal(ui.contextMenuWord('c1:1'),true);
  assert.match(ui.element('wordContextMenu').innerHTML,/data-menu-action="lock"/);
  assert.match(ui.element('wordContextMenu').innerHTML,/data-menu-action="unlock"/);

  // Clicking outside closes the menu.
  ui.pointerDownOutside();
  assert.equal(ui.element('wordContextMenu').hidden,true);

  // Switch to Chinese and verify localized locked counts, menu labels, and timeline caption unlock.
  await ui.click('languageToggle');
  assert.equal(ui.element('matchCount').textContent,'1 个搜索结果 · 1 个已锁定');
  ui.selectWords(['c1:0']);
  assert.equal(ui.contextMenuCaption('c1:0'),true);
  assert.match(ui.element('wordContextMenu').innerHTML,/解锁词语/);
  ui.contextMenuAction('unlock');
  assert.equal(ui.project().sources[0].words[0].locked,undefined);
  assert.match(ui.element('toast').textContent,/已解锁 1 个词语。/);
});

test('differentiates filler labels, verified bulk-removal candidates, and auto-kept matches with clear right-click guidance in EN and ZH',async()=>{
  const p={version:1,name:'Candidate coloring',sources:[{id:'s',name:'v.wav',path:'/tmp/v.wav',duration:12,channels:1,peaks:[.2,.2],words:[
    {id:'0',text:'hello',start:0.5,end:1.0},
    {id:'1',text:'嗯',start:1.5,end:1.9},
    {id:'2',text:'嗯',start:2.5,end:2.9},
    {id:'3',text:'然后',start:3.5,end:3.9},
    {id:'4',text:'就是说',start:4.5,end:5.1},
    {id:'5',text:'那个',start:6.0,end:6.4}
  ]}],clips:[{id:'c1',sourceId:'s',sourceStart:0,start:0,duration:12,track:0}]};
  // Word 1 ('嗯' @ 1.5–1.9) has quiet audio (kept); Word 2 ('嗯' @ 2.5–2.9) is audible (candidate);
  // Word 3 ('然后' @ 3.5–3.9) starts 0.20s before speech onset (kept); Word 4 ('就是说') is partial when only '就是' is selected (kept);
  // Word 5 ('那个') is an unselected filler label.
  const ui=editor(p,{activity:r=>{
    if(Math.abs(r.start-1.5)<.01)return {start:1.5,step:.01,rms:Array(40).fill(0)};
    if(Math.abs(r.start-3.5)<.01)return {start:3.5,step:.01,rms:[...Array(20).fill(0),...Array(20).fill(.2)]};
    return {start:r.start,step:.01,rms:Array(Math.ceil((r.end-r.start)/.01)).fill(.15)};
  }});

  // Legend is hidden before filler panel/search is active; opening Filler panel shows legend and lavender filler labels only.
  assert.equal(ui.element('bulkLegend').hidden,true);
  ui.click('fillersToggle');
  assert.equal(ui.element('bulkLegend').hidden,false);
  assert.match(ui.element('transcript').innerHTML,/class="word filler" data-key="c1:5" data-bulk-state="filler"/);
  // Right-clicking an unselected filler before choosing chips tells user it is a labeled filler (can pre-lock or select chip).
  ui.contextMenuWord('c1:5');
  assert.match(ui.element('wordContextMenu').innerHTML,/data-menu-status="filler"/);
  assert.match(ui.element('wordContextMenu').innerHTML,/Labeled filler/);
  assert.match(ui.element('wordContextMenu').innerHTML,/Protect from future bulk removal/);

  // Select chips '嗯', '然后', and '就是' (leaving '那个' unselected).
  ui.label('嗯');ui.label('然后');ui.label('就是');
  // Partial token '就是说' is synchronously classified as kept (no need to lock) even before async cutActivity finishes.
  assert.match(ui.element('transcript').innerHTML,/class="word filler match-kept" data-key="c1:4" data-bulk-state="kept"/);

  // Flush background cutActivity microtasks; quiet '嗯' (c1:1) and early-onset '然后' (c1:3) flip to match-kept.
  await new Promise(r=>setTimeout(r,0));
  const activityCallsAfterFirstCheck=ui.nativeCalls.filter(c=>c.action==='cutActivity').length;
  assert.ok(activityCallsAfterFirstCheck>=1);
  const html=ui.element('transcript').innerHTML;
  assert.match(html,/class="word filler match-kept" data-key="c1:1" data-bulk-state="kept"/);
  assert.match(html,/class="word match filler" data-key="c1:2" data-bulk-state="candidate"/);
  assert.match(html,/class="word filler match-kept" data-key="c1:3" data-bulk-state="kept"/);
  assert.match(html,/class="word filler match-kept" data-key="c1:4" data-bulk-state="kept"/);
  assert.match(html,/class="word filler" data-key="c1:5" data-bulk-state="filler"/);
  assert.match(ui.lane(),/class="word match filler[^"]*"[^>]*data-word-key="c1:2" data-bulk-state="candidate"/);
  assert.match(ui.lane(),/class="word filler match-kept[^"]*"[^>]*data-word-key="c1:1" data-bulk-state="kept"/);
  assert.equal(ui.element('matchCount').textContent,'1 to remove · 3 kept');

  // Re-toggling '嗯' off and back on reuses cached cutActivity verdicts without redundant native calls.
  ui.label('嗯');ui.label('嗯');
  await new Promise(r=>setTimeout(r,0));
  assert.equal(ui.nativeCalls.filter(c=>c.action==='cutActivity').length,activityCallsAfterFirstCheck);
  assert.equal(ui.element('matchCount').textContent,'1 to remove · 3 kept');

  // Right-click each word state and verify unmistakable status + lock guidance:
  // 1. Bulk removal candidate (c1:2): prominent Lock action.
  ui.contextMenuWord('c1:2');
  assert.match(ui.element('wordContextMenu').innerHTML,/data-menu-status="candidate"/);
  assert.match(ui.element('wordContextMenu').innerHTML,/Bulk removal candidate/);
  assert.match(ui.element('wordContextMenu').innerHTML,/Will be removed by bulk delete — lock to keep\./);
  assert.doesNotMatch(ui.element('wordContextMenu').innerHTML,/muted-lock/);

  // 2. Auto-kept quiet audio (c1:1): not a deletion candidate, no need to lock.
  ui.contextMenuWord('c1:1');
  assert.match(ui.element('wordContextMenu').innerHTML,/data-menu-status="kept"/);
  assert.match(ui.element('wordContextMenu').innerHTML,/Not a deletion candidate/);
  assert.match(ui.element('wordContextMenu').innerHTML,/quiet audio/);
  assert.match(ui.element('wordContextMenu').innerHTML,/no need to lock/i);
  assert.match(ui.element('wordContextMenu').innerHTML,/muted-lock/);

  // 3. Auto-kept early onset (c1:3) and partial token (c1:4): specific reasons shown.
  ui.contextMenuWord('c1:3');
  assert.match(ui.element('wordContextMenu').innerHTML,/starts before speech/);
  ui.contextMenuWord('c1:4');
  assert.match(ui.element('wordContextMenu').innerHTML,/partial token/);

  // 4. Unselected filler while filter is active (c1:5): labeled filler, not in current bulk removal.
  ui.contextMenuWord('c1:5');
  assert.match(ui.element('wordContextMenu').innerHTML,/data-menu-status="filler"/);
  assert.match(ui.element('wordContextMenu').innerHTML,/Not in current bulk removal — no need to lock\./);
  assert.match(ui.element('wordContextMenu').innerHTML,/muted-lock/);

  // 5. Regular non-filler word (c1:0): not a deletion candidate, no need to lock.
  ui.contextMenuWord('c1:0');
  assert.match(ui.element('wordContextMenu').innerHTML,/data-menu-status="normal"/);
  assert.match(ui.element('wordContextMenu').innerHTML,/Not a deletion candidate/);
  assert.match(ui.element('wordContextMenu').innerHTML,/No need to lock\./);

  // Switch to Chinese and verify matchCount + context menu guidance localize cleanly.
  await ui.click('languageToggle');
  assert.equal(ui.element('matchCount').textContent,'1 处待移除 · 3 处将保留');
  ui.contextMenuWord('c1:2');
  assert.match(ui.element('wordContextMenu').innerHTML,/批量删除候选/);
  assert.match(ui.element('wordContextMenu').innerHTML,/如需保留请锁定/);
  ui.contextMenuWord('c1:1');
  assert.match(ui.element('wordContextMenu').innerHTML,/非删除候选/);
  assert.match(ui.element('wordContextMenu').innerHTML,/音频偏静/);
  assert.match(ui.element('wordContextMenu').innerHTML,/无需锁定/);
});

test('clip edits share source data, locking copies one word, and redo restores the same project', async () => {
  const p = fixture();
  p.sources[0].processedPeaks = [.4, .6];
  const ui = editor(p);
  ui.ruler(1.5);
  ui.key('x');
  assert.equal(ui.read('undoStack[0].sources === project.sources'), true);
  assert.equal(ui.read('undoStack[0].clips[1] === project.clips[2]'), true);
  assert.equal(ui.read('words.filter(w=>w.track===0 && w.id==="one").length'), 2);
  ui.contextMenuWord('a:one');
  ui.contextMenuAction('lock');
  assert.equal(ui.read(`(() => {
    const a=undoStack.at(-1).sources[0],b=project.sources[0];
    return a.peaks===b.peaks && a.processedPeaks===b.processedPeaks &&
      a.words!==b.words && !a.words[0].locked && b.words[0].locked && a.words[1]===b.words[1];
  })()`),true);
  const locked = ui.project();
  await ui.click('undo');
  assert.equal(ui.read('words.some(w=>w.locked)'),false);
  await ui.click('undo');
  assert.deepEqual(ui.project(),p);
  await ui.click('redo');
  await ui.click('redo');
  assert.deepEqual(ui.project(),locked);
});

test('cached projections agree with fresh projection and phrase search across splits and ripple edits', async () => {
  const p=fixture();
  p.sources[0].words=[
    {text:'嗯',start:21,end:21.5},
    {text:'you',start:1,end:1.35},
    {text:'know',start:1.6,end:2},
    {text:'嗯',start:11,end:11.7}
  ];
  const ui=editor(p);
  const verify=()=>{
    const expected=core.projectWords(ui.project());
    assert.deepEqual(ui.read('chronologicalIndex().list'),expected);
    const unlocked=core.labels.flatMap(l=>core.filterUnlockedMatches(core.findMatches(expected,l)));
    assert.equal(Number(ui.element('fillerCount').textContent),unlocked.length);
    assert.deepEqual(ui.read('matches'),core.findMatches(expected,ui.element('search').value));
  };
  ui.search('you know');verify();
  ui.ruler(1.5);ui.key('x');verify();
  assert.equal(ui.read('matches.length'),1,'only the unsplit copy matches');
  ui.search('嗯');
  ui.select('b');ui.key('z');verify();
  ui.selectWaveform(9.8,11.25);
  await ui.click('delete');verify();
  await ui.click('undo');verify();
  await ui.click('redo');verify();
});

test('waveform maxima include edge samples and exclude louder peaks outside the interval', () => {
  const p=fixture();
  const peaks=p.sources[0].peaks=Array.from({length:513},(_,i)=>Math.sin(i*7.53)*.6);
  peaks[15]=-1;peaks[480]=.99;
  const ui=editor(p);
  const ranges=[[0,1],[0,513],[15,32],[16,480],[17,480],[32,65],[97,112],[110,401],[477,481],[512,513]];
  const actual=ui.read(`${JSON.stringify(ranges)}.map(([a,b])=>peakMax(project.sources[0].peaks,a,b))`);
  ranges.forEach(([a,b],i)=>assert.ok(Math.abs(actual[i]-Math.max(...peaks.slice(a,b).map(Math.abs)))<1e-6));
});

test('autosave omits previously cached peaks and unchanged transcripts while preserving edits and explicit saves', async () => {
  const p=fixture();
  p.version=3;
  p.sources[0].processedPeaks=[.1,.2];
  const ui=editor(p,{nativeReply:()=>({result:{directory:'/tmp/test-directory'}})});
  async function flush(force=false){
    ui.read(`flushAutoSave(${force})`);
    await new Promise(resolve=>setImmediate(resolve));
    return ui.nativeCalls.filter(c=>c.action==='autoSaveProject').at(-1).payload.project.sources[0];
  }
  assert.deepEqual(await flush(),p.sources[0],'standalone import seeds peak and transcript caches');
  const {peaks,processedPeaks,words,...metadata}=p.sources[0];
  assert.deepEqual(await flush(),metadata,'routine autosave omits cached peaks and unchanged words');
  assert.deepEqual(await flush(true),p.sources[0],'forced autosave sends full peaks and words');
  // Changing words (e.g. locking a word) sends updated words while still omitting unchanged peaks
  ui.read(`(project={...project,sources:project.sources.map((s,i)=>i===0?{...s,words:s.words.map((w,j)=>j===0?{...w,locked:true}:w)}:s)}, true)`);
  const afterWordEdit=await flush();
  assert.equal(afterWordEdit.peaks,undefined,'unchanged peaks remain omitted after word lock');
  assert.equal(afterWordEdit.words[0].locked,true,'modified words are sent on autosave');
  // Reload from v3 directory hydrates caches
  ui.load({directory:'/tmp/other-directory',project:p});
  assert.deepEqual(await flush(),metadata,'v3 directory load already hydrated peak and transcript caches');
  ui.load({directory:'/tmp/test-directory',project:p,missingProcessedCache:true});
  assert.deepEqual(await flush(),p.sources[0],'missing processed cache forces full resend');
  await ui.click('saveAs');
  assert.deepEqual(ui.nativeCalls.find(c=>c.action==='saveProject').payload.project,p);
});

test('late mirrored scrollbar events cannot cancel newer input on either surface',()=>{
  const ui=editor(fixture()),timeline=ui.element('timelineScroll'),bar=ui.element('timelineHScroll'),thumb=ui.element('timelineHScrollThumb');
  bar.clientWidth=timeline.clientWidth=800;
  bar.getBoundingClientRect=()=>({left:0,right:800,top:0,bottom:24});
  ui.zoom(75);
  timeline.scrollLeft=100;timeline.onscroll();
  const thumbAt100=Number(thumb.dataset.thumbLeft);
  assert.ok(thumbAt100>2);
  timeline.scrollLeft=200;timeline.onscroll();
  const thumbAt200=Number(thumb.dataset.thumbLeft);
  assert.ok(thumbAt200>thumbAt100);
  assert.equal(bar.scrollLeft,0,'Custom scrollbar container never shifts internal scrollLeft');
  bar.onpointerdown({button:0,pointerId:1,clientX:thumbAt200+10,target:thumb,preventDefault(){}});
  bar.onpointermove({pointerId:1,clientX:thumbAt200+110});
  bar.onpointerup({pointerId:1});
  assert.ok(timeline.scrollLeft>200);
});
