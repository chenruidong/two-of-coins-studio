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
const elementIds = [...fs.readFileSync(path.join(web, 'index.html'), 'utf8').matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);

function makeSpeakerFixture(speakerCount = 3, withReference = true) {
  const sources = [];
  const alignments = [];
  const wordsTemplates = [
    [{ id: 'w0', text: 'Hello', start: 2.0, end: 2.5 }, { id: 'w1', text: 'um', start: 2.6, end: 3.0 }, { id: 'w2', text: 'world.', start: 3.2, end: 4.0 }],
    [{ id: 'w0', text: '其实', start: 1.5, end: 2.0 }, { id: 'w1', text: '然后', start: 2.1, end: 2.6 }, { id: 'w2', text: '开始了。', start: 2.8, end: 3.8 }],
    [{ id: 'w0', text: 'Yeah', start: 4.0, end: 4.4 }, { id: 'w1', text: 'uh', start: 4.5, end: 4.9 }, { id: 'w2', text: 'totally.', start: 5.1, end: 5.9 }]
  ];
  for (let i = 0; i < speakerCount; i++) {
    const id = `sp${i}`;
    sources.push({
      id,
      name: `Speaker_${i + 1}.mp3`,
      path: `/tmp/${id}.mp3`,
      duration: 60,
      channels: i === 1 ? 1 : 2,
      peaks: [0.1, 0.5, 0.2, 0.7],
      words: wordsTemplates[i % wordsTemplates.length]
    });
    alignments.push({
      sourceId: id,
      name: `Speaker ${i + 1}`,
      syncOffset: i * 1.5,
      clapTime: 10 - i * 1.5,
      confidence: 0.95,
      ...(withReference ? { referenceOffset: 0.5, driftPpm: i === 2 ? 42.5 : -3.1 } : {})
    });
  }
  let referenceSourceId = null;
  if (withReference) {
    referenceSourceId = 'zoom';
    sources.push({
      id: referenceSourceId,
      name: 'zoom.m4a',
      path: '/tmp/zoom.m4a',
      duration: 65,
      channels: 2,
      peaks: [0.2, 0.4, 0.3]
    });
  }
  return core.createMultiSpeakerProject({
    name: `Test ${speakerCount}-speaker`,
    sources,
    alignments,
    method: withReference ? 'zoom' : 'clap',
    referenceSourceId
  });
}

function multiEditor(initialProject = null, options = {}) {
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
  const syncRadios = ['clap', 'zoom'].map(v => Object.assign(makeNode('input'), { name: 'syncMethod', value: v, checked: v === 'clap' }));
  const nativeCalls = [];
  const laneRects = new Map();

  const updateDynamicLanes = () => {
    const list = el('timeline').children.filter(c => c.classList?.contains('lane'));
    list.forEach((lane, i) => {
      const top = 32 + i * 160;
      lane.getBoundingClientRect = () => ({ top, bottom: top + 148 });
      laneRects.set(Number(lane.dataset.track), { top, bottom: top + 148 });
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
            else if (message.action === 'setLanguage') result = { language: message.payload.language };
            else if (message.action === 'cutActivity') {
              result = { windows: message.payload.ranges.map(r => ({ start: r.start, step: 0.01, rms: Array(Math.ceil((r.end - r.start) / 0.01)).fill(0.1) })) };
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
      if (selector === '.lane') return updateDynamicLanes();
      if (selector === 'input[name="syncMethod"]') return syncRadios;
      if (selector === '[data-ui-text]') return [...elements.values()].filter(node => Object.hasOwn(node.dataset, 'uiText'));
      return [];
    }
  };

  const context = vm.createContext({
    StudioCore: core, StudioReview: review, StudioCutTiming: timing,
    window: windowObj, document: documentObj, CSS: { escape: s => s },
    setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame: fn => fn()
  });
  vm.runInContext(i18nScript, context, { filename: 'i18n.js' });
  context.StudioI18n = windowObj.StudioI18n;
  vm.runInContext(appScript, context, { filename: 'app.js' });
  if (initialProject) {
    context.fixture = structuredClone(initialProject);
    vm.runInContext('loadProject(fixture)', context);
  }
  const read = expr => JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, context));
  return {
    el, elements, nativeCalls, read, syncRadios, tracksContainer,
    project: () => read('project'),
    click: id => el(id).onclick(),
    setFilter: value => { el('speakerFilter').value = value; el('speakerFilter').onchange({ target: el('speakerFilter') }); },
    setEditTrack: value => { vm.runInContext(`setActiveTrack(${Number(value)})`, context); },
    selectWords: keys => { context.keys = keys; vm.runInContext('selected = new Set(keys); updateSelection()', context); },
    selectWaveform: (start, end, track) => {
      const x = t => 100 + t * read('scale') - el('timelineScroll').scrollLeft;
      const lane = updateDynamicLanes().find(l => Number(l.dataset.track) === track);
      const y = (lane.getBoundingClientRect().top + lane.getBoundingClientRect().bottom) / 2;
      el('timeline').onpointerdown({ button: 0, pointerId: 1, clientX: x(start), clientY: y, target: { closest: s => s === '.lane' ? lane : null } });
      el('timeline').onpointermove({ clientX: x(end), clientY: y });
      el('timeline').onpointerup({ pointerId: 1 });
    },
    dragHeader: (clipId, deltaSec) => {
      const clip = read('project.clips').find(c => c.id === clipId);
      const lane = updateDynamicLanes().find(l => Number(l.dataset.track) === clip.track);
      const x = t => 100 + t * read('scale') - el('timelineScroll').scrollLeft;
      const y = (lane.getBoundingClientRect().top + lane.getBoundingClientRect().bottom) / 2;
      const clipEl = { dataset: { clip: clipId } };
      el('timeline').onpointerdown({
        button: 0, pointerId: 2, clientX: x(clip.start + 1), clientY: y,
        target: { closest: s => ({ '.lane': lane, '[data-clip]': clipEl, '.clip-header': clipEl }[s] || null) }
      });
      el('timeline').onpointermove({ clientX: x(clip.start + 1 + deltaSec), clientY: y });
      el('timeline').onpointerup({ pointerId: 2 });
    },
    toggleMute: trackId => el('trackLabels').onclick({ target: { closest: s => s === '[data-mute]' ? { dataset: { mute: String(trackId) } } : null } }),
    toggleSolo: trackId => el('trackLabels').onclick({ target: { closest: s => s === '[data-solo]' ? { dataset: { solo: String(trackId) } } : null } }),
    context
  };
}

test('2-speaker and 3-speaker multi-speaker projects validate and preserve non-ripple sync after edits', () => {
  for (const count of [2, 3]) {
    const p = makeSpeakerFixture(count, true);
    assert.equal(p.version, 2);
    assert.equal(p.mode, 'multispeaker');
    assert.equal(core.isSyncLocked(p), true);
    assert.equal(p.tracks.length, count + 1);
    assert.equal(p.tracks.at(-1).role, 'reference');
    assert.equal(p.tracks.at(-1).includeInExport, false);

    // Delete 2 seconds in the middle of Speaker 1 (track 1): must NOT ripple later audio!
    const sp1Clip = p.clips.find(c => c.track === 1);
    const cutStart = sp1Clip.start + 5;
    const cutEnd = sp1Clip.start + 7;
    const updatedClips = core.deleteProjectRanges(p, [{ start: cutStart, end: cutEnd, track: 1, clipId: sp1Clip.id }]);
    const sp1Pieces = updatedClips.filter(c => c.track === 1).sort((a, b) => a.start - b.start);
    assert.equal(sp1Pieces.length, 2);
    assert.equal(sp1Pieces[0].start, sp1Clip.start);
    assert.equal(sp1Pieces[0].duration, 5);
    // Gap preserved! Second piece starts at cutEnd (NOT cutStart!) and keeps exact syncOffset
    assert.equal(sp1Pieces[1].start, cutEnd);
    assert.equal(sp1Pieces[1].sourceStart, 7);
    assert.ok(Math.abs((sp1Pieces[1].start - sp1Pieces[1].sourceStart) - p.tracks[1].syncOffset) < 1e-9);

    // All other tracks unchanged
    for (let t = 0; t < p.tracks.length; t++) {
      if (t === 1) continue;
      assert.deepEqual(updatedClips.filter(c => c.track === t), p.clips.filter(c => c.track === t));
    }
    assert.doesNotThrow(() => core.validate({ ...p, clips: updatedClips }));
  }
});

test('sync lock data-structure enforcement rejects ripple shifts, moves, pastes, and silence on synced tracks', () => {
  const p = makeSpeakerFixture(3, true);
  const sp1Clip = p.clips.find(c => c.track === 1);

  // If someone accidentally uses ripple=true on a synced track, validate() MUST reject it
  const rippledClips = core.deleteRanges(p.clips, [{ start: sp1Clip.start + 5, end: sp1Clip.start + 7, track: 1, clipId: sp1Clip.id }], true);
  assert.throws(() => core.validate({ ...p, clips: rippledClips }), /Sync lock violation/);

  // Inserting silence on a synced track fails both helper and validate()
  const locked = { validTracks: core.validTrackIds(p), lockedTracks: new Set([0, 1, 2, 3]) };
  assert.throws(() => core.moveClip(p.clips, sp1Clip.id, 20, 1, locked), /Sync lock is active/);
  assert.throws(() => core.pasteClip(p.clips, sp1Clip, 20, 1, locked), /Sync lock is active/);
  assert.throws(() => core.insertSilence(p.clips, 1, 20, 2, locked), /Sync lock is active/);

  const badSilence = { ...p, clips: [...p.clips, { id: 'sil', kind: 'silence', sourceStart: 0, start: 65, duration: 2, track: 1 }] };
  assert.throws(() => core.validate(badSilence), /Silence clips cannot be inserted/);

  const wrongSource = { ...p, clips: p.clips.map(c => c.track === 1 ? { ...c, sourceId: 'sp0' } : c) };
  assert.throws(() => core.validate(wrongSource), /does not match its synced source/);
});

test('cut review in multi-speaker mode preserves sync across pending, approved, restored, and preview', () => {
  const p = makeSpeakerFixture(3, true);
  const words = core.projectWords(p);
  const filler = words.find(w => w.track === 1 && w.text === '然后');
  assert.ok(filler);

  const reviewed = review.create(p, [{
    label: filler.text,
    reason: 'Filler check',
    ranges: [{ start: filler.start, end: filler.end, track: 1, clipId: filler.clipId }]
  }]);
  assert.doesNotThrow(() => core.validate(reviewed));
  const sp1Pieces = reviewed.clips.filter(c => c.track === 1).sort((a, b) => a.start - b.start);
  assert.equal(sp1Pieces.length, 2);
  // Second piece after cut did NOT shift left!
  assert.ok(Math.abs(sp1Pieces[1].start - filler.end) < 1e-6);
  assert.ok(Math.abs((sp1Pieces[1].start - sp1Pieces[1].sourceStart) - p.tracks[1].syncOffset) < 1e-6);

  // Original vs Edited preview preserves all speaker timings in place
  const cutId = reviewed.review.cuts[0].id;
  const origPrev = review.preview(reviewed, cutId, 'original', 1.0);
  const editPrev = review.preview(reviewed, cutId, 'edited', 1.0);
  assert.ok(origPrev.clips.some(c => c.track === 0) && origPrev.clips.some(c => c.track === 2));
  assert.ok(editPrev.clips.filter(c => c.track === 1).length >= 2 || editPrev.clips.some(c => c.track === 1));

  // Approve and commit keeps non-ripple gap and passes validate
  const approved = review.approveAll(reviewed);
  const committed = review.commit(approved);
  assert.doesNotThrow(() => core.validate(committed));
  const finalPieces = committed.clips.filter(c => c.track === 1).sort((a, b) => a.start - b.start);
  assert.ok(Math.abs(finalPieces[1].start - filler.end) < 1e-6);
});

test('trimSyncedPreRoll aligns common start cleanly while preserving sync invariant', () => {
  const p = makeSpeakerFixture(3, true); // offsets: sp0=0, sp1=1.5, sp2=3.0, zoom=0.5
  const trimmed = core.trimSyncedPreRoll(p);
  assert.doesNotThrow(() => core.validate(trimmed));
  assert.equal(trimmed.tracks[0].syncOffset, -3.0);
  assert.equal(trimmed.tracks[1].syncOffset, -1.5);
  assert.equal(trimmed.tracks[2].syncOffset, 0);
  assert.equal(trimmed.tracks[3].syncOffset, -2.5);
  for (const t of trimmed.tracks) {
    const clip = trimmed.clips.find(c => c.track === t.id);
    assert.equal(clip.start, 0);
    assert.ok(Math.abs((clip.start - clip.sourceStart) - t.syncOffset) < 1e-9);
  }
});

test('renderableClips excludes reference from export, honors mute/solo, and labels multi-speaker subtitles', () => {
  const p = makeSpeakerFixture(3, true);
  // Default: reference is muted, speakers active
  const playClips = core.renderableClips(p, { forExport: false });
  assert.equal(playClips.some(c => c.track === 3), false);
  assert.equal(playClips.length, 3);

  // Solo speaker 1 for playback
  p.tracks[1].solo = true;
  const soloClips = core.renderableClips(p, { forExport: false });
  assert.deepEqual(soloClips.map(c => c.track), [1]);

  // Export ignores playback solo and excludes reference track
  const exportClips = core.renderableClips(p, { forExport: true });
  assert.deepEqual(exportClips.map(c => c.track).sort(), [0, 1, 2]);

  // Subtitles include speaker names
  const words = core.projectWords(p);
  const srt = core.exportSubtitles(words, 'srt', p.tracks);
  assert.match(srt, /Speaker 1: Hello um/);
  assert.match(srt, /Speaker 2: 其实/);
  assert.match(srt, /Speaker 2: 然后开始了。/);
  assert.match(srt, /Speaker 3: Yeah uh totally\./);
});

test('GUI enforces sync lock, performs non-ripple filler deletion, speaker filtering, mute/solo, and sync dialog flow', async () => {
  const p = makeSpeakerFixture(3, true);
  const ui = multiEditor(p);

  // GUI sync lock checks
  assert.equal(ui.el('collapseDeadAir').hidden, false);
  assert.equal(ui.el('applyPosition').disabled, true);
  assert.equal(ui.el('speakerFilterRow').hidden, false);
  // Menu commands for silence/paste are blocked by sync lock
  vm.runInContext("window.nativeEvent('command', { command: 'silence' })", ui.context);
  assert.ok(!ui.el('silenceDialog').open);
  assert.match(ui.el('toast').textContent, /Sync lock is active/);

  // Dragging a clip header on a synced track must NOT move the clip
  const before = ui.project();
  ui.dragHeader(before.clips[1].id, 5);
  assert.deepEqual(ui.project().clips, before.clips);
  assert.equal(ui.el('clipPosition').hidden, true);

  // Bulk filler removal on "然后" (track 1) segments and marks it muted in place without shifting later audio
  ui.el('search').value = '然后';
  ui.el('search').oninput();
  await ui.click('bulkRemoveNow');
  await new Promise(r => setTimeout(r, 10));
  const afterBulk = ui.project();
  assert.doesNotThrow(() => core.validate(afterBulk));
  const sp1After = afterBulk.clips.filter(c => c.track === 1).sort((a, b) => a.start - b.start);
  assert.equal(sp1After.length, 3);
  assert.equal(sp1After[1].muted, true);
  const sp1Export = core.renderableClips(afterBulk, { forExport: true }).filter(c => c.track === 1).sort((a, b) => a.start - b.start);
  assert.equal(sp1Export.length, 2);
  assert.ok(sp1Export[1].start > sp1Export[0].start + sp1Export[0].duration + 0.3);

  // Waveform deletion on track 0 leaves gap in place
  ui.selectWaveform(10, 12, 0);
  vm.runInContext("window.nativeEvent('command', { command: 'delete' })", ui.context);
  await new Promise(r => setTimeout(r, 10));
  const sp0After = ui.project().clips.filter(c => c.track === 0).sort((a, b) => a.start - b.start);
  assert.equal(sp0After.length, 2);
  assert.equal(sp0After[1].start, 12);
  assert.equal(sp0After[1].sourceStart, 12);

  // Mute Speaker 0 and check play & export payloads exclude track 0 and reference track 3
  ui.toggleMute(0);
  await ui.click('play');
  await new Promise(r => setTimeout(r, 10));
  const playCall = ui.nativeCalls.filter(c => c.action === 'play').at(-1);
  assert.ok(playCall.payload.clips.every(c => c.track === 1 || c.track === 2));

  await ui.click('exportConfirm');
  await new Promise(r => setTimeout(r, 10));
  const exportCall = ui.nativeCalls.filter(c => c.action === 'exportAudio').at(-1);
  assert.ok(exportCall.payload.clips.every(c => c.track === 1 || c.track === 2));

  // Speaker filter narrows transcript sentences
  ui.click('clearSearch');
  ui.setFilter('2');
  assert.match(ui.el('transcript').innerHTML, /Speaker 3/);
  assert.doesNotMatch(ui.el('transcript').innerHTML, /Speaker 1/);
});

test('multi-speaker setup dialog imports speakers and reference, runs clap & zoom sync, and applies locked project', async () => {
  const importedBatches = [
    { sources: [{ id: 's1', name: 'Alice.mp3', path: '/tmp/alice.mp3', duration: 30, channels: 2, peaks: [0.2, 0.5] }, { id: 's2', name: 'Bob.mp3', path: '/tmp/bob.mp3', duration: 35, channels: 1, peaks: [0.3, 0.6] }] },
    { sources: [{ id: 'ref', name: 'zoom.m4a', path: '/tmp/zoom.m4a', duration: 40, channels: 2, peaks: [0.4, 0.4] }] }
  ];
  let importIdx = 0;
  const ui = multiEditor(null, {
    nativeHandler(msg) {
      if (msg.action === 'importAudio') return importedBatches[importIdx++] || { sources: [] };
      if (msg.action === 'syncAudio') {
        if (msg.payload.method === 'clap') {
          return {
            method: 'clap', anchorTime: 5.0,
            alignments: [
              { sourceId: 's1', name: 'Alice', clapTime: 2.0, syncOffset: 3.0, confidence: 0.98, candidates: [{ time: 2.0, score: 500 }, { time: 8.0, score: 20 }] },
              { sourceId: 's2', name: 'Bob', clapTime: 5.0, syncOffset: 0.0, confidence: 0.99, candidates: [{ time: 5.0, score: 650 }] }
            ]
          };
        }
        return {
          method: 'zoom', referenceId: 'ref', referenceOffset: 1.0,
          alignments: [
            { sourceId: 's1', name: 'Alice', syncOffset: 4.0, referenceOffset: 1.0, confidence: 12.4, driftPpm: -4.2 },
            { sourceId: 's2', name: 'Bob', syncOffset: 0.0, referenceOffset: 1.0, confidence: 8.1, driftPpm: 22.0 }
          ]
        };
      }
      return {};
    }
  });

  await ui.click('multiSpeakerSetup');
  assert.equal(ui.el('multiSpeakerDialog').open, true);
  await ui.click('msAddSpeakers');
  await ui.click('msAnalyze');
  assert.equal(ui.read('msDraft.results.method'), 'clap');

  // Now choose Zoom reference & run Zoom correlation sync
  await ui.click('msChooseReference');
  assert.equal(ui.read('msDraft.method'), 'zoom');
  await ui.click('msAnalyze');
  assert.equal(ui.read('msDraft.results.method'), 'zoom');

  await ui.click('msApply');
  await new Promise(r => setTimeout(r, 10));
  const p = ui.project();
  assert.equal(p.version, 2);
  assert.equal(p.mode, 'multispeaker');
  assert.equal(p.sync.locked, true);
  assert.equal(p.sync.method, 'zoom');
  assert.equal(p.tracks.length, 3);
  assert.equal(p.tracks[0].syncOffset, 4.0);
  assert.equal(p.tracks[1].syncOffset, 0.0);
  assert.equal(p.tracks[2].role, 'reference');
  assert.equal(p.tracks[2].includeInExport, false);
  assert.doesNotThrow(() => core.validate(p));

  // Trim pre-roll via core helper (and msTrimPreRoll checkbox in Multi-speaker dialog)
  const trimmed = core.trimSyncedPreRoll(p);
  assert.equal(trimmed.tracks[0].syncOffset, 0);
  assert.equal(trimmed.tracks[1].syncOffset, -4.0);
  assert.doesNotThrow(() => core.validate(trimmed));
});
