/* Reversible source-anchored review. Source media and the starting arrangement stay intact. */
(function (root) {
  'use strict';
  const C = typeof module !== 'undefined' ? require('./core.js') : root.StudioCore;
  const EPS = 0.000001;
  const MIN_CLIP_DURATION = C.MIN_CLIP_DURATION || (1 / 48000);
  // Review only changes clip arrangements and the review record.
  function copy(project) {
    const result = {...project,clips:project.clips.map(c=>({...c}))};
    if(project.review){
      const cuts=project.review.cuts.map(cut=>({...cut,ranges:cut.ranges.map(r=>({...r}))}));
      result.review={...project.review,cuts};
    }
    return result;
  }
  const statuses = new Set(['pending', 'approved', 'restored']);
  const fail = message => { throw Error(message); };
  const withoutReview = project => { const value = {...project}; delete value.review; return value; };
  const begin = clip => clip.kind === 'silence' ? 0 : clip.sourceStart;
  const finish = clip => begin(clip) + clip.duration;
  const active = cut => cut.status !== 'restored';
  const timeKey = value => Number(value.toFixed(10)).toString();
  const stableId = (clip, a, b) => 'review:' + encodeURIComponent(clip.id) + ':' + timeKey(a) + ':' + timeKey(b);
  function baseMap(project) { return new Map(project.review.baselineClips.map(c => [c.id, c])); }
  function same(a, b) {
    if(typeof a === 'number' && typeof b === 'number')return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b) < 1e-9;
    if(a === b)return true;
    if(!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b))return false;
    const ak=Object.keys(a).sort(),bk=Object.keys(b).sort();
    return ak.length===bk.length && ak.every((k,i)=>k===bk[i] && same(a[k],b[k]));
  }
  function checkLedger(project) {
    if(!project || !project.review || project.review.version !== 1 || !Array.isArray(project.review.baselineClips) || !Array.isArray(project.review.cuts))fail('Invalid cut review record.');
    const review=project.review;
    if(review.cuts.length>10000)fail('Too many review cuts.');
    C.validate({
      version: project.version || 1,
      ...(project.mode !== undefined ? { mode: project.mode } : {}),
      ...(project.tracks !== undefined ? { tracks: project.tracks } : {}),
      ...(project.sync !== undefined ? { sync: project.sync } : {}),
      ...(project.audioProcessing !== undefined ? { audioProcessing: project.audioProcessing } : {}),
      sources: project.sources,
      clips: review.baselineClips
    });
    const bases=baseMap(project),ids=new Set(),perClip=new Map();
    let count=0;
    for(const cut of review.cuts) {
      if(!cut || typeof cut.id!=='string' || !cut.id || ids.has(cut.id) || typeof cut.label!=='string' || typeof cut.reason!=='string' || !statuses.has(cut.status) || !Array.isArray(cut.ranges) || !cut.ranges.length)fail('Invalid review cut.');
      ids.add(cut.id);
      for(const range of cut.ranges) {
        const clip=range && bases.get(range.clipId);
        if(!clip || !Number.isFinite(range.sourceStart) || !Number.isFinite(range.sourceEnd) || range.sourceEnd<=range.sourceStart+EPS || range.sourceStart<begin(clip) || range.sourceEnd>finish(clip))fail('A review boundary falls outside its original segment.');
        if(!perClip.has(clip.id))perClip.set(clip.id,[]);
        perClip.get(clip.id).push({...range,cutId:cut.id});
        if(++count>100000)fail('Too many review ranges.');
      }
    }
    for(const ranges of perClip.values()) {
      ranges.sort((a,b)=>a.sourceStart-b.sourceStart || a.sourceEnd-b.sourceEnd);
      let previous=null;
      for(const range of ranges) {
        if(previous && range.sourceStart<previous.sourceEnd-EPS)fail('Review cuts overlap. Adjust or combine their boundaries before reviewing them separately.');
        previous=range;
      }
    }
    return bases;
  }
  function removals(project, bases=baseMap(project)) {
    const byClip=new Map(),byTrack=new Map();
    for(const cut of project.review.cuts.filter(active))for(const range of cut.ranges) {
      const clip=bases.get(range.clipId);
      if(!byClip.has(clip.id))byClip.set(clip.id,[]);
      byClip.get(clip.id).push({start:range.sourceStart,end:range.sourceEnd});
      if(!byTrack.has(clip.track))byTrack.set(clip.track,[]);
      byTrack.get(clip.track).push({start:clip.start+range.sourceStart-begin(clip),end:clip.start+range.sourceEnd-begin(clip)});
    }
    for(const [key,ranges] of byClip)byClip.set(key,C.mergeRanges(ranges));
    for(const [key,ranges] of byTrack) {
      const merged=C.mergeRanges(ranges),prefix=[0];
      for(const range of merged)prefix.push(prefix[prefix.length-1]+range.end-range.start);
      Object.defineProperty(merged,'removed',{value:prefix});byTrack.set(key,merged);
    }
    return {byClip,byTrack};
  }
  function mapTime(ranges,time) {
    if(!ranges?.length)return time;
    let lo=0,hi=ranges.length;
    while(lo<hi){const mid=(lo+hi)>>1;if(ranges[mid].end<=time)lo=mid+1;else hi=mid;}
    return time-ranges.removed[lo]-(lo<ranges.length?Math.max(0,time-ranges[lo].start):0);
  }
  function slice(clip,a,b,start,id) {
    const originalStart=begin(clip),result={...clip,id,sourceStart:clip.kind==='silence'?0:a,duration:b-a,start};
    if('fadeIn' in clip)result.fadeIn=Math.abs(a-originalStart)<EPS?clip.fadeIn:0;
    if('fadeOut' in clip)result.fadeOut=Math.abs(b-finish(clip))<EPS?clip.fadeOut:0;
    const normalized=C.normalizeClip(result);
    for(const key of ['fadeIn','fadeOut','gain'])if(key in result)result[key]=normalized[key];
    return result;
  }
  function derive(project) {
    const {byClip,byTrack}=removals(project),result=[];
    const collapsed=Array.isArray(project.sync?.collapsedRanges)?project.sync.collapsedRanges:[];
    const inserted=Array.isArray(project.sync?.insertedGaps)?project.sync.insertedGaps:[];
    const tracksMap=new Map(C.projectTracks(project).map(t=>[t.id,t]));
    for(const clip of project.review.baselineClips) {
      const spans=[];let cursor=begin(clip);
      for(const r of byClip.get(clip.id)||[]) {
        if(r.start>=cursor+MIN_CLIP_DURATION)spans.push([cursor,r.start]);
        cursor=Math.max(cursor,r.end);
      }
      if(cursor<=finish(clip)-MIN_CLIP_DURATION)spans.push([cursor,finish(clip)]);
      const trackMeta=tracksMap.get(clip.track);
      for(const [a,b] of spans) {
        let start;
        if(C.isSyncedTrack(project,clip.track)&&trackMeta&&Number.isFinite(trackMeta.syncOffset)&&!clip.manualPosition){
          const masterStart=a+trackMeta.syncOffset;
          start=Math.max(0,masterStart-C.collapsedBefore(collapsed,masterStart)+C.insertedBefore(inserted,masterStart));
        }else{
          const timeline=clip.start+a-begin(clip);
          start=C.isSyncedTrack(project,clip.track)?timeline:Math.max(0,mapTime(byTrack.get(clip.track),timeline));
        }
        result.push({...slice(clip,a,b,start,stableId(clip,a,b)),reviewBaselineClipId:clip.id,reviewSourceStart:a});
      }
    }
    return result;
  }
  function validate(project) {
    C.validate(withoutReview(project));
    if(project.review===undefined)return project;
    checkLedger(project);
    if(!same(project.clips,derive(project)))fail('The timeline no longer matches its cut review record. Restore the saved review project before changing its arrangement.');
    return project;
  }
  function rebuild(project) {
    checkLedger(project);
    const result=copy(project);result.clips=derive(result);
    C.validate(withoutReview(result));
    return result;
  }
  function mergeAnchors(ranges) {
    const groups=new Map();
    for(const r of ranges) { if(!groups.has(r.clipId))groups.set(r.clipId,[]);groups.get(r.clipId).push({start:r.sourceStart,end:r.sourceEnd}); }
    return [...groups].flatMap(([clipId,rr])=>C.mergeRanges(rr).map(r=>({clipId,sourceStart:r.start,sourceEnd:r.end})));
  }
  function anchorProposals(project,proposals) {
    if(!Array.isArray(proposals))fail('Cut proposals must be a list.');
    const cuts=[],bases=project.review?baseMap(project):new Map(project.clips.map(c=>[c.id,c]));
    const validTracks=C.validTrackIds(project);
    for(const proposal of proposals) {
      if(!proposal || !Array.isArray(proposal.ranges))fail('A cut proposal needs timeline ranges.');
      const anchors=[];
      for(const range of proposal.ranges) {
        if(!range || !Number.isFinite(range.start) || !Number.isFinite(range.end) || range.start<0 || range.end<=range.start || !Number.isInteger(range.track) || !validTracks.has(range.track) || (range.clipId!==undefined && typeof range.clipId!=='string'))fail('Invalid proposed timeline range.');
        for(const clip of project.clips) {
          if(clip.track!==range.track || (range.clipId!==undefined && range.clipId!==clip.id))continue;
          const a=Math.max(clip.start,range.start),b=Math.min(clip.start+clip.duration,range.end);
          if(b<=a+EPS)continue;
          const anchor=project.review?clip.reviewSourceStart:begin(clip);
          const clipId=project.review?clip.reviewBaselineClipId:clip.id,baseline=bases.get(clipId);
          // Arithmetic on a displayed decimal endpoint can overshoot its
          // original segment by one floating-point unit. Generated bounds
          // are intersections, so snap those results back inside the source.
          const bounded=t=>Math.max(begin(baseline),Math.min(finish(baseline),t));
          anchors.push({clipId,sourceStart:bounded(anchor+(a-clip.start)),sourceEnd:bounded(anchor+(b-clip.start))});
        }
      }
      if(!anchors.length)continue;
      cuts.push({id:C.uid(),label:typeof proposal.label==='string'?proposal.label:typeof proposal.text==='string'?proposal.text:'Selected audio',reason:typeof proposal.reason==='string'?proposal.reason:'Selected for review.',status:'pending',ranges:mergeAnchors(anchors)});
    }
    return cuts;
  }
  function create(project,proposals=[]) {
    validate(project);
    if(project.review!==undefined)fail('This project already has a cut review. Add a cut to the existing review.');
    const cuts=anchorProposals(project,proposals),result=copy(project);
    result.review={version:1,baselineClips:project.clips.map(c=>({...c})),cuts};
    return rebuild(result);
  }
  function add(project,proposals) {
    validate(project);
    if(project.review===undefined)return create(project,proposals);
    const cuts=anchorProposals(project,proposals),result=copy(project);
    result.review.cuts.push(...cuts);
    return rebuild(result);
  }
  function getCut(project,id) {
    const cut=project.review?.cuts.find(c=>c.id===id);
    if(!cut)fail('This review cut no longer exists.');
    return cut;
  }
  function setStatus(project,id,status) {
    validate(project);
    if(!statuses.has(status))fail('Invalid review status.');
    const result=copy(project);getCut(result,id).status=status;
    return rebuild(result);
  }
  function approveAll(project) {
    validate(project);
    const result=copy(project);
    if(!result.review)return result;
    for(const cut of result.review.cuts)if(cut.status==='pending')cut.status='approved';
    return rebuild(result);
  }
  function commit(project) {
    validate(project);
    const result=copy(withoutReview(project));
    for(const clip of result.clips){
      delete clip.reviewBaselineClipId;
      delete clip.reviewSourceStart;
    }
    return C.validate(result);
  }
  // Restored audio is searchable again, but already has a review decision.
  function conflictsWithRestored(project,range) {
    if(!project.review)return false;
    const clip=project.clips.find(c=>c.id===range.clipId);
    if(!clip)return false;
    const start=clip.reviewSourceStart+(range.start-clip.start);
    const end=clip.reviewSourceStart+(range.end-clip.start);
    return project.review.cuts.some(c=>c.status==='restored'&&c.ranges.some(r=>
      r.clipId===clip.reviewBaselineClipId&&r.sourceStart<end-EPS&&r.sourceEnd>start+EPS));
  }
  function updateBounds(project,id,start,end) {
    validate(project);
    const result=copy(project),cut=getCut(result,id);
    if(cut.ranges.length!==1)fail('Adjust each segment separately for a cut spanning multiple segments.');
    if(!Number.isFinite(start) || !Number.isFinite(end))fail('Review boundaries must be finite source times.');
    const changed=start!==cut.ranges[0].sourceStart || end!==cut.ranges[0].sourceEnd;
    cut.ranges[0].sourceStart=start;cut.ranges[0].sourceEnd=end;
    if(changed && cut.status==='approved')cut.status='pending';
    return rebuild(result);
  }
  function clear(project) {
    validate(project);
    const result=copy(project);
    if(result.review!==undefined) { result.clips=result.review.baselineClips.map(c=>({...c}));delete result.review; }
    return result;
  }
  function baselineTime(project,range) {
    if(typeof range==='string')range=getCut(project,range).ranges[0];
    const clip=baseMap(project).get(range.clipId);
    if(!clip)fail('The original review segment is missing.');
    return clip.start+range.sourceStart-begin(clip);
  }
  function cutInfo(project,id,{skipValidate=false}={}) {
    if(!skipValidate)validate(project);
    const cut=getCut(project,id),bases=baseMap(project),sources=new Map(project.sources.map(s=>[s.id,s]));
    const ranges=cut.ranges.map(r=> {
      const clip=bases.get(r.clipId);
      return {...r,sourceId:clip.sourceId,source:sources.get(clip.sourceId),track:clip.track,baselineStart:baselineTime(project,r),baselineEnd:baselineTime(project,r)+r.sourceEnd-r.sourceStart};
    });
    const {byTrack}=removals(project);
    const info={id:cut.id,label:cut.label,reason:cut.reason,status:cut.status,ranges,baselineTime:Math.min(...ranges.map(r=>r.baselineStart)),baselineEnd:Math.max(...ranges.map(r=>r.baselineEnd)),duration:ranges.reduce((sum,r)=>sum+r.sourceEnd-r.sourceStart,0),singleRange:ranges.length===1,track:ranges[0].track,editedTime:Math.min(...ranges.map(r=>C.isSyncedTrack(project,r.track)?r.baselineStart:mapTime(byTrack.get(r.track),r.baselineStart)))};
    if(ranges.length===1)Object.assign(info,{source:ranges[0].source,sourceStart:ranges[0].sourceStart,sourceEnd:ranges[0].sourceEnd});
    return info;
  }
  function preview(project,id,mode,context=1.5) {
    validate(project);
    if(!['original','edited'].includes(mode) || !Number.isFinite(context) || context<0)fail('Invalid review preview.');
    const temporary=copy(project),cut=getCut(temporary,id);
    cut.status=mode==='original'?'restored':'pending';
    const rendered=rebuild(temporary),bases=baseMap(rendered),{byTrack}=removals(rendered,bases);
    const spans=cut.ranges.map(r=> {
      const clip=bases.get(r.clipId),a=clip.start+r.sourceStart-begin(clip),b=clip.start+r.sourceEnd-begin(clip);
      if(C.isSyncedTrack(rendered,clip.track))return {start:a,end:b};
      return {start:mapTime(byTrack.get(clip.track),a),end:mapTime(byTrack.get(clip.track),b)};
    });
    const total=C.duration(rendered);
    let start=Math.max(0,Math.min(...spans.map(r=>r.start))-context),end=Math.min(total,Math.max(...spans.map(r=>r.end))+context);
    // Audition is not another edit. Extend a context boundary out of a fade
    // rather than resetting a partially heard ramp to full volume.
    for(let pass=0;pass<=rendered.clips.length && end>start+EPS;pass++) {
      const before=[start,end];
      for(const clip of rendered.clips) {
        const a=clip.start,b=a+clip.duration,fi=clip.fadeIn||0,fo=clip.fadeOut||0;
        if(start>a+EPS && start<a+fi-EPS)start=a;
        if(start>b-fo+EPS && start<b-EPS)start=b-fo;
        if(end>a+EPS && end<a+fi-EPS)end=a+fi;
        if(end>b-fo+EPS && end<b-EPS)end=b;
      }
      if(Math.abs(before[0]-start)<EPS && Math.abs(before[1]-end)<EPS)break;
    }
    if(end<=start+EPS)return {clips:[],duration:0};
    const clips=rendered.clips.flatMap(clip=> {
      const a=Math.max(start,clip.start),b=Math.min(end,clip.start+clip.duration);
      if(b<a+MIN_CLIP_DURATION)return [];
      const offset=a-clip.start;
      const result=slice(clip,begin(clip)+offset,begin(clip)+b-clip.start,a-start,clip.id+':preview');
      if('reviewSourceStart' in result)result.reviewSourceStart=clip.reviewSourceStart+offset;
      return [result];
    });
    return {clips,duration:clips.length?C.duration({clips}):0,timeOffset:start};
  }
  const api={create,add,setStatus,approveAll,commit,conflictsWithRestored,updateBounds,rebuild,clear,preview,validate,baselineTime,cutInfo};
  if(typeof module!=='undefined')module.exports=api;else root.StudioReview=api;
})(typeof window!=='undefined'?window:this);
