'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../Resources/web/core.js');

function locked() {
  return {
    version: 3, mode: 'multispeaker',
    sources: [{id: 'voice', path: 'voice.wav', duration: 80}],
    tracks: [{id: 0, role: 'speaker', name: 'A', sourceId: 'voice', syncOffset: 0}],
    sync: {locked: true, collapsedRanges: [{start: 6, end: 8}], insertedGaps: [{at: 14, duration: 1}]},
    clips: [
      {id: 'a', track: 0, sourceId: 'voice', sourceStart: 0, start: 0, duration: 2},
      {id: 'b', track: 0, sourceId: 'voice', sourceStart: 2, start: 2, duration: 3, muted: true},
      {id: 'c', track: 0, sourceId: 'voice', sourceStart: 9, start: 7, duration: 2},
      {id: 'd', track: 0, sourceId: 'voice', sourceStart: 16, start: 15, duration: 4}
    ]
  };
}

test('isolated editor flags and locked deletes agree with full edits without mutating history', () => {
  const input = locked(), p = C.prepareEditorProject(input);
  assert.ok(Object.isFrozen(p.clips) && p.clips.every(Object.isFrozen));
  assert.ok(!Object.isFrozen(input.clips) && !Object.isFrozen(input.clips[0]));
  const audible = C.editLockedSegment(p, 'b', 'unmute');
  assert.deepEqual(audible, C.setClipMuted(input, 'b', false));
  assert.equal(audible.clips[0], p.clips[0]);
  assert.equal(p.clips[1].muted, true);
  const star = C.editLockedSegment(audible, 'b', 'star');
  assert.deepEqual(star, C.setClipStarred(audible, 'b', true));
  const deleted = C.editLockedSegment(star, 'c', 'delete');
  assert.deepEqual(deleted.clips, C.deleteProjectRanges(star, [{track: 0, start: 7, end: 9, clipId: 'c'}]));
  assert.equal(deleted.clips[2], star.clips[3]);
  C.validate(deleted);
});

test('cached geometry cannot hide later changes to source, track, collapse, opening or mutable clip data', () => {
  for (const corrupt of [
    p => { p.sources[0].duration = 18; },
    p => { p.tracks[0].syncOffset = 1; },
    p => { p.sync.collapsedRanges[0].end = 10; },
    p => { p.sync.insertedGaps[0].at = 17; },
    p => { p.clips = p.clips.map(c => c.id === 'd' ? {...c, gain: NaN} : c); },
    p => { p.clips = [...p.clips, {...p.clips[2], id: 'overlap'}]; }
  ]) {
    const p = C.prepareEditorProject(locked());
    corrupt(p);
    assert.throws(() => C.validate(p));
    assert.throws(() => C.editLockedSegment(p, 'a', 'star'));
    assert.throws(() => C.editLockedSegment(p, 'a', 'delete'));
  }
});

test('prepared scrubbing, magnetic rolls and synced slides match standalone core operations', () => {
  const p = C.prepareEditorProject(locked());
  const scrub = C.prepareScrub(p), boundaries = C.collectSegmentBoundaries(p);
  const edge = C.prepareEdgeDrag(p, 'a', 'right'), slide = C.prepareSlideDrag(p, 'a');
  const apply = changes => p.clips.map(c => changes.get(c.id) || c);
  for (const t of [0, 0.5, 1, 1.9999, 2, 3, 4.99, 6, 8.95, 11, 14.98, 18, 21]) {
    assert.deepEqual(scrub(t, 1), C.snapTimeToBoundaries(t, boundaries, 1));
    assert.deepEqual(edge.snap(t, .5), C.snapSegmentEdge(p, 'a', 'right', t, .5));
    assert.deepEqual(apply(edge.preview(t)), C.resizeClipEdge(p, 'a', 'right', t));
    assert.deepEqual(slide.snap(t, .5), C.snapSegmentStart(p, 'a', t, .5));
    assert.deepEqual(apply(slide.preview(t)), C.slideClip(p, 'a', t));
  }
  assert.deepEqual(p, locked());
});

test('fast silence detection matches flat gain, fades, and local volume regions', () => {
  const peaks = Array.from({ length: 600 }, (_, i) => (i >= 100 && i < 200) || (i >= 400 && i < 500) ? 0.001 : 0.4);
  const flatProj = {
    version: 3, mode: 'multispeaker',
    sources: [{ id: 'v', path: 'v.wav', duration: 6, peaks }],
    tracks: [{ id: 0, role: 'speaker', name: 'A', sourceId: 'v', syncOffset: 0, gain: 1 }],
    sync: { locked: true },
    clips: [{ id: 'c0', track: 0, sourceId: 'v', sourceStart: 0, start: 0, duration: 6 }]
  };
  const cutsFlat = C.findInPlaceSilences(flatProj, { thresholdDb: -40, keepGap: 0.35 });
  assert.equal(cutsFlat.length, 2);
  assert.ok(cutsFlat[0].start > 1.0 && cutsFlat[0].end < 2.0);
  assert.ok(cutsFlat[1].start > 4.0 && cutsFlat[1].end < 5.0);

  // With fadeIn / volumeRegion, non-flat path still runs accurately
  const envProj = {
    ...flatProj,
    tracks: [{ id: 0, role: 'speaker', name: 'A', sourceId: 'v', syncOffset: 0, gain: 1, volumeRegions: [{ id: 'r1', start: 0, end: 1, gain: 1 }] }],
    clips: [{ id: 'c0', track: 0, sourceId: 'v', sourceStart: 0, start: 0, duration: 6, fadeIn: 0.2 }]
  };
  const cutsEnv = C.findInPlaceSilences(envProj, { thresholdDb: -40, keepGap: 0.35 });
  assert.equal(cutsEnv.length, 2);
  assert.ok(Math.abs(cutsEnv[1].start - cutsFlat[1].start) < 0.01);
  assert.ok(Math.abs(cutsEnv[1].end - cutsFlat[1].end) < 0.01);
});

test('fast split keeps untouched clip references and preserves exact split boundaries', () => {
  const clips = Array.from({ length: 50 }, (_, i) => ({
    id: 'c' + i, track: 0, sourceId: 'v', sourceStart: i * 2, start: i * 2, duration: 2
  }));
  const res = C.split(clips, 'c25', 51);
  assert.equal(res.length, 51);
  assert.equal(res[0], clips[0]);
  assert.equal(res[24], clips[24]);
  assert.equal(res[27], clips[26]);
  assert.equal(res[25].id, 'c25');
  assert.equal(res[25].duration, 1);
  assert.equal(res[26].start, 51);
  assert.equal(res[26].sourceStart, 51);
  assert.equal(res[26].duration, 1);
});

