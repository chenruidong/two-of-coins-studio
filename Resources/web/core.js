/* Timeline math is independent of the UI and always preserves source media. */
(function (root) {
  const uid = () => (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2));
  const EPS = 0.000001;
  const MIN_CLIP_DURATION = 1 / 48000;
  function isPeakArray(value) {
    return (Array.isArray(value) || ArrayBuffer.isView(value)) && value.length > 0;
  }
  // Defaults remain optional in stored projects so old projects round-trip.
  function normalizeClip(clip) {
    const length=Math.max(0,Number.isFinite(clip.duration)?clip.duration:0);
    let fadeIn=Math.min(length,Math.max(0,Number.isFinite(clip.fadeIn)?clip.fadeIn:0));
    let fadeOut=Math.min(length,Math.max(0,Number.isFinite(clip.fadeOut)?clip.fadeOut:0));
    if(fadeIn+fadeOut>length){const ratio=length/(fadeIn+fadeOut);fadeIn*=ratio;fadeOut*=ratio;}
    return {...clip,fadeIn,fadeOut,gain:Math.min(4,Math.max(0,Number.isFinite(clip.gain)?clip.gain:1))};
  }
  function clipGain(clip, relativeTime) {
    return normalizedClipGain(normalizeClip(clip),relativeTime);
  }
  function normalizedClipGain(c,relativeTime) {
    if(relativeTime<0||relativeTime>c.duration)return 0;
    return c.gain*Math.min(c.fadeIn?Math.max(0,relativeTime/c.fadeIn):1,c.fadeOut?Math.max(0,(c.duration-relativeTime)/c.fadeOut):1,1);
  }
  function sliceClip(c,start,end,patch={}) {
    const out={...c,sourceStart:c.kind==='silence'?0:c.sourceStart+start-c.start,start,duration:end-start,...patch};
    // A newly created edit boundary must not inherit the opposite outer edge.
    if('fadeIn' in c)out.fadeIn=Math.abs(start-c.start)<EPS?c.fadeIn:0;
    if('fadeOut' in c)out.fadeOut=Math.abs(end-c.start-c.duration)<EPS?c.fadeOut:0;
    const normalized=normalizeClip(out);
    for(const key of ['fadeIn','fadeOut','gain'])if(key in out)out[key]=normalized[key];
    return out;
  }
  function trimClip(clips,id,start,end) {
    if(!Number.isFinite(start)||!Number.isFinite(end))return clips.map(c=>({...c}));
    return clips.map(c=>{
      if(c.id!==id)return {...c};
      const a=Math.max(c.start,start),b=Math.min(c.start+c.duration,end);
      return b>=a+MIN_CLIP_DURATION?sliceClip(c,a,b):{...c};
    });
  }
  // Close only the removed clip's occupied time. Existing gaps, and audio
  // overlapping that clip, are preserved rather than repacking the whole track.
  function removalContext(clips,id) {
    const moving=id==null?null:clips.find(c=>c.id===id);
    if(!moving)return {clips:clips.map(c=>({...c})),moving:null,mapTime:time=>time};
    const covered=mergeRanges(clips.filter(c=>c.id!==id&&c.track===moving.track).map(c=>({
      start:Math.max(moving.start,c.start),end:Math.min(moving.start+moving.duration,c.start+c.duration)
    })));
    const removed=[];let cursor=moving.start;
    for(const r of covered){if(r.start>cursor+EPS)removed.push({start:cursor,end:r.start});cursor=Math.max(cursor,r.end);}
    if(cursor<moving.start+moving.duration-EPS)removed.push({start:cursor,end:moving.start+moving.duration});
    const mapTime=time=>time-removed.reduce((sum,r)=>sum+Math.max(0,Math.min(time,r.end)-r.start),0);
    return {moving,mapTime,clips:clips.filter(c=>c.id!==id).map(c=>({...c,start:c.track===moving.track?mapTime(c.start):c.start}))};
  }
  const DEFAULT_COLORS = ['#87b9c8', '#c89b7b', '#8dc49e', '#b99bd0', '#d4a6b8', '#a3b8d9'];
  const DEFAULT_VOLUME_RAMP = 0.05;
  const magicFillerLabels = ['um', 'uh', 'erm', 'hmm', '呃', '嗯', '额', '啊'];
  function collapsedBefore(collapsedRanges, masterTime) {
    if (!Array.isArray(collapsedRanges) || !collapsedRanges.length) return 0;
    let sum = 0;
    for (const r of collapsedRanges) {
      if (masterTime <= r.start) break;
      sum += Math.min(masterTime, r.end) - r.start;
    }
    return sum;
  }
  function insertedBefore(insertedGaps, masterTime) {
    if (!Array.isArray(insertedGaps) || !insertedGaps.length) return 0;
    let sum = 0;
    for (const g of insertedGaps) {
      if (g.at > masterTime + EPS) break;
      sum += g.duration;
    }
    return sum;
  }
  function masterToTimeline(sync, masterTime) {
    const collapsed = Array.isArray(sync?.collapsedRanges) ? sync.collapsedRanges : [];
    const inserted = Array.isArray(sync?.insertedGaps) ? sync.insertedGaps : [];
    return masterTime - collapsedBefore(collapsed, masterTime) + insertedBefore(inserted, masterTime);
  }
  function syncedOpeningRanges(sync) {
    const collapsed = Array.isArray(sync?.collapsedRanges) ? sync.collapsedRanges : [];
    const inserted = Array.isArray(sync?.insertedGaps) ? sync.insertedGaps : [];
    let priorInserted = 0;
    const out = [];
    for (const g of inserted) {
      const start = Math.max(0, g.at - collapsedBefore(collapsed, g.at) + priorInserted);
      out.push({ at: g.at, start, end: start + g.duration, duration: g.duration });
      priorInserted += g.duration;
    }
    return out;
  }
  function timelineToMasterPoint(collapsedRanges, insertedGaps, t) {
    const collapsed = Array.isArray(collapsedRanges) ? [...collapsedRanges].sort((a, b) => a.start - b.start) : [];
    const inserted = Array.isArray(insertedGaps) ? [...insertedGaps].sort((a, b) => a.at - b.at) : [];
    const target = Math.max(0, Number.isFinite(t) ? t : 0);
    let ci = 0, ii = 0, m = 0, tl = 0;
    while (ci < collapsed.length || ii < inserted.length) {
      const cStart = ci < collapsed.length ? collapsed[ci].start : Infinity;
      const iAt = ii < inserted.length ? inserted[ii].at : Infinity;
      if (iAt <= cStart + EPS) {
        const delta = Math.max(0, iAt - m);
        if (target <= tl + delta + EPS) return m + Math.max(0, target - tl);
        tl += delta;
        m = iAt;
        const g = inserted[ii++];
        if (target <= tl + g.duration + EPS) return g.at;
        tl += g.duration;
      } else {
        const delta = Math.max(0, cStart - m);
        if (target <= tl + delta + EPS) return m + Math.max(0, target - tl);
        tl += delta;
        m = collapsed[ci++].end;
      }
    }
    return m + Math.max(0, target - tl);
  }
  function regionMultiplierAt(region, time) {
    if (!region || !Number.isFinite(time) || time < region.start || time > region.end) return 1;
    const dur = region.end - region.start;
    if (dur <= EPS) return 1;
    const ramp = Math.min(Number.isFinite(region.ramp) ? region.ramp : DEFAULT_VOLUME_RAMP, dur / 2);
    let w = 1;
    if (ramp > EPS) {
      if (time - region.start < ramp) {
        const u = Math.max(0, Math.min(1, (time - region.start) / ramp));
        w = Math.min(w, 0.5 * (1 - Math.cos(Math.PI * u)));
      }
      if (region.end - time < ramp) {
        const u = Math.max(0, Math.min(1, (region.end - time) / ramp));
        w = Math.min(w, 0.5 * (1 - Math.cos(Math.PI * u)));
      }
    }
    return 1 + w * ((Number.isFinite(region.gain) ? region.gain : 1) - 1);
  }
  function trackGainAt(track, time) {
    const base = Number.isFinite(track?.gain) ? track.gain : 1;
    let mul = 1;
    if (Array.isArray(track?.volumeRegions)) {
      for (const r of track.volumeRegions) mul *= regionMultiplierAt(r, time);
    }
    return base * mul;
  }
  function projectTracks(p) {
    if (Array.isArray(p?.tracks) && p.tracks.length) return p.tracks;
    return [
      { id: 0, name: 'Voice', role: 'speaker', color: DEFAULT_COLORS[0], muted: false, solo: false, gain: 1, includeInExport: true },
      { id: 1, name: 'Music', role: 'music', color: '#9b98bc', muted: false, solo: false, gain: 1, includeInExport: true }
    ];
  }
  function projectCollapsedGroups(p) {
    return Array.isArray(p?.collapsedTrackGroups) ? p.collapsedTrackGroups : [];
  }
  function collapsedGroupById(p, groupId) {
    if (typeof groupId !== 'string' || !groupId) return null;
    return projectCollapsedGroups(p).find(g => g.id === groupId) || null;
  }
  function collapsedGroupOfTrack(p, trackId) {
    if (!Number.isInteger(trackId)) return null;
    for (const g of projectCollapsedGroups(p)) {
      if (Array.isArray(g.trackIds) && g.trackIds.includes(trackId)) return g;
    }
    return null;
  }
  function collapsedGroupGainAt(group, time) {
    return trackGainAt(group, time);
  }
  // Helpers that mutate a working arrangement own its objects, but share
  // the immutable recordings, waveform data and transcript word arrays.
  function copyArrangement(project) {
    const next = {...project, sources:project.sources.slice(), clips:project.clips.map(c=>({...c}))};
    if (project.tracks) next.tracks = project.tracks.map(t=>({
      ...t,
      ...(Array.isArray(t.volumeRegions) ? { volumeRegions: t.volumeRegions.map(r => ({ ...r })) } : {})
    }));
    if (project.sync) next.sync = {...project.sync};
    if (Array.isArray(project.collapsedTrackGroups)) {
      next.collapsedTrackGroups = project.collapsedTrackGroups.map(g => ({
        ...g,
        trackIds: Array.isArray(g.trackIds) ? g.trackIds.slice() : [],
        ...(Array.isArray(g.volumeRegions) ? { volumeRegions: g.volumeRegions.map(r => ({ ...r })) } : {})
      }));
    }
    return next;
  }
  function ensureProjectTracks(project) {
    const next = copyArrangement(project);
    if (!Array.isArray(next.tracks) || !next.tracks.length) {
      next.tracks = projectTracks(next);
    }
    return next;
  }
  function remapVolumeRegionsForRemovals(regions, removedSpans) {
    if (!Array.isArray(regions) || !regions.length) return [];
    const merged = mergeRanges(removedSpans);
    if (!merged.length) return regions.map(r => ({ ...r }));
    const prefix = [0];
    for (const r of merged) prefix.push(prefix.at(-1) + r.end - r.start);
    const mapT = t => {
      let lo = 0, hi = merged.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (merged[mid].end <= t) lo = mid + 1; else hi = mid; }
      return t - prefix[lo] - (lo < merged.length ? Math.max(0, t - merged[lo].start) : 0);
    };
    const out = [];
    for (const reg of regions) {
      let cursor = reg.start;
      const pieces = [];
      for (const rm of merged) {
        if (rm.end <= cursor + EPS) continue;
        if (rm.start >= reg.end - EPS) break;
        if (rm.start > cursor + EPS) pieces.push([cursor, Math.min(reg.end, rm.start)]);
        cursor = Math.max(cursor, Math.min(reg.end, rm.end));
      }
      if (cursor < reg.end - EPS) pieces.push([cursor, reg.end]);
      pieces.forEach(([a, b], idx) => {
        const na = mapT(a), nb = mapT(b);
        if (nb - na >= 0.01) {
          out.push({ ...reg, id: idx === 0 ? reg.id : uid(), start: na, end: nb });
        }
      });
    }
    return out;
  }
  function remapVolumeRegionsForGap(regions, atTime, gapDuration) {
    if (!Array.isArray(regions) || !regions.length || !(gapDuration > EPS)) {
      return Array.isArray(regions) ? regions.map(r => ({ ...r })) : [];
    }
    const out = [];
    for (const r of regions) {
      if (r.end <= atTime + EPS) {
        out.push({ ...r });
      } else if (r.start >= atTime - EPS) {
        out.push({ ...r, start: r.start + gapDuration, end: r.end + gapDuration });
      } else {
        if (atTime - r.start >= 0.01) out.push({ ...r, end: atTime });
        if (r.end - atTime >= 0.01) out.push({ ...r, id: uid(), start: atTime + gapDuration, end: r.end + gapDuration });
      }
    }
    return out;
  }
  function isFreeTrack(p, trackId) {
    const track = projectTracks(p).find(t => t.id === trackId);
    return Boolean(track && track.role === 'music');
  }
  function nextTrackId(tracks) {
    const used = new Set((tracks || []).map(t => t.id));
    const maxId = (tracks || []).reduce((max, t) => Math.max(max, t.id), -1);
    if (maxId + 1 <= 31 && !used.has(maxId + 1)) return maxId + 1;
    for (let id = 0; id <= 31; id++) {
      if (!used.has(id)) return id;
    }
    throw Error('Project cannot exceed 32 tracks.');
  }
  function defaultMusicTrackName(tracks) {
    const existing = new Set((tracks || []).map(t => t.name));
    if (!existing.has('Music')) return 'Music';
    for (let i = 2; i <= 64; i++) {
      const candidate = `Music ${i}`;
      if (!existing.has(candidate)) return candidate;
    }
    return 'Music';
  }
  function nextSpeakerColor(tracks) {
    const used = new Set((tracks || []).filter(t => t.role === 'speaker').map(t => t.color).filter(Boolean));
    for (const c of DEFAULT_COLORS) {
      if (!used.has(c)) return c;
    }
    const count = (tracks || []).filter(t => t.role === 'speaker').length;
    return DEFAULT_COLORS[count % DEFAULT_COLORS.length];
  }
  function ensureMusicTrack(project) {
    const next = ensureProjectTracks(project);
    const existing = next.tracks.find(t => t.role === 'music');
    if (existing) return { project: next, trackId: existing.id };
    const nextId = nextTrackId(next.tracks);
    next.tracks.push({
      id: nextId,
      name: 'Music',
      role: 'music',
      color: '#9b98bc',
      muted: false,
      solo: false,
      gain: 1,
      includeInExport: true
    });
    return { project: validate(next), trackId: nextId };
  }
  function buildSyncedTrackClips(source, syncOffset, sync, trackId) {
    if (!source || !Number.isFinite(source.duration) || source.duration <= EPS) return [];
    if (!Number.isFinite(syncOffset)) throw Error('Invalid track sync offset.');
    const mStart = Math.max(0, syncOffset);
    const mEnd = syncOffset + source.duration;
    if (mEnd <= mStart + 0.002) return [];
    const collapsed = Array.isArray(sync?.collapsedRanges)
      ? [...sync.collapsedRanges].sort((a, b) => a.start - b.start)
      : [];
    const inserted = Array.isArray(sync?.insertedGaps)
      ? [...sync.insertedGaps].sort((a, b) => a.at - b.at)
      : [];
    const afterCollapse = [];
    let cursor = mStart;
    for (const r of collapsed) {
      if (r.end <= cursor + EPS) continue;
      if (r.start >= mEnd - EPS) break;
      if (r.start > cursor + EPS) afterCollapse.push([cursor, Math.min(mEnd, r.start)]);
      cursor = Math.max(cursor, Math.min(mEnd, r.end));
    }
    if (cursor < mEnd - EPS) afterCollapse.push([cursor, mEnd]);
    const finalPieces = [];
    for (const [a, b] of afterCollapse) {
      let cur = a;
      for (const g of inserted) {
        if (g.at <= cur + 0.001) continue;
        if (g.at >= b - 0.001) break;
        finalPieces.push([cur, g.at]);
        cur = g.at;
      }
      finalPieces.push([cur, b]);
    }
    const clips = [];
    for (const [a, b] of finalPieces) {
      const dur = b - a;
      if (dur <= 0.002) continue;
      const sourceStart = Math.max(0, a - syncOffset);
      const clampedDur = Math.min(dur, source.duration - sourceStart);
      if (clampedDur <= 0.002) continue;
      clips.push({
        id: uid(),
        sourceId: source.id,
        sourceStart,
        duration: clampedDur,
        start: Math.max(0, masterToTimeline(sync, a)),
        track: trackId
      });
    }
    return clips;
  }
  function mergeVolumeRegionsMultiplicative(existing, incoming) {
    const a = Array.isArray(existing) ? existing.map(r => ({ ...r })) : [];
    const b = Array.isArray(incoming) ? incoming.map(r => ({ ...r })) : [];
    if (!b.length) return a;
    if (!a.length) return b.map(r => ({ ...r, id: uid() }));
    const pts = [];
    for (const r of [...a, ...b]) {
      if (Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start + EPS) {
        pts.push(r.start, r.end);
      }
    }
    pts.sort((x, y) => x - y);
    const uniq = [];
    for (const t of pts) if (!uniq.length || t - uniq[uniq.length - 1] > EPS) uniq.push(t);
    const out = [];
    for (let i = 0; i + 1 < uniq.length; i++) {
      const s = uniq[i], e = uniq[i + 1];
      if (e - s < 0.01) continue;
      const mid = (s + e) / 2;
      const hitA = a.find(r => r.start <= mid && r.end >= mid);
      const hitB = b.find(r => r.start <= mid && r.end >= mid);
      if (!hitA && !hitB) continue;
      const gain = Math.min(4, Math.max(0, (hitA ? hitA.gain : 1) * (hitB ? hitB.gain : 1)));
      const ramp = Math.min(
        hitA && Number.isFinite(hitA.ramp) ? hitA.ramp : DEFAULT_VOLUME_RAMP,
        hitB && Number.isFinite(hitB.ramp) ? hitB.ramp : DEFAULT_VOLUME_RAMP
      );
      out.push({ id: uid(), start: s, end: e, gain, ramp: Math.max(0.005, Math.min(1, ramp)) });
    }
    return out;
  }
  function bakeGroupEffectsOntoTracks(tracks, group, targetTrackIds = null) {
    const ids = new Set(targetTrackIds || group.trackIds || []);
    const gGain = Number.isFinite(group.gain) ? group.gain : 1;
    const hasGain = Math.abs(gGain - 1) > EPS;
    const hasRegions = Array.isArray(group.volumeRegions) && group.volumeRegions.length > 0;
    const isMuted = Boolean(group.muted);
    if (!hasGain && !hasRegions && !isMuted) return tracks;
    return tracks.map(t => {
      if (!ids.has(t.id)) return t;
      const updated = { ...t };
      if (hasGain) {
        const base = Number.isFinite(updated.gain) ? updated.gain : 1;
        updated.gain = Math.min(4, Math.max(0, base * gGain));
      }
      if (isMuted) updated.muted = true;
      if (hasRegions) {
        updated.volumeRegions = mergeVolumeRegionsMultiplicative(updated.volumeRegions, group.volumeRegions);
      }
      return updated;
    });
  }
  function deleteTrack(project, trackId) {
    if (project?.review) throw Error('Finish review before deleting a track.');
    const next = ensureProjectTracks(project);
    const idx = next.tracks.findIndex(t => t.id === trackId);
    if (idx < 0) throw Error('Track not found.');
    next.tracks.splice(idx, 1);
    next.clips = pruneSingletonGroups(next.clips.filter(c => c.track !== trackId));
    if (Array.isArray(next.collapsedTrackGroups) && next.collapsedTrackGroups.length) {
      const keptGroups = [];
      for (const g of next.collapsedTrackGroups) {
        if (!g.trackIds.includes(trackId)) {
          keptGroups.push(g);
          continue;
        }
        const rem = g.trackIds.filter(id => id !== trackId);
        if (rem.length >= 2) {
          const names = rem.map(id => next.tracks.find(t => t.id === id)?.name).filter(Boolean);
          keptGroups.push({
            ...g,
            trackIds: rem,
            name: names.length ? names.join(' + ') : g.name
          });
        } else if (rem.length === 1) {
          next.tracks = bakeGroupEffectsOntoTracks(next.tracks, g, rem);
        }
      }
      if (keptGroups.length) next.collapsedTrackGroups = keptGroups;
      else delete next.collapsedTrackGroups;
    }
    if (!next.tracks.length) {
      delete next.tracks;
      delete next.sync;
      delete next.collapsedTrackGroups;
      next.mode = 'single';
      next.clips = [];
    }
    return validate(next);
  }
  function collapseTrackGroup(project, rawTrackOrGroupIds, { name = '' } = {}) {
    if (project?.review) throw Error('Finish review before collapsing tracks.');
    const next = ensureProjectTracks(project);
    const tracksById = new Map(next.tracks.map(t => [t.id, t]));
    const existingGroups = projectCollapsedGroups(next);
    const groupById = new Map(existingGroups.map(g => [g.id, g]));
    const expandedSet = new Set();
    const absorbedGroupIds = new Set();
    for (const item of rawTrackOrGroupIds || []) {
      if (typeof item === 'string') {
        const gid = item.startsWith('group:') ? item.slice(6) : item;
        const grp = groupById.get(gid);
        if (grp) {
          absorbedGroupIds.add(grp.id);
          for (const tid of grp.trackIds) expandedSet.add(tid);
          continue;
        }
        const parsed = Number(item);
        if (Number.isInteger(parsed) && tracksById.has(parsed)) expandedSet.add(parsed);
      } else if (Number.isInteger(item) && tracksById.has(item)) {
        expandedSet.add(item);
      }
    }
    // Absorb any existing group that shares any track with the selection so groups remain flat and disjoint.
    for (const grp of existingGroups) {
      if (grp.trackIds.some(tid => expandedSet.has(tid))) {
        absorbedGroupIds.add(grp.id);
        for (const tid of grp.trackIds) expandedSet.add(tid);
      }
    }
    const memberTracks = next.tracks.filter(t => expandedSet.has(t.id) && t.role !== 'reference');
    if (memberTracks.length < 2) {
      throw Error('Select at least two tracks to collapse.');
    }
    for (const grp of existingGroups) {
      if (absorbedGroupIds.has(grp.id)) {
        next.tracks = bakeGroupEffectsOntoTracks(next.tracks, grp);
      }
    }
    const memberIds = memberTracks.map(t => t.id);
    const trimmedName = String(name || '').trim();
    const group = {
      id: 'cg-' + uid(),
      name: trimmedName || memberTracks.map(t => t.name).join(' + '),
      trackIds: memberIds,
      color: memberTracks[0].color || DEFAULT_COLORS[0],
      muted: false,
      gain: 1
    };
    const remainingGroups = existingGroups.filter(g => !absorbedGroupIds.has(g.id));
    remainingGroups.push(group);
    const orderMap = new Map(next.tracks.map((t, i) => [t.id, i]));
    remainingGroups.sort((a, b) => (orderMap.get(a.trackIds[0]) ?? 0) - (orderMap.get(b.trackIds[0]) ?? 0));
    next.collapsedTrackGroups = remainingGroups;
    return { project: validate(next), groupId: group.id, group };
  }
  function expandTrackGroup(project, groupId) {
    if (project?.review) throw Error('Finish review before expanding a collapsed track.');
    const next = ensureProjectTracks(project);
    const existingGroups = projectCollapsedGroups(next);
    const target = existingGroups.find(g => g.id === groupId);
    if (!target) throw Error('Collapsed track not found.');
    next.tracks = bakeGroupEffectsOntoTracks(next.tracks, target);
    const remaining = existingGroups.filter(g => g.id !== groupId);
    if (remaining.length) next.collapsedTrackGroups = remaining;
    else delete next.collapsedTrackGroups;
    return { project: validate(next), trackIds: target.trackIds.slice() };
  }
  function setCollapsedGroupMuted(project, groupId, muted) {
    if (project?.review) throw Error('Finish review to edit segments.');
    const next = copyArrangement(project);
    const group = (next.collapsedTrackGroups || []).find(g => g.id === groupId);
    if (!group) throw Error('Collapsed track not found.');
    group.muted = Boolean(muted);
    return validate(next);
  }
  function setCollapsedGroupGain(project, groupId, gain) {
    if (!Number.isFinite(gain) || gain < 0 || gain > 4) throw Error('Track volume must be between 0% and 400%.');
    const next = copyArrangement(project);
    const group = (next.collapsedTrackGroups || []).find(g => g.id === groupId);
    if (!group) throw Error('Collapsed track not found.');
    group.gain = gain;
    return validate(next);
  }
  function upsertCollapsedGroupVolumeRegion(project, groupId, region) {
    if (!region || !Number.isFinite(region.start) || !Number.isFinite(region.end) || region.start < 0 || region.end <= region.start + 0.01) {
      throw Error('Local volume window must have a valid start and end.');
    }
    if (!Number.isFinite(region.gain) || region.gain < 0 || region.gain > 4) {
      throw Error('Local volume must be between 0% and 400%.');
    }
    const ramp = region.ramp === undefined ? DEFAULT_VOLUME_RAMP : Number(region.ramp);
    if (!Number.isFinite(ramp) || ramp < 0.005 || ramp > 1.0) {
      throw Error('Volume edge crossfade must be between 5 ms and 1000 ms.');
    }
    const next = copyArrangement(project);
    const group = (next.collapsedTrackGroups || []).find(g => g.id === groupId);
    if (!group) throw Error('Collapsed track not found.');
    const id = typeof region.id === 'string' && region.id ? region.id : uid();
    const existing = Array.isArray(group.volumeRegions) ? group.volumeRegions : [];
    const kept = [];
    for (const r of existing) {
      if (r.id === id) continue;
      if (r.end <= region.start + EPS || r.start >= region.end - EPS) {
        kept.push({ ...r });
      } else {
        if (r.start < region.start - 0.01) kept.push({ ...r, end: region.start });
        if (r.end > region.end + 0.01) kept.push({ ...r, id: r.start < region.start - 0.01 ? uid() : r.id, start: region.end });
      }
    }
    kept.push({ id, start: region.start, end: region.end, gain: region.gain, ramp });
    kept.sort((a, b) => a.start - b.start);
    group.volumeRegions = kept;
    return validate(next);
  }
  function removeCollapsedGroupVolumeRegion(project, groupId, regionId) {
    const next = copyArrangement(project);
    const group = (next.collapsedTrackGroups || []).find(g => g.id === groupId);
    if (!group) return next;
    if (Array.isArray(group.volumeRegions)) {
      group.volumeRegions = group.volumeRegions.filter(r => r.id !== regionId);
      if (!group.volumeRegions.length) delete group.volumeRegions;
    }
    return validate(next);
  }
  function collapsedGroupSegments(project, groupId) {
    const group = collapsedGroupById(project, groupId);
    if (!group) return [];
    const memberSet = new Set(group.trackIds);
    const memberClips = (project?.clips || []).filter(c => memberSet.has(c.track) && c.duration > EPS);
    if (!memberClips.length) return [];
    const rawPts = [];
    for (const c of memberClips) rawPts.push(c.start, c.start + c.duration);
    rawPts.sort((a, b) => a - b);
    const pts = [];
    for (const t of rawPts) if (!pts.length || t - pts[pts.length - 1] > EPS) pts.push(t);
    const sortedClips = memberClips.slice().sort((a, b) => a.start - b.start);
    const active = [];
    let ci = 0;
    const rawSegs = [];
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1];
      if (b - a <= EPS) continue;
      while (ci < sortedClips.length && sortedClips[ci].start <= a + EPS) {
        active.push(sortedClips[ci++]);
      }
      for (let k = active.length - 1; k >= 0; k--) {
        if (active[k].start + active[k].duration <= a + EPS) active.splice(k, 1);
      }
      if (!active.length) continue;
      let allMuted = true, anyStarred = false, allSilence = true, anyCrossesA = false;
      for (let k = 0; k < active.length; k++) {
        const c = active[k];
        if (!c.muted) allMuted = false;
        if (c.starred) anyStarred = true;
        if (c.kind !== 'silence') allSilence = false;
        if (c.start < a - EPS && c.start + c.duration > a + EPS) anyCrossesA = true;
      }
      const prev = rawSegs.length ? rawSegs[rawSegs.length - 1] : null;
      if (prev && Math.abs(prev.end - a) <= EPS && prev.muted === allMuted && anyCrossesA) {
        prev.end = b;
        prev.duration = b - prev.start;
        if (anyStarred) prev.starred = true;
        if (!allSilence) prev.allSilence = false;
        for (let k = 0; k < active.length; k++) prev._ids.add(active[k].id);
      } else {
        const ids = new Set();
        for (let k = 0; k < active.length; k++) ids.add(active[k].id);
        rawSegs.push({
          groupId: group.id,
          start: a,
          end: b,
          duration: b - a,
          muted: allMuted,
          starred: anyStarred,
          allSilence,
          _ids: ids
        });
      }
    }
    return rawSegs.map(seg => {
      const clipIds = [...seg._ids];
      return {
        id: `cseg:${group.id}:${Number(seg.start.toFixed(6))}:${Number(seg.end.toFixed(6))}`,
        groupId: seg.groupId,
        start: seg.start,
        end: seg.end,
        duration: seg.duration,
        muted: seg.muted,
        starred: seg.starred,
        allSilence: seg.allSilence,
        clipIds
      };
    });
  }
  function splitCollapsedGroupClipsAt(project, groupId, times) {
    const group = collapsedGroupById(project, groupId);
    if (!group) throw Error('Collapsed track not found.');
    const memberSet = new Set(group.trackIds);
    const sortedTimes = [...new Set((times || []).filter(Number.isFinite))].sort((a, b) => a - b);
    if (!sortedTimes.length) return { project, splitCount: 0 };
    let splitCount = 0;
    const nextClips = [];
    for (const c of project.clips || []) {
      if (!memberSet.has(c.track)) {
        nextClips.push(c);
        continue;
      }
      let pieces = [c];
      for (const t of sortedTimes) {
        const last = pieces[pieces.length - 1];
        if (t >= last.start + MIN_CLIP_DURATION && t <= last.start + last.duration - MIN_CLIP_DURATION) {
          pieces.pop();
          pieces.push(
            sliceClip(last, last.start, t),
            sliceClip(last, t, last.start + last.duration, { id: uid() })
          );
          splitCount++;
        }
      }
      for (const p of pieces) nextClips.push(p);
    }
    if (!splitCount) return { project, splitCount: 0 };
    return { project: validate({ ...project, clips: nextClips }), splitCount };
  }
  function splitCollapsedGroupAt(project, groupId, time, { withinSegment = null } = {}) {
    if (project?.review) throw Error('Finish review to rearrange clips.');
    if (!Number.isFinite(time) || time < 0) return { project, splitCount: 0 };
    if (withinSegment && !(time > withinSegment.start + 0.001 && time < withinSegment.end - 0.001)) {
      return { project, splitCount: 0 };
    }
    return splitCollapsedGroupClipsAt(project, groupId, [time]);
  }
  function normalizedGroupSpans(segments) {
    const raw = (segments || [])
      .filter(s => s && Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start + EPS)
      .map(s => ({ start: s.start, end: s.end }))
      .sort((a, b) => a.start - b.start);
    return raw;
  }
  function setCollapsedGroupSegmentsMuted(project, groupId, segments, muted) {
    if (project?.review) throw Error('Finish review to edit segments.');
    const group = collapsedGroupById(project, groupId);
    if (!group) throw Error('Collapsed track not found.');
    const spans = normalizedGroupSpans(segments);
    if (!spans.length) return { project, changed: false };
    if (muted) {
      const ranges = [];
      for (const tid of group.trackIds) {
        for (const s of spans) ranges.push({ track: tid, start: s.start, end: s.end });
      }
      const res = muteProjectRanges(project, ranges);
      return { project: res.project, changed: res.mutedClipIds.length > 0 };
    }
    const boundaries = [];
    for (const s of spans) boundaries.push(s.start, s.end);
    const sliced = splitCollapsedGroupClipsAt(project, groupId, boundaries).project;
    const memberSet = new Set(group.trackIds);
    const targetIds = [];
    for (const c of sliced.clips) {
      if (!memberSet.has(c.track) || !c.muted) continue;
      const mid = c.start + c.duration / 2;
      if (spans.some(s => mid >= s.start - EPS && mid <= s.end + EPS)) {
        targetIds.push(c.id);
      }
    }
    if (!targetIds.length) return { project, changed: false };
    return { project: setClipsMuted(sliced, targetIds, false), changed: true };
  }
  function setCollapsedGroupSegmentsStarred(project, groupId, segments, starred) {
    if (project?.review) throw Error('Finish review to edit segments.');
    const group = collapsedGroupById(project, groupId);
    if (!group) throw Error('Collapsed track not found.');
    const spans = normalizedGroupSpans(segments);
    if (!spans.length) return { project, changed: false };
    const boundaries = [];
    for (const s of spans) boundaries.push(s.start, s.end);
    const sliced = splitCollapsedGroupClipsAt(project, groupId, boundaries).project;
    const memberSet = new Set(group.trackIds);
    const targetIds = [];
    for (const c of sliced.clips) {
      if (!memberSet.has(c.track) || Boolean(c.starred) === Boolean(starred)) continue;
      const mid = c.start + c.duration / 2;
      if (spans.some(s => mid >= s.start - EPS && mid <= s.end + EPS)) {
        targetIds.push(c.id);
      }
    }
    if (!targetIds.length) return { project, changed: false };
    return { project: setClipsStarred(sliced, targetIds, starred), changed: true };
  }
  function deleteCollapsedGroupSegments(project, groupId, segments, options = {}) {
    if (project?.review) throw Error('Finish review to edit segments.');
    const group = collapsedGroupById(project, groupId);
    if (!group) throw Error('Collapsed track not found.');
    const spans = mergeRanges(normalizedGroupSpans(segments));
    if (!spans.length) return { project };
    const ripple = options?.ripple !== false;
    const ranges = [];
    for (const tid of group.trackIds) {
      for (const s of spans) ranges.push({ track: tid, start: s.start, end: s.end });
    }
    const next = copyArrangement(project);
    next.clips = pruneSingletonGroups(deleteProjectRanges(next, ranges, { ripple }));
    const anySynced = group.trackIds.some(tid => isSyncedTrack(next, tid));
    if (ripple && !anySynced) {
      if (Array.isArray(next.tracks)) {
        const memberSet = new Set(group.trackIds);
        next.tracks = next.tracks.map(t =>
          memberSet.has(t.id) && Array.isArray(t.volumeRegions)
            ? { ...t, volumeRegions: remapVolumeRegionsForRemovals(t.volumeRegions, spans) }
            : t
        );
      }
      if (Array.isArray(next.collapsedTrackGroups)) {
        next.collapsedTrackGroups = next.collapsedTrackGroups.map(g =>
          g.id === groupId && Array.isArray(g.volumeRegions)
            ? { ...g, volumeRegions: remapVolumeRegionsForRemovals(g.volumeRegions, spans) }
            : g
        );
      }
    }
    return { project: validate(next) };
  }
  function prepareCollapsedGroupSlideDrag(project, groupId, segments, extraClipIds = []) {
    if (project?.review) return null;
    const group = collapsedGroupById(project, groupId);
    if (!group) return null;
    const spans = normalizedGroupSpans(segments);
    if (!spans.length) return null;
    const boundaries = [];
    for (const s of spans) boundaries.push(s.start, s.end);
    const slicedRes = splitCollapsedGroupClipsAt(project, groupId, boundaries);
    const slicedProject = slicedRes.project;
    const memberSet = new Set(group.trackIds);
    const underlyingSet = new Set(extraClipIds || []);
    for (const c of slicedProject.clips) {
      if (!memberSet.has(c.track)) continue;
      const mid = c.start + c.duration / 2;
      if (spans.some(s => mid >= s.start - EPS && mid <= s.end + EPS)) {
        underlyingSet.add(c.id);
      }
    }
    const underlyingIds = [...underlyingSet];
    if (!underlyingIds.length) return null;
    const plan = prepareGroupSlideDrag(slicedProject, underlyingIds);
    if (!plan) return null;
    return {
      slicedProject,
      didSlice: slicedRes.splitCount > 0,
      groupId,
      underlyingIds,
      tracks: plan.tracks,
      intervals: plan.intervals,
      snap(desiredDelta, threshold) { return plan.snap(desiredDelta, threshold); },
      preview(desiredDelta) { return plan.preview(desiredDelta); },
      previewClips(desiredDelta) {
        const changes = plan.preview(desiredDelta);
        if (!changes.size) return null;
        return slicedProject.clips.map(c => changes.get(c.id) || c);
      }
    };
  }
  function slideCollapsedGroupSegments(project, groupId, segments, delta) {
    if (project?.review) throw Error('Finish review to rearrange clips.');
    const plan = prepareCollapsedGroupSlideDrag(project, groupId, segments);
    if (!plan) return project.clips.slice();
    const moved = plan.previewClips(delta);
    if (!moved) return project.clips.slice();
    validate({ ...project, clips: moved });
    return moved;
  }
  function prepareCollapsedGroupEdgeDrag(project, groupId, segment, edge) {
    if (project?.review) return null;
    const group = collapsedGroupById(project, groupId);
    if (!group || !segment) return null;
    const side = edge === 'left' || edge === 'start' ? 'left' : (edge === 'right' || edge === 'end' ? 'right' : null);
    if (!side) return null;
    const allSegs = collapsedGroupSegments(project, groupId);
    const segIdx = allSegs.findIndex(s => Math.abs(s.start - segment.start) <= ADJACENT_EDGE_EPS && Math.abs(s.end - segment.end) <= ADJACENT_EDGE_EPS);
    if (segIdx < 0) return null;
    const seg = allSegs[segIdx];
    const boundary = side === 'left' ? seg.start : seg.end;
    const neighborSeg = side === 'left' ? (segIdx > 0 ? allSegs[segIdx - 1] : null) : (segIdx + 1 < allSegs.length ? allSegs[segIdx + 1] : null);
    const adjacent = Boolean(neighborSeg && Math.abs((side === 'left' ? neighborSeg.end : neighborSeg.start) - boundary) <= ADJACENT_EDGE_EPS);
    const memberSet = new Set(group.trackIds);
    const touchingContexts = [];
    for (const tid of group.trackIds) {
      const trackClips = project.clips.filter(c => c.track === tid).sort((a, b) => a.start - b.start);
      const hit = side === 'right'
        ? trackClips.find(c => Math.abs((c.start + c.duration) - boundary) <= ADJACENT_EDGE_EPS)
        : trackClips.find(c => Math.abs(c.start - boundary) <= ADJACENT_EDGE_EPS);
      if (hit) {
        const ctx = clipEdgeContext(project, hit.id, side);
        if (ctx) touchingContexts.push(ctx);
      }
    }
    if (!touchingContexts.length) return null;
    let minT = -Infinity, maxT = Infinity;
    if (adjacent) {
      for (const ctx of touchingContexts) {
        minT = Math.max(minT, ctx.minT);
        maxT = Math.min(maxT, ctx.maxT);
      }
      minT = Math.max(minT, seg.start + MIN_RESIZE_DURATION * (side === 'right' ? 1 : -1e9));
      if (side === 'right') {
        minT = Math.max(minT, seg.start + Math.min(seg.duration, MIN_RESIZE_DURATION));
        maxT = Math.min(maxT, neighborSeg.end - Math.min(neighborSeg.duration, MIN_RESIZE_DURATION));
      } else {
        minT = Math.max(minT, neighborSeg.start + Math.min(neighborSeg.duration, MIN_RESIZE_DURATION));
        maxT = Math.min(maxT, seg.end - Math.min(seg.duration, MIN_RESIZE_DURATION));
      }
    } else if (side === 'right') {
      minT = seg.start + Math.min(seg.duration, MIN_RESIZE_DURATION);
      maxT = neighborSeg ? neighborSeg.start : Infinity;
      for (const ctx of touchingContexts) maxT = Math.min(maxT, ctx.maxT);
    } else {
      minT = neighborSeg ? neighborSeg.end : 0;
      for (const ctx of touchingContexts) minT = Math.max(minT, ctx.minT);
      maxT = seg.end - Math.min(seg.duration, MIN_RESIZE_DURATION);
    }
    if (minT > boundary) minT = boundary;
    if (maxT < boundary) maxT = boundary;
    let boundaries;
    return {
      side, boundary, minT, maxT,
      snap(time, threshold) {
        if (!boundaries) {
          const allB = collectSegmentBoundaries(project);
          boundaries = allB.filter(b => Math.abs(b - boundary) > ADJACENT_EDGE_EPS && b >= minT - EPS && b <= maxT + EPS);
        }
        return snapTimeToBoundaries(time, boundaries, threshold);
      },
      previewClips(targetTime) {
        if (!Number.isFinite(targetTime)) return null;
        const T = Math.max(minT, Math.min(maxT, targetTime));
        if (Math.abs(T - boundary) < EPS) return null;
        if (adjacent || (side === 'right' && T > boundary) || (side === 'left' && T < boundary)) {
          const updates = new Map();
          for (const ctx of touchingContexts) {
            for (const [id, updated] of edgeChanges(ctx, T)) updates.set(id, updated);
          }
          if (!updates.size) return null;
          return project.clips.map(c => updates.get(c.id) || c);
        }
        // Inward trim into empty gap: trim or remove any member clips inside the trimmed zone.
        const trimStart = side === 'right' ? T : seg.start;
        const trimEnd = side === 'right' ? seg.end : T;
        const nextClips = [];
        let changed = false;
        for (const c of project.clips) {
          if (!memberSet.has(c.track)) { nextClips.push(c); continue; }
          const cEnd = c.start + c.duration;
          if (cEnd <= trimStart + EPS || c.start >= trimEnd - EPS) {
            nextClips.push(c);
            continue;
          }
          changed = true;
          if (c.start < trimStart - MIN_CLIP_DURATION) {
            nextClips.push(sliceClip(c, c.start, trimStart));
          }
          if (cEnd > trimEnd + MIN_CLIP_DURATION) {
            nextClips.push(sliceClip(c, trimEnd, cEnd, { id: c.start < trimStart - MIN_CLIP_DURATION ? uid() : c.id }));
          }
        }
        return changed ? pruneSingletonGroups(nextClips) : null;
      }
    };
  }
  function resizeCollapsedGroupEdge(project, groupId, segment, edge, targetTime) {
    if (project?.review) throw Error('Finish review to edit segments.');
    const plan = prepareCollapsedGroupEdgeDrag(project, groupId, segment, edge);
    if (!plan) return project.clips.slice();
    const next = plan.previewClips(targetTime);
    if (!next) return project.clips.slice();
    validate({ ...project, clips: next });
    return next;
  }
  function inspectCollapsedGroupMerge(project, groupId, segments) {
    if (project?.review) return { canMerge: false, reason: 'review_active', groupId, count: 0 };
    const group = collapsedGroupById(project, groupId);
    if (!group) return { canMerge: false, reason: 'not_found', groupId, count: 0 };
    const sorted = normalizedGroupSpans(segments);
    if (sorted.length < 2) return { canMerge: false, reason: 'too_few', groupId, count: sorted.length };
    const allSegs = collapsedGroupSegments(project, groupId);
    const first = sorted[0], last = sorted[sorted.length - 1];
    for (let i = 1; i < sorted.length; i++) {
      if (Math.abs(sorted[i - 1].end - sorted[i].start) > ADJACENT_EDGE_EPS) {
        return { canMerge: false, reason: 'not_contiguous', groupId, count: sorted.length };
      }
    }
    // Reject if an unselected unified segment sits inside (first.start, last.end)
    for (const u of allSegs) {
      if (u.end <= first.start + ADJACENT_EDGE_EPS || u.start >= last.end - ADJACENT_EDGE_EPS) continue;
      const covered = sorted.some(s => Math.abs(s.start - u.start) <= ADJACENT_EDGE_EPS && Math.abs(s.end - u.end) <= ADJACENT_EDGE_EPS);
      if (!covered) return { canMerge: false, reason: 'not_contiguous', groupId, count: sorted.length };
    }
    // For each underlying track, collect contiguous clip chains spanning ONLY the selected interior boundaries
    // so pre-collapse internal single-channel mutes remain untouched.
    const interiorBoundaries = [];
    for (let i = 0; i < sorted.length - 1; i++) interiorBoundaries.push(sorted[i].end);
    const trackMergeChains = [];
    let blockedReason = null;
    for (const tid of group.trackIds) {
      const trackClips = (project.clips || []).filter(c => c.track === tid).sort((a, b) => a.start - b.start);
      // Mark adjacent pairs in trackClips whose junction sits on an interior boundary
      const joinEdge = new Array(Math.max(0, trackClips.length - 1)).fill(false);
      for (let i = 0; i + 1 < trackClips.length; i++) {
        const aEnd = trackClips[i].start + trackClips[i].duration;
        const bStart = trackClips[i + 1].start;
        if (Math.abs(aEnd - bStart) > ADJACENT_EDGE_EPS) continue;
        if (interiorBoundaries.some(b => Math.abs(aEnd - b) <= ADJACENT_EDGE_EPS)) {
          joinEdge[i] = true;
        }
      }
      let i = 0;
      while (i < trackClips.length) {
        if (!joinEdge[i]) { i++; continue; }
        const chain = [trackClips[i]];
        while (i < joinEdge.length && joinEdge[i]) {
          chain.push(trackClips[i + 1]);
          i++;
        }
        const check = inspectMergeSelection(project, chain.map(c => c.id));
        if (!check.canMerge) {
          blockedReason = blockedReason || check.reason;
        } else {
          trackMergeChains.push({ track: tid, clipIds: check.clipIds });
        }
        i++;
      }
    }
    if (blockedReason) {
      return { canMerge: false, reason: blockedReason, groupId, timelineContiguous: true, count: sorted.length };
    }
    if (!trackMergeChains.length) {
      return { canMerge: false, reason: 'source_discontinuity', groupId, timelineContiguous: true, count: sorted.length };
    }
    return {
      canMerge: true,
      reason: 'ok',
      groupId,
      timelineContiguous: true,
      count: sorted.length,
      mergedStart: first.start,
      mergedEnd: last.end,
      trackMergeChains
    };
  }
  function mergeCollapsedGroupSegments(project, groupId, segments) {
    const info = inspectCollapsedGroupMerge(project, groupId, segments);
    if (!info.canMerge) {
      if (info.reason === 'review_active') throw Error('Finish review to edit segments.');
      if (info.reason === 'too_few') throw Error('Select two or more contiguous segments on one track to merge.');
      if (info.reason === 'not_contiguous') throw Error('Selected segments must be contiguous on the timeline to merge.');
      if (info.reason === 'different_sources') throw Error('Only segments from the same recording can be merged.');
      throw Error('Cannot merge segments with cut or reordered audio between them.');
    }
    let current = project;
    for (const chain of info.trackMergeChains) {
      current = mergeClips(current, chain.clipIds).project;
    }
    return {
      project: current,
      mergedStart: info.mergedStart,
      mergedEnd: info.mergedEnd,
      count: info.count
    };
  }
  function isSourceInUse(project, sourceId) {
    if (!project || typeof sourceId !== 'string' || !sourceId) return false;
    if ((project.clips || []).some(c => c.sourceId === sourceId)) return true;
    if ((project.review?.baselineClips || []).some(c => c.sourceId === sourceId)) return true;
    if (isSyncLocked(project)) {
      if ((project.tracks || []).some(t => (t.role === 'speaker' || t.role === 'reference') && t.sourceId === sourceId)) return true;
      if (project.sync?.referenceSourceId === sourceId) return true;
    }
    return false;
  }
  function deleteSource(project, sourceId) {
    if (project?.review) throw Error('Finish review before deleting a resource.');
    if (!Array.isArray(project?.sources) || !project.sources.some(s => s.id === sourceId)) {
      throw Error('Resource not found.');
    }
    if (isSourceInUse(project, sourceId)) {
      throw Error('This resource is currently used in a track and cannot be deleted.');
    }
    const next = copyArrangement(project);
    next.sources = next.sources.filter(s => s.id !== sourceId);
    if (Array.isArray(next.tracks)) {
      for (const t of next.tracks) {
        if (t.sourceId === sourceId && !isSyncedTrack(next, t.id)) {
          delete t.sourceId;
        }
      }
    }
    if (next.audioProcessing?.perSource && Object.prototype.hasOwnProperty.call(next.audioProcessing.perSource, sourceId)) {
      next.audioProcessing = {...next.audioProcessing, perSource:{...next.audioProcessing.perSource}};
      delete next.audioProcessing.perSource[sourceId];
      if (!Object.keys(next.audioProcessing.perSource).length) {
        delete next.audioProcessing;
      }
    }
    return validate(next);
  }
  function addMusicTrack(project, {
    name = '',
    source = null,
    sourceId = null,
    start = 0,
    fadeIn = 0,
    fadeOut = 0,
    gain = 1
  } = {}) {
    if (project?.review) throw Error('Finish review before adding a track.');
    if (!Number.isFinite(start) || start < 0) throw Error('Music placement time must be nonnegative.');
    if (!Number.isFinite(fadeIn) || fadeIn < 0 || !Number.isFinite(fadeOut) || fadeOut < 0) {
      throw Error('Transition fade durations must be nonnegative.');
    }
    if (!Number.isFinite(gain) || gain < 0 || gain > 4) {
      throw Error('Track volume must be between 0% and 400%.');
    }
    const next = ensureProjectTracks(project);
    if (source && !next.sources.some(s => s.id === source.id)) {
      next.sources.push(source);
    }
    const resolvedSourceId = source ? source.id : sourceId;
    const resolvedSource = resolvedSourceId ? next.sources.find(s => s.id === resolvedSourceId) : null;
    if (resolvedSourceId && !resolvedSource) throw Error('Music audio source not found.');
    const trackId = nextTrackId(next.tracks);
    const trimmedName = String(name || '').trim();
    const trackName = trimmedName || (resolvedSource ? (resolvedSource.name.replace(/\.[^.]+$/, '') || defaultMusicTrackName(next.tracks)) : defaultMusicTrackName(next.tracks));
    next.tracks.push({
      id: trackId,
      name: trackName,
      role: 'music',
      color: '#9b98bc',
      muted: false,
      solo: false,
      gain: 1,
      includeInExport: true
    });
    let clipId = null;
    if (resolvedSource) {
      const rawClip = {
        id: uid(),
        sourceId: resolvedSource.id,
        sourceStart: 0,
        duration: resolvedSource.duration,
        start,
        track: trackId,
        ...(fadeIn > EPS ? { fadeIn } : {}),
        ...(fadeOut > EPS ? { fadeOut } : {}),
        ...(Math.abs(gain - 1) > EPS ? { gain } : {})
      };
      const norm = normalizeClip(rawClip);
      if ('fadeIn' in rawClip) rawClip.fadeIn = norm.fadeIn;
      if ('fadeOut' in rawClip) rawClip.fadeOut = norm.fadeOut;
      if ('gain' in rawClip) rawClip.gain = norm.gain;
      next.clips = placeOnFreeTrack(next.clips, rawClip, start, trackId);
      clipId = rawClip.id;
    }
    return { project: validate(next), trackId, clipId };
  }
  function medianNumber(values) {
    const finite = values.filter(Number.isFinite).sort((a, b) => a - b);
    if (!finite.length) return 0;
    const mid = finite.length >> 1;
    return finite.length % 2 === 1 ? finite[mid] : (finite[mid - 1] + finite[mid]) / 2;
  }
  function insertSpeakerTrackRecord(tracks, record) {
    let insertAtIdx = tracks.length;
    for (let i = tracks.length - 1; i >= 0; i--) {
      if (tracks[i].role === 'speaker') {
        insertAtIdx = i + 1;
        break;
      }
    }
    if (insertAtIdx === tracks.length) {
      const firstNonSpeaker = tracks.findIndex(t => t.role !== 'speaker');
      if (firstNonSpeaker >= 0) insertAtIdx = firstNonSpeaker;
    }
    tracks.splice(insertAtIdx, 0, record);
  }
  function addSyncedVoiceTrack(project, {
    source,
    name = '',
    rawOffset = 0,
    confidence = undefined,
    driftPpm = undefined,
    referenceSource = null,
    existingSpeakerAlignments = null
  } = {}) {
    if (project?.review) throw Error('Finish review before adding a track.');
    if (!source || typeof source.id !== 'string' || !Number.isFinite(source.duration) || source.duration <= 0) {
      throw Error('Invalid source media.');
    }
    if (!Number.isFinite(rawOffset)) throw Error('Invalid track sync offset.');
    const next = ensureProjectTracks(project);
    if (!next.sources.some(s => s.id === source.id)) {
      next.sources.push(source);
    }
    if (referenceSource && !next.sources.some(s => s.id === referenceSource.id)) {
      next.sources.push(referenceSource);
    }
    const cleanName = String(name || '').trim() || source.name.replace(/\.[^.]+$/, '') || 'Voice';

    // Path 1: Already sync-locked multi-speaker project — keep all existing tracks and edits intact!
    if (isSyncLocked(next)) {
      let refTrack = next.tracks.find(t => t.role === 'reference');
      const existingSpeakers = next.tracks.filter(t => t.role === 'speaker');
      const usingExistingZoomRef = Boolean(
        refTrack &&
        (!referenceSource || referenceSource.id === refTrack.sourceId) &&
        (next.sync?.method === 'zoom' || !existingSpeakers.length)
      );
      let refSyncOffset;
      if (usingExistingZoomRef) {
        refSyncOffset = refTrack.syncOffset;
      } else {
        const refSrc = referenceSource || (refTrack ? next.sources.find(s => s.id === refTrack.sourceId) : null);
        if (!refSrc) throw Error('Zoom reference audio is required to sync a voice track.');
        const alignMap = new Map((existingSpeakerAlignments || []).map(a => [a.sourceId, a]));
        const implied = [];
        for (const sp of existingSpeakers) {
          const a = alignMap.get(sp.sourceId);
          if (a && Number.isFinite(a.rawOffset) && Number.isFinite(sp.syncOffset)) {
            implied.push(sp.syncOffset - a.rawOffset);
          }
        }
        refSyncOffset = implied.length ? medianNumber(implied) : Math.max(0, -rawOffset);
        if (refTrack) {
          refTrack.sourceId = refSrc.id;
          refTrack.syncOffset = refSyncOffset;
          refTrack.syncMethod = 'zoom';
          next.clips = next.clips.filter(c => c.track !== refTrack.id);
          const refClips = buildSyncedTrackClips(refSrc, refSyncOffset, next.sync, refTrack.id);
          next.clips.push(...refClips);
        } else {
          const refId = nextTrackId(next.tracks);
          refTrack = {
            id: refId,
            name: 'Zoom Reference',
            role: 'reference',
            color: '#889499',
            muted: true,
            solo: false,
            gain: 1,
            includeInExport: false,
            sourceId: refSrc.id,
            syncOffset: refSyncOffset,
            syncMethod: 'zoom'
          };
          next.tracks.push(refTrack);
          const refClips = buildSyncedTrackClips(refSrc, refSyncOffset, next.sync, refId);
          next.clips.push(...refClips);
        }
        next.sync = { ...next.sync, locked: true, method: 'zoom', referenceSourceId: refSrc.id };
      }
      const newTrackId = nextTrackId(next.tracks);
      const newSyncOffset = refSyncOffset + rawOffset;
      const newClips = buildSyncedTrackClips(source, newSyncOffset, next.sync, newTrackId);
      if (!newClips.length) {
        throw Error('The new voice recording does not overlap the current timeline after sync.');
      }
      const newTrack = {
        id: newTrackId,
        name: cleanName,
        role: 'speaker',
        color: nextSpeakerColor(next.tracks),
        muted: false,
        solo: false,
        gain: 1,
        includeInExport: true,
        sourceId: source.id,
        syncOffset: newSyncOffset,
        syncMethod: 'zoom',
        ...(Number.isFinite(confidence) ? { syncConfidence: confidence } : {}),
        ...(Number.isFinite(driftPpm) ? { driftPpm } : {})
      };
      insertSpeakerTrackRecord(next.tracks, newTrack);
      next.clips.push(...newClips);
      return { project: validate(next), trackId: newTrackId };
    }

    // Path 2: Single-track project (not yet sync-locked)
    const existingVoiceTracks = next.tracks.filter(t => t.role === 'speaker');
    const existingVoiceClips = next.clips
      .filter(c => existingVoiceTracks.some(t => t.id === c.track))
      .sort((a, b) => a.start - b.start);

    // If there are no existing voice clips at all and no Zoom reference is provided, add as simple voice track.
    if (!existingVoiceClips.length && !referenceSource) {
      const targetTrack = existingVoiceTracks[0];
      if (targetTrack) {
        targetTrack.name = cleanName;
        targetTrack.sourceId = source.id;
        next.clips.push({ id: uid(), sourceId: source.id, sourceStart: 0, duration: source.duration, start: 0, track: targetTrack.id });
        return { project: validate(next), trackId: targetTrack.id };
      }
      const trackId = nextTrackId(next.tracks);
      insertSpeakerTrackRecord(next.tracks, {
        id: trackId,
        name: cleanName,
        role: 'speaker',
        color: nextSpeakerColor(next.tracks),
        muted: false,
        solo: false,
        gain: 1,
        includeInExport: true,
        sourceId: source.id
      });
      next.clips.push({ id: uid(), sourceId: source.id, sourceStart: 0, duration: source.duration, start: 0, track: trackId });
      return { project: validate(next), trackId };
    }

    if (!referenceSource) {
      throw Error('Zoom reference audio is required to sync a voice track.');
    }

    if (!existingVoiceClips.length) {
      // Remove empty placeholder speaker track(s) and enter sync-locked multi-speaker mode with the new voice + Zoom ref.
      const keepMusic = next.tracks.filter(t => t.role === 'music');
      const minOff = Math.min(0, rawOffset);
      const refSyncOffset = -minOff;
      const newSyncOffset = Math.max(0, rawOffset - minOff);
      next.tracks = [...keepMusic];
      const spkId = nextTrackId(next.tracks);
      insertSpeakerTrackRecord(next.tracks, {
        id: spkId,
        name: cleanName,
        role: 'speaker',
        color: nextSpeakerColor(next.tracks),
        muted: false,
        solo: false,
        gain: 1,
        includeInExport: true,
        sourceId: source.id,
        syncOffset: newSyncOffset,
        syncMethod: 'zoom',
        ...(Number.isFinite(confidence) ? { syncConfidence: confidence } : {}),
        ...(Number.isFinite(driftPpm) ? { driftPpm } : {})
      });
      const refId = nextTrackId(next.tracks);
      next.tracks.push({
        id: refId,
        name: 'Zoom Reference',
        role: 'reference',
        color: '#889499',
        muted: true,
        solo: false,
        gain: 1,
        includeInExport: false,
        sourceId: referenceSource.id,
        syncOffset: refSyncOffset,
        syncMethod: 'zoom'
      });
      next.mode = 'multispeaker';
      next.sync = { locked: true, method: 'zoom', referenceSourceId: referenceSource.id };
      next.clips.push(
        ...buildSyncedTrackClips(source, newSyncOffset, next.sync, spkId),
        ...buildSyncedTrackClips(referenceSource, refSyncOffset, next.sync, refId)
      );
      return { project: validate(next), trackId: spkId };
    }

    // Upgrade single voice track with existing clips to sync-locked multi-speaker while preserving its exact clips!
    const primaryTrack = existingVoiceTracks.find(t => existingVoiceClips.some(c => c.track === t.id));
    const primaryClips = existingVoiceClips.filter(c => c.track === primaryTrack.id);
    const uniqueSources = [...new Set(primaryClips.map(c => c.sourceId))];
    if (existingVoiceClips.length !== primaryClips.length || primaryClips.some(c => c.kind === 'silence') || uniqueSources.length !== 1) {
      throw Error('Existing voice track has rearranged or multiple-source clips that cannot be sync-locked automatically. Use Multi-speaker sync to create a fresh synced session.');
    }
    const s0Id = uniqueSources[0];
    const alignMap = new Map((existingSpeakerAlignments || []).map(a => [a.sourceId, a]));
    const s0Align = alignMap.get(s0Id);
    if (!s0Align || !Number.isFinite(s0Align.rawOffset)) {
      throw Error('Could not compute Zoom alignment for the existing voice track.');
    }
    const s0Offset = primaryClips[0].start - primaryClips[0].sourceStart;
    const collapsed = [];
    const inserted = [];
    for (let i = 1; i < primaryClips.length; i++) {
      const prev = primaryClips[i - 1], curr = primaryClips[i];
      const prevM = prev.sourceStart + prev.duration + s0Offset;
      const currM = curr.sourceStart + s0Offset;
      const prevTl = prev.start + prev.duration;
      const currTl = curr.start;
      if (currM < prevM - 0.002 || currTl < prevTl - 0.002) {
        throw Error('Existing voice track has rearranged or multiple-source clips that cannot be sync-locked automatically. Use Multi-speaker sync to create a fresh synced session.');
      }
      const deltaM = currM - prevM;
      const deltaTl = currTl - prevTl;
      if (deltaM > deltaTl + 0.002) {
        collapsed.push({ start: prevM, end: prevM + (deltaM - deltaTl) });
      } else if (deltaTl > deltaM + 0.002) {
        inserted.push({ at: currM, duration: deltaTl - deltaM });
      }
    }
    const mergedCollapsed = mergeRanges(collapsed);
    const mergedInserted = [];
    for (const g of inserted.sort((a, b) => a.at - b.at)) {
      const last = mergedInserted.at(-1);
      if (last && Math.abs(last.at - g.at) <= 0.001) last.duration += g.duration;
      else mergedInserted.push({ ...g });
    }
    const syncObj = {
      locked: true,
      method: 'zoom',
      referenceSourceId: referenceSource.id,
      ...(mergedCollapsed.length ? { collapsedRanges: mergedCollapsed } : {}),
      ...(mergedInserted.length ? { insertedGaps: mergedInserted } : {})
    };
    const s0Src = next.sources.find(s => s.id === s0Id);
    primaryTrack.sourceId = s0Id;
    primaryTrack.syncOffset = s0Offset;
    primaryTrack.syncMethod = 'zoom';
    if (!primaryTrack.name || primaryTrack.name === 'Voice') {
      primaryTrack.name = s0Src?.name?.replace(/\.[^.]+$/, '') || 'Voice 1';
    }
    if (Number.isFinite(s0Align.confidence)) primaryTrack.syncConfidence = s0Align.confidence;
    if (Number.isFinite(s0Align.driftPpm)) primaryTrack.driftPpm = s0Align.driftPpm;

    const refSyncOffset = s0Offset - s0Align.rawOffset;
    const newSyncOffset = refSyncOffset + rawOffset;
    const newTrackId = nextTrackId(next.tracks);
    const newClips = buildSyncedTrackClips(source, newSyncOffset, syncObj, newTrackId);
    if (!newClips.length) {
      throw Error('The new voice recording does not overlap the current timeline after sync.');
    }
    insertSpeakerTrackRecord(next.tracks, {
      id: newTrackId,
      name: cleanName,
      role: 'speaker',
      color: nextSpeakerColor(next.tracks),
      muted: false,
      solo: false,
      gain: 1,
      includeInExport: true,
      sourceId: source.id,
      syncOffset: newSyncOffset,
      syncMethod: 'zoom',
      ...(Number.isFinite(confidence) ? { syncConfidence: confidence } : {}),
      ...(Number.isFinite(driftPpm) ? { driftPpm } : {})
    });
    const refId = nextTrackId(next.tracks);
    next.tracks.push({
      id: refId,
      name: 'Zoom Reference',
      role: 'reference',
      color: '#889499',
      muted: true,
      solo: false,
      gain: 1,
      includeInExport: false,
      sourceId: referenceSource.id,
      syncOffset: refSyncOffset,
      syncMethod: 'zoom'
    });
    next.mode = 'multispeaker';
    next.sync = syncObj;
    next.clips.push(...newClips, ...buildSyncedTrackClips(referenceSource, refSyncOffset, syncObj, refId));
    return { project: validate(next), trackId: newTrackId };
  }
  function setTrackGain(project, trackId, gain) {
    if (!Number.isFinite(gain) || gain < 0 || gain > 4) throw Error('Track volume must be between 0% and 400%.');
    const next = ensureProjectTracks(project);
    const track = next.tracks.find(t => t.id === trackId);
    if (!track) throw Error('Track not found.');
    track.gain = gain;
    return validate(next);
  }
  function upsertTrackVolumeRegion(project, trackId, region) {
    if (!region || !Number.isFinite(region.start) || !Number.isFinite(region.end) || region.start < 0 || region.end <= region.start + 0.01) {
      throw Error('Local volume window must have a valid start and end.');
    }
    if (!Number.isFinite(region.gain) || region.gain < 0 || region.gain > 4) {
      throw Error('Local volume must be between 0% and 400%.');
    }
    const ramp = region.ramp === undefined ? DEFAULT_VOLUME_RAMP : Number(region.ramp);
    if (!Number.isFinite(ramp) || ramp < 0.005 || ramp > 1.0) {
      throw Error('Volume edge crossfade must be between 5 ms and 1000 ms.');
    }
    const next = ensureProjectTracks(project);
    const track = next.tracks.find(t => t.id === trackId);
    if (!track) throw Error('Track not found.');
    const id = typeof region.id === 'string' && region.id ? region.id : uid();
    const existing = Array.isArray(track.volumeRegions) ? track.volumeRegions : [];
    const kept = [];
    for (const r of existing) {
      if (r.id === id) continue;
      if (r.end <= region.start + EPS || r.start >= region.end - EPS) {
        kept.push({ ...r });
      } else {
        if (r.start < region.start - 0.01) kept.push({ ...r, end: region.start });
        if (r.end > region.end + 0.01) kept.push({ ...r, id: r.start < region.start - 0.01 ? uid() : r.id, start: region.end });
      }
    }
    kept.push({ id, start: region.start, end: region.end, gain: region.gain, ramp });
    kept.sort((a, b) => a.start - b.start);
    track.volumeRegions = kept;
    return validate(next);
  }
  function removeTrackVolumeRegion(project, trackId, regionId) {
    const next = ensureProjectTracks(project);
    const track = next.tracks.find(t => t.id === trackId);
    if (!track) return next;
    if (Array.isArray(track.volumeRegions)) {
      track.volumeRegions = track.volumeRegions.filter(r => r.id !== regionId);
    }
    return validate(next);
  }
  function isMultiSpeaker(p) { return p?.mode === 'multispeaker'; }
  function isSyncLocked(p) { return Boolean(p?.mode === 'multispeaker' && p?.sync?.locked); }
  function isSyncedTrack(p, trackId) {
    if (!isSyncLocked(p)) return false;
    const track = projectTracks(p).find(t => t.id === trackId);
    return Boolean(track && (track.role === 'speaker' || track.role === 'reference'));
  }
  function validTrackIds(p) {
    return new Set(projectTracks(p).map(t => t.id));
  }
  function assertSyncEditAllowed(p, operation, trackIds = []) {
    if (!isSyncLocked(p)) return;
    const ids = Array.isArray(trackIds) ? trackIds : [trackIds];
    if (ids.some(id => isSyncedTrack(p, id))) {
      throw Error(`Sync lock is active. Operation "${operation}" is disabled on synced tracks.`);
    }
  }
  function trimSyncedPreRoll(project) {
    const tracks = projectTracks(project);
    const speakers = tracks.filter(t => t.role === 'speaker' && Number.isFinite(t.syncOffset));
    if (!speakers.length) return copyArrangement(project);
    const commonStart = Math.max(...speakers.map(t => t.syncOffset));
    if (!(commonStart > EPS)) return copyArrangement(project);
    const syncedIds = new Set(tracks.filter(t => t.role === 'speaker' || t.role === 'reference').map(t => t.id));
    const cutTimeline = masterToTimeline(project.sync, commonStart);
    const next = copyArrangement(project);
    if (Array.isArray(next.sync?.collapsedRanges) && next.sync.collapsedRanges.length) {
      next.sync.collapsedRanges = next.sync.collapsedRanges
        .map(r => ({ start: Math.max(0, r.start - commonStart), end: Math.max(0, r.end - commonStart) }))
        .filter(r => r.end > r.start + EPS);
    }
    if (Array.isArray(next.sync?.insertedGaps) && next.sync.insertedGaps.length) {
      next.sync.insertedGaps = next.sync.insertedGaps
        .map(g => ({ at: g.at - commonStart, duration: g.duration }))
        .filter(g => g.at > EPS);
    }
    next.tracks = next.tracks.map(t => {
      if (!syncedIds.has(t.id)) return t;
      const updated = { ...t, syncOffset: t.syncOffset - commonStart };
      if (Array.isArray(updated.volumeRegions)) {
        updated.volumeRegions = remapVolumeRegionsForRemovals(updated.volumeRegions, [{ start: 0, end: cutTimeline }]);
      }
      return updated;
    });
    if (Array.isArray(next.collapsedTrackGroups)) {
      next.collapsedTrackGroups = next.collapsedTrackGroups.map(g => {
        if (!Array.isArray(g.volumeRegions) || !g.trackIds.some(id => syncedIds.has(id))) return g;
        return { ...g, volumeRegions: remapVolumeRegionsForRemovals(g.volumeRegions, [{ start: 0, end: cutTimeline }]) };
      });
    }
    next.clips = next.clips.flatMap(c => {
      if (!syncedIds.has(c.track)) return [c];
      const end = c.start + c.duration;
      if (end <= cutTimeline + EPS) return [];
      if (c.start < cutTimeline - EPS) {
        return [sliceClip(c, cutTimeline, end, { start: 0 })];
      }
      return [{ ...c, start: Math.max(0, c.start - cutTimeline) }];
    });
    return validate(next);
  }
  function timelineToMasterRanges(collapsedRanges, timelineSpans, insertedGaps = []) {
    const collapsed = Array.isArray(collapsedRanges) ? [...collapsedRanges].sort((a, b) => a.start - b.start) : [];
    const inserted = Array.isArray(insertedGaps) ? [...insertedGaps].sort((a, b) => a.at - b.at) : [];
    const out = [];
    for (const span of timelineSpans) {
      let s = Math.max(0, span.start), e = span.end;
      if (e <= s + EPS) continue;
      let ci = 0, ii = 0, m = 0, tl = 0;
      while ((ci < collapsed.length || ii < inserted.length) && s < e - EPS) {
        const cStart = ci < collapsed.length ? collapsed[ci].start : Infinity;
        const iAt = ii < inserted.length ? inserted[ii].at : Infinity;
        if (iAt <= cStart + EPS) {
          const delta = Math.max(0, iAt - m);
          const segEndTl = tl + delta;
          if (s < segEndTl - EPS && e > tl + EPS) {
            const a = Math.max(s, tl), b = Math.min(e, segEndTl);
            if (b > a + EPS) out.push({ start: m + (a - tl), end: m + (b - tl) });
          }
          tl = segEndTl;
          m = iAt;
          const g = inserted[ii++];
          tl += g.duration;
          s = Math.max(s, tl);
        } else {
          const delta = Math.max(0, cStart - m);
          const segEndTl = tl + delta;
          if (s < segEndTl - EPS && e > tl + EPS) {
            const a = Math.max(s, tl), b = Math.min(e, segEndTl);
            if (b > a + EPS) out.push({ start: m + (a - tl), end: m + (b - tl) });
          }
          tl = segEndTl;
          m = collapsed[ci++].end;
          s = Math.max(s, tl);
        }
      }
      if (s < e - EPS) {
        const a = Math.max(s, tl);
        if (e > a + EPS) out.push({ start: m + (a - tl), end: m + (e - tl) });
      }
    }
    return mergeRanges(out);
  }
  function collapseSyncedRanges(project, timelineSpans) {
    if (!isSyncLocked(project)) throw Error('Collapse synced ranges requires sync-locked multi-speaker mode.');
    const spans = mergeRanges((timelineSpans || []).filter(r => r.end - r.start >= 0.01));
    if (!spans.length) return copyArrangement(project);
    const next = copyArrangement(project);
    const existing = Array.isArray(next.sync?.collapsedRanges) ? next.sync.collapsedRanges : [];
    const existingGaps = Array.isArray(next.sync?.insertedGaps) ? next.sync.insertedGaps : [];
    const openings = syncedOpeningRanges(next.sync);
    const masterParts = timelineToMasterRanges(existing, spans, existingGaps);
    next.sync.collapsedRanges = mergeRanges([...existing, ...masterParts]);
    if (existingGaps.length) {
      const updatedGaps = [];
      for (const o of openings) {
        let overlap = 0;
        for (const s of spans) {
          if (s.end <= o.start + EPS) continue;
          if (s.start >= o.end - EPS) break;
          overlap += Math.max(0, Math.min(o.end, s.end) - Math.max(o.start, s.start));
        }
        const rem = o.duration - overlap;
        if (rem > 0.001) updatedGaps.push({ at: o.at, duration: rem });
      }
      if (updatedGaps.length) next.sync.insertedGaps = updatedGaps;
      else delete next.sync.insertedGaps;
    }
    const syncedIds = new Set(projectTracks(next).filter(t => t.role === 'speaker' || t.role === 'reference').map(t => t.id));
    const deleteSpecs = [];
    for (const trackId of syncedIds) {
      for (const s of spans) deleteSpecs.push({ start: s.start, end: s.end, track: trackId });
    }
    next.clips = deleteRanges(next.clips, deleteSpecs, true);
    next.tracks = projectTracks(next).map(t => {
      if (!syncedIds.has(t.id) || !Array.isArray(t.volumeRegions)) return t;
      return { ...t, volumeRegions: remapVolumeRegionsForRemovals(t.volumeRegions, spans) };
    });
    if (Array.isArray(next.collapsedTrackGroups)) {
      next.collapsedTrackGroups = next.collapsedTrackGroups.map(g => {
        if (!Array.isArray(g.volumeRegions) || !g.trackIds.some(id => syncedIds.has(id))) return g;
        return { ...g, volumeRegions: remapVolumeRegionsForRemovals(g.volumeRegions, spans) };
      });
    }
    return validate(next);
  }
  function applyEdgeFade(clip, field, fadeDuration) {
    if (!(fadeDuration > EPS) || clip.kind === 'silence') return clip;
    const other = field === 'fadeIn' ? 'fadeOut' : 'fadeIn';
    const available = Math.max(0, clip.duration - (Number.isFinite(clip[other]) ? clip[other] : 0));
    const clamped = Math.min(fadeDuration, available);
    if (!(clamped > EPS)) return clip;
    const out = { ...clip, [field]: clamped };
    const normalized = normalizeClip(out);
    for (const key of ['fadeIn', 'fadeOut', 'gain']) if (key in out) out[key] = normalized[key];
    return out;
  }
  function splitSpeakersAndOpenGap(project, {
    time = 0,
    gapDuration = 0,
    fadeOut = 0,
    fadeIn = 0,
    musicSourceId = null,
    musicFadeIn = 0,
    musicFadeOut = 0
  } = {}) {
    if (project?.review) throw Error('Finish review to rearrange clips.');
    if (!Number.isFinite(time) || time < 0) throw Error('Split position must be nonnegative.');
    if (!Number.isFinite(gapDuration) || gapDuration < 0 || gapDuration > 36000) {
      throw Error('Opening duration must be between 0 and 36000 seconds.');
    }
    for (const val of [fadeOut, fadeIn, musicFadeIn, musicFadeOut]) {
      if (!Number.isFinite(val) || val < 0) throw Error('Transition fade durations must be nonnegative.');
    }
    const next = ensureProjectTracks(project);
    const syncLocked = isSyncLocked(next);
    const targetTrackIds = new Set(next.tracks.filter(t => t.role === 'speaker' || (syncLocked && t.role === 'reference')).map(t => t.id));
    const fadeTrackIds = new Set(next.tracks.filter(t => t.role === 'speaker').map(t => t.id));
    if (!targetTrackIds.size) throw Error('No speaker tracks available to split.');

    let leftBoundary = time, rightBoundary = time;
    if (syncLocked && gapDuration > EPS) {
      const collapsed = Array.isArray(next.sync?.collapsedRanges) ? next.sync.collapsedRanges : [];
      const existing = Array.isArray(next.sync?.insertedGaps) ? next.sync.insertedGaps : [];
      const openings = syncedOpeningRanges(next.sync);
      const insideOpening = openings.find(o => time >= o.start - EPS && time <= o.end + EPS);
      if (insideOpening) {
        leftBoundary = insideOpening.start;
        rightBoundary = insideOpening.end;
      }
      const splitMaster = insideOpening ? insideOpening.at : timelineToMasterPoint(collapsed, existing, time);
      const merged = existing.map(g => ({ ...g }));
      const hit = merged.find(g => Math.abs(g.at - splitMaster) <= 0.001);
      if (hit) hit.duration += gapDuration;
      else { merged.push({ at: splitMaster, duration: gapDuration }); merged.sort((a, b) => a.at - b.at); }
      next.sync = { ...next.sync, insertedGaps: merged };
    }

    next.clips = next.clips.flatMap(c => {
      if (!targetTrackIds.has(c.track)) return [{ ...c }];
      const end = c.start + c.duration;
      const canFade = fadeTrackIds.has(c.track) && c.kind !== 'silence';
      if (c.start <= time - MIN_CLIP_DURATION && end >= time + MIN_CLIP_DURATION) {
        let left = sliceClip(c, c.start, time);
        let right = sliceClip(c, time, end, { id: uid(), start: time + gapDuration });
        if (canFade) {
          left = applyEdgeFade(left, 'fadeOut', fadeOut);
          right = applyEdgeFade(right, 'fadeIn', fadeIn);
        }
        return [left, right];
      }
      if (end <= time + EPS) {
        let kept = { ...c };
        if (canFade && Math.abs(end - leftBoundary) < 0.01) {
          kept = applyEdgeFade(kept, 'fadeOut', fadeOut);
        }
        return [kept];
      }
      let shifted = { ...c, start: c.start + gapDuration };
      if (canFade && Math.abs(c.start - rightBoundary) < 0.01) {
        shifted = applyEdgeFade(shifted, 'fadeIn', fadeIn);
      }
      return [shifted];
    });

    if (gapDuration > EPS) {
      next.tracks = next.tracks.map(t => {
        if (!targetTrackIds.has(t.id) || !Array.isArray(t.volumeRegions)) return t;
        return { ...t, volumeRegions: remapVolumeRegionsForGap(t.volumeRegions, time, gapDuration) };
      });
      if (Array.isArray(next.collapsedTrackGroups)) {
        next.collapsedTrackGroups = next.collapsedTrackGroups.map(g => {
          if (!Array.isArray(g.volumeRegions) || !g.trackIds.some(id => targetTrackIds.has(id))) return g;
          return { ...g, volumeRegions: remapVolumeRegionsForGap(g.volumeRegions, time, gapDuration) };
        });
      }
    }

    if (musicSourceId) {
      const musicSource = next.sources.find(s => s.id === musicSourceId);
      if (!musicSource) throw Error('Music audio source not found.');
      const ensured = ensureMusicTrack(next);
      next.tracks = ensured.project.tracks;
      const rawMusicClip = {
        id: uid(),
        sourceId: musicSource.id,
        sourceStart: 0,
        duration: musicSource.duration,
        start: leftBoundary,
        track: ensured.trackId,
        ...(musicFadeIn > EPS ? { fadeIn: musicFadeIn } : {}),
        ...(musicFadeOut > EPS ? { fadeOut: musicFadeOut } : {})
      };
      const norm = normalizeClip(rawMusicClip);
      if ('fadeIn' in rawMusicClip) rawMusicClip.fadeIn = norm.fadeIn;
      if ('fadeOut' in rawMusicClip) rawMusicClip.fadeOut = norm.fadeOut;
      next.clips = placeOnFreeTrack(next.clips, rawMusicClip, leftBoundary, ensured.trackId);
    }

    return validate(next);
  }
  function isSpeakerTrackActive(project, track) {
    if (!track || track.role !== 'speaker' || track.muted) return false;
    const group = collapsedGroupOfTrack(project, track.id);
    return !group?.muted;
  }
  function protectedSilenceRanges(project, options = {}) {
    const tracks = projectTracks(project);
    const activeSpeakers = tracks.filter(t => isSpeakerTrackActive(project, t));
    const activeSpeakerIds = new Set(activeSpeakers.map(t => t.id));
    if (!activeSpeakerIds.size) return { activeSpeakerIds, mergedOccupied: [] };
    const wordPad = Number.isFinite(options.wordPad) ? options.wordPad : 0.03;
    const occupied = [];
    const clipById = new Map((project.clips || []).map(c => [c.id, c]));
    for (const w of projectWords(project)) {
      if (!activeSpeakerIds.has(w.track)) continue;
      const clip = clipById.get(w.clipId);
      const lo = clip ? Math.max(clip.start, w.start - wordPad) : Math.max(0, w.start - wordPad);
      const hi = clip ? Math.min(clip.start + clip.duration, w.end + wordPad) : (w.end + wordPad);
      if (hi > lo + EPS) occupied.push({ start: lo, end: hi });
    }
    if (options.protectMuted) {
      for (const c of project.clips || []) {
        if (activeSpeakerIds.has(c.track) && c.muted && c.duration > EPS) {
          occupied.push({ start: c.start, end: c.start + c.duration });
        }
      }
    }
    const useProcessedPeaks = Boolean(project.audioProcessing?.enabled);
    const sourceThresholds = new Map();
    for (const s of project.sources || []) {
      const peaks = (useProcessedPeaks && isPeakArray(s.processedPeaks)) ? s.processedPeaks : s.peaks;
      if (!isPeakArray(peaks)) continue;
      const sorted = Float32Array.from(peaks).sort();
      const p95 = sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.95))] || 0;
      sourceThresholds.set(s.id, { peaks, pps: peaks.length / s.duration, threshold: Math.max(0.02, p95 * 0.14) });
    }
    for (const c of project.clips || []) {
      if (!activeSpeakerIds.has(c.track) || c.kind === 'silence' || c.muted) continue;
      const info = sourceThresholds.get(c.sourceId);
      if (!info) continue;
      const { peaks, pps, threshold } = info;
      const i0 = Math.max(0, Math.floor(c.sourceStart * pps));
      const i1 = Math.min(peaks.length, Math.ceil((c.sourceStart + c.duration) * pps));
      let runStart = null;
      for (let i = i0; i < i1; i++) {
        if ((peaks[i] || 0) >= threshold) {
          if (runStart === null) runStart = c.start + (i / pps - c.sourceStart);
        } else if (runStart !== null) {
          const runEnd = c.start + (i / pps - c.sourceStart);
          occupied.push({ start: Math.max(c.start, runStart - wordPad), end: Math.min(c.start + c.duration, runEnd + wordPad) });
          runStart = null;
        }
      }
      if (runStart !== null) {
        occupied.push({ start: Math.max(c.start, runStart - wordPad), end: c.start + c.duration });
      }
    }
    // Protect intentional synced openings and any transition music on separate music tracks.
    if (options.protectMusic !== false) {
      for (const gap of syncedOpeningRanges(project.sync)) {
        occupied.push({ start: gap.start, end: gap.end });
      }
      const musicTrackIds = new Set(tracks.filter(t => t.role === 'music' && !t.muted).map(t => t.id));
      for (const c of project.clips || []) {
        if (musicTrackIds.has(c.track) && c.kind !== 'silence' && c.duration > EPS) {
          occupied.push({ start: c.start, end: c.start + c.duration });
        }
      }
    }
    return { activeSpeakerIds, mergedOccupied: mergeRanges(occupied) };
  }
  function findFillerOnlySilences(projectAfterFillerRemoval, removedFillerRanges, options = {}) {
    if (!Array.isArray(removedFillerRanges) || !removedFillerRanges.length) return [];
    const minCollapseDuration = Number.isFinite(options.minCollapseDuration) ? options.minCollapseDuration : 0.05;
    const maxBridgeGap = Number.isFinite(options.maxBridgeGap) ? options.maxBridgeGap : 0.35;
    const { activeSpeakerIds, mergedOccupied } = protectedSilenceRanges(projectAfterFillerRemoval, options);
    if (!activeSpeakerIds.size) return [];
    const sortedCandidates = mergeRanges(removedFillerRanges.map(r => ({ start: Math.max(0, r.start), end: r.end })));
    if (!sortedCandidates.length) return [];
    const bridged = [sortedCandidates[0]];
    for (let i = 1; i < sortedCandidates.length; i++) {
      const prev = bridged.at(-1), curr = sortedCandidates[i];
      if (curr.start - prev.end <= maxBridgeGap) {
        const bridgeBlocked = mergedOccupied.some(o => o.end > prev.end + EPS && o.start < curr.start - EPS);
        if (!bridgeBlocked) { prev.end = curr.end; continue; }
      }
      bridged.push(curr);
    }
    const collapse = [];
    for (const cand of bridged) {
      let cursor = cand.start;
      for (const occ of mergedOccupied) {
        if (occ.end <= cursor + EPS) continue;
        if (occ.start >= cand.end - EPS) break;
        if (occ.start > cursor + EPS) {
          const segEnd = Math.min(cand.end, occ.start);
          if (segEnd - cursor >= minCollapseDuration) collapse.push({ start: cursor, end: segEnd });
        }
        cursor = Math.max(cursor, Math.min(cand.end, occ.end));
      }
      if (cand.end - cursor >= minCollapseDuration) collapse.push({ start: cursor, end: cand.end });
    }
    return mergeRanges(collapse);
  }
  function findCollapsibleEditGaps(project, options = {}) {
    if (!isSyncLocked(project)) return [];
    const includeMuted = Boolean(options.includeMuted);
    const tracks = projectTracks(project);
    const sources = new Map((project.sources || []).map(s => [s.id, s]));
    const editGaps = [];
    for (const t of tracks) {
      if (!isSpeakerTrackActive(project, t)) continue;
      const source = sources.get(t.sourceId);
      if (!source || !Number.isFinite(t.syncOffset)) continue;
      const startMaster = Math.max(0, t.syncOffset);
      const endMaster = t.syncOffset + source.duration;
      if (endMaster <= startMaster + EPS) continue;
      const extentStart = masterToTimeline(project.sync, startMaster);
      const extentEnd = masterToTimeline(project.sync, endMaster);
      if (extentEnd <= extentStart + EPS) continue;
      const covered = mergeRanges(
        (project.clips || [])
          .filter(c => c.track === t.id && (!includeMuted || !c.muted))
          .map(c => ({ start: Math.max(extentStart, c.start), end: Math.min(extentEnd, c.start + c.duration) }))
      );
      let cursor = extentStart;
      for (const cov of covered) {
        if (cov.start > cursor + EPS) editGaps.push({ start: cursor, end: cov.start });
        cursor = Math.max(cursor, cov.end);
      }
      if (extentEnd > cursor + EPS) editGaps.push({ start: cursor, end: extentEnd });
    }
    if (!editGaps.length) return [];
    const protectMuted = options.protectMuted !== undefined ? Boolean(options.protectMuted) : !includeMuted;
    return findFillerOnlySilences(project, editGaps, { ...options, protectMuted });
  }
  function areSourcesSameDuration(sources, toleranceSeconds = 0.25) {
    if (!Array.isArray(sources) || sources.length < 2) return false;
    let minDur = Infinity, maxDur = -Infinity;
    for (const s of sources) {
      const d = Number(s?.duration);
      if (!Number.isFinite(d) || d <= 0) return false;
      if (d < minDur) minDur = d;
      if (d > maxDur) maxDur = d;
    }
    return (maxDur - minDur) <= Math.max(0, Number(toleranceSeconds) || 0);
  }
  const ZOOM_STRONG_RE = /(?:^|[^a-z0-9])zoom(?:[^a-z0-9]|$)|zoom[\s_-]?\d|^gmt\d{8}[-_]\d{6}|^audio\d{8,}/i;
  const ZOOM_SECONDARY_RE = /(?:^|[^a-z0-9])(combined|reference|ref|mix|master)(?:[^a-z0-9]|$)|合轨|混合|参考|会议/i;
  function zoomFilenameScore(source) {
    const rawName = String(source?.name || '').trim();
    if (!rawName) return 0;
    const base = rawName.replace(/\.[^.]+$/, '');
    let score = 0;
    if (ZOOM_STRONG_RE.test(base) || ZOOM_STRONG_RE.test(rawName)) score = 3;
    else if (ZOOM_SECONDARY_RE.test(base) || ZOOM_SECONDARY_RE.test(rawName)) score = 2;
    if (!score) return 0;
    if (/\.(m4a|mp4)$/i.test(rawName)) score += 0.25;
    return score;
  }
  function detectZoomReference(sources) {
    if (!Array.isArray(sources) || sources.length < 3) return null;
    let best = null, bestScore = 0, tied = false;
    for (const s of sources) {
      const score = zoomFilenameScore(s);
      if (score <= 0) continue;
      if (score > bestScore + EPS) {
        best = s; bestScore = score; tied = false;
      } else if (Math.abs(score - bestScore) <= EPS) {
        // Prefer longer duration on equal filename tier; if indistinguishable, mark tied
        const curDur = Number(s?.duration) || 0, bestDur = Number(best?.duration) || 0;
        if (curDur > bestDur + 1) { best = s; tied = false; }
        else if (bestDur > curDur + 1) { /* keep best */ }
        else tied = true;
      }
    }
    if (!best || tied) return null;
    return {
      reference: best,
      speakers: sources.filter(s => s !== best && s.id !== best.id),
      reason: 'filename'
    };
  }
  function classifyInitialImport(sources) {
    const list = Array.isArray(sources) ? sources.filter(Boolean) : [];
    if (!list.length) {
      return { kind: 'empty', syncMethod: 'none', zoomDetection: 'none', suppressBleed: false, removeSilenceMode: 'none', collapseDeadAir: false, reference: null, speakers: [] };
    }
    if (list.length === 1) {
      const s = list[0];
      const isStereo = Number(s.channels) >= 2 && !Number.isInteger(s.channelIndex);
      if (isStereo) {
        return {
          kind: 'stereo',
          syncMethod: 'stereo',
          zoomDetection: 'none',
          suppressBleed: true,
          removeSilenceMode: 'in-place',
          collapseDeadAir: true,
          reference: null,
          speakers: list
        };
      }
      return {
        kind: 'mono',
        syncMethod: 'none',
        zoomDetection: 'none',
        suppressBleed: false,
        removeSilenceMode: 'single',
        collapseDeadAir: false,
        reference: null,
        speakers: list
      };
    }
    const zoomHit = detectZoomReference(list);
    if (zoomHit) {
      return {
        kind: 'multi',
        syncMethod: 'zoom',
        zoomDetection: 'filename',
        suppressBleed: false,
        removeSilenceMode: 'in-place',
        collapseDeadAir: true,
        reference: zoomHit.reference,
        speakers: zoomHit.speakers
      };
    }
    return {
      kind: 'multi',
      syncMethod: list.length >= 3 ? 'auto' : 'clap',
      zoomDetection: list.length >= 3 ? 'acoustic' : 'none',
      suppressBleed: false,
      removeSilenceMode: 'in-place',
      collapseDeadAir: true,
      reference: null,
      speakers: list
    };
  }
  function createMultiSpeakerProject({ name = 'Untitled episode', sources = [], alignments = [], method = 'clap', referenceSourceId = null, musicSources = [], trimPreRoll = false } = {}) {
    if (!Array.isArray(alignments) || alignments.length < 2) {
      throw Error('Multi-speaker mode requires at least two speaker tracks.');
    }
    const sourceMap = new Map(sources.map(s => [s.id, s]));
    const tracks = [];
    const clips = [];
    alignments.forEach((a, idx) => {
      const source = sourceMap.get(a.sourceId);
      if (!source) throw Error('Missing speaker audio source.');
      const offset = Number.isFinite(a.syncOffset) ? a.syncOffset : 0;
      const trackId = idx;
      tracks.push({
        id: trackId,
        name: (a.name && String(a.name).trim()) || source.name.replace(/\.[^.]+$/, '') || `Speaker ${idx + 1}`,
        role: 'speaker',
        color: a.color || DEFAULT_COLORS[idx % DEFAULT_COLORS.length],
        muted: false,
        solo: false,
        gain: Number.isFinite(a.gain) ? a.gain : 1,
        includeInExport: true,
        sourceId: source.id,
        syncOffset: offset,
        syncMethod: method,
        ...(Number.isFinite(a.confidence) ? { syncConfidence: a.confidence } : {}),
        ...(Number.isFinite(a.clapTime) ? { clapTime: a.clapTime } : {}),
        ...(Number.isFinite(a.driftPpm) ? { driftPpm: a.driftPpm } : {})
      });
      clips.push({
        id: uid(),
        sourceId: source.id,
        sourceStart: 0,
        duration: source.duration,
        start: Math.max(0, offset),
        track: trackId
      });
    });
    if (referenceSourceId) {
      const refSource = sourceMap.get(referenceSourceId);
      if (!refSource) throw Error('Missing reference audio source.');
      const refAlign = alignments.find(a => a.referenceOffset !== undefined);
      const refOffset = Number.isFinite(refAlign?.referenceOffset) ? refAlign.referenceOffset : 0;
      const refTrackId = tracks.length;
      tracks.push({
        id: refTrackId,
        name: 'Zoom Reference',
        role: 'reference',
        color: '#889499',
        muted: true,
        solo: false,
        gain: 1,
        includeInExport: false,
        sourceId: refSource.id,
        syncOffset: refOffset,
        syncMethod: method
      });
      clips.push({
        id: uid(),
        sourceId: refSource.id,
        sourceStart: 0,
        duration: refSource.duration,
        start: Math.max(0, refOffset),
        track: refTrackId
      });
    }
    if (Array.isArray(musicSources) && musicSources.length) {
      const musicTrackId = tracks.length;
      tracks.push({
        id: musicTrackId,
        name: 'Music',
        role: 'music',
        color: '#9b98bc',
        muted: false,
        solo: false,
        gain: 1,
        includeInExport: true
      });
      let musicCursor = 0;
      for (const item of musicSources) {
        const entry = typeof item === 'string' ? { sourceId: item } : item;
        const mSource = sourceMap.get(entry?.sourceId);
        if (!mSource) throw Error('Missing music audio source.');
        const start = Number.isFinite(entry.start) ? Math.max(0, entry.start) : musicCursor;
        const mClip = {
          id: uid(),
          sourceId: mSource.id,
          sourceStart: 0,
          duration: mSource.duration,
          start,
          track: musicTrackId,
          ...(Number.isFinite(entry.fadeIn) && entry.fadeIn > 0 ? { fadeIn: entry.fadeIn } : {}),
          ...(Number.isFinite(entry.fadeOut) && entry.fadeOut > 0 ? { fadeOut: entry.fadeOut } : {}),
          ...(Number.isFinite(entry.gain) && entry.gain !== 1 ? { gain: entry.gain } : {})
        };
        clips.push(mClip);
        musicCursor = Math.max(musicCursor, start + mSource.duration);
      }
    }
    const project = validate({
      version: 2,
      name,
      mode: 'multispeaker',
      sync: { locked: true, method, referenceSourceId: referenceSourceId || null },
      tracks,
      sources,
      clips
    });
    return trimPreRoll ? trimSyncedPreRoll(project) : project;
  }
  function monitorEntryFor(monitor, trackId, groupId = null) {
    if (!monitor) return null;
    if (monitor instanceof Map) {
      return monitor.get(trackId) || monitor.get(String(trackId)) || (groupId ? monitor.get('group:' + groupId) : null) || null;
    }
    return monitor[trackId] ?? monitor[String(trackId)] ?? (groupId ? monitor['group:' + groupId] : null) ?? null;
  }
  function monitorSoloInfo(monitor, project = null) {
    const directTrackIds = new Set();
    const groupTrackIds = new Set();
    if (!monitor) return { hasSolo: false, directTrackIds, groupTrackIds };
    const entries = monitor instanceof Map ? [...monitor.entries()] : Object.entries(monitor);
    for (const [rawKey, entry] of entries) {
      if (!entry?.solo) continue;
      if (typeof rawKey === 'string' && rawKey.startsWith('group:')) {
        const gid = rawKey.slice(6);
        const grp = project ? collapsedGroupById(project, gid) : null;
        if (grp) {
          for (const tid of grp.trackIds) groupTrackIds.add(tid);
        }
      } else {
        const num = Number(rawKey);
        if (Number.isInteger(num)) directTrackIds.add(num);
      }
    }
    return { hasSolo: directTrackIds.size > 0 || groupTrackIds.size > 0, directTrackIds, groupTrackIds };
  }
  function isTrackRenderable(project, track, { forExport = false, hasSolo = false, soloInfo = null, monitor = null } = {}) {
    if (!track) return true;
    const group = collapsedGroupOfTrack(project, track.id);
    if (forExport) {
      if (track.includeInExport === false) return false;
      if (track.role === 'reference' && track.includeInExport !== true) return false;
      if (track.muted || group?.muted) return false;
      return true;
    }
    if (soloInfo?.hasSolo) {
      if (soloInfo.directTrackIds.has(track.id)) return true;
      if (soloInfo.groupTrackIds.has(track.id)) return !track.muted;
      return false;
    }
    const mon = monitorEntryFor(monitor, track.id, group?.id || null);
    if (mon?.muted) return false;
    if (hasSolo) return Boolean(track.solo);
    return !track.muted && !group?.muted;
  }
  function renderableClips(project, { forExport = false, monitor = null } = {}) {
    const tracks = projectTracks(project);
    const trackMap = new Map(tracks.map(t => [t.id, t]));
    const hasSolo = !forExport && tracks.some(t => t.solo);
    const soloInfo = forExport ? null : monitorSoloInfo(monitor, project);
    return project.clips.filter(c => {
      if (c.muted) return false;
      const t = trackMap.get(c.track);
      return isTrackRenderable(project, t, { forExport, hasSolo, soloInfo, monitor });
    }).map(c => ({ ...c }));
  }
  function renderableTracks(project, { forExport = false, timeOffset = 0, monitor = null } = {}) {
    const tracks = projectTracks(project);
    const hasSolo = !forExport && tracks.some(t => t.solo);
    const soloInfo = forExport ? null : monitorSoloInfo(monitor, project);
    return tracks.filter(t => isTrackRenderable(project, t, { forExport, hasSolo, soloInfo, monitor })).map(t => {
      const group = collapsedGroupOfTrack(project, t.id);
      const baseGain = Number.isFinite(t.gain) ? t.gain : 1;
      const groupGain = group && Number.isFinite(group.gain) ? group.gain : 1;
      const mon = forExport ? null : monitorEntryFor(monitor, t.id, group?.id || null);
      const monGain = mon && Number.isFinite(mon.gain) ? Math.max(0, Math.min(2, mon.gain)) : 1;
      const effectiveGain = Math.min(4, Math.max(0, baseGain * groupGain * (forExport ? 1 : monGain)));
      const trackRegions = Array.isArray(t.volumeRegions) ? t.volumeRegions.map(r => ({ ...r })) : [];
      const groupRegions = Array.isArray(group?.volumeRegions) ? group.volumeRegions.map(r => ({ ...r })) : [];
      return {
        id: t.id,
        gain: effectiveGain,
        timeOffset: Number.isFinite(timeOffset) ? timeOffset : 0,
        volumeRegions: groupRegions.length ? trackRegions.concat(groupRegions) : trackRegions
      };
    });
  }
  function muteProjectRanges(project, ranges) {
    if (project?.review) throw Error('Finish review to edit segments.');
    const tracks = new Map();
    for (const r of ranges || []) {
      if (!r || !Number.isFinite(r.start) || !Number.isFinite(r.end) || r.end <= r.start + EPS || !Number.isInteger(r.track)) continue;
      if (!tracks.has(r.track)) tracks.set(r.track, { broad: [], byClip: new Map() });
      const track = tracks.get(r.track);
      if (r.clipId == null) track.broad.push({ start: r.start, end: r.end });
      else {
        if (!track.byClip.has(r.clipId)) track.byClip.set(r.clipId, []);
        track.byClip.get(r.clipId).push({ start: r.start, end: r.end });
      }
    }
    for (const track of tracks.values()) {
      track.broad = mergeRanges(track.broad);
      for (const [id, rr] of track.byClip) track.byClip.set(id, mergeRanges([...track.broad, ...rr]));
    }
    const next = copyArrangement(project);
    const mutedClipIds = [];
    let firstPieceUsedOriginalId = false;
    next.clips = next.clips.flatMap(c => {
      const track = tracks.get(c.track);
      if (!track || c.muted) return [c];
      const rr = track.byClip.get(c.id) || track.broad;
      if (!rr.length) return [c];
      const cStart = c.start, cEnd = c.start + c.duration;
      // Intersect ranges with clip and snap sub-sample edge slivers so every resulting segment is >= MIN_CLIP_DURATION.
      const clamped = [];
      let lo = 0, hi = rr.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (rr[mid].end <= cStart + EPS) lo = mid + 1; else hi = mid; }
      for (let i = lo; i < rr.length && rr[i].start < cEnd - EPS; i++) {
        let a = Math.max(cStart, rr[i].start);
        let b = Math.min(cEnd, rr[i].end);
        if (b - a < MIN_CLIP_DURATION) continue;
        if (a - cStart < MIN_CLIP_DURATION) a = cStart;
        if (cEnd - b < MIN_CLIP_DURATION) b = cEnd;
        const prev = clamped[clamped.length - 1];
        if (prev && a - prev.end < MIN_CLIP_DURATION) prev.end = Math.max(prev.end, b);
        else clamped.push({ start: a, end: b });
      }
      if (!clamped.length) return [c];
      const pieces = [];
      let cursor = cStart;
      for (const r of clamped) {
        if (r.start >= cursor + MIN_CLIP_DURATION) pieces.push({ start: cursor, end: r.start, mute: false });
        pieces.push({ start: r.start, end: r.end, mute: true });
        cursor = r.end;
      }
      if (cEnd - cursor >= MIN_CLIP_DURATION) pieces.push({ start: cursor, end: cEnd, mute: false });
      firstPieceUsedOriginalId = false;
      return pieces.map(p => {
        const pieceId = !firstPieceUsedOriginalId ? (firstPieceUsedOriginalId = true, c.id) : uid();
        const patch = p.mute ? { id: pieceId, muted: true } : { id: pieceId };
        const sliced = sliceClip(c, p.start, p.end, patch);
        if (!p.mute) delete sliced.muted;
        else mutedClipIds.push(sliced.id);
        return sliced;
      });
    });
    return { project: validate(next), mutedClipIds };
  }
  function deleteProjectRanges(project, ranges, options = {}) {
    const ripple = options?.ripple !== false;
    if (!ripple) {
      const clips = deleteRanges(project.clips, ranges, false);
      validate({ ...project, clips });
      return clips;
    }
    if (!isSyncLocked(project)) {
      return deleteRanges(project.clips, ranges, true);
    }
    const syncedRanges = [], unlockedRanges = [];
    for (const r of ranges) {
      if (isSyncedTrack(project, r.track)) syncedRanges.push(r);
      else unlockedRanges.push(r);
    }
    let clips = project.clips;
    if (syncedRanges.length) clips = deleteRanges(clips, syncedRanges, false);
    if (unlockedRanges.length) clips = deleteRanges(clips, unlockedRanges, true);
    validate({ ...project, clips });
    return clips;
  }
  function pointFor(clips,time,track) {
    const ordered=clips.filter(c=>c.track===track).sort((a,b)=>a.start-b.start||String(a.id).localeCompare(String(b.id)));
    const blocks=[];
    for(const c of ordered){const last=blocks.at(-1);if(last&&c.start<last.end-EPS)last.end=Math.max(last.end,c.start+c.duration);else blocks.push({start:c.start,end:c.start+c.duration});}
    // Only the edges of occupied blocks are legal insertion points. This also
    // protects old projects containing overlaps from creating another overlap.
    const boundaries=[0,...blocks.flatMap(r=>[r.start,r.end])];
    let start=0,distance=Infinity;
    for(const boundary of boundaries){const d=Math.abs(time-boundary);if(d<distance-EPS||(Math.abs(d-distance)<EPS&&boundary>start)){start=boundary;distance=d;}}
    let index=ordered.findIndex(c=>c.start>=start-EPS);if(index<0)index=ordered.length;
    return {start,track,index,beforeId:ordered[index]?.id??null,afterId:ordered[index-1]?.id??null};
  }
  function placeOnFreeTrack(clips, clip, targetTime, targetTrack) {
    const start = Math.max(0, Number.isFinite(targetTime) ? targetTime : 0);
    const placed = { ...clip, start, track: targetTrack };
    const others = clips.filter(c => c.id !== clip.id).map(c => ({ ...c }));
    const sameTrack = others.filter(c => c.track === targetTrack && c.start >= start - EPS).sort((a, b) => a.start - b.start);
    let boundary = start + placed.duration;
    for (const other of sameTrack) {
      if (other.start < boundary - EPS) {
        other.start = boundary;
        boundary = other.start + other.duration;
      } else {
        break;
      }
    }
    return [...others, placed];
  }
  function insertionPoint(clips,id,time,track,options={}) {
    const moving=id==null?null:clips.find(c=>c.id===id);
    const allowed=options.validTracks?new Set(options.validTracks):new Set([0,1]);
    const targetTrack=allowed.has(track)?track:(moving?.track??0);
    const targetTime=Math.max(0,Number.isFinite(time)?time:0);
    if(options.freeTracks?.has(targetTrack)){
      return {start:targetTime,track:targetTrack,index:0,beforeId:null,afterId:null,free:true};
    }
    const context=removalContext(clips,id);
    // A drag's desired leading edge is already expressed in the arrangement
    // after removal. Numeric timeline destinations still use original time.
    const mapOriginalTime=context.moving?.track===targetTrack&&!options.positionAfterRemoval;
    return pointFor(context.clips,mapOriginalTime?context.mapTime(targetTime):targetTime,targetTrack);
  }
  function insertAt(clips,clip,point) {
    return [...clips.map(c=>({...c,start:c.track===point.track&&c.start>=point.start-EPS?c.start+clip.duration:c.start})),
      {...clip,start:point.start,track:point.track}];
  }
  function moveClip(clips,id,time,track,options={}) {
    const moving=clips.find(c=>c.id===id);
    const allowed=options.validTracks?new Set(options.validTracks):new Set([0,1]);
    const targetTrack=allowed.has(track)?track:(moving?.track??0);
    if(options.lockedTracks&&((moving&&options.lockedTracks.has(moving.track))||options.lockedTracks.has(targetTrack))){
      throw Error('Sync lock is active. Clips on synced tracks cannot be moved.');
    }
    // Entering the unchanged start, including in an older overlapping project,
    // is a true no-op and must not create an undo entry or repair other audio.
    if(moving&&targetTrack===moving.track&&Number.isFinite(time)&&Math.abs(time-moving.start)<EPS)return clips.map(c=>({...c}));
    if(!moving)return clips.map(c=>({...c}));
    const sourceFree=Boolean(options.freeTracks?.has(moving.track));
    const targetFree=Boolean(options.freeTracks?.has(targetTrack));
    const remaining=sourceFree?clips.filter(c=>c.id!==id).map(c=>({...c})):removalContext(clips,id).clips;
    let result;
    if(targetFree){
      result=placeOnFreeTrack(remaining,moving,time,targetTrack);
    }else{
      const pt=sourceFree?pointFor(remaining,Math.max(0,Number.isFinite(time)?time:0),targetTrack):insertionPoint(clips,id,time,targetTrack,options);
      result=insertAt(remaining,moving,pt);
    }
    const byId=new Map(result.map(c=>[c.id,c]));
    return clips.map(c=>byId.get(c.id));
  }
  function legalSlideIntervals(project, clip) {
    const clips = project?.clips || [];
    const others = clips.filter(c => c.track === clip.track && c.id !== clip.id).sort((a, b) => a.start - b.start);
    const dur = clip.duration;
    const intervals = [];
    let prevEnd = 0;
    for (const o of others) {
      if (o.start - prevEnd >= dur - EPS) intervals.push([prevEnd, Math.max(prevEnd, o.start - dur)]);
      prevEnd = Math.max(prevEnd, o.start + o.duration);
    }
    intervals.push([prevEnd, Infinity]);
    return intervals;
  }
  function collectSegmentBoundaries(project, { excludeClipId = null, excludeClipIds = null, includeHiddenReference = false, includeInternalCollapsed = false } = {}) {
    const hiddenTracks = includeHiddenReference
      ? new Set()
      : new Set(projectTracks(project).filter(t => t.role === 'reference').map(t => t.id));
    const excluded = excludeClipIds ? (excludeClipIds instanceof Set ? excludeClipIds : new Set(excludeClipIds)) : null;
    const collapsedGroups = includeInternalCollapsed ? [] : projectCollapsedGroups(project);
    const collapsedTrackSet = new Set();
    for (const g of collapsedGroups) for (const tid of g.trackIds) collapsedTrackSet.add(tid);
    const raw = [];
    for (const c of project?.clips || []) {
      if (!c || (excludeClipId != null && c.id === excludeClipId) || (excluded && excluded.has(c.id)) || hiddenTracks.has(c.track) || collapsedTrackSet.has(c.track)) continue;
      if (Number.isFinite(c.start)) raw.push(c.start);
      if (Number.isFinite(c.start) && Number.isFinite(c.duration)) raw.push(c.start + c.duration);
    }
    for (const g of collapsedGroups) {
      for (const seg of collapsedGroupSegments(project, g.id)) {
        if (excluded && seg.clipIds.every(id => excluded.has(id))) continue;
        if (Number.isFinite(seg.start)) raw.push(seg.start);
        if (Number.isFinite(seg.end)) raw.push(seg.end);
      }
    }
    raw.sort((a, b) => a - b);
    const out = [];
    for (const t of raw) {
      if (!out.length || Math.abs(t - out[out.length - 1]) > EPS) out.push(t);
    }
    return out;
  }
  function snapTimeToBoundaries(time, boundaries, thresholdSec) {
    if (!Number.isFinite(time) || !Array.isArray(boundaries) || !boundaries.length || !(thresholdSec > 0)) {
      return { time, snapped: false, boundary: null };
    }
    let bestBoundary = null, bestDist = Infinity;
    for (const b of boundaries) {
      if (!Number.isFinite(b)) continue;
      const d = Math.abs(time - b);
      if (d <= thresholdSec + EPS && d < bestDist - EPS) {
        bestDist = d;
        bestBoundary = b;
      }
    }
    return bestBoundary !== null
      ? { time: bestBoundary, snapped: true, boundary: bestBoundary }
      : { time, snapped: false, boundary: null };
  }
  function lowerBound(points,value){
    let lo=0,hi=points.length;
    while(lo<hi){
      const mid=(lo+hi)>>1;
      if(points[mid]<value)lo=mid+1;else hi=mid;
    }
    return lo;
  }
  // Only use binary search on our own sorted, EPS-deduplicated arrays.
  // snapTimeToBoundaries remains compatible with unsorted public input.
  function prepareScrub(project){
    const points=collectSegmentBoundaries(project);
    return (time,threshold)=>{
      const at=lowerBound(points,time);
      return snapTimeToBoundaries(time,points.slice(Math.max(0,at-1),at+1),threshold);
    };
  }
  function snapSegmentStart(project, clipId, desiredStart, thresholdSec) {
    const desired = Math.max(0, Number.isFinite(desiredStart) ? desiredStart : 0);
    const clip = (project?.clips || []).find(c => c.id === clipId);
    if (!clip || !Number.isFinite(desiredStart) || !(thresholdSec > 0)) {
      return { start: desired, snapped: false, boundary: null, edge: null };
    }
    const boundaries = collectSegmentBoundaries(project, { excludeClipId: clipId });
    const intervals = isSyncedTrack(project, clip.track) ? legalSlideIntervals(project, clip) : null;
    return snapStart(clip.duration, desired, thresholdSec, boundaries, intervals);
  }
  function snapStart(dur, desired, thresholdSec, boundaries, intervals) {
    const isLegal = cand => intervals
      ? intervals.some(([lo, hi]) => cand >= lo - EPS && cand <= hi + EPS)
      : cand >= -EPS;
    let bestStart = desired, bestBoundary = null, bestEdge = null, bestDist = Infinity;
    const consider = (cand, boundary, edge, dist) => {
      if (cand < -EPS || dist > thresholdSec + EPS || !isLegal(cand)) return;
      const clampedCand = Math.max(0, cand);
      if (dist < bestDist - EPS || (Math.abs(dist - bestDist) <= EPS && edge === 'start' && bestEdge === 'end')) {
        bestDist = dist;
        bestStart = clampedCand;
        bestBoundary = boundary;
        bestEdge = edge;
      }
    };
    const first=lowerBound(boundaries,desired-thresholdSec-EPS);
    for(let i=first;i<boundaries.length;i++){
      const b=boundaries[i];
      if(b>desired+dur+thresholdSec+EPS)break;
      consider(b, b, 'start', Math.abs(desired - b));
      consider(b - dur, b, 'end', Math.abs((desired + dur) - b));
    }
    return bestBoundary !== null
      ? { start: bestStart, snapped: true, boundary: bestBoundary, edge: bestEdge }
      : { start: desired, snapped: false, boundary: null, edge: null };
  }
  function setClipFlag(project, clipId, flag, on){
    if(project?.review)throw Error('Finish review to edit segments.');
    const clips=project?.clips||[];
    const at=clips.findIndex(c=>c.id===clipId);
    if(at<0)throw Error('Timeline segment not found.');
    const updated={...clips[at]};
    if(on)updated[flag]=true;
    else delete updated[flag];
    const next=clips.slice();
    next[at]=updated;
    return validate({...project,clips:next});
  }
  function setClipMuted(project, clipId, muted) {
    return setClipFlag(project,clipId,'muted',muted);
  }
  function setClipStarred(project, clipId, starred) {
    return setClipFlag(project,clipId,'starred',starred);
  }
  function setClipsFlag(project, clipIds, flag, on) {
    if (project?.review) throw Error('Finish review to edit segments.');
    const idSet = new Set(Array.isArray(clipIds) ? clipIds : (clipIds || []));
    if (!idSet.size) return project;
    const clips = project?.clips || [];
    const proof = isSyncLocked(project) ? checkedGeometry.get(clips) : null;
    let changed = false;
    const changedClips = [];
    const nextClips = clips.map(c => {
      if (!idSet.has(c.id)) return c;
      if (Boolean(c[flag]) === Boolean(on)) return c;
      changed = true;
      const updated = { ...c };
      if (on) updated[flag] = true;
      else delete updated[flag];
      const rec = proof ? immutableClip(updated) : updated;
      changedClips.push(rec);
      return rec;
    });
    if (!changed) return project;
    if (proof) {
      const frozen = Object.freeze(nextClips);
      const next = { ...project, clips: frozen };
      validate({ ...next, clips: changedClips });
      const rules = geometryRules(next);
      if (proof.length !== rules.length || rules.some((v, i) => v !== proof[i])) validate(next);
      checkedGeometry.set(frozen, rules);
      return next;
    }
    return validate({ ...project, clips: nextClips });
  }
  function setClipsMuted(project, clipIds, muted) {
    return setClipsFlag(project, clipIds, 'muted', muted);
  }
  function setClipsStarred(project, clipIds, starred) {
    return setClipsFlag(project, clipIds, 'starred', starred);
  }
  function pruneSingletonGroups(clips, freezeRecords = false) {
    if (!Array.isArray(clips) || !clips.length) return clips;
    const counts = new Map();
    for (const c of clips) {
      if (typeof c?.groupId === 'string' && c.groupId) {
        counts.set(c.groupId, (counts.get(c.groupId) || 0) + 1);
      }
    }
    let hasSingleton = false;
    for (const n of counts.values()) {
      if (n < 2) { hasSingleton = true; break; }
    }
    if (!hasSingleton) return clips;
    return clips.map(c => {
      if (typeof c?.groupId === 'string' && c.groupId && (counts.get(c.groupId) || 0) < 2) {
        const updated = { ...c };
        delete updated.groupId;
        return freezeRecords ? immutableClip(updated) : updated;
      }
      return c;
    });
  }
  function groupMembers(project, groupId) {
    if (typeof groupId !== 'string' || !groupId) return [];
    const list = (project?.clips || []).filter(c => c.groupId === groupId);
    return list.length >= 2 ? list : [];
  }
  function inspectGroupSelection(project, clipIds) {
    const clips = project?.clips || [];
    const idSet = new Set(Array.isArray(clipIds) ? clipIds : (clipIds || []));
    const groupCounts = new Map();
    for (const c of clips) {
      if (typeof c?.groupId === 'string' && c.groupId) {
        groupCounts.set(c.groupId, (groupCounts.get(c.groupId) || 0) + 1);
      }
    }
    const sel = [];
    const touchedGroups = [];
    const touchedSet = new Set();
    let ungroupedCount = 0;
    for (const c of clips) {
      if (!idSet.has(c.id)) continue;
      sel.push(c);
      if (typeof c.groupId === 'string' && c.groupId && (groupCounts.get(c.groupId) || 0) >= 2) {
        if (!touchedSet.has(c.groupId)) {
          touchedSet.add(c.groupId);
          touchedGroups.push(c.groupId);
        }
      } else {
        ungroupedCount++;
      }
    }
    const expandedSet = new Set(sel.map(c => c.id));
    if (touchedSet.size) {
      for (const c of clips) {
        if (typeof c.groupId === 'string' && touchedSet.has(c.groupId)) expandedSet.add(c.id);
      }
    }
    const expandedIds = clips.filter(c => expandedSet.has(c.id)).map(c => c.id);
    let action = 'none';
    if (expandedIds.length >= 2) {
      if (touchedGroups.length === 0) action = 'group';
      else if (touchedGroups.length === 1 && ungroupedCount === 0 && sel.length === groupCounts.get(touchedGroups[0])) action = 'ungroup';
      else if (touchedGroups.length === 1) action = 'expand';
      else action = 'merge';
    }
    return {
      action,
      touchedGroups,
      ungroupedCount,
      groupId: touchedGroups[0] || null,
      expandedIds
    };
  }
  function applyGroupUpdate(project, updater) {
    const clips = project?.clips || [];
    const proof = isSyncLocked(project) ? checkedGeometry.get(clips) : null;
    let changed = false;
    const changedClips = [];
    const nextClips = clips.map(c => {
      const nextGroupId = updater(c);
      const curGroupId = typeof c.groupId === 'string' && c.groupId ? c.groupId : null;
      if (curGroupId === nextGroupId) return c;
      changed = true;
      const updated = { ...c };
      if (nextGroupId) updated.groupId = nextGroupId;
      else delete updated.groupId;
      const rec = proof ? immutableClip(updated) : updated;
      changedClips.push(rec);
      return rec;
    });
    if (!changed) return { project, changed: false };
    if (proof) {
      const frozen = Object.freeze(nextClips);
      const next = { ...project, clips: frozen };
      validate({ ...next, clips: changedClips });
      const rules = geometryRules(next);
      if (proof.length !== rules.length || rules.some((v, i) => v !== proof[i])) validate(next);
      checkedGeometry.set(frozen, rules);
      return { project: next, changed: true };
    }
    return { project: validate({ ...project, clips: nextClips }), changed: true };
  }
  function groupClips(project, clipIds) {
    if (project?.review) throw Error('Finish review to edit segments.');
    const info = inspectGroupSelection(project, clipIds);
    if (info.expandedIds.length < 2) {
      return { project, groupId: null, clipIds: [], changed: false };
    }
    const targetGroupId = info.groupId || uid();
    const targetSet = new Set(info.expandedIds);
    const res = applyGroupUpdate(project, c => {
      if (targetSet.has(c.id)) return targetGroupId;
      return typeof c.groupId === 'string' && c.groupId ? c.groupId : null;
    });
    return { project: res.project, groupId: targetGroupId, clipIds: info.expandedIds, changed: res.changed };
  }
  function ungroupClips(project, clipIds) {
    if (project?.review) throw Error('Finish review to edit segments.');
    const clips = project?.clips || [];
    const idSet = new Set(Array.isArray(clipIds) ? clipIds : (clipIds || []));
    if (!idSet.size) return { project, clipIds: [], changed: false };
    const remainingByGroup = new Map();
    const clearedIds = new Set();
    for (const c of clips) {
      if (typeof c.groupId !== 'string' || !c.groupId) continue;
      if (idSet.has(c.id)) clearedIds.add(c.id);
      else remainingByGroup.set(c.groupId, (remainingByGroup.get(c.groupId) || 0) + 1);
    }
    if (!clearedIds.size) return { project, clipIds: [], changed: false };
    for (const c of clips) {
      if (typeof c.groupId === 'string' && c.groupId && !clearedIds.has(c.id) && (remainingByGroup.get(c.groupId) || 0) < 2) {
        clearedIds.add(c.id);
      }
    }
    const res = applyGroupUpdate(project, c => {
      if (clearedIds.has(c.id)) return null;
      return typeof c.groupId === 'string' && c.groupId ? c.groupId : null;
    });
    return { project: res.project, clipIds: clips.filter(c => clearedIds.has(c.id)).map(c => c.id), changed: res.changed };
  }
  function toggleGroupClips(project, clipIds) {
    if (project?.review) throw Error('Finish review to edit segments.');
    const info = inspectGroupSelection(project, clipIds);
    if (info.action === 'none') {
      return { project, action: 'none', groupId: null, clipIds: [], changed: false };
    }
    if (info.action === 'ungroup') {
      const res = ungroupClips(project, info.expandedIds);
      return { ...res, action: 'ungroup', groupId: null };
    }
    const res = groupClips(project, info.expandedIds);
    return { ...res, action: info.action };
  }
  function inspectMergeSelection(project, clipIds) {
    if (project?.review) return { canMerge: false, reason: 'review_active', track: null, timelineContiguous: false, clipIds: [] };
    const idSet = new Set(Array.isArray(clipIds) ? clipIds : (clipIds || []));
    const clips = project?.clips || [];
    const list = clips.filter(c => idSet.has(c.id));
    if (list.length < 2) return { canMerge: false, reason: 'too_few', track: list[0]?.track ?? null, timelineContiguous: false, clipIds: list.map(c => c.id) };
    const trackId = list[0].track;
    if (list.some(c => c.track !== trackId)) {
      return { canMerge: false, reason: 'multiple_tracks', track: null, timelineContiguous: false, clipIds: list.map(c => c.id) };
    }
    const sorted = list.slice().sort((a, b) => a.start - b.start || a.sourceStart - b.sourceStart || String(a.id).localeCompare(String(b.id)));
    const first = sorted[0], last = sorted[sorted.length - 1];
    const lastEnd = last.start + last.duration;
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1], curr = sorted[i];
      if (Math.abs((prev.start + prev.duration) - curr.start) > ADJACENT_EDGE_EPS) {
        return { canMerge: false, reason: 'not_contiguous', track: trackId, timelineContiguous: false, clipIds: sorted.map(c => c.id) };
      }
    }
    // Ensure no unselected clip on the same track sits inside the span
    for (const other of clips) {
      if (other.track !== trackId || idSet.has(other.id)) continue;
      if (other.start + other.duration > first.start + ADJACENT_EDGE_EPS && other.start < lastEnd - ADJACENT_EDGE_EPS) {
        return { canMerge: false, reason: 'not_contiguous', track: trackId, timelineContiguous: false, clipIds: sorted.map(c => c.id) };
      }
    }
    const allSilence = sorted.every(c => c.kind === 'silence');
    if (!allSilence) {
      if (sorted.some(c => c.kind === 'silence') || sorted.some(c => c.sourceId !== first.sourceId)) {
        return { canMerge: false, reason: 'different_sources', track: trackId, timelineContiguous: true, clipIds: sorted.map(c => c.id) };
      }
      for (let i = 1; i < sorted.length; i++) {
        const prev = sorted[i - 1], curr = sorted[i];
        if (Math.abs((prev.sourceStart + prev.duration) - curr.sourceStart) > ADJACENT_EDGE_EPS) {
          return { canMerge: false, reason: 'source_discontinuity', track: trackId, timelineContiguous: true, clipIds: sorted.map(c => c.id) };
        }
      }
      const totalTl = lastEnd - first.start;
      const totalSrc = (last.sourceStart + last.duration) - first.sourceStart;
      if (Math.abs(totalTl - totalSrc) > Math.max(ADJACENT_EDGE_EPS, 0.002)) {
        return { canMerge: false, reason: 'source_discontinuity', track: trackId, timelineContiguous: true, clipIds: sorted.map(c => c.id) };
      }
      const src = (project.sources || []).find(s => s.id === first.sourceId);
      if (!src || first.sourceStart + totalTl > src.duration + 0.05) {
        return { canMerge: false, reason: 'source_discontinuity', track: trackId, timelineContiguous: true, clipIds: sorted.map(c => c.id) };
      }
    }
    return {
      canMerge: true,
      reason: 'ok',
      track: trackId,
      timelineContiguous: true,
      clipIds: sorted.map(c => c.id),
      mergedStart: first.start,
      mergedEnd: lastEnd
    };
  }
  function mergeClips(project, clipIds) {
    const info = inspectMergeSelection(project, clipIds);
    if (!info.canMerge) {
      if (info.reason === 'review_active') throw Error('Finish review to edit segments.');
      if (info.reason === 'too_few') throw Error('Select two or more contiguous segments on one track to merge.');
      if (info.reason === 'multiple_tracks') throw Error('Only segments on the same track can be merged.');
      if (info.reason === 'not_contiguous') throw Error('Selected segments must be contiguous on the timeline to merge.');
      if (info.reason === 'different_sources') throw Error('Only segments from the same recording can be merged.');
      throw Error('Cannot merge segments with cut or reordered audio between them.');
    }
    const idSet = new Set(info.clipIds);
    const byId = new Map((project.clips || []).map(c => [c.id, c]));
    const sorted = info.clipIds.map(id => byId.get(id));
    const first = sorted[0], last = sorted[sorted.length - 1];
    const isSilence = first.kind === 'silence';
    const start = first.start;
    const end = last.start + last.duration;
    const duration = Math.max(MIN_CLIP_DURATION, end - start);
    const sourceStart = isSilence ? 0 : first.sourceStart;
    const merged = {
      id: first.id,
      ...(isSilence ? { kind: 'silence' } : { sourceId: first.sourceId }),
      sourceStart,
      duration,
      start,
      track: first.track
    };
    if (first.gain !== undefined) merged.gain = first.gain;
    if (first.fadeIn !== undefined) merged.fadeIn = first.fadeIn;
    if (last.fadeOut !== undefined) merged.fadeOut = last.fadeOut;
    const norm = normalizeClip(merged);
    for (const key of ['fadeIn', 'fadeOut', 'gain']) if (key in merged) merged[key] = norm[key];
    if (sorted.every(c => Boolean(c.muted))) merged.muted = true;
    if (sorted.some(c => Boolean(c.starred))) merged.starred = true;
    if (typeof first.groupId === 'string' && first.groupId && sorted.every(c => c.groupId === first.groupId)) {
      merged.groupId = first.groupId;
    }
    if (isSyncedTrack(project, first.track)) {
      const trackMeta = projectTracks(project).find(t => t.id === first.track);
      const collapsed = Array.isArray(project.sync?.collapsedRanges) ? project.sync.collapsedRanges : [];
      const inserted = Array.isArray(project.sync?.insertedGaps) ? project.sync.insertedGaps : [];
      const masterStart = sourceStart + (trackMeta?.syncOffset ?? 0);
      const masterEnd = masterStart + duration;
      const expectedStart = masterToTimeline(project.sync, masterStart);
      const overlapsCollapsed = collapsed.some(r => r.start < masterEnd - 0.001 && r.end > masterStart + 0.001);
      const straddlesInserted = inserted.some(g => g.at > masterStart + 0.001 && g.at < masterEnd - 0.001);
      if (overlapsCollapsed || straddlesInserted || Math.abs(start - expectedStart) > 0.001) {
        merged.manualPosition = true;
      }
    }
    const nextClips = [];
    let insertedMerged = false;
    for (const c of project.clips) {
      if (!idSet.has(c.id)) {
        nextClips.push(c);
      } else if (!insertedMerged) {
        nextClips.push(merged);
        insertedMerged = true;
      }
    }
    const pruned = pruneSingletonGroups(nextClips);
    return {
      project: validate({ ...project, clips: pruned }),
      mergedClipId: merged.id,
      removedIds: sorted.slice(1).map(c => c.id),
      count: sorted.length
    };
  }
  function deleteClips(project, clipIds, options = {}) {
    if (project?.review) throw Error('Finish review to edit segments.');
    const idSet = new Set(Array.isArray(clipIds) ? clipIds : (clipIds || []));
    if (!idSet.size) return project;
    const clips = project?.clips || [];
    const targets = clips.filter(c => idSet.has(c.id));
    if (!targets.length) return project;
    const ripple = options?.ripple !== false;
    const inPlaceIds = new Set();
    const rippleRanges = [];
    for (const c of targets) {
      if (!ripple || isSyncedTrack(project, c.track) || isFreeTrack(project, c.track)) inPlaceIds.add(c.id);
      else rippleRanges.push({ start: c.start, end: c.start + c.duration, track: c.track, clipId: c.id });
    }
    if (!rippleRanges.length && isSyncLocked(project)) {
      const proof = checkedGeometry.get(clips);
      let nextClips = clips.filter(c => !inPlaceIds.has(c.id) && c.duration >= MIN_CLIP_DURATION);
      const beforePrune = nextClips;
      nextClips = pruneSingletonGroups(nextClips, Boolean(proof));
      const changedClips = beforePrune === nextClips ? [] : nextClips.filter((c, i) => c !== beforePrune[i]);
      if (!proof) nextClips = nextClips.map(immutableClip);
      const frozen = Object.freeze(nextClips);
      const next = { ...project, clips: frozen };
      if (proof) {
        validate({ ...next, clips: changedClips });
        const rules = geometryRules(next);
        if (proof.length !== rules.length || rules.some((v, i) => v !== proof[i])) validate(next);
        checkedGeometry.set(frozen, rules);
      } else {
        validate(next);
        checkedGeometry.set(frozen, geometryRules(next));
      }
      return next;
    }
    let nextClips = inPlaceIds.size ? clips.filter(c => !inPlaceIds.has(c.id)) : clips.slice();
    let nextTracks = project.tracks;
    if (rippleRanges.length) {
      nextClips = deleteRanges(nextClips, rippleRanges, true);
      if (!isSyncLocked(project) && Array.isArray(project.tracks)) {
        const byTrack = new Map();
        for (const r of rippleRanges) {
          if (!byTrack.has(r.track)) byTrack.set(r.track, []);
          byTrack.get(r.track).push(r);
        }
        nextTracks = project.tracks.map(t =>
          byTrack.has(t.id) && Array.isArray(t.volumeRegions)
            ? { ...t, volumeRegions: remapVolumeRegionsForRemovals(t.volumeRegions, byTrack.get(t.id)) }
            : t
        );
      }
    }
    nextClips = pruneSingletonGroups(nextClips);
    return validate({ ...project, clips: nextClips, ...(nextTracks ? { tracks: nextTracks } : {}) });
  }

  // Private, immutable editor snapshots. A flag change leaves every interval
  // and ID intact, and removing an entire locked occurrence cannot create an
  // overlap. No other operation can inherit this proof. Public validate()
  // always checks the entire input, including mutable projects.
  const checkedGeometry=new WeakMap();
  function geometryRules(p){
    // Metadata is inexpensive relative to the timeline and may be mutable.
    // Compare all dependencies by value, even when their identity is stable.
    const rules=[isSyncLocked(p)];
    for(const s of p.sources)rules.push(s.id,s.duration);
    rules.push(null);
    for(const t of projectTracks(p))rules.push(t.id,t.sourceId,t.role,t.syncOffset);
    rules.push(null);
    for(const r of p.sync?.collapsedRanges||[])rules.push(r.start,r.end);
    rules.push(null);
    for(const g of p.sync?.insertedGaps||[])rules.push(g.at,g.duration);
    return rules;
  }
  const immutableRecords=new WeakSet();
  function immutableClip(c){
    if(immutableRecords.has(c))return c;
    const record=Object.freeze({...c});
    immutableRecords.add(record);
    return record;
  }
  function prepareEditorProject(raw){
    const p=validate(raw);
    if(!isSyncLocked(p)||p.review)return p;
    const clips=Object.freeze(p.clips.map(immutableClip));
    checkedGeometry.set(clips,geometryRules(p));
    return {...p,clips};
  }
  function editLockedSegment(project,id,action){
    if(project.review!==undefined)throw Error('Finish review to edit segments.');
    const at=project.clips.findIndex(c=>c.id===id);
    const original=project.clips[at];
    if(!original||!isSyncedTrack(project,original.track))throw Error('Timeline segment not found.');
    const deleting=action==='delete';
    const flag=action==='mute'||action==='unmute'?'muted':action==='star'||action==='unstar'?'starred':null;
    if(!flag&&!deleting)throw Error('Invalid timeline segment.');
    const proof=checkedGeometry.get(project.clips);
    let clips, changedClips = [];
    if(deleting){
      clips=project.clips.filter(c=>c!==original&&c.duration>=MIN_CLIP_DURATION);
      if(typeof original.groupId==='string'&&original.groupId){
        const beforePrune=clips;
        clips=pruneSingletonGroups(clips,Boolean(proof));
        if(clips!==beforePrune)changedClips=clips.filter((c,i)=>c!==beforePrune[i]);
      }
    }else{
      clips=project.clips.slice();
      const updated={...original};
      if(action==='mute'||action==='star')updated[flag]=true;
      else delete updated[flag];
      clips[at]=immutableClip(updated);
      changedClips=[clips[at]];
    }
    if(!proof)clips=clips.map(immutableClip);
    const next={...project,clips:Object.freeze(clips)};
    // Revalidate metadata and the new record, even on a cache hit. Fail
    // closed on changed sources, sync mapping, track roles or offsets.
    if(proof)validate({...next,clips:changedClips});
    else validate(next);
    const rules=geometryRules(next);
    if(proof&&(proof.length!==rules.length||rules.some((v,i)=>v!==proof[i])))validate(next);
    checkedGeometry.set(clips,rules);
    return next;
  }
  function lockedSlide(project,clip,desired,intervals){
    if(Math.abs(desired-clip.start)<EPS)return clip;
    let best = clip.start, bestDist = Infinity;
    for (const [lo, hi] of intervals) {
      const cand = Math.max(lo, Math.min(hi, desired));
      const dist = Math.abs(cand - desired);
      if (dist < bestDist - EPS) { best = cand; bestDist = dist; }
    }
    if (Math.abs(best - clip.start) < EPS) return clip;
    const updated = { ...clip, start: best };
    const trackMeta = projectTracks(project).find(t => t.id === clip.track);
    const collapsed = Array.isArray(project.sync?.collapsedRanges) ? project.sync.collapsedRanges : [];
    const inserted = Array.isArray(project.sync?.insertedGaps) ? project.sync.insertedGaps : [];
    const masterStart = clip.sourceStart + (trackMeta?.syncOffset ?? 0);
    const masterEnd = masterStart + clip.duration;
    const expectedStart = masterToTimeline(project.sync, masterStart);
    const overlapsCollapsed = collapsed.some(r => r.start < masterEnd - 0.001 && r.end > masterStart + 0.001);
    const straddlesInserted = inserted.some(g => g.at > masterStart + 0.001 && g.at < masterEnd - 0.001);
    if (!overlapsCollapsed && !straddlesInserted && Math.abs(best - expectedStart) <= 0.001) {
      delete updated.manualPosition;
    } else {
      updated.manualPosition = true;
    }
    return updated;
  }
  function prepareSlideDrag(project,clipId){
    const clip=project.clips.find(c=>c.id===clipId);
    if(!clip||project.review||!isSyncedTrack(project,clip.track))return null;
    const intervals=legalSlideIntervals(project,clip);
    let boundaries;
    return {
      snap(desired,threshold){
        boundaries??=collectSegmentBoundaries(project,{excludeClipId:clipId});
        return snapStart(clip.duration,desired,threshold,boundaries,intervals);
      },
      preview(desired){
        const updated=lockedSlide(project,clip,desired,intervals);
        return updated===clip?new Map():new Map([[clipId,updated]]);
      }
    };
  }
  function slideClip(project, clipId, targetStart) {
    if (project?.review) throw Error('Finish review to rearrange clips.');
    const clips = project?.clips || [];
    const clip = clips.find(c => c.id === clipId);
    if (!clip) return clips.map(c => ({ ...c }));
    const desired = Math.max(0, Number.isFinite(targetStart) ? targetStart : clip.start);
    if (Math.abs(desired - clip.start) < EPS) return clips.map(c => ({ ...c }));
    if (isSyncedTrack(project, clip.track)) {
      const intervals = legalSlideIntervals(project, clip);
      const updated=lockedSlide(project,clip,desired,intervals);
      if(updated===clip)return clips.slice();
      const result=clips.map(c=>c===clip?updated:c);
      validate({ ...project, clips: result });
      return result;
    }
    const placed = placeOnFreeTrack(clips, clip, desired, clip.track);
    const byId = new Map(placed.map(c => [c.id, c]));
    const result = clips.map(c => byId.get(c.id));
    validate({ ...project, clips: result });
    return result;
  }
  function intersectIntervals(a, b) {
    const out = [];
    let i = 0, j = 0;
    while (i < a.length && j < b.length) {
      const lo = Math.max(a[i][0], b[j][0]);
      const hi = Math.min(a[i][1], b[j][1]);
      if (lo <= hi + EPS) out.push([lo, Math.max(lo, hi)]);
      if (a[i][1] < b[j][1]) i++;
      else j++;
    }
    return out;
  }
  function subtractForbiddenIntervals(minDelta, forbidden) {
    if (!forbidden.length) return [[minDelta, Infinity]];
    const sorted = forbidden
      .filter(([lo, hi]) => hi > lo + EPS && hi > minDelta + EPS)
      .sort((a, b) => a[0] - b[0]);
    if (!sorted.length) return [[minDelta, Infinity]];
    const merged = [];
    for (const [lo, hi] of sorted) {
      const last = merged.at(-1);
      if (last && lo <= last[1] + EPS) last[1] = Math.max(last[1], hi);
      else merged.push([lo, hi]);
    }
    const out = [];
    let cur = minDelta;
    for (const [fLo, fHi] of merged) {
      if (fLo >= cur - EPS) out.push([cur, Math.max(cur, fLo)]);
      cur = Math.max(cur, fHi);
    }
    out.push([cur, Infinity]);
    return out;
  }
  function legalGroupSlideDeltas(project, selectedList) {
    const idSet = new Set(selectedList.map(c => c.id));
    const minDelta = -Math.min(...selectedList.map(c => c.start));
    const byTrack = new Map();
    for (const c of selectedList) {
      if (!byTrack.has(c.track)) byTrack.set(c.track, []);
      byTrack.get(c.track).push(c);
    }
    let legal = [[minDelta, Infinity]];
    for (const [trackId, sel] of byTrack) {
      sel.sort((a, b) => a.start - b.start);
      const gStart = sel[0].start;
      const gEnd = Math.max(...sel.map(c => c.start + c.duration));
      const span = gEnd - gStart;
      const unsel = (project?.clips || [])
        .filter(c => c.track === trackId && !idSet.has(c.id))
        .sort((a, b) => a.start - b.start);
      const hasInterleaved = unsel.some(u => u.start + u.duration > gStart + EPS && u.start < gEnd - EPS);
      let trackLegal;
      if (!hasInterleaved) {
        trackLegal = [];
        let prevEnd = 0;
        for (const u of unsel) {
          if (u.start - prevEnd >= span - EPS) {
            trackLegal.push([prevEnd - gStart, Math.max(prevEnd, u.start - span) - gStart]);
          }
          prevEnd = Math.max(prevEnd, u.start + u.duration);
        }
        trackLegal.push([prevEnd - gStart, Infinity]);
      } else {
        const forbidden = [];
        for (const s of sel) {
          const sEnd = s.start + s.duration;
          for (const u of unsel) {
            const uEnd = u.start + u.duration;
            if (uEnd - s.start <= minDelta - EPS) continue;
            forbidden.push([u.start - sEnd, uEnd - s.start]);
          }
        }
        trackLegal = subtractForbiddenIntervals(minDelta, forbidden);
      }
      legal = intersectIntervals(legal, trackLegal);
      if (!legal.length) break;
    }
    return legal.length ? legal : [[0, 0]];
  }
  function clampDeltaToIntervals(desired, intervals) {
    let best = 0, bestDist = Infinity;
    for (const [lo, hi] of intervals) {
      const cand = Math.max(lo, Math.min(hi, desired));
      const dist = Math.abs(cand - desired);
      if (dist < bestDist - EPS) {
        best = cand;
        bestDist = dist;
      }
    }
    return Math.abs(best) < EPS ? 0 : best;
  }
  function snapGroupDelta(edges, desiredDelta, thresholdSec, boundaries, intervals) {
    if (!Number.isFinite(desiredDelta) || !(thresholdSec > 0) || !boundaries.length) {
      return { delta: desiredDelta, snapped: false, boundary: null, edge: null };
    }
    const isLegal = cand => intervals.some(([lo, hi]) => cand >= lo - EPS && cand <= hi + EPS);
    let bestDelta = desiredDelta, bestBoundary = null, bestEdge = null, bestDist = Infinity;
    for (const item of edges) {
      const target = item.time + desiredDelta;
      const first = lowerBound(boundaries, target - thresholdSec - EPS);
      for (let i = first; i < boundaries.length; i++) {
        const b = boundaries[i];
        if (b > target + thresholdSec + EPS) break;
        const cand = b - item.time;
        const dist = Math.abs(target - b);
        if (dist > thresholdSec + EPS || !isLegal(cand)) continue;
        if (dist < bestDist - EPS || (Math.abs(dist - bestDist) <= EPS && item.edge === 'start' && bestEdge === 'end')) {
          bestDist = dist;
          bestDelta = cand;
          bestBoundary = b;
          bestEdge = item.edge;
        }
      }
    }
    return bestBoundary !== null
      ? { delta: bestDelta, snapped: true, boundary: bestBoundary, edge: bestEdge }
      : { delta: desiredDelta, snapped: false, boundary: null, edge: null };
  }
  function prepareGroupSlideDrag(project, clipIds) {
    if (project?.review) return null;
    const idSet = new Set(Array.isArray(clipIds) ? clipIds : (clipIds || []));
    if (!idSet.size) return null;
    const sel = (project?.clips || []).filter(c => idSet.has(c.id));
    if (!sel.length) return null;
    const intervals = legalGroupSlideDeltas(project, sel);
    const tracks = new Set(sel.map(c => c.track));
    const trackBounds = new Map();
    for (const c of sel) {
      const cur = trackBounds.get(c.track);
      const end = c.start + c.duration;
      if (!cur) trackBounds.set(c.track, { start: c.start, end });
      else { cur.start = Math.min(cur.start, c.start); cur.end = Math.max(cur.end, end); }
    }
    const edges = [];
    for (const b of trackBounds.values()) {
      if (!edges.some(e => e.edge === 'start' && Math.abs(e.time - b.start) <= EPS)) edges.push({ time: b.start, edge: 'start' });
      if (!edges.some(e => e.edge === 'end' && Math.abs(e.time - b.end) <= EPS)) edges.push({ time: b.end, edge: 'end' });
    }
    const tracksById = new Map(projectTracks(project).map(t => [t.id, t]));
    const collapsed = Array.isArray(project.sync?.collapsedRanges) ? project.sync.collapsedRanges : [];
    const inserted = Array.isArray(project.sync?.insertedGaps) ? project.sync.insertedGaps : [];
    const syncedTracks = new Set([...tracks].filter(tid => isSyncedTrack(project, tid)));
    let boundaries;
    return {
      ids: sel.map(c => c.id),
      tracks,
      intervals,
      snap(desiredDelta, threshold) {
        boundaries ??= collectSegmentBoundaries(project, { excludeClipIds: idSet });
        return snapGroupDelta(edges, desiredDelta, threshold, boundaries, intervals);
      },
      preview(desiredDelta) {
        const delta = clampDeltaToIntervals(Number.isFinite(desiredDelta) ? desiredDelta : 0, intervals);
        if (Math.abs(delta) < EPS) return new Map();
        const changes = new Map();
        for (const clip of sel) {
          const nextStart = Math.max(0, clip.start + delta);
          const updated = { ...clip, start: nextStart };
          if (syncedTracks.has(clip.track)) {
            const trackMeta = tracksById.get(clip.track);
            const masterStart = clip.sourceStart + (trackMeta?.syncOffset ?? 0);
            const masterEnd = masterStart + clip.duration;
            const expectedStart = masterToTimeline(project.sync, masterStart);
            const overlapsCollapsed = collapsed.some(r => r.start < masterEnd - 0.001 && r.end > masterStart + 0.001);
            const straddlesInserted = inserted.some(g => g.at > masterStart + 0.001 && g.at < masterEnd - 0.001);
            if (!overlapsCollapsed && !straddlesInserted && Math.abs(nextStart - expectedStart) <= 0.001) {
              delete updated.manualPosition;
            } else {
              updated.manualPosition = true;
            }
          }
          changes.set(clip.id, updated);
        }
        return changes;
      }
    };
  }
  function slideClips(project, clipIds, delta) {
    if (project?.review) throw Error('Finish review to rearrange clips.');
    const clips = project?.clips || [];
    const plan = prepareGroupSlideDrag(project, clipIds);
    if (!plan) return clips.map(c => ({ ...c }));
    const changes = plan.preview(delta);
    if (!changes.size) return clips.slice();
    const result = clips.map(c => changes.get(c.id) || c);
    validate({ ...project, clips: result });
    return result;
  }
  const ADJACENT_EDGE_EPS = 0.001;
  const MIN_RESIZE_DURATION = 0.01;
  function minEdgeDuration(clip) {
    return Math.max(MIN_CLIP_DURATION, Math.min(clip.duration, MIN_RESIZE_DURATION));
  }
  function clampClipEnvelope(clip) {
    const out = { ...clip };
    const norm = normalizeClip(out);
    for (const key of ['fadeIn', 'fadeOut', 'gain']) {
      if (key in out) out[key] = norm[key];
    }
    return out;
  }
  function clipLeftExtendLimit(project, clip) {
    let minT = 0;
    if (clip.kind !== 'silence') {
      minT = Math.max(minT, clip.start - clip.sourceStart);
    }
    if (isSyncedTrack(project, clip.track) && clip.manualPosition !== true) {
      const trackMeta = projectTracks(project).find(t => t.id === clip.track);
      const syncOffset = trackMeta?.syncOffset ?? 0;
      const masterStart = clip.sourceStart + syncOffset;
      const collapsed = Array.isArray(project.sync?.collapsedRanges) ? project.sync.collapsedRanges : [];
      const inserted = Array.isArray(project.sync?.insertedGaps) ? project.sync.insertedGaps : [];
      for (const r of collapsed) {
        if (r.end <= masterStart + 0.001) {
          minT = Math.max(minT, clip.start - (masterStart - r.end));
        }
      }
      for (const g of inserted) {
        if (g.at <= masterStart + 0.001) {
          minT = Math.max(minT, clip.start - (masterStart - g.at));
        }
      }
    }
    return Math.min(minT, clip.start);
  }
  function clipRightExtendLimit(project, clip) {
    let maxT = Infinity;
    if (clip.kind !== 'silence') {
      const src = (project?.sources || []).find(s => s.id === clip.sourceId);
      const srcDur = Number.isFinite(src?.duration) ? src.duration : (clip.sourceStart + clip.duration);
      maxT = Math.min(maxT, clip.start + Math.max(0, srcDur - clip.sourceStart));
    }
    if (isSyncedTrack(project, clip.track) && clip.manualPosition !== true) {
      const trackMeta = projectTracks(project).find(t => t.id === clip.track);
      const syncOffset = trackMeta?.syncOffset ?? 0;
      const masterEnd = clip.sourceStart + syncOffset + clip.duration;
      const collapsed = Array.isArray(project.sync?.collapsedRanges) ? project.sync.collapsedRanges : [];
      const inserted = Array.isArray(project.sync?.insertedGaps) ? project.sync.insertedGaps : [];
      for (const r of collapsed) {
        if (r.start >= masterEnd - 0.001) {
          maxT = Math.min(maxT, clip.start + clip.duration + (r.start - masterEnd));
        }
      }
      for (const g of inserted) {
        if (g.at >= masterEnd - 0.001) {
          maxT = Math.min(maxT, clip.start + clip.duration + (g.at - masterEnd));
        }
      }
    }
    return Math.max(maxT, clip.start + clip.duration);
  }
  function clipEdgeContext(project, clipId, edge) {
    const side = edge === 'left' || edge === 'start' ? 'left' : (edge === 'right' || edge === 'end' ? 'right' : null);
    if (!side) return null;
    const clips = project?.clips || [];
    const clip = clips.find(c => c.id === clipId);
    if (!clip) return null;
    const clipEnd = clip.start + clip.duration;
    const sameTrack = clips.filter(c => c.track === clip.track && c.id !== clip.id);
    if (side === 'right') {
      let next = null;
      for (const other of sameTrack) {
        if (other.start >= clipEnd - ADJACENT_EDGE_EPS) {
          if (!next || other.start < next.start) next = other;
        }
      }
      const adjacent = Boolean(next && Math.abs(next.start - clipEnd) <= ADJACENT_EDGE_EPS);
      const minByClip = clip.start + minEdgeDuration(clip);
      const maxByClip = clipRightExtendLimit(project, clip);
      if (adjacent) {
        const nextEnd = next.start + next.duration;
        const maxByNext = nextEnd - minEdgeDuration(next);
        const minByNext = clipLeftExtendLimit(project, next);
        const nextCanExtendLeft = (clipEnd - minByNext) > EPS;
        const rollMax = Math.max(clipEnd, Math.min(maxByClip, maxByNext));
        const rollMin = nextCanExtendLeft ? Math.min(clipEnd, Math.max(minByClip, minByNext)) : minByClip;
        return {
          side, clip, neighbor: next, adjacent: true, boundary: clipEnd,
          minT: rollMin, maxT: rollMax, neighborCanRollOnInward: nextCanExtendLeft
        };
      }
      const maxT = Math.max(clipEnd, Math.min(maxByClip, next ? next.start : Infinity));
      return {
        side, clip, neighbor: next, adjacent: false, boundary: clipEnd,
        minT: minByClip, maxT, neighborCanRollOnInward: false
      };
    }
    let prev = null;
    for (const other of sameTrack) {
      const otherEnd = other.start + other.duration;
      if (otherEnd <= clip.start + ADJACENT_EDGE_EPS) {
        if (!prev || otherEnd > prev.start + prev.duration) prev = other;
      }
    }
    const adjacent = Boolean(prev && Math.abs((prev.start + prev.duration) - clip.start) <= ADJACENT_EDGE_EPS);
    const maxByClip = clipEnd - minEdgeDuration(clip);
    const minByClip = clipLeftExtendLimit(project, clip);
    if (adjacent) {
      const minByPrev = prev.start + minEdgeDuration(prev);
      const maxByPrev = clipRightExtendLimit(project, prev);
      const prevCanExtendRight = (maxByPrev - clip.start) > EPS;
      const rollMin = Math.min(clip.start, Math.max(minByPrev, minByClip));
      const rollMax = prevCanExtendRight ? Math.max(clip.start, Math.min(maxByPrev, maxByClip)) : maxByClip;
      return {
        side, clip, neighbor: prev, adjacent: true, boundary: clip.start,
        minT: rollMin, maxT: rollMax, neighborCanRollOnInward: prevCanExtendRight
      };
    }
    const minT = Math.min(clip.start, Math.max(minByClip, prev ? prev.start + prev.duration : 0));
    return {
      side, clip, neighbor: prev, adjacent: false, boundary: clip.start,
      minT, maxT: maxByClip, neighborCanRollOnInward: false
    };
  }
  function prepareEdgeDrag(project, clipId, edge) {
    const ctx = clipEdgeContext(project, clipId, edge);
    if (!ctx) return null;
    let boundaries;
    return {
      snap(time, threshold) {
        boundaries ??= edgeBoundaries(project, ctx);
        return snapTimeToBoundaries(time, boundaries, threshold);
      },
      preview(time) { return edgeChanges(ctx, time); }
    };
  }
  function snapSegmentEdge(project, clipId, edge, desiredTime, thresholdSec) {
    const desired = Math.max(0, Number.isFinite(desiredTime) ? desiredTime : 0);
    const ctx = clipEdgeContext(project, clipId, edge);
    if (!ctx || !Number.isFinite(desiredTime) || !(thresholdSec > 0)) {
      return { time: desired, snapped: false, boundary: null };
    }
    return snapTimeToBoundaries(desired, edgeBoundaries(project, ctx), thresholdSec);
  }
  function edgeBoundaries(project, ctx) {
    const excludeIds = new Set([ctx.clip.id]);
    if (ctx.adjacent && ctx.neighbor) excludeIds.add(ctx.neighbor.id);
    const hiddenTracks = new Set(projectTracks(project).filter(t => t.role === 'reference').map(t => t.id));
    const raw = [];
    for (const c of project?.clips || []) {
      if (!c || excludeIds.has(c.id) || hiddenTracks.has(c.track)) continue;
      if (Number.isFinite(c.start)) raw.push(c.start);
      if (Number.isFinite(c.start) && Number.isFinite(c.duration)) raw.push(c.start + c.duration);
    }
    raw.sort((a, b) => a - b);
    const boundaries = [];
    for (const t of raw) {
      if (t < ctx.minT - EPS || t > ctx.maxT + EPS) continue;
      if (!boundaries.length || Math.abs(t - boundaries[boundaries.length - 1]) > EPS) {
        boundaries.push(Math.max(ctx.minT, Math.min(ctx.maxT, t)));
      }
    }
    return boundaries;
  }
  function resizeClipEdge(project, clipId, edge, targetTime) {
    if (project?.review) throw Error('Finish review to edit segments.');
    const clips = project?.clips || [];
    const ctx = clipEdgeContext(project, clipId, edge);
    const updates = edgeChanges(ctx, targetTime);
    if (!updates.size) return clips.slice();
    const result = clips.map(c => updates.get(c.id) || c);
    validate({ ...project, clips: result });
    return result;
  }
  function edgeChanges(ctx, targetTime) {
    const updates = new Map();
    if (!ctx || !Number.isFinite(targetTime)) return updates;
    const T = Math.max(ctx.minT, Math.min(ctx.maxT, targetTime));
    if (Math.abs(T - ctx.boundary) < EPS) return updates;
    const { clip, neighbor, side, adjacent, boundary, neighborCanRollOnInward } = ctx;
    if (side === 'right') {
      const roll = adjacent && (T > boundary || neighborCanRollOnInward);
      updates.set(clip.id, clampClipEnvelope({
        ...clip,
        duration: Math.max(MIN_CLIP_DURATION, T - clip.start)
      }));
      if (roll && neighbor) {
        const nextEnd = neighbor.start + neighbor.duration;
        const nextSourceStart = neighbor.kind === 'silence'
          ? 0
          : Math.max(0, neighbor.sourceStart + (T - neighbor.start));
        updates.set(neighbor.id, clampClipEnvelope({
          ...neighbor,
          start: T,
          sourceStart: nextSourceStart,
          duration: Math.max(MIN_CLIP_DURATION, nextEnd - T)
        }));
      }
    } else {
      const roll = adjacent && (T < boundary || neighborCanRollOnInward);
      const clipEnd = clip.start + clip.duration;
      const clipSourceStart = clip.kind === 'silence'
        ? 0
        : Math.max(0, clip.sourceStart + (T - clip.start));
      updates.set(clip.id, clampClipEnvelope({
        ...clip,
        start: T,
        sourceStart: clipSourceStart,
        duration: Math.max(MIN_CLIP_DURATION, clipEnd - T)
      }));
      if (roll && neighbor) {
        updates.set(neighbor.id, clampClipEnvelope({
          ...neighbor,
          duration: Math.max(MIN_CLIP_DURATION, T - neighbor.start)
        }));
      }
    }
    return updates;
  }
  function isSingleTrackProject(project) {
    if (!project || !Array.isArray(project.clips) || !project.clips.length) return false;
    if (isSyncLocked(project)) return false;
    return new Set(project.clips.map(c => c.track)).size === 1;
  }
  function inPlaceSilenceTrackIds(project) {
    if (!project || !Array.isArray(project.clips) || !project.clips.length) return [];
    const clipTrackSet = new Set(project.clips.map(c => c.track));
    return projectTracks(project)
      .filter(t => t.role === 'speaker' && clipTrackSet.has(t.id))
      .map(t => t.id);
  }
  function canRemoveSilenceInPlace(project) {
    if (!project || !Array.isArray(project.clips) || !project.clips.length) return false;
    if (isSingleTrackProject(project)) return false;
    return inPlaceSilenceTrackIds(project).length > 0;
  }
  function isDraftTranscript(source) {
    if (!source || !Array.isArray(source.words) || !source.words.length) return false;
    if (source.transcriptionQuality === 'draft') return true;
    if (source.transcriptionEngine === 'tinyasr') return true;
    return typeof source.transcriptionModel === 'string' && source.transcriptionModel.startsWith('tinyasr-');
  }
  function draftTranscriptSources(project) {
    if (!project || !Array.isArray(project.sources)) return [];
    const seen = new Set();
    const candidates = isMultiSpeaker(project)
      ? projectTracks(project)
          .filter(t => t.role === 'speaker' && t.sourceId)
          .map(t => project.sources.find(s => s.id === t.sourceId))
          .filter(Boolean)
      : project.sources;
    return candidates.filter(s => {
      if (!s || seen.has(s.id) || !isDraftTranscript(s)) return false;
      seen.add(s.id);
      return true;
    });
  }
  function hasDraftTranscripts(project) {
    return draftTranscriptSources(project).length > 0;
  }
  function transferWordLocks(oldWords, newWords) {
    if (!Array.isArray(newWords) || !newWords.length) return Array.isArray(newWords) ? newWords : [];
    if (!Array.isArray(oldWords) || !oldWords.length) return newWords;
    const lockedIntervals = mergeRanges(
      oldWords
        .filter(w => w && w.locked && Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start + EPS)
        .map(w => ({ start: w.start, end: w.end }))
    );
    if (!lockedIntervals.length) return newWords;
    let j = 0;
    return newWords.map(w => {
      if (!w || !Number.isFinite(w.start) || !Number.isFinite(w.end) || w.end <= w.start + EPS) return w;
      while (j < lockedIntervals.length && lockedIntervals[j].end <= w.start + EPS) j++;
      let matched = false;
      const wDur = w.end - w.start;
      for (let k = j; k < lockedIntervals.length; k++) {
        const lock = lockedIntervals[k];
        if (lock.start >= w.end - EPS) break;
        const overlap = Math.min(w.end, lock.end) - Math.max(w.start, lock.start);
        const minDur = Math.min(wDur, lock.end - lock.start);
        if (overlap >= Math.min(0.03, 0.35 * minDur)) {
          matched = true;
          break;
        }
      }
      return matched ? { ...w, locked: true } : w;
    });
  }
  function hasSpeechProbs(source) {
    return isPeakArray(source?.speechProbs) && Number.isFinite(source?.duration) && source.duration > EPS;
  }
  function validateSilenceOptions({ thresholdDb = -40, keepGap = 0.35, mode = 'auto', vadOn = 0.25, vadOff = 0.12, speechPadSec = 0.08 } = {}) {
    if (!Number.isFinite(thresholdDb) || thresholdDb < -80 || thresholdDb > -5) {
      throw Error('Silence threshold must be between -80 dB and -5 dB.');
    }
    if (!Number.isFinite(keepGap) || keepGap < 0 || keepGap > 10) {
      throw Error('Remaining silence gap must be between 0 and 10 seconds.');
    }
    if (!['auto', 'speech', 'amplitude'].includes(mode)) {
      throw Error('Invalid silence detector mode.');
    }
    if (!Number.isFinite(vadOn) || vadOn < 0.01 || vadOn > 0.99 || !Number.isFinite(vadOff) || vadOff < 0 || vadOff > vadOn) {
      throw Error('Invalid speech detection thresholds.');
    }
    if (!Number.isFinite(speechPadSec) || speechPadSec < 0 || speechPadSec > 1) {
      throw Error('Invalid speech padding duration.');
    }
    return { thresholdDb, keepGap, mode, vadOn, vadOff, speechPadSec };
  }
  function findTrackSilences(project, trackId, { thresholdDb = -40, keepGap = 0.35, clipToExisting = false, mode = 'auto', vadOn = 0.25, vadOff = 0.12, speechPadSec = 0.08 } = {}) {
    validateSilenceOptions({ thresholdDb, keepGap, mode, vadOn, vadOff, speechPadSec });
    const trackMeta = projectTracks(project).find(t => t.id === trackId);
    const sources = new Map((project.sources || []).map(s => [s.id, s]));
    const useProcessed = Boolean(project.audioProcessing?.enabled);
    const linearThreshold = Math.pow(10, thresholdDb / 20);
    const trackClips = (project.clips || []).filter(c => c.track === trackId).sort((a, b) => a.start - b.start);
    if (!trackClips.length) return [];
    const totalDuration = trackClips.reduce((m, c) => Math.max(m, c.start + c.duration), 0);
    const active = [];
    for (const c of trackClips) {
      if (c.kind === 'silence') continue;
      const source = sources.get(c.sourceId);
      const effect = normalizeClip(c);
      const constantGain = trackMeta?.volumeRegions?.length ? null : trackGainAt(trackMeta, 0);
      if (mode !== 'amplitude' && hasSpeechProbs(source)) {
        if (effect.gain <= EPS || (constantGain !== null && constantGain <= EPS)) continue;
        const probs = source.speechProbs;
        const hop = Number.isFinite(source.speechProbHop) && source.speechProbHop > EPS ? source.speechProbHop : 0.032;
        const i0 = Math.max(0, Math.floor(c.sourceStart / hop));
        const i1 = Math.min(probs.length, Math.ceil((c.sourceStart + c.duration) / hop));
        // Warm up hysteresis state briefly before clip start so clips split mid-word stay active
        const warmStart = Math.max(0, i0 - Math.ceil(1.0 / hop));
        let inSpeech = false;
        for (let i = warmStart; i < i0; i++) {
          const p = probs[i] || 0;
          if (!inSpeech && p > vadOn) inSpeech = true;
          else if (inSpeech && p <= vadOff) inSpeech = false;
        }
        let runStartSrc = inSpeech ? c.sourceStart : null;
        for (let i = i0; i < i1; i++) {
          const p = probs[i] || 0;
          if (!inSpeech && p > vadOn) {
            inSpeech = true;
            runStartSrc = i * hop;
          } else if (inSpeech && p <= vadOff) {
            const tlStart = Math.max(c.start, c.start + (runStartSrc - speechPadSec - c.sourceStart));
            const tlEnd = Math.min(c.start + c.duration, c.start + (i * hop + speechPadSec - c.sourceStart));
            if (tlEnd > tlStart + EPS) active.push({ start: tlStart, end: tlEnd });
            inSpeech = false;
            runStartSrc = null;
          }
        }
        if (inSpeech && runStartSrc !== null) {
          const tlStart = Math.max(c.start, c.start + (runStartSrc - speechPadSec - c.sourceStart));
          const tlEnd = c.start + c.duration;
          if (tlEnd > tlStart + EPS) active.push({ start: tlStart, end: tlEnd });
        }
        continue;
      }
      const peaks = (useProcessed && isPeakArray(source?.processedPeaks))
        ? source.processedPeaks
        : source?.peaks;
      if (!isPeakArray(peaks)) {
        throw Error('Waveform data is unavailable for silence detection.');
      }
      const pps = peaks.length / source.duration;
      const i0 = Math.max(0, Math.floor(c.sourceStart * pps));
      const i1 = Math.min(peaks.length, Math.ceil((c.sourceStart + c.duration) * pps));
      let runStart = null;
      // Fully covered bins have a constant gain when there is no envelope.
      // Keep precise clipping and midpoint semantics at both ends.
      const flat = constantGain !== null && !effect.fadeIn && !effect.fadeOut && 1 / pps > EPS;
      for (let i = i0; i < i1; i++) {
        if (flat && i > i0 && i < i1 - 1) {
          const audible = (peaks[i] || 0) * effect.gain * constantGain >= linearThreshold;
          if (audible !== (runStart !== null)) {
            const at = c.start + (i / pps - c.sourceStart);
            if (!audible) active.push({ start: runStart, end: at });
            runStart = audible ? at : null;
          }
          continue;
        }
        const binStartSrc = i / pps;
        const binEndSrc = (i + 1) / pps;
        const binStartTl = Math.max(c.start, c.start + (binStartSrc - c.sourceStart));
        const binEndTl = Math.min(c.start + c.duration, c.start + (binEndSrc - c.sourceStart));
        if (binEndTl <= binStartTl + EPS) continue;
        const midTl = (binStartTl + binEndTl) / 2;
        const midRel = midTl - c.start;
        const eff = (peaks[i] || 0) * normalizedClipGain(effect, midRel) * (constantGain ?? trackGainAt(trackMeta, midTl));
        if (eff >= linearThreshold) {
          if (runStart === null) runStart = binStartTl;
        } else if (runStart !== null) {
          active.push({ start: runStart, end: binStartTl });
          runStart = null;
        }
      }
      if (runStart !== null) {
        active.push({ start: runStart, end: c.start + c.duration });
      }
    }
    const mergedActive = mergeRanges(active);
    if (!mergedActive.length) return [];
    const minCutDelta = 0.05;
    const minInteriorSpan = Math.max(0.15, keepGap + minCutDelta);
    const cuts = [];
    if (mergedActive[0].start >= keepGap + minCutDelta) {
      cuts.push({ start: 0, end: mergedActive[0].start - keepGap, track: trackId });
    }
    for (let i = 0; i < mergedActive.length - 1; i++) {
      const prevEnd = mergedActive[i].end;
      const nextStart = mergedActive[i + 1].start;
      const gapLen = nextStart - prevEnd;
      if (gapLen >= minInteriorSpan && gapLen - keepGap >= minCutDelta) {
        const pad = keepGap / 2;
        cuts.push({ start: prevEnd + pad, end: nextStart - pad, track: trackId });
      }
    }
    const lastEnd = mergedActive[mergedActive.length - 1].end;
    if (totalDuration - lastEnd >= keepGap + minCutDelta) {
      cuts.push({ start: lastEnd + keepGap, end: totalDuration, track: trackId });
    }
    if (!clipToExisting) return cuts;
    const clipIntervals = mergeRanges(trackClips.map(c => ({ start: c.start, end: c.start + c.duration })));
    const clippedCuts = [];
    let first = 0;
    for (const cut of cuts) {
      while (first < clipIntervals.length && clipIntervals[first].end <= cut.start + EPS) first++;
      for (let i = first; i < clipIntervals.length; i++) {
        const ci = clipIntervals[i];
        if (ci.start >= cut.end - EPS) break;
        const a = Math.max(cut.start, ci.start);
        const b = Math.min(cut.end, ci.end);
        if (b - a >= minCutDelta) {
          clippedCuts.push({ start: a, end: b, track: trackId });
        }
      }
    }
    return clippedCuts;
  }
  function tracksUseSpeechDetection(project, trackIds, mode) {
    if (mode === 'amplitude') return false;
    const sources = new Map((project.sources || []).map(s => [s.id, s]));
    const trackSet = new Set(trackIds);
    for (const c of (project.clips || [])) {
      if (c.kind === 'silence' || !trackSet.has(c.track)) continue;
      if (hasSpeechProbs(sources.get(c.sourceId))) return true;
    }
    return false;
  }
  function findSingleTrackSilences(project, opts = {}) {
    const validated = validateSilenceOptions(opts);
    if (!isSingleTrackProject(project)) return [];
    const trackId = project.clips[0].track;
    return findTrackSilences(project, trackId, { ...validated, clipToExisting: false });
  }
  function removeSingleTrackSilences(project, opts = {}) {
    if (project?.review) throw Error('Finish review before removing silence.');
    const validated = validateSilenceOptions(opts);
    const trackIds = isSingleTrackProject(project) ? [project.clips[0].track] : [];
    const usedSpeechDetection = tracksUseSpeechDetection(project, trackIds, validated.mode);
    const cuts = findSingleTrackSilences(project, validated);
    if (!cuts.length) {
      return { project: copyArrangement(project), count: 0, removedSeconds: 0, cuts: [], usedSpeechDetection };
    }
    const removedSeconds = cuts.reduce((sum, r) => sum + (r.end - r.start), 0);
    const trackId = cuts[0].track;
    const next = copyArrangement(project);
    next.clips = deleteRanges(next.clips, cuts, true);
    if (Array.isArray(next.tracks)) {
      next.tracks = next.tracks.map(t => t.id === trackId && Array.isArray(t.volumeRegions)
        ? { ...t, volumeRegions: remapVolumeRegionsForRemovals(t.volumeRegions, cuts) }
        : t);
    }
    return { project: validate(next), count: cuts.length, removedSeconds, cuts, usedSpeechDetection };
  }
  function findInPlaceSilences(project, opts = {}) {
    const validated = validateSilenceOptions(opts);
    const trackIds = inPlaceSilenceTrackIds(project);
    if (!trackIds.length) return [];
    const cuts = [];
    for (const trackId of trackIds) {
      cuts.push(...findTrackSilences(project, trackId, { ...validated, clipToExisting: true }));
    }
    return cuts;
  }
  function removeSilencesInPlace(project, opts = {}) {
    if (project?.review) throw Error('Finish review before removing silence.');
    const validated = validateSilenceOptions(opts);
    const trackIds = inPlaceSilenceTrackIds(project);
    const usedSpeechDetection = tracksUseSpeechDetection(project, trackIds, validated.mode);
    const cuts = findInPlaceSilences(project, validated);
    if (!cuts.length) {
      return { project: copyArrangement(project), count: 0, trackCount: 0, removedSeconds: 0, cuts: [], usedSpeechDetection };
    }
    const removedSeconds = cuts.reduce((sum, r) => sum + (r.end - r.start), 0);
    const affectedTracks = new Set(cuts.map(r => r.track));
    const next = copyArrangement(project);
    next.clips = deleteRanges(next.clips, cuts, false);
    return { project: validate(next), count: cuts.length, trackCount: affectedTracks.size, removedSeconds, cuts, usedSpeechDetection };
  }
  function bleedSpeakerTrackIds(project) {
    if (!project || !Array.isArray(project.clips) || !project.clips.length) return [];
    const clipTrackSet = new Set();
    for (const c of project.clips) {
      if (c && c.kind !== 'silence' && !c.muted) clipTrackSet.add(c.track);
    }
    return projectTracks(project)
      .filter(t => t.role === 'speaker' && !t.muted && clipTrackSet.has(t.id))
      .map(t => t.id);
  }
  function canSuppressMicBleed(project) {
    return bleedSpeakerTrackIds(project).length >= 2;
  }
  function validateBleedOptions({ minMarginDb = 12, guardSec = 0.15, minDuration = 0.25 } = {}) {
    if (!Number.isFinite(minMarginDb) || minMarginDb < 6 || minMarginDb > 30) {
      throw Error('Mic bleed separation must be between 6 dB and 30 dB.');
    }
    if (!Number.isFinite(guardSec) || guardSec < 0 || guardSec > 1) {
      throw Error('Speech guard must be between 0 and 1 seconds.');
    }
    if (!Number.isFinite(minDuration) || minDuration < 0.05 || minDuration > 5) {
      throw Error('Minimum bleed duration must be between 0.05 and 5 seconds.');
    }
    return { minMarginDb, guardSec, minDuration };
  }
  function sampledPercentile(values, count, p) {
    if (!count) return -120;
    const maxSample = 40000;
    const stride = Math.max(1, Math.floor(count / maxSample));
    const sample = [];
    for (let i = 0; i < count; i += stride) sample.push(values[i]);
    sample.sort((a, b) => a - b);
    const idx = Math.min(sample.length - 1, Math.max(0, Math.floor((sample.length - 1) * p)));
    return sample[idx];
  }
  function findMicBleedRanges(project, { minMarginDb = 12, guardSec = 0.15, minDuration = 0.25, bleedToleranceDb = 6.0 } = {}) {
    validateBleedOptions({ minMarginDb, guardSec, minDuration });
    const trackIds = bleedSpeakerTrackIds(project);
    if (trackIds.length < 2) return { ranges: [], pairIsolation: {} };
    const trackMap = new Map(projectTracks(project).map(t => [t.id, t]));
    const sources = new Map((project.sources || []).map(s => [s.id, s]));
    const useProcessed = Boolean(project.audioProcessing?.enabled);
    const BIN_HZ = 50; // 20 ms timeline resolution
    const clipsByTrack = new Map();
    let totalDuration = 0;
    for (const tid of trackIds) {
      const list = (project.clips || [])
        .filter(c => c.track === tid && c.kind !== 'silence' && !c.muted)
        .sort((a, b) => a.start - b.start);
      clipsByTrack.set(tid, list);
      for (const c of list) {
        if (c.start + c.duration > totalDuration) totalDuration = c.start + c.duration;
      }
    }
    if (totalDuration <= EPS) return { ranges: [], pairIsolation: {} };
    const nBins = Math.max(1, Math.ceil(totalDuration * BIN_HZ));
    const smoothHalf = 3; // 7 bins = 140 ms RMS smoothing
    const releaseDecay = Math.exp(-1 / (0.10 * BIN_HZ)); // ~100 ms room reverb tail
    const lookaheadBins = 1; // 20 ms lookahead for acoustic delay / bin alignment
    const trackData = new Map();

    for (const tid of trackIds) {
      const trackMeta = trackMap.get(tid);
      const rawAmp = new Float32Array(nBins);
      const hasClip = new Uint8Array(nBins);
      const trackClips = clipsByTrack.get(tid);
      const sourceNoiseSamples = [];
      const seenSources = new Set();
      for (const c of trackClips) {
        const source = sources.get(c.sourceId);
        const peaks = (useProcessed && isPeakArray(source?.processedPeaks))
          ? source.processedPeaks
          : source?.peaks;
        if (!isPeakArray(peaks) || !Number.isFinite(source?.duration) || source.duration <= EPS) {
          throw Error('Waveform data is unavailable for mic bleed detection.');
        }
        const effect = normalizeClip(c);
        const constantGain = trackMeta?.volumeRegions?.length ? null : trackGainAt(trackMeta, 0);
        if (!seenSources.has(source.id)) {
          seenSources.add(source.id);
          const stride = Math.max(1, Math.floor(peaks.length / 8000));
          const baseScale = (constantGain ?? trackGainAt(trackMeta, c.start)) * effect.gain;
          for (let p = 0; p < peaks.length; p += stride) {
            sourceNoiseSamples.push(20 * Math.log10(Math.max((peaks[p] || 0) * baseScale, 1e-6)));
          }
        }
        const pps = peaks.length / source.duration;
        const b0 = Math.max(0, Math.floor(c.start * BIN_HZ));
        const b1 = Math.min(nBins, Math.ceil((c.start + c.duration) * BIN_HZ));
        const flat = constantGain !== null && !effect.fadeIn && !effect.fadeOut;
        const flatGain = flat ? effect.gain * constantGain : 0;
        for (let b = b0; b < b1; b++) {
          const binStartTl = Math.max(c.start, b / BIN_HZ);
          const binEndTl = Math.min(c.start + c.duration, (b + 1) / BIN_HZ);
          if (binEndTl <= binStartTl + EPS) continue;
          const srcA = c.sourceStart + (binStartTl - c.start);
          const srcB = c.sourceStart + (binEndTl - c.start);
          const i0 = Math.max(0, Math.floor(srcA * pps));
          const i1 = Math.min(peaks.length, Math.max(i0 + 1, Math.ceil(srcB * pps)));
          let sqSum = 0;
          for (let i = i0; i < i1; i++) {
            const v = peaks[i] || 0;
            sqSum += v * v;
          }
          const binRms = Math.sqrt(sqSum / Math.max(1, i1 - i0));
          const gain = flat
            ? flatGain
            : normalizedClipGain(effect, (binStartTl + binEndTl) / 2 - c.start) * (constantGain ?? trackGainAt(trackMeta, (binStartTl + binEndTl) / 2));
          const eff = binRms * gain;
          if (eff > rawAmp[b]) rawAmp[b] = eff;
          hasClip[b] = 1;
        }
      }
      // Centered RMS smoothing via prefix sums
      const ps = new Float64Array(nBins + 1);
      for (let b = 0; b < nBins; b++) ps[b + 1] = ps[b] + rawAmp[b] * rawAmp[b];
      const rms = new Float32Array(nBins);
      const db = new Float32Array(nBins);
      const coveredDb = [];
      for (let b = 0; b < nBins; b++) {
        const a = Math.max(0, b - smoothHalf);
        const e = Math.min(nBins, b + smoothHalf + 1);
        const r = Math.sqrt((ps[e] - ps[a]) / (e - a) + 1e-12);
        rms[b] = r;
        const d = 20 * Math.log10(Math.max(r, 1e-6));
        db[b] = d;
        if (hasClip[b]) coveredDb.push(d);
      }
      // Room-reverb release envelope + 1-bin lookahead
      const revRms = new Float32Array(nBins);
      let cur = 0;
      for (let b = 0; b < nBins; b++) {
        cur = Math.max(rms[b], cur * releaseDecay);
        revRms[b] = cur;
      }
      const revDb = new Float32Array(nBins);
      for (let b = 0; b < nBins; b++) {
        let mx = revRms[b];
        const end = Math.min(nBins - 1, b + lookaheadBins);
        for (let k = b + 1; k <= end; k++) if (revRms[k] > mx) mx = revRms[k];
        revDb[b] = 20 * Math.log10(Math.max(mx, 1e-6));
      }
      const p95 = sampledPercentile(coveredDb, coveredDb.length, 0.95);
      const sourceNf = sourceNoiseSamples.length
        ? sampledPercentile(sourceNoiseSamples, sourceNoiseSamples.length, 0.10)
        : sampledPercentile(coveredDb, coveredDb.length, 0.10);
      const activeFloor = Math.min(p95 - 16, Math.max(sourceNf + 8, -45));
      trackData.set(tid, { tid, hasClip, db, revDb, p95, noiseFloor: sourceNf, activeFloor });
    }

    // Per-pair adaptive acoustic isolation estimation (Delta_{j -> i})
    const reqMargins = new Map();
    const pairIsolation = {};
    const minIsoSamples = Math.min(100, Math.max(20, Math.floor(nBins * 0.01)));
    for (const jId of trackIds) {
      const tdJ = trackData.get(jId);
      const jStrongFloor = Math.max(tdJ.activeFloor, tdJ.p95 - 20);
      for (const iId of trackIds) {
        if (iId === jId) continue;
        const tdI = trackData.get(iId);
        const bleedFloorI = Math.min(tdI.noiseFloor + 3, -46);
        const diffs = [];
        for (let b = 0; b < nBins; b++) {
          if (!tdJ.hasClip[b] || !tdI.hasClip[b]) continue;
          if (tdJ.db[b] < jStrongFloor) continue;
          if (tdI.db[b] < bleedFloorI) continue;
          const d = tdJ.db[b] - tdI.db[b];
          if (d >= minMarginDb) diffs.push(d);
        }
        const key = `${jId}->${iId}`;
        if (diffs.length >= minIsoSamples) {
          const iso = sampledPercentile(diffs, diffs.length, 0.50);
          const req = Math.max(minMarginDb, iso - bleedToleranceDb);
          reqMargins.set(key, req);
          pairIsolation[key] = Math.round(iso * 10) / 10;
        } else {
          reqMargins.set(key, minMarginDb);
        }
      }
    }

    // Classify each speaker track and extract high-confidence bleed suppression ranges
    const allRanges = [];
    const minWeakOwnBins = Math.max(1, Math.round(0.07 * BIN_HZ));
    const padBins = Math.round(guardSec * BIN_HZ);
    const minBleedBins = Math.max(1, Math.round(Math.min(minDuration, 0.15) * BIN_HZ));
    const edgeSnapSec = 0.06;

    for (const iId of trackIds) {
      const tdI = trackData.get(iId);
      const others = trackIds.filter(id => id !== iId).map(id => ({
        td: trackData.get(id),
        req: reqMargins.get(`${id}->${iId}`)
      }));
      const state = new Uint8Array(nBins); // 0 = quiet, 1 = confident bleed, 2 = own/ambiguous speech
      const strongOwn = new Uint8Array(nBins);
      for (let b = 0; b < nBins; b++) {
        if (!tdI.hasClip[b]) continue;
        const selfDb = tdI.db[b];
        let dominated = false;
        let maxOtherExcess = -Infinity;
        for (let o = 0; o < others.length; o++) {
          const { td: tdJ, req } = others[o];
          if (!tdJ.hasClip[b]) continue;
          if (tdJ.revDb[b] >= tdJ.activeFloor && tdJ.revDb[b] - selfDb >= req) {
            dominated = true;
            break;
          }
          if (tdJ.db[b] >= tdJ.activeFloor) {
            const ex = tdJ.db[b] - selfDb;
            if (ex > maxOtherExcess) maxOtherExcess = ex;
          }
        }
        if (dominated) {
          state[b] = 1;
        } else if (selfDb >= tdI.activeFloor) {
          state[b] = 2;
          if (maxOtherExcess < minMarginDb - 2) strongOwn[b] = 1;
        }
      }

      // De-glitch brief (< 70 ms) weak reverb-tail blips surrounded by bleed/quiet
      for (let b = 0; b < nBins; ) {
        if (state[b] !== 2) { b++; continue; }
        let e = b;
        let hasStrong = false;
        while (e < nBins && state[e] === 2) {
          if (strongOwn[e]) hasStrong = true;
          e++;
        }
        if (!hasStrong && (e - b) < minWeakOwnBins) {
          for (let k = b; k < e; k++) {
            let stillBleed = false;
            for (let o = 0; o < others.length; o++) {
              const { td: tdJ } = others[o];
              if (tdJ.hasClip[k] && tdJ.revDb[k] >= tdJ.activeFloor && tdJ.revDb[k] - tdI.db[k] >= minMarginDb) {
                stillBleed = true;
                break;
              }
            }
            state[k] = stillBleed ? 1 : 0;
          }
        }
        b = e;
      }

      // Dilate own/ambiguous speech by guardSec on both sides
      const prot = new Uint8Array(nBins);
      let lastOwn = -1e9;
      for (let b = 0; b < nBins; b++) {
        if (state[b] === 2) lastOwn = b;
        if (b - lastOwn <= padBins) prot[b] = 1;
      }
      let nextOwn = 1e9;
      for (let b = nBins - 1; b >= 0; b--) {
        if (state[b] === 2) nextOwn = b;
        if (nextOwn - b <= padBins) prot[b] = 1;
      }

      // Collect contiguous unprotected bleed runs
      const rawRanges = [];
      for (let b = 0; b < nBins; ) {
        if (prot[b]) { b++; continue; }
        let e = b, bleedCount = 0, firstBleed = -1, lastBleed = -1;
        while (e < nBins && !prot[e]) {
          if (state[e] === 1) {
            bleedCount++;
            if (firstBleed < 0) firstBleed = e;
            lastBleed = e;
          }
          e++;
        }
        if (bleedCount >= minBleedBins) {
          const a = firstBleed / BIN_HZ;
          const end = Math.min(totalDuration, (lastBleed + 1) / BIN_HZ);
          if (end - a >= minDuration - EPS) rawRanges.push({ start: a, end });
        }
        b = e;
      }

      // Clip ranges to existing unmuted non-silence clips on this track and snap tiny unprotected outer slivers
      const trackClips = clipsByTrack.get(iId);
      const clipIntervals = mergeRanges(trackClips.map(c => ({ start: c.start, end: c.start + c.duration })));
      let first = 0;
      for (const r of rawRanges) {
        while (first < clipIntervals.length && clipIntervals[first].end <= r.start + EPS) first++;
        for (let k = first; k < clipIntervals.length; k++) {
          const ci = clipIntervals[k];
          if (ci.start >= r.end - EPS) break;
          let a = Math.max(r.start, ci.start);
          let b = Math.min(r.end, ci.end);
          if (a - ci.start > 0 && a - ci.start < edgeSnapSec) {
            const bi = Math.min(nBins - 1, Math.max(0, Math.floor(ci.start * BIN_HZ)));
            if (!prot[bi]) a = ci.start;
          }
          if (ci.end - b > 0 && ci.end - b < edgeSnapSec) {
            const bi = Math.min(nBins - 1, Math.max(0, Math.floor((ci.end - 0.001) * BIN_HZ)));
            if (!prot[bi]) b = ci.end;
          }
          if (b - a >= Math.max(MIN_CLIP_DURATION, 0.05)) {
            allRanges.push({ start: a, end: b, track: iId });
          }
        }
      }
    }

    return { ranges: allRanges, pairIsolation };
  }
  function suppressMicBleed(project, { minMarginDb = 12, guardSec = 0.15, minDuration = 0.25 } = {}) {
    if (project?.review) throw Error('Finish review before suppressing mic bleed.');
    const { ranges, pairIsolation } = findMicBleedRanges(project, { minMarginDb, guardSec, minDuration });
    if (!ranges.length) {
      return { project: copyArrangement(project), count: 0, trackCount: 0, removedSeconds: 0, removedWords: 0, ranges: [], pairIsolation };
    }
    const hasWords = (project.sources || []).some(s => Array.isArray(s?.words) && s.words.length > 0);
    const wordsBefore = hasWords ? projectWords(project).length : 0;
    const removedSeconds = ranges.reduce((sum, r) => sum + (r.end - r.start), 0);
    const affectedTracks = new Set(ranges.map(r => r.track));
    const next = copyArrangement(project);
    next.clips = pruneSingletonGroups(deleteRanges(next.clips, ranges, false));
    const validated = validate(next);
    const wordsAfter = hasWords ? projectWords(validated).length : 0;
    return {
      project: validated,
      count: ranges.length,
      trackCount: affectedTracks.size,
      removedSeconds,
      removedWords: Math.max(0, wordsBefore - wordsAfter),
      ranges,
      pairIsolation
    };
  }
  function sourceActiveRanges(project, sourceId, { mergeGap = 0.5, fullCoverageThreshold = 0.95 } = {}) {
    if (!project || !sourceId || !Array.isArray(project.clips)) return null;
    const source = (project.sources || []).find(s => s && s.id === sourceId);
    const duration = Number(source?.duration);
    if (!Number.isFinite(duration) || duration <= EPS) return null;
    const mutedTrackIds = new Set(projectTracks(project).filter(t => t.muted).map(t => t.id));
    const raw = [];
    for (const c of project.clips) {
      if (!c || c.sourceId !== sourceId || c.kind === 'silence' || c.muted) continue;
      if (mutedTrackIds.has(c.track)) continue;
      const a = Math.max(0, Math.min(duration, Number(c.sourceStart) || 0));
      const b = Math.max(a, Math.min(duration, a + (Number(c.duration) || 0)));
      if (b - a >= MIN_CLIP_DURATION) raw.push({ start: a, end: b });
    }
    if (!raw.length) return null;
    raw.sort((x, y) => x.start - y.start || x.end - y.end);
    const merged = [];
    const gap = Math.max(0, Number.isFinite(mergeGap) ? mergeGap : 0.5);
    for (const r of raw) {
      const last = merged[merged.length - 1];
      if (last && r.start <= last.end + gap + EPS) last.end = Math.max(last.end, r.end);
      else merged.push({ start: r.start, end: r.end });
    }
    const covered = merged.reduce((sum, r) => sum + (r.end - r.start), 0);
    if (covered >= duration * fullCoverageThreshold) return null;
    return merged;
  }
  function pasteClip(clips,copiedClip,time,track=copiedClip?.track??0,options={}) {
    if(options.lockedTracks?.has(track))throw Error('Sync lock is active. Clips cannot be pasted onto synced tracks.');
    if(!copiedClip||!Number.isFinite(copiedClip.duration)||copiedClip.duration<=EPS)return clips.map(c=>({...c}));
    const fresh={...copiedClip,id:uid()};
    delete fresh.groupId;
    if(options.freeTracks?.has(track))return placeOnFreeTrack(clips,fresh,time,track);
    return insertAt(clips,fresh,insertionPoint(clips,null,time,track,options));
  }
  function insertSilence(clips,track,time,length,options={}) {
    if(options.lockedTracks?.has(track))throw Error('Sync lock is active. Silence cannot be inserted onto synced tracks.');
    if(!Number.isFinite(length)||length<=EPS)return clips.map(c=>({...c}));
    return insertAt(clips,{id:uid(),kind:'silence',sourceStart:0,duration:length},insertionPoint(clips,null,time,track,options));
  }
  const duration = p => p.clips.reduce((end,c)=>Math.max(end,c.start+c.duration),0);
  function mergeRanges(ranges) {
    const out = [];
    for (const r of ranges.filter(r => r.end > r.start + EPS).map(r => ({start:Math.max(0,r.start),end:r.end})).sort((a,b)=>a.start-b.start)) {
      const last=out[out.length-1];
      if(last && r.start <= last.end + EPS) last.end=Math.max(last.end,r.end); else out.push(r);
    } return out;
  }
  function deleteRanges(clips, ranges, ripple = true) {
    const tracks = new Map();
    for(const r of ranges) {
      if(!tracks.has(r.track))tracks.set(r.track,{all:[],broad:[],byClip:new Map()});
      const track=tracks.get(r.track);track.all.push(r);
      if(r.clipId==null)track.broad.push(r);
      else {if(!track.byClip.has(r.clipId))track.byClip.set(r.clipId,[]);track.byClip.get(r.clipId).push(r);}
    }
    for(const track of tracks.values()){
      track.all=mergeRanges(track.all);track.broad=mergeRanges(track.broad);
      for(const [id,rr] of track.byClip)track.byClip.set(id,mergeRanges([...track.broad,...rr]));
      track.removed=[0];for(const r of track.all)track.removed.push(track.removed.at(-1)+r.end-r.start);
    }
    function removedBefore(track,time){
      let lo=0,hi=track.all.length;
      while(lo<hi){const mid=(lo+hi)>>1;if(track.all[mid].end<=time)lo=mid+1;else hi=mid;}
      return track.removed[lo]+(lo<track.all.length?Math.max(0,time-track.all[lo].start):0);
    }
    return clips.flatMap(c => {
      const track=tracks.get(c.track);if(!track)return [c];
      // A word/clip deletion must not trim another clip merely because its audio
      // overlaps. Unscoped track selections deliberately cut every clip there.
      const rr=track.byClip.get(c.id)||track.broad;
      const pieces=[],end=c.start+c.duration;let cursor=c.start,lo=0,hi=rr.length;
      while(lo<hi){const mid=(lo+hi)>>1;if(rr[mid].end<=cursor+EPS)lo=mid+1;else hi=mid;}
      // Ripple changes the placement of untouched clips, never their media
      // interval. Avoid introducing rounding drift by slicing them again.
      if(lo===rr.length||rr[lo].start>=end-EPS){
        const shift=ripple?removedBefore(track,c.start):0;
        return [shift?{...c,start:c.start-shift}:c];
      }
      for(let i=lo;i<rr.length&&rr[i].start<end-EPS;i++){
        const r=rr[i];
        if(r.start>=cursor+MIN_CLIP_DURATION)pieces.push({start:cursor,end:Math.min(end,r.start)});
        cursor=Math.max(cursor,Math.min(end,r.end));
        if(cursor>=end-MIN_CLIP_DURATION)break;
      }
      if(cursor<=end-MIN_CLIP_DURATION)pieces.push({start:cursor,end});
      return pieces.map((p,i)=>sliceClip(c,p.start,p.end,{id:i===0?c.id:uid(),
        start:p.start-(ripple?removedBefore(track,p.start):0)}));
    }).filter(c=>c.duration>=MIN_CLIP_DURATION);
  }
  function split(clips, id, time) {
    const i = clips.findIndex(c => c.id === id);
    const result = clips.slice(), c = clips[i];
    if (c && time >= c.start + MIN_CLIP_DURATION && time <= c.start + c.duration - MIN_CLIP_DURATION) {
      result.splice(i, 1, sliceClip(c, c.start, time), sliceClip(c, time, c.start + c.duration, { id: uid() }));
    }
    return result;
  }
  // Prefix maxima keep binary search valid even when later words end earlier.
  function wordIndex(list) {
    let max=-Infinity;
    return {list,maxEnds:list.map(w=>(max=Math.max(max,w.end)))};
  }
  function* wordsIn(index,start,end) {
    if(!index)return;
    const {list,maxEnds}=index;
    let lo=0,hi=list.length;
    while(lo<hi){const mid=(lo+hi)>>1;if(maxEnds[mid]<=start)lo=mid+1;else hi=mid;}
    for(let i=lo;i<list.length&&list[i].start<=end;i++)if(list[i].end>start)yield list[i];
  }
  // Only the editor opts source words into immutable storage. Callers of
  // validate/projectWords with mutable input always see their latest changes.
  const transcriptIndexes = new WeakMap();
  function validateWords(words) {
    if (transcriptIndexes.has(words)) return;
    if (!Array.isArray(words) || !words.every(w=>w && typeof w.text==='string' &&
        Number.isFinite(w.start) && Number.isFinite(w.end) && w.end>=w.start &&
        (w.locked===undefined || typeof w.locked==='boolean'))) throw Error('Invalid transcript timestamps.');
  }
  function sourceIndex(words) {
    return transcriptIndexes.get(words) || wordIndex(words.map((w,i)=>({...w,_index:i})).sort((a,b)=>a.start-b.start));
  }
  function prepareTranscript(words) {
    if (transcriptIndexes.has(words)) return;
    validateWords(words);
    const index=sourceIndex(words);
    for (const word of words) Object.freeze(word);
    Object.freeze(words);
    transcriptIndexes.set(words,index);
  }
  function projectTranscriptClip(clip,words) {
    prepareTranscript(words);
    return projectClipWords(clip,transcriptIndexes.get(words));
  }
  function projectClipWords(c,source) {
    const out=[];
    for(const w of wordsIn(source,c.sourceStart,c.sourceStart+c.duration)){
      const a=Math.max(w.start,c.sourceStart),b=Math.min(w.end,c.sourceStart+c.duration);
      if(b-a>.005)out.push({...w,key:c.id+':'+(w.id??w._index),clipId:c.id,track:c.track,sourceId:c.sourceId,sourceWordStart:a,sourceWordEnd:b,start:c.start+a-c.sourceStart,end:c.start+b-c.sourceStart});
    }
    return out;
  }
  function projectWords(p, { includeMuted = false } = {}) {
    const sources=new Map(p.sources.map(s=>[s.id,sourceIndex(s.words||[])]));
    const out=[];
    for(const c of p.clips){
      if(!includeMuted&&c.muted)continue;
      const source=sources.get(c.sourceId);
      if(source)for(const w of projectClipWords(c,source))out.push(w);
    }
    return out.sort((a,b)=>a.start-b.start||a.track-b.track);
  }
  function sentences(words) {
    const groups=[],clips=new Map();
    for(const w of words){if(!clips.has(w.clipId))clips.set(w.clipId,[]);clips.get(w.clipId).push(w);}
    for(const list of clips.values()){
      let g=null;
      for(const w of list){
        if(!g||w.start-g.end>1.2||g.end-g.start>14){g={clipId:w.clipId,start:w.start,end:w.end,words:[]};groups.push(g);}
        g.words.push(w);g.end=w.end;
        if(/[.!?。！？][”"’']?\s*$/.test(w.text))g=null;
      }
    }
    return groups.sort((a,b)=>a.start-b.start);
  }
  const labels=['um','uh','erm','hmm','呃','嗯','额','啊','you know','I mean','like','就是','然后','那个','那种','其实','可能','比较','就是说','对吧'];
  function searchable(words) {
    const parts=[],spans=[];let length=0,previousASCII=false;
    for(const w of words) {
      const t=w.text.trim(); if(!t)continue;
      // Preserve ordinary English word boundaries, but not between Han tokens.
      if(previousASCII && /^[A-Za-z0-9]/.test(t)){parts.push(' ');length++;}
      const start=length;parts.push(t);length+=t.length;spans.push({word:w,start,end:length});
      previousASCII=/[A-Za-z0-9]/.test(t[t.length-1]);
    }return {text:parts.join(''),spans};
  }
  function searchIndex(words) {
    // A phrase must not bridge an edit boundary or another speaker's track.
    const groups=[],byClip=new Map();
    for(const w of words){if(!byClip.has(w.clipId))byClip.set(w.clipId,[]);byClip.get(w.clipId).push(w);}
    for(const clipWords of byClip.values()){let g=[];for(const w of clipWords.sort((a,b)=>a.start-b.start)){if(g.length&&w.start-g[g.length-1].end>1.2){groups.push(g);g=[];}g.push(w);}if(g.length)groups.push(g);}
    return groups.map(group=>{
      const {text,spans}=searchable(group);
      return {hay:text.toLocaleLowerCase(),spans};
    });
  }
  function findMatches(words,query) {
    return query.trim()?findIndexedMatches(searchIndex(words),query):[];
  }
  function findIndexedMatches(groups, query) {
    query=query.trim();if(!query)return [];
    const out=[],needle=query.toLocaleLowerCase();
    const needsLeftBoundary=/^[a-z0-9]/i.test(needle),needsRightBoundary=/[a-z0-9]$/i.test(needle);
    for(const {hay,spans} of groups) {
      let pos=0;
      while((pos=hay.indexOf(needle,pos))!==-1) {
        const end=pos+needle.length;
        const left=needsLeftBoundary&&pos>0&&/[a-z0-9]/i.test(hay[pos-1]);
        const right=needsRightBoundary&&end<hay.length&&/[a-z0-9]/i.test(hay[end]);
        if(!left&&!right){
          // Span ends are monotonic. Look up only the words under this match:
          // scanning the full transcript for every common filler is quadratic.
          let lo=0,hi=spans.length;
          while(lo<hi){const mid=(lo+hi)>>1;if(spans[mid].end<=pos)lo=mid+1;else hi=mid;}
          const ww=[],coverage=[];
          for(let i=lo;i<spans.length&&spans[i].start<end;i++){
            const span=spans[i];ww.push(span.word);
            coverage.push({start:Math.max(0,pos-span.start),end:Math.min(end,span.end)-span.start});
          }
          if(ww.length)out.push({label:query,words:ww,coverage,start:ww[0].start,end:Math.max(...ww.map(w=>w.end)),track:ww[0].track,clipId:ww[0].clipId});
        }
        pos=end;
      }
    }return out;
  }
  function isMatchLocked(match) {
    return Boolean(match?.words?.some(w => Boolean(w.locked)));
  }
  function filterUnlockedMatches(matches) {
    return (matches || []).filter(m => !isMatchLocked(m));
  }
  function setWordsLocked(p, targets, locked) {
    const bySource = new Map();
    for (const t of targets || []) {
      if (!t || typeof t.sourceId !== 'string' || !Number.isInteger(t._index) || t._index < 0) continue;
      if (!bySource.has(t.sourceId)) bySource.set(t.sourceId, new Set());
      bySource.get(t.sourceId).add(t._index);
    }
    let changed = 0;
    const sources = p.sources.map(s => {
      const indices = bySource.get(s.id);
      if (!indices || !Array.isArray(s.words)) return s;
      let sourceChanged = false;
      const words = s.words.map((w, i) => {
        if (!indices.has(i)) return w;
        const currentlyLocked = Boolean(w.locked);
        if (currentlyLocked === Boolean(locked)) return w;
        sourceChanged = true;
        changed++;
        const next = { ...w };
        if (locked) next.locked = true;
        else delete next.locked;
        return next;
      });
      return sourceChanged ? { ...s, words } : s;
    });
    return { project: changed ? { ...p, sources } : p, changed };
  }
  // An ASR token has one time range. Only cut it when the selected labels
  // together cover its spoken text. Punctuation needs no separate timestamp.
  function mergeMatchProposals(matches,{joinAdjacent=true}={}) {
    const groups=new Map(),proposals=[];
    for(const match of matches){
      const key=JSON.stringify([match.track,match.clipId]);
      if(!groups.has(key))groups.set(key,[]);
      groups.get(key).push(match);
    }
    for(const group of groups.values()){
      let proposal,coverage;
      for(const m of group.sort((a,b)=>a.start-b.start||b.end-a.end)){
        const {start,end,track,clipId}=m;
        if(!proposal||(joinAdjacent?start>proposal.ranges[0].end+EPS:start>=proposal.ranges[0].end-EPS)){
          proposal={ranges:[{start,end,track,clipId}],matches:[]};
          coverage=new Map();
          proposals.push({proposal,coverage});
        }
        proposal.matches.push(m);
        proposal.ranges[0].end=Math.max(proposal.ranges[0].end,end);
        m.words.forEach((word,i)=>{
          if(!coverage.has(word))coverage.set(word,[]);
          coverage.get(word).push(m.coverage?.[i]||{start:0,end:word.text.trim().length});
        });
      }
    }
    return proposals.map(({proposal,coverage})=>{
      const tokens=[...coverage.keys()].sort((a,b)=>a.start-b.start);
      proposal.label=searchable(tokens).text;
      proposal.partial=tokens.some(w=>{
        let remaining=w.text.trim();
        for(const r of mergeRanges(coverage.get(w)).reverse())remaining=remaining.slice(0,r.start)+remaining.slice(r.end);
        return /[^\s\p{P}]/u.test(remaining);
      });
      return proposal;
    }).sort((a,b)=>a.ranges[0].start-b.ranges[0].start);
  }

  // A split through one word produces two projected fragments. Rejoin only
  // contiguous source and timeline fragments, never a pasted repetition.
  function* subtitleWords(words){
    let last;
    for(const w of words){
      if(w.mutedClip)continue;
      if(last&&last.sourceId===w.sourceId&&last.track===w.track&&last._index===w._index&&
         Math.abs(last.end-w.start)<EPS&&Math.abs(last.sourceWordEnd-w.sourceWordStart)<EPS){
        last={...last,end:w.end,sourceWordEnd:w.sourceWordEnd};
      }else{
        if(last)yield last;
        last=w;
      }
    }
    if(last)yield last;
  }
  function exportSubtitles(words,format,tracks=null){
    if(!['txt','srt','vtt'].includes(format))throw Error('Invalid subtitle format.');
    const speakerNames=Array.isArray(tracks)?new Map(tracks.filter(t=>t.role==='speaker').map(t=>[t.id,t.name])):new Map();
    const labelSpeakers=speakerNames.size>1;
    const cjk=/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}，。！？、；：]/u;
    if(format==='txt'){
      const paragraphs=[];
      let text='',end=0,currentTrack=null;
      const flushTxt=()=>{
        if(!text)return;
        const prefix=labelSpeakers&&speakerNames.has(currentTrack)?speakerNames.get(currentTrack)+': ':'';
        paragraphs.push(prefix+text);
        text='';currentTrack=null;
      };
      for(const w of subtitleWords(words)){
        const token=w.text.trim().replace(/\s+/g,' ');
        if(!token||w.end<=w.start)continue;
        const gap=text?w.start-end:0;
        if(text&&labelSpeakers&&(w.track!==currentTrack||gap>2.5))flushTxt();
        else if(text&&!labelSpeakers&&gap>1.2)flushTxt();
        const space=text&&!cjk.test(text.at(-1))&&!cjk.test(token[0])&&!/^[,.:;!?%’')\]]/.test(token)&&!/[“‘(\[]$/.test(text)?' ':'';
        if(!text)currentTrack=w.track;
        text+=(text?space:'')+token;
        end=Math.max(end,w.end);
        if(!labelSpeakers&&/[.!?。！？][”"’'）)\]]*$/.test(token))flushTxt();
      }
      flushTxt();
      if(!paragraphs.length)return '';
      return paragraphs.join(labelSpeakers?'\n\n':'\n')+'\n';
    }
    const vtt=format==='vtt',lines=vtt?['WEBVTT','']:[],pad=n=>String(n).padStart(2,'0');
    function stamp(ms){
      const secs=Math.floor(ms/1000);
      return [Math.floor(secs/3600),Math.floor(secs/60)%60,secs%60].map(pad).join(':')+
        (vtt?'.':',')+String(ms%1000).padStart(3,'0');
    }
    let text='',start=0,end=0,number=0,currentTrack=null;
    function flush(){
      if(!text)return;
      if(!vtt)lines.push(String(++number));
      const prefix=labelSpeakers&&speakerNames.has(currentTrack)?speakerNames.get(currentTrack)+': ':'';
      lines.push(stamp(start)+' --> '+stamp(end),(prefix+text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;'),'');
      text='';currentTrack=null;
    }
    const cost=s=>Array.from(s).reduce((n,ch)=>n+(cjk.test(ch)?1/22:1/42),0);
    for(const w of subtitleWords(words)){
      const token=w.text.trim().replace(/\s+/g,' ');
      if(!token||w.end<=w.start)continue;
      const a=Math.max(0,Math.round(w.start*1000)),b=Math.max(a+1,Math.round(w.end*1000));
      if(text&&labelSpeakers&&w.track!==currentTrack)flush();
      const space=text&&!cjk.test(text.at(-1))&&!cjk.test(token[0])&&!/^[,.:;!?%’')\]]/.test(token)&&!/[“‘(\[]$/.test(text)?' ':'';
      if(text&&(a-end>650||b-start>5000||cost(text+space+token)>1+EPS))flush();
      if(!text){start=a;end=a;currentTrack=w.track;}
      text+=(text?space:'')+token;
      end=Math.min(start+5000,Math.max(end,b));
      if(/[.!?。！？][”"’'）)\]]*$/.test(token))flush();
    }
    flush();
    return lines.length?lines.join('\n')+'\n':'';
  }
  function validate(p) {
    if(!p||![1,2,3].includes(p.version)||!Array.isArray(p.sources)||!Array.isArray(p.clips))throw Error('This is not a Two Of Coins Studio project.');
    if(p.sources.length>1000||p.clips.length>100000)throw Error('Project exceeds supported size.');
    if(p.mode!==undefined&&!['single','multispeaker'].includes(p.mode))throw Error('Invalid project mode.');
    const ids=new Set();for(const s of p.sources){if(typeof s.id!=='string'||ids.has(s.id)||typeof s.path!=='string'||!Number.isFinite(s.duration)||s.duration<=0)throw Error('Invalid source media.');if(s.channelIndex!==undefined&&(!Number.isInteger(s.channelIndex)||s.channelIndex<0||s.channelIndex>31))throw Error('Invalid source media.');if(s.sourceChannels!==undefined&&(!Number.isInteger(s.sourceChannels)||s.sourceChannels<1||s.sourceChannels>32))throw Error('Invalid source media.');ids.add(s.id);if(s.words)validateWords(s.words);}
    const sources=new Map(p.sources.map(s=>[s.id,s]));
    if(p.tracks!==undefined){
      if(!Array.isArray(p.tracks)||p.tracks.length<1||p.tracks.length>32)throw Error('Invalid project tracks.');
      const trackIds=new Set();
      for(const t of p.tracks){
        if(!t||!Number.isInteger(t.id)||t.id<0||t.id>31||trackIds.has(t.id)||typeof t.name!=='string'||!['speaker','reference','music'].includes(t.role))throw Error('Invalid track configuration.');
        trackIds.add(t.id);
        if(t.gain!==undefined&&(!Number.isFinite(t.gain)||t.gain<0||t.gain>4))throw Error('Invalid track volume.');
        if(t.volumeRegions!==undefined){
          if(!Array.isArray(t.volumeRegions)||t.volumeRegions.length>500)throw Error('Invalid track volume regions.');
          const regIds=new Set();
          for(const r of t.volumeRegions){
            if(!r||typeof r.id!=='string'||!r.id||regIds.has(r.id)||!Number.isFinite(r.start)||!Number.isFinite(r.end)||r.start<0||r.end<=r.start+EPS||!Number.isFinite(r.gain)||r.gain<0||r.gain>4)throw Error('Invalid track volume region.');
            if(r.ramp!==undefined&&(!Number.isFinite(r.ramp)||r.ramp<0.005||r.ramp>1.0))throw Error('Invalid volume edge crossfade.');
            regIds.add(r.id);
          }
        }
        if(t.syncOffset!==undefined&&!Number.isFinite(t.syncOffset))throw Error('Invalid track sync offset.');
        if(t.sourceId!==undefined&&t.sourceId!==null&&!sources.has(t.sourceId))throw Error('Invalid track source reference.');
        for(const flag of ['muted','solo','includeInExport'])if(t[flag]!==undefined&&typeof t[flag]!=='boolean')throw Error('Invalid track setting.');
      }
    }
    if(p.sync!==undefined){
      if(!p.sync||typeof p.sync!=='object'||typeof p.sync.locked!=='boolean')throw Error('Invalid sync configuration.');
      if(p.sync.method!==undefined&&!['clap','zoom','manual','aligned','room'].includes(p.sync.method))throw Error('Invalid sync method.');
      if(p.sync.collapsedRanges!==undefined){
        if(!Array.isArray(p.sync.collapsedRanges)||p.sync.collapsedRanges.length>10000)throw Error('Invalid collapsed sync ranges.');
        let prev=-Infinity;
        for(const r of p.sync.collapsedRanges){
          if(!r||!Number.isFinite(r.start)||!Number.isFinite(r.end)||r.start<0||r.end<=r.start+EPS||r.start<prev-EPS)throw Error('Invalid collapsed sync range.');
          prev=r.end;
        }
      }
      if(p.sync.insertedGaps!==undefined){
        if(!Array.isArray(p.sync.insertedGaps)||p.sync.insertedGaps.length>10000)throw Error('Invalid inserted sync gaps.');
        let prevAt=-Infinity;
        for(const g of p.sync.insertedGaps){
          if(!g||!Number.isFinite(g.at)||!Number.isFinite(g.duration)||g.at<0||g.duration<=EPS||g.duration>36000||g.at<=prevAt+EPS)throw Error('Invalid inserted sync gap.');
          prevAt=g.at;
        }
      }
    }
    if(p.audioProcessing!==undefined){
      const ap=p.audioProcessing;
      if(!ap||typeof ap!=='object')throw Error('Invalid audio processing configuration.');
      for(const flag of ['enabled','denoise','equalizeLoudness'])if(ap[flag]!==undefined&&typeof ap[flag]!=='boolean')throw Error('Invalid audio processing setting.');
      if(ap.denoiseStrength!==undefined&&(!Number.isFinite(ap.denoiseStrength)||ap.denoiseStrength<0||ap.denoiseStrength>1))throw Error('Invalid denoise strength.');
      if(ap.targetLufs!==undefined&&(!Number.isFinite(ap.targetLufs)||ap.targetLufs<-36||ap.targetLufs>-6))throw Error('Invalid target loudness.');
    }
    const allowedTracks=validTrackIds(p);
    if(p.collapsedTrackGroups!==undefined){
      if(!Array.isArray(p.collapsedTrackGroups)||p.collapsedTrackGroups.length>16)throw Error('Invalid collapsed track configuration.');
      const trackMetaMap=new Map(projectTracks(p).map(t=>[t.id,t]));
      const seenGroupIds=new Set();
      const usedCollapsedTracks=new Set();
      for(const g of p.collapsedTrackGroups){
        if(!g||typeof g.id!=='string'||!g.id||seenGroupIds.has(g.id)||typeof g.name!=='string'||!Array.isArray(g.trackIds)||g.trackIds.length<2||g.trackIds.length>32)throw Error('Invalid collapsed track configuration.');
        seenGroupIds.add(g.id);
        const localSet=new Set();
        for(const tid of g.trackIds){
          if(!Number.isInteger(tid)||!allowedTracks.has(tid)||localSet.has(tid)||usedCollapsedTracks.has(tid))throw Error('Invalid collapsed track configuration.');
          if(trackMetaMap.get(tid)?.role==='reference')throw Error('Invalid collapsed track configuration.');
          localSet.add(tid);usedCollapsedTracks.add(tid);
        }
        if(g.color!==undefined&&typeof g.color!=='string')throw Error('Invalid collapsed track configuration.');
        if(g.muted!==undefined&&typeof g.muted!=='boolean')throw Error('Invalid collapsed track configuration.');
        if(g.gain!==undefined&&(!Number.isFinite(g.gain)||g.gain<0||g.gain>4))throw Error('Invalid track volume.');
        if(g.volumeRegions!==undefined){
          if(!Array.isArray(g.volumeRegions)||g.volumeRegions.length>500)throw Error('Invalid track volume regions.');
          const regIds=new Set();
          for(const r of g.volumeRegions){
            if(!r||typeof r.id!=='string'||!r.id||regIds.has(r.id)||!Number.isFinite(r.start)||!Number.isFinite(r.end)||r.start<0||r.end<=r.start+EPS||!Number.isFinite(r.gain)||r.gain<0||r.gain>4)throw Error('Invalid track volume region.');
            if(r.ramp!==undefined&&(!Number.isFinite(r.ramp)||r.ramp<0.005||r.ramp>1.0))throw Error('Invalid volume edge crossfade.');
            regIds.add(r.id);
          }
        }
      }
    }
    const clipIds=new Set();
    for(const c of p.clips){
      if(typeof c.id!=='string'||!c.id||clipIds.has(c.id)||!Number.isFinite(c.start)||!Number.isFinite(c.duration)||!Number.isFinite(c.sourceStart)||c.start<0||c.duration<=0||c.sourceStart<0||!Number.isInteger(c.track)||!allowedTracks.has(c.track))throw Error('Invalid timeline segment.');
      clipIds.add(c.id);
      if(c.kind==='silence'){if(c.sourceStart!==0)throw Error('Invalid silence segment.');}
      else if(!sources.has(c.sourceId)||c.sourceStart+c.duration>sources.get(c.sourceId).duration+.05)throw Error('Invalid timeline segment.');
      if(c.gain!==undefined&&(!Number.isFinite(c.gain)||c.gain<0||c.gain>4))throw Error('Invalid segment volume.');
      if(c.manualPosition!==undefined&&typeof c.manualPosition!=='boolean')throw Error('Invalid timeline segment.');
      if(c.muted!==undefined&&typeof c.muted!=='boolean')throw Error('Invalid timeline segment.');
      if(c.starred!==undefined&&typeof c.starred!=='boolean')throw Error('Invalid timeline segment.');
      if(c.groupId!==undefined&&(typeof c.groupId!=='string'||!c.groupId))throw Error('Invalid timeline segment.');
      if(c.fadeIn!==undefined&&(!Number.isFinite(c.fadeIn)||c.fadeIn<0||c.fadeIn>c.duration+EPS))throw Error('Invalid segment fade.');
      if(c.fadeOut!==undefined&&(!Number.isFinite(c.fadeOut)||c.fadeOut<0||c.fadeOut>c.duration+EPS))throw Error('Invalid segment fade.');
      if((c.fadeIn||0)+(c.fadeOut||0)>c.duration+EPS)throw Error('Segment fades exceed its duration.');
    }
    if(isSyncLocked(p)){
      const tracks=projectTracks(p);
      const collapsed=Array.isArray(p.sync?.collapsedRanges)?p.sync.collapsedRanges:[];
      const inserted=Array.isArray(p.sync?.insertedGaps)?p.sync.insertedGaps:[];
      // Both lists have just been checked for order. Keep this index local
      // to validation so even in-place mutations are verified on the next call.
      const removed=[0],opened=[0];
      for(const r of collapsed)removed.push(removed.at(-1)+(r.end-r.start));
      for(const g of inserted)opened.push(opened.at(-1)+g.duration);
      const byTrack=new Map();
      for(const c of p.clips){
        if(!byTrack.has(c.track))byTrack.set(c.track,[]);
        byTrack.get(c.track).push(c);
      }
      for(const t of tracks){
        if(t.role!=='speaker'&&t.role!=='reference')continue;
        if(!t.sourceId||!sources.has(t.sourceId)||typeof t.syncOffset!=='number'||!Number.isFinite(t.syncOffset)){
          throw Error('Sync-locked track is missing its synced source or offset.');
        }
        const trackClips=(byTrack.get(t.id)||[]).sort((a,b)=>a.start-b.start);
        let prevEnd=-Infinity;
        for(const c of trackClips){
          if(c.kind==='silence')throw Error('Silence clips cannot be inserted on sync-locked tracks.');
          if(c.sourceId!==t.sourceId)throw Error('Sync-locked track clip does not match its synced source.');
          if(c.manualPosition!==true){
            const masterStart=c.sourceStart+t.syncOffset;
            const masterEnd=masterStart+c.duration;
            let lo=0,hi=collapsed.length;
            while(lo<hi){
              const mid=(lo+hi)>>1;
              if(collapsed[mid].end<=masterStart)lo=mid+1;else hi=mid;
            }
            let cut=removed[lo],overlap=false;
            // Validation allows up to EPS of overlap between consecutive cuts.
            for(let i=lo;i<collapsed.length;i++){
              const r=collapsed[i];
              if(r.start>=masterStart&&r.start>=masterEnd-0.001)break;
              if(r.start<masterStart)cut+=masterStart-r.start;
              if(r.start<masterEnd-0.001&&r.end>masterStart+0.001){overlap=true;break;}
            }
            if(overlap){
              throw Error('Sync lock violation: clip timing overlaps a collapsed silence range.');
            }
            lo=0;hi=inserted.length;
            while(lo<hi){
              const mid=(lo+hi)>>1;
              if(inserted[mid].at<=masterStart+EPS)lo=mid+1;else hi=mid;
            }
            let next=lo;
            while(next<inserted.length&&inserted[next].at<=masterStart+0.001)next++;
            if(next<inserted.length&&inserted[next].at<masterEnd-0.001){
              throw Error('Sync lock violation: clip straddles a synced opening gap.');
            }
            const expectedStart=masterStart-cut+opened[lo];
            if(Math.abs(c.start-expectedStart)>0.001){
              throw Error('Sync lock violation: clip timing drifted from its synced track offset.');
            }
          }
          if(c.start<prevEnd-EPS)throw Error('Sync-locked track contains overlapping segments.');
          prevEnd=c.start+c.duration;
        }
      }
    }
    if(p.review!==undefined){
      const review=typeof module!=='undefined'?require('./review.js'):root.StudioReview;
      if(!review)throw Error('This project needs a version of Two Of Coins Studio with cut review.');
      review.validate(p);
    }
    return p;
  }
  const api={uid,MIN_CLIP_DURATION,DEFAULT_COLORS,DEFAULT_VOLUME_RAMP,magicFillerLabels,collapsedBefore,insertedBefore,masterToTimeline,syncedOpeningRanges,timelineToMasterPoint,regionMultiplierAt,trackGainAt,projectTracks,projectCollapsedGroups,collapsedGroupById,collapsedGroupOfTrack,collapsedGroupGainAt,ensureProjectTracks,remapVolumeRegionsForRemovals,remapVolumeRegionsForGap,isFreeTrack,nextTrackId,ensureMusicTrack,buildSyncedTrackClips,deleteTrack,collapseTrackGroup,expandTrackGroup,setCollapsedGroupMuted,setCollapsedGroupGain,upsertCollapsedGroupVolumeRegion,removeCollapsedGroupVolumeRegion,collapsedGroupSegments,splitCollapsedGroupClipsAt,splitCollapsedGroupAt,setCollapsedGroupSegmentsMuted,setCollapsedGroupSegmentsStarred,deleteCollapsedGroupSegments,prepareCollapsedGroupSlideDrag,slideCollapsedGroupSegments,prepareCollapsedGroupEdgeDrag,resizeCollapsedGroupEdge,inspectCollapsedGroupMerge,mergeCollapsedGroupSegments,isSourceInUse,deleteSource,addMusicTrack,addSyncedVoiceTrack,setTrackGain,upsertTrackVolumeRegion,removeTrackVolumeRegion,isMultiSpeaker,isSyncLocked,isSyncedTrack,validTrackIds,assertSyncEditAllowed,trimSyncedPreRoll,collapseSyncedRanges,splitSpeakersAndOpenGap,findFillerOnlySilences,findCollapsibleEditGaps,areSourcesSameDuration,detectZoomReference,classifyInitialImport,createMultiSpeakerProject,renderableClips,renderableTracks,muteProjectRanges,deleteProjectRanges,normalizeClip,clipGain,normalizedClipGain,trimClip,placeOnFreeTrack,insertionPoint,moveClip,collectSegmentBoundaries,prepareScrub,prepareSlideDrag,prepareGroupSlideDrag,snapTimeToBoundaries,snapSegmentStart,setClipMuted,setClipStarred,setClipsMuted,setClipsStarred,pruneSingletonGroups,groupMembers,inspectGroupSelection,groupClips,ungroupClips,toggleGroupClips,inspectMergeSelection,mergeClips,deleteClips,prepareEditorProject,editLockedSegment,slideClip,slideClips,clipEdgeContext,prepareEdgeDrag,snapSegmentEdge,resizeClipEdge,isSingleTrackProject,inPlaceSilenceTrackIds,canRemoveSilenceInPlace,isDraftTranscript,draftTranscriptSources,hasDraftTranscripts,transferWordLocks,findSingleTrackSilences,removeSingleTrackSilences,findInPlaceSilences,removeSilencesInPlace,bleedSpeakerTrackIds,canSuppressMicBleed,findMicBleedRanges,suppressMicBleed,sourceActiveRanges,pasteClip,insertSilence,duration,mergeRanges,deleteRanges,split,prepareTranscript,projectTranscriptClip,projectWords,wordIndex,wordsIn,sentences,labels,searchIndex,findIndexedMatches,findMatches,isMatchLocked,filterUnlockedMatches,setWordsLocked,mergeMatchProposals,exportSubtitles,searchable,validate};
  if(typeof module!=='undefined')module.exports=api;else root.StudioCore=api;
})(typeof window!=='undefined'?window:this);
