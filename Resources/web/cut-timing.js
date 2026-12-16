/* Acoustic veto for transcript-derived cuts. Activity cannot identify a word. */
(function(root) {
  'use strict';
  function assess(window, start, end) {
    const unavailable={ok:false,code:'unavailable',reason:'Could not verify this word against the recording. Select its boundaries in the waveform.'};
    if(!window || !Number.isFinite(window.start) || !Number.isFinite(window.step) || window.step<=0 || window.step>.02 || !Array.isArray(window.rms) || !window.rms.length || !window.rms.every(v=>Number.isFinite(v)&&v>=0) || !Number.isFinite(start) || !Number.isFinite(end) || end<=start || start<window.start-.001 || end>window.start+window.rms.length*window.step+.02)return unavailable;
    const sorted=[...window.rms].sort((a,b)=>a-b);
    // Compare with nearby speech, with an absolute floor for digital silence.
    // RMS uses the strongest channel, so stereo cancellation cannot hide speech.
    const threshold=Math.max(.000316,sorted[Math.floor((sorted.length-1)*.95)]*.15);
    const bins=window.rms.map((rms,i)=>({start:window.start+i*window.step,end:window.start+(i+1)*window.step,active:rms>=threshold}));
    const inside=bins.filter(b=>b.end>start&&b.start<end);
    let activeSeconds=0,first=null;
    for(const b of inside)if(b.active){activeSeconds+=Math.min(end,b.end)-Math.max(start,b.start);if(first===null)first=Math.max(start,b.start);}
    const duration=end-start,leadingQuiet=first===null?duration:first-start;
    const evidence={threshold,activeSeconds,activeFraction:activeSeconds/duration,leadingQuiet};
    if(activeSeconds<Math.min(.06,duration*.5)||activeSeconds/duration<.3)return {...evidence,ok:false,code:'quiet',reason:'Transcript timing lands mostly in quiet audio. Locate the spoken word in the waveform before cutting.'};
    if(leadingQuiet>.12)return {...evidence,ok:false,code:'before-onset',reason:'Transcript timing starts too far before speech begins. Locate the phrase onset in the waveform before cutting.'};
    return {...evidence,ok:true,code:'activity-present',reason:'Speech activity is present. Listen to verify the word and its boundaries.'};
  }
  // Project words use edited timeline seconds; PCM windows use source seconds.
  const clipByIdCache=new WeakMap(),sourceByIdCache=new WeakMap();
  function lookupClip(clips,clipId,track){
    let map=clipByIdCache.get(clips);
    if(map===undefined){
      if(Object.isFrozen(clips)){
        map=new Map();
        for(let i=0;i<clips.length;i++)map.set(clips[i].id,clips[i]);
      }else{
        map=null;
      }
      clipByIdCache.set(clips,map);
    }
    if(map){
      const hit=map.get(clipId);
      if(hit&&hit.track===track)return hit;
    }
    return clips.find(c=>c.id===clipId&&c.track===track);
  }
  function lookupSource(sources,sourceId){
    let map=sourceByIdCache.get(sources);
    if(map===undefined){
      if(Object.isFrozen(sources)){
        map=new Map();
        for(let i=0;i<sources.length;i++)map.set(sources[i].id,sources[i]);
      }else{
        map=null;
      }
      sourceByIdCache.set(sources,map);
    }
    if(map){
      const hit=map.get(sourceId);
      if(hit)return hit;
    }
    return sources.find(s=>s.id===sourceId);
  }
  function sourceRange(project,range) {
    const clip=lookupClip(project.clips,range.clipId,range.track);
    if(!clip||clip.kind==='silence'||range.start<clip.start-.000001||range.end>clip.start+clip.duration+.000001)return null;
    const source=lookupSource(project.sources,clip.sourceId);
    if(!source)return null;
    return {source,start:clip.sourceStart+range.start-clip.start,end:clip.sourceStart+range.end-clip.start};
  }
  const api={assess,sourceRange};
  if(typeof module!=='undefined')module.exports=api;else root.StudioCutTiming=api;
})(typeof window!=='undefined'?window:this);
