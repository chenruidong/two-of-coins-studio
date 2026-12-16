'use strict';
const I=StudioI18n, L=value=>I.text(value);
const C=StudioCore, R=StudioReview, T=StudioCutTiming, $=id=>document.getElementById(id), isNative=!!window.webkit?.messageHandlers?.studio;
let project={version:3,name:L('Untitled episode'),sources:[],clips:[]},undoStack=[],redoStack=[],selected=new Set(),selectedClip=null,range=null,anchor=null,time=0,playing=false,scale=12,tool='select',filterLabels=new Set(),showFillers=false,words=[],matches=[],fillerMatches=[],allFillerMatches=[],lockedMatchCount=0,dirty=false,busy=false,activeSource=null,pendingTranscribe=null;
let modelStatus=null,modelChoice=null,modelError='';
let displayLanguage='en',languageChanging=false;
let copiedClip=null,activeTrack=0,selectedReviewId=null,sidebarMode='transcript',previewPlayback=null,activePlaybackId=null;
let renderedTracksSignature='single',renderedLabelsSignature='',speakerFilter='all',msDraft={speakers:[],reference:null,music:[],method:'clap',clapWindow:600,results:null,trimPreRoll:false};
let pendingDeleteTrackId=null,addTrackDraft={type:'voice',name:'',nameEdited:false,source:null,reference:null};
const COLLAPSED_LANE_HEIGHT=40;
let monitorState=new Map();
let collapsedTracks=new Set();
let projectDir=null,pendingMagicEdit=false,localVol=null,autoSaveTimer=null,pendingHistoryEntry=null,lastSyncDetails=null,recentProjects=[],lastSavedAt='',syncingHScroll=false,clipGainSnapshot=null;
let requestId=0,pending=new Map(),toastTimer,renderQueued=false,playbackEpoch=0,playPending=false,wantsPlayback=false,transcriptRevision=0,fillerCacheRevision=-1;
function native(action,payload={}) {if(!isNative)return Promise.reject(Error(L('Open the macOS app to use audio, transcription, and project files.')));return new Promise((resolve,reject)=>{const id=String(++requestId);pending.set(id,{resolve,reject});window.webkit.messageHandlers.studio.postMessage({id,action,payload});});}
window.nativeResult=(id,result,error)=>{const p=pending.get(String(id));if(!p)return;pending.delete(String(id));if(error)p.reject(Error(typeof error==='string'?error:error.message||JSON.stringify(error)));else p.resolve(result);};
window.nativeEvent=(name,data)=>{
  if(name==='playback'){
    if(!wantsPlayback||data.playbackId!==activePlaybackId||(playPending&&!data.playing))return;
    const duration=previewPlayback?previewPlayback.duration:C.duration(project),position=Math.min(duration,Math.max(0,data.time||0));
    if(previewPlayback)previewPlayback.time=position;else time=position;
    playing=!!data.playing;if(!playing&&position>=duration-.02)wantsPlayback=false;updatePlayback();
  }
  if(name==='command'){if(data.command==='new'){newProject();return;}if(data.command==='saveAs'){saveCurrentProject(true);return;}if(['undo','redo'].includes(data.command)&&document.activeElement?.matches('input,textarea')){document.execCommand(data.command);return;}const ids={import:'import',open:'open',save:'save',export:'export',undo:'undo',redo:'redo',copy:'copy',paste:'paste'};if(ids[data.command])$(ids[data.command]).click();}
  if(name==='projectOpened')loadProject(data);
  if(name==='error')fail(Error(data.message||L('Could not open project.')));
  if(['transcriptionProgress','modelProgress','importProgress','exportProgress','syncProgress','preprocessProgress'].includes(name)){
    $('progressValue').value=data.progress??data.fraction??0;
    const detail=data.message||data.detail||data.name||((data.progress!=null)?Math.round(data.progress*100)+'%':'Working locally on your Mac…');
    ui($('progressDetail'),detail);
    if(name==='syncProgress'&&$('multiSpeakerDialog')?.open)ui($('msSyncStatus'),detail);
    if(name==='syncProgress'&&$('addTrackDialog')?.open)ui($('addTrackStatus'),detail);
  }
};
function escape(s){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function fmt(t,precise=false){t=Math.max(0,t||0);const ticks=precise?Math.round(t*100):Math.floor(t)*100,min=Math.floor(ticks/6000),sec=Math.floor(ticks/100)%60;return String(min).padStart(2,'0')+':'+String(sec).padStart(2,'0')+(precise?'.'+String(ticks%100).padStart(2,'0'):'');}
function ui(element,value){element.dataset.uiText=String(value??'');element.textContent=L(value);}
function toast(message,persistent=false){clearTimeout(toastTimer);ui($('toast'),message);$('toast').classList.toggle('error',!!persistent);$('toast').hidden=false;if(!persistent)toastTimer=setTimeout(()=>$('toast').hidden=true,6000);}
function isCancelled(e){const m=String(e?.message||'').trim();return m==='Cancelled.'||m===L('Cancelled.');}
function fail(e,persistent=false){if(!isCancelled(e))toast(e.message,persistent);}
function formatClock(iso){
  if(!iso)return '';
  const d=new Date(iso);
  if(Number.isNaN(d.getTime()))return '';
  return String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');
}
function updateSaveBadge(){
  const btn=$('saveState');
  if(!btn)return;
  if(dirty)ui(btn,'Unsaved changes');
  else if(projectDir&&lastSavedAt)ui(btn,'Auto-saved · '+lastSavedAt);
  else if(projectDir)ui(btn,'Auto-saved');
  else if(!project.sources.length&&!project.clips.length)ui(btn,'New project');
  else ui(btn,'Saved locally');
  btn.title=projectDir?`${L('Open project folder in Finder')}: ${projectDir}`:L('Open project folder in Finder');
}
function setDirty(value=true){
  dirty=value;
  updateSaveBadge();
  if(isNative)native('dirtyState',{dirty,title:project.name}).catch(()=>{});
}
function snapshot(){return JSON.parse(JSON.stringify(project));}
function checkpoint(action='edit',summary='',details=null){
  undoStack.push(snapshot());
  if(undoStack.length>60)undoStack.shift();
  redoStack=[];
  pendingHistoryEntry={action,summary:summary||action,timestamp:new Date().toISOString(),...(details?{details}:{})};
  stop();
}
function currentUiState(){
  return {time,scale,activeTrack,speakerFilter,filterLabels:[...filterLabels]};
}
function scheduleAutoSave(immediate=false){
  if(!isNative||(!project.sources.length&&!project.clips.length))return;
  clearTimeout(autoSaveTimer);
  if(immediate)return flushAutoSave();
  autoSaveTimer=setTimeout(()=>{flushAutoSave();},450);
}
async function flushAutoSave(forceTranscripts=false){
  if(!isNative||(!project.sources.length&&!project.clips.length))return null;
  const entry=pendingHistoryEntry;
  const syncDet=lastSyncDetails;
  pendingHistoryEntry=null;
  lastSyncDetails=null;
  try{
    const res=await native('autoSaveProject',{project,uiState:currentUiState(),historyEntry:entry,syncDetails:syncDet,forceWriteTranscripts:forceTranscripts});
    if(res&&(res.path||res.directory||res.savedAt)){
      if(res.directory)projectDir=res.directory;
      lastSavedAt=formatClock(res.savedAt)||lastSavedAt;
      setDirty(false);
    }
    return res;
  }catch(_){return null;}
}
async function ensureProjectDirForSources(){
  if(!isNative||projectDir)return projectDir;
  try{
    const res=await native('ensureProjectDir',{name:project.name});
    if(res?.directory){projectDir=res.directory;updateSaveBadge();}
    return projectDir;
  }catch(_){return null;}
}
function renderRecentProjects(){
  const box=$('recentProjects'),list=$('recentProjectsList');
  if(!box||!list)return;
  const items=(recentProjects||[]).slice(0,8);
  box.hidden=!items.length;
  list.innerHTML=items.map(p=>`<button type="button" class="recent-item" data-recent-path="${escape(p.path)}"><b>${escape(p.name)}</b><small>${escape(p.mode==='multispeaker'?L('Multi-speaker'):L('Single'))} · ${escape(formatClock(p.updatedAt)||p.updatedAt.slice(0,10))}</small></button>`).join('');
}
function refreshRecentProjects(){
  if(!isNative)return;
  native('listRecentProjects').then(r=>{recentProjects=r?.projects||[];renderRecentProjects();}).catch(()=>{});
}
function changed(autoSaveImmediate=false){
  setDirty();
  time=Math.min(time,C.duration(project));
  clearSelection();
  render();
  scheduleAutoSave(autoSaveImmediate);
}
function clearSelection(){if(previewPlayback)stop();selected.clear();selectedClip=null;range=null;anchor=null;}
function restore(snapshot){closeWordContextMenu();stop();timingIssues=[];renderTimingNotice();const reviewing=!!project.review;project=JSON.parse(JSON.stringify(snapshot));if(reviewing!==!!project.review)sidebarMode=project.review?'review':'transcript';localVol=null;clearSelection();setDirty();time=Math.min(time,C.duration(project));render();scheduleAutoSave(false);}
function history(back){const from=back?undoStack:redoStack,to=back?redoStack:undoStack;if(!from.length||busy)return;to.push(snapshot());restore(from.pop());}
function work(title,cancellable=false){stop();clearTimeout(toastTimer);$('toast').hidden=true;busy=true;ui($('progressTitle'),title);ui($('progressDetail'),'Working locally on your Mac…');$('progressValue').removeAttribute('value');$('cancelWork').hidden=!cancellable;$('progress').hidden=false;renderControls();}
function finished(){busy=false;$('progress').hidden=true;renderControls();}
async function importAudio(){if(busy||arrangementBlocked())return;work('Importing audio');try{const r=await native('importAudio');const sources=Array.isArray(r)?r:r.sources||[];if(sources.length){await ensureProjectDirForSources();checkpoint('import','Imported '+sources.map(s=>s.name).join(', '),{sources:sources.map(s=>s.name)});if(C.isSyncLocked(project)){for(const s of sources)project.sources.push(s);activeSource=sources[0].id;changed(true);toast(sources.length===1?'Imported to library. Add to an unlocked Music track if needed.':sources.length+' recordings imported to library.');}else{const ensured=C.ensureProjectTracks(project);let voiceTrack=ensured.tracks.find(t=>t.role==='speaker');if(!voiceTrack){const vid=C.nextTrackId(ensured.tracks);voiceTrack={id:vid,name:'Voice',role:'speaker',color:C.DEFAULT_COLORS[0],muted:false,solo:false,gain:1,includeInExport:true};ensured.tracks.unshift(voiceTrack);project=ensured;renderedTracksSignature='';renderedLabelsSignature='';}for(const s of sources){project.sources.push(s);project.clips.push({id:C.uid(),sourceId:s.id,sourceStart:0,duration:s.duration,start:Math.max(0,...project.clips.filter(c=>c.track===voiceTrack.id).map(c=>c.start+c.duration)),track:voiceTrack.id});}activeSource=sources[0].id;activeTrack=voiceTrack.id;changed(true);fit();toast(sources.length===1?'Recording imported. Ready to transcribe.':sources.length+' recordings imported.');}}}catch(e){fail(e);}finally{finished();}}
function musicStartFor(trackId,duration,preferred=time){
  const existing=project.clips.filter(c=>c.track===trackId);
  const start=Math.max(0,Number.isFinite(preferred)?preferred:0);
  if(!existing.some(c=>c.start<start+duration-0.000001&&c.start+c.duration>start+0.000001))return start;
  return Math.max(0,...existing.map(c=>c.start+c.duration));
}
async function importMusic(){
  if(busy||arrangementBlocked())return;
  work('Importing music');
  try{
    const r=await native('importAudio');
    const sources=Array.isArray(r)?r:r.sources||[];
    if(sources.length){
      await ensureProjectDirForSources();
      checkpoint('import_music','Imported music: '+sources.map(s=>s.name).join(', '),{sources:sources.map(s=>s.name)});
      const prevTrackCount=tracksList().length;
      const ensured=C.ensureMusicTrack(project);
      project=ensured.project;
      const musicTrackId=ensured.trackId;
      let firstClipId=null,cursor=null;
      for(const s of sources){
        project.sources.push(s);
        const start=cursor==null?musicStartFor(musicTrackId,s.duration,time):cursor;
        const clip={id:C.uid(),sourceId:s.id,sourceStart:0,duration:s.duration,start,track:musicTrackId};
        project.clips=C.placeOnFreeTrack(project.clips,clip,start,musicTrackId);
        if(!firstClipId)firstClipId=clip.id;
        cursor=start+s.duration;
      }
      activeSource=sources[0].id;
      activeTrack=musicTrackId;
      if(tracksList().length!==prevTrackCount){renderedTracksSignature='';renderedLabelsSignature='';}
      setDirty();time=Math.min(time,C.duration(project));clearSelection();selectedClip=firstClipId;render();scheduleAutoSave(true);
      toast(sources.length===1?'Music imported to unlocked track. Drag it freely on the timeline.':sources.length+' music tracks imported. Drag them freely on the timeline.');
    }
  }catch(e){fail(e);}finally{finished();}
}
function addSource(id,track){
  if(busy||arrangementBlocked())return;
  const s=project.sources.find(x=>x.id===id);if(!s)return;
  let targetTrack=track;
  let addedTrack=false;
  if(track==='music'){
    const prevCount=tracksList().length;
    const ensured=C.ensureMusicTrack(project);
    targetTrack=ensured.trackId;
    addedTrack=ensured.project.tracks.length!==prevCount;
    if(C.isSyncedTrack(ensured.project,targetTrack)){toast('Sync lock is active. Synced tracks cannot receive inserted clips.');return;}
    checkpoint('add_source','Added '+s.name+' to music track');
    project=ensured.project;
  }else if(track==='voice'){
    const next=C.ensureProjectTracks(project);
    let voice=next.tracks.find(t=>t.role==='speaker');
    if(!voice){
      const vid=C.nextTrackId(next.tracks);
      voice={id:vid,name:'Voice',role:'speaker',color:C.DEFAULT_COLORS[0],muted:false,solo:false,gain:1,includeInExport:true};
      next.tracks.unshift(voice);
      addedTrack=true;
    }
    targetTrack=voice.id;
    if(C.isSyncedTrack(next,targetTrack)){toast('Sync lock is active. Synced tracks cannot receive inserted clips.');return;}
    checkpoint('add_source','Added '+s.name+' to timeline');
    project=next;
  }else{
    if(C.isSyncedTrack(project,targetTrack)){toast('Sync lock is active. Synced tracks cannot receive inserted clips.');return;}
    checkpoint('add_source','Added '+s.name+' to timeline');
  }
  const free=C.isFreeTrack(project,targetTrack);
  const start=free?musicStartFor(targetTrack,s.duration,time):Math.max(0,...project.clips.filter(c=>c.track===targetTrack).map(c=>c.start+c.duration));
  const clip={id:C.uid(),sourceId:id,sourceStart:0,duration:s.duration,start,track:targetTrack};
  if(free)project.clips=C.placeOnFreeTrack(project.clips,clip,start,targetTrack);
  else project.clips.push(clip);
  if(addedTrack){renderedTracksSignature='';renderedLabelsSignature='';}
  activeTrack=targetTrack;
  changed();
}
function arrangementBlocked(){
  if(!project.review)return false;
  toast('Finish review to rearrange clips.');return true;
}
function tracksList(){return C.projectTracks(project);}
function trackOf(id){return tracksList().find(t=>t.id===id);}
function monitorOf(trackId){
  const cur=monitorState.get(trackId);
  return cur?{solo:Boolean(cur.solo),muted:Boolean(cur.muted),gain:Number.isFinite(cur.gain)?cur.gain:1}:{solo:false,muted:false,gain:1};
}
function setMonitor(trackId,patch){
  const next={...monitorOf(trackId),...patch};
  if(!next.solo&&!next.muted&&Math.abs(next.gain-1)<0.0001)monitorState.delete(trackId);
  else monitorState.set(trackId,next);
  return next;
}
function refreshLivePlaybackForMonitor(){
  if(!(playing||playPending))return;
  if(previewPlayback){
    playReview(previewPlayback.mode);
    return;
  }
  const playable=C.renderableClips(project,{forExport:false,monitor:monitorState});
  if(!playable.length){stop();toast('All tracks are muted for playback.');return;}
  startPlayback(playable,time);
}
function isTrackCollapsed(trackId){
  return collapsedTracks.has(trackId);
}
function visualLanes(){
  const tracks=tracksList();
  if(!C.isMultiSpeaker(project)){
    return tracks.filter(t=>t.role!=='reference').map(t=>{
      const collapsed=isTrackCollapsed(t.id);
      if(collapsed)return {kind:'track',id:t.id,track:t,collapsed:true,height:COLLAPSED_LANE_HEIGHT,labelHeight:COLLAPSED_LANE_HEIGHT+14,waveHeight:18};
      const isMusic=t.role==='music';
      const height=isMusic?78:128;
      return {kind:'track',id:t.id,track:t,collapsed:false,height,labelHeight:height+14,waveHeight:isMusic?34:52};
    });
  }
  const lanes=[];
  const speakers=tracks.filter(t=>t.role==='speaker');
  // Hide Zoom/reference tracks from the timeline; they remain in sync metadata.
  const others=tracks.filter(t=>t.role!=='speaker'&&t.role!=='reference');
  for(const t of speakers){
    const collapsed=isTrackCollapsed(t.id);
    const height=collapsed?COLLAPSED_LANE_HEIGHT:112;
    lanes.push({kind:'track',id:t.id,track:t,collapsed,height,labelHeight:height+10,waveHeight:collapsed?18:42});
  }
  for(const t of others){
    const collapsed=isTrackCollapsed(t.id);
    const height=collapsed?COLLAPSED_LANE_HEIGHT:78;
    lanes.push({kind:'track',id:t.id,track:t,collapsed,height,labelHeight:height+10,waveHeight:collapsed?18:34});
  }
  return lanes;
}
function syncEditOptions(){const tracks=tracksList();return {validTracks:C.validTrackIds(project),lockedTracks:new Set(tracks.filter(t=>C.isSyncedTrack(project,t.id)).map(t=>t.id)),freeTracks:new Set(tracks.filter(t=>t.role==='music').map(t=>t.id))};}
function laneMetrics(trackId){
  const lanes=visualLanes();
  const multi=C.isMultiSpeaker(project);
  const gap=multi?10:14;
  let top=32;
  for(let i=0;i<lanes.length;i++){
    const l=lanes[i];
    if(l.id===trackId)return {top,height:l.height,waveHeight:l.waveHeight,collapsed:l.collapsed};
    top+=l.height+gap;
  }
  return {top:32,height:multi?112:128,waveHeight:multi?42:52,collapsed:false};
}
function gainLabel(g){
  const v=Number.isFinite(g)?g:1;
  return Math.round(v*100)+'%';
}
function gainDbLabel(g){
  const v=Number.isFinite(g)?g:1;
  if(v<=0.0001)return '-∞ dB';
  const db=20*Math.log10(v);
  return (db>=0?'+':'')+db.toFixed(1)+' dB';
}
function collapseButtonHtml(id,collapsed){
  const title=L(collapsed?'Expand track':'Collapse track');
  return `<button class="track-collapse-btn" data-collapse-track="${escape(String(id))}" aria-expanded="${!collapsed}" title="${escape(title)}">${collapsed?'▸':'▾'}</button>`;
}
function deleteTrackButtonHtml(id){
  const title=L('Delete track');
  return `<button class="track-ms-btn delete-track" data-delete-track="${escape(String(id))}" title="${escape(title)}" aria-label="${escape(title)}"><svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4h11M6 4V2.5h4V4M4.5 4l.7 9.5h5.6l.7-9.5"/></svg></button>`;
}
function renderTrackLabels(tracks,multi){
  const lanes=visualLanes();
  const labelSig=JSON.stringify(lanes.map(l=>({id:l.track.id,name:l.track.name,role:l.track.role,color:l.track.color,muted:!!l.track.muted,monSolo:monitorOf(l.track.id).solo,collapsed:l.collapsed,locked:C.isSyncedTrack(project,l.track.id),local:localVol?.trackId===l.track.id,active:l.track.id===activeTrack})))+':'+multi+':'+displayLanguage;
  if(labelSig===renderedLabelsSignature){
    for(const t of tracks){
      const row=document.querySelector?.(`[data-track-label="${t.id}"]`);
      if(!row)continue;
      row.classList?.toggle?.('active-track',t.id===activeTrack);
      const slider=row.querySelector?.(`[data-track-gain="${t.id}"]`);
      const pctInput=row.querySelector?.(`[data-track-gain-input="${t.id}"]`);
      const pctStr=String(Math.round((t.gain??1)*100));
      if(slider)slider.value=pctStr;
      if(pctInput&&document.activeElement!==pctInput)pctInput.value=pctStr;
    }
    return;
  }
  renderedLabelsSignature=labelSig;
  const labels=$('trackLabels');
  const muteTitle=L('Mute track (affects playback & export)');
  const monSoloTitle=L('Playback only: solo this channel (does not affect export)');
  const localVolTitle=L('Local volume window');
  const gainAria=L('Track volume');
  const gainTitle=L('Global track volume (double-click to reset)');
  const gainInputAria=L('Track volume percent');
  const gainInputTitle=L('Type track volume percent (0–400%)');
  if(!multi){
    labels.innerHTML='<div class="track-label-row header-spacer"></div>'+lanes.map((l,idx)=>{
      const t=l.track,g=Number.isFinite(t.gain)?t.gain:1,pct=Math.round(g*100),lvActive=localVol?.trackId===t.id,mon=monitorOf(t.id),isActive=t.id===activeTrack;
      const controls=`<div class="track-ms-controls"><button class="track-ms-btn mute ${t.muted?'active':''}" data-mute="${t.id}" title="${escape(muteTitle)}">M</button><button class="track-ms-btn monitor-solo ${mon.solo?'active':''}" data-monitor-solo="${t.id}" aria-pressed="${mon.solo}" title="${escape(monSoloTitle)}">🎧</button>${l.collapsed?'':`<button class="track-ms-btn local-vol ${lvActive?'active':''}" data-local-vol="${t.id}" title="${escape(localVolTitle)}">◫</button>`}${deleteTrackButtonHtml(t.id)}</div>`;
      if(l.collapsed){
        return `<div class="track-label-row single-row collapsed-row ${isActive?'active-track':''}" style="height:${l.labelHeight}px" data-track-label="${t.id}"><div class="track-label-top">${collapseButtonHtml(t.id,true)}<b>${escape(L(t.name))}</b>${controls}</div></div>`;
      }
      return `<div class="track-label-row single-row ${isActive?'active-track':''}" style="height:${l.labelHeight}px" data-track-label="${t.id}"><div class="track-label-top">${collapseButtonHtml(t.id,false)}<span>0${idx+1}</span><b>${escape(L(t.name))}</b></div>${controls}<div class="track-gain-row"><input type="range" class="track-gain-slider" min="0" max="300" step="1" value="${Math.min(300,pct)}" data-track-gain="${t.id}" aria-label="${escape(gainAria)}" title="${escape(gainTitle)}"><span class="track-gain-input-wrap"><input type="number" class="track-gain-input" min="0" max="400" step="1" value="${pct}" data-track-gain-input="${t.id}" aria-label="${escape(gainInputAria)}" title="${escape(gainInputTitle)}"><span class="track-gain-unit">%</span></span></div></div>`;
    }).join('');
    return;
  }
  labels.innerHTML='<div class="track-label-row header-spacer"></div>'+lanes.map(l=>{
    const t=l.track,locked=C.isSyncedTrack(project,t.id),g=Number.isFinite(t.gain)?t.gain:1,pct=Math.round(g*100),lvActive=localVol?.trackId===t.id,mon=monitorOf(t.id),isActive=t.id===activeTrack;
    const controls=`<div class="track-ms-controls"><button class="track-ms-btn mute ${t.muted?'active':''}" data-mute="${t.id}" title="${escape(muteTitle)}">M</button><button class="track-ms-btn monitor-solo ${mon.solo?'active':''}" data-monitor-solo="${t.id}" aria-pressed="${mon.solo}" title="${escape(monSoloTitle)}">🎧</button>${l.collapsed?'':`<button class="track-ms-btn local-vol ${lvActive?'active':''}" data-local-vol="${t.id}" title="${escape(localVolTitle)}">◫</button>`}${deleteTrackButtonHtml(t.id)}</div>`;
    if(l.collapsed){
      return `<div class="track-label-row collapsed-row ${isActive?'active-track':''}" style="height:${l.labelHeight}px" data-track-label="${t.id}"><div class="track-label-top">${collapseButtonHtml(t.id,true)}<span class="track-color-dot" style="background:${escape(t.color||'#87b9c8')}"></span><span class="track-name" title="${escape(t.name)}">${escape(t.name)}</span>${controls}</div></div>`;
    }
    return `<div class="track-label-row ${isActive?'active-track':''}" style="height:${l.labelHeight}px" data-track-label="${t.id}"><div class="track-label-top">${collapseButtonHtml(t.id,false)}<span class="track-color-dot" style="background:${escape(t.color||'#87b9c8')}"></span><span class="track-name" title="${escape(t.name)}">${escape(t.name)}</span>${locked?'<span class="track-badge" title="'+escape(L('Sync locked'))+'">🔒</span>':''}${t.role==='music'?'<span class="track-badge music" title="'+escape(L('Unlocked music track · drag freely'))+'">♫</span>':''}</div>${controls}<div class="track-gain-row"><input type="range" class="track-gain-slider" min="0" max="300" step="1" value="${Math.min(300,pct)}" data-track-gain="${t.id}" aria-label="${escape(gainAria)}" title="${escape(gainTitle)}"><span class="track-gain-input-wrap"><input type="number" class="track-gain-input" min="0" max="400" step="1" value="${pct}" data-track-gain-input="${t.id}" aria-label="${escape(gainInputAria)}" title="${escape(gainInputTitle)}"><span class="track-gain-unit">%</span></span></div></div>`;
  }).join('');
}
function renderTracksLayout(){
  const multi=C.isMultiSpeaker(project),tracks=tracksList(),lanes=visualLanes();
  const visibleTracks=tracks.filter(t=>t.role!=='reference');
  const sig=(multi?'multi:':'single:')+JSON.stringify(lanes.map(l=>({id:l.track.id,name:l.track.name,role:l.track.role,color:l.track.color,muted:!!l.track.muted,collapsed:l.collapsed,locked:C.isSyncedTrack(project,l.track.id)})));
  const tc=document.querySelector?.('.tracks-container');if(tc)tc.classList.toggle('multispeaker',multi);
  renderTrackLabels(visibleTracks,multi);
  if(sig===renderedTracksSignature){
    for(const lane of document.querySelectorAll('.lane'))lane.classList?.toggle?.('active-track',Number(lane.dataset.track)===activeTrack);
    return;
  }
  renderedTracksSignature=sig;
  $('editTrack').innerHTML=visibleTracks.map(t=>`<option value="${t.id}">${escape(multi?t.name:L(t.name))}</option>`).join('');
  if(!visibleTracks.some(t=>t.id===activeTrack))activeTrack=visibleTracks[0]?.id??0;
  $('editTrack').value=String(activeTrack);
  renderTrackLabels(visibleTracks,multi);
  const speakers=tracks.filter(t=>t.role==='speaker');
  $('speakerFilterRow').hidden=!multi||speakers.length<2;
  $('speakerFilter').innerHTML=`<option value="all">${escape(L('All speakers'))}</option>`+speakers.map(t=>`<option value="${t.id}">${escape(t.name)}</option>`).join('');
  if(speakerFilter!=='all'&&!speakers.some(t=>String(t.id)===speakerFilter))speakerFilter='all';
  $('speakerFilter').value=speakerFilter;
  const timeline=$('timeline');
  const gap=multi?10:14;
  for(const old of [...document.querySelectorAll('.lane')])old.remove?.();
  for(const l of lanes){
    const t=l.track;
    const lane=document.createElement('div');
    if(!multi){
      lane.className='lane'+(t.role==='music'?' music-lane':'')+(l.collapsed?' collapsed-lane':'')+(t.muted?' muted-lane':'')+(t.id===activeTrack?' active-track':'');
    }else{
      lane.className='lane'+(t.role==='music'?' music-lane':'')+(l.collapsed?' collapsed-lane':'')+(t.muted?' muted-lane':'')+(t.id===activeTrack?' active-track':'');
    }
    lane.dataset.track=String(t.id);
    if(l.collapsed)lane.style.height=l.height+'px';
    timeline.insertBefore?.(lane,$('insertionMarker'));
  }
  timeline.style.height=Math.max(120,32+lanes.reduce((sum,l)=>sum+l.height+gap,0))+'px';
}
function renderControls(){
  const reviewing=!!project.review,syncLocked=C.isSyncLocked(project),activeSynced=C.isSyncedTrack(project,activeTrack),hasSelection=selected.size||selectedClip||range;
  const hasUnlockedTrack=tracksList().some(t=>!C.isSyncedTrack(project,t.id));
  const selectedClipObj=project.clips.find(c=>c.id===selectedClip);
  const selectedClipSynced=selectedClipObj?C.isSyncedTrack(project,selectedClipObj.track):activeSynced;
  if(syncLocked&&!hasUnlockedTrack&&tool==='move'){tool='select';$('selectTool').classList.add('active');$('moveTool').classList.remove('active');}
  $('syncLockBar').hidden=!syncLocked;
  $('trimPreRoll').hidden=!syncLocked||!tracksList().some(t=>t.role==='speaker'&&t.syncOffset>0.01);
  $('openSyncDialog').disabled=busy||reviewing;
  $('trimPreRoll').disabled=busy||reviewing;
  $('collapseDeadAir').disabled=busy||reviewing||!syncLocked;
  $('undo').disabled=busy||!undoStack.length;$('redo').disabled=busy||!redoStack.length;
  $('delete').disabled=busy||!hasSelection;$('reviewSelection').disabled=busy||!hasSelection;
  $('delete').title=reviewing?L('Add selection to cut review · Delete'):L('Delete selection · Delete');
  const selectedOnActive=selectedClip?project.clips.find(c=>c.id===selectedClip&&c.track===activeTrack):null;
  const canSplitActive=selectedOnActive
    ?(time>selectedOnActive.start+.001&&time<selectedOnActive.start+selectedOnActive.duration-.001)
    :project.clips.some(c=>c.track===activeTrack&&time>c.start+.001&&time<c.start+c.duration-.001);
  $('split').disabled=busy||reviewing||!canSplitActive;
  $('splitGap').disabled=busy||reviewing||!project.clips.some(c=>trackOf(c.track)?.role==='speaker');
  $('copy').disabled=busy||!selectedClip;$('paste').disabled=busy||reviewing||!copiedClip||activeSynced;
  $('silence').disabled=busy||reviewing||activeSynced;
  $('applyPosition').disabled=busy||reviewing||selectedClipSynced;
  $('moveTool').disabled=busy||reviewing||!hasUnlockedTrack;
  for(const id of ['applyEffects','import','importMusic','emptyImport','multiSpeakerSetup','emptyMultiSpeaker','addTrack'])$(id).disabled=busy||reviewing;
  for(const el of document.querySelectorAll('[data-delete-track]'))el.disabled=busy||reviewing;
  $('play').disabled=busy||(!project.clips.length&&!previewPlayback);$('export').disabled=busy||!project.clips.length;
  $('modelManage').disabled=busy;
  $('preprocessBtn').disabled=busy||reviewing||!project.sources.length;
  $('magicEdit').disabled=busy||reviewing;
  const ap=project.audioProcessing;
  $('preprocessPill').hidden=!ap?.perSource;
  if(ap?.perSource){
    $('preprocessPill').classList.toggle('bypassed',!ap.enabled);
    ui($('preprocessPill'),ap.enabled?'Processed':'Original');
  }
  for(const id of ['open','save','saveAs','transcribe'])if($(id))$(id).disabled=busy||(id==='transcribe'&&!project.sources.length);
  $('bulkDelete').disabled=busy||!matches.length;
  $('bulkRemoveNow').disabled=busy||reviewing||!matches.length;
  $('bulkRemoveNow').title=reviewing?L('Finish review to remove matches directly.') : L('Remove matches with verified timing. Undo with ⌘Z.');
  $('subtitleFormat').disabled=busy||!words.length;
  $('exportSubtitles').disabled=busy||!words.length;
  ui($('timelineGuide'),reviewing?(syncLocked?'Review cuts remove audio in place without shifting tracks.':'Review cuts close gaps on their track.'):syncLocked?(hasUnlockedTrack?'Sync locked on speakers; drag music freely.':'Sync locked: deleting removes audio in place without shifting tracks.'):'Drag a title to insert between segments.');
  for(const el of document.querySelectorAll('[data-add]'))el.disabled=busy||reviewing||(el.dataset.add!=='music'&&C.isSyncedTrack(project,Number(el.dataset.add)));
  const cut=project.review?.cuts.find(c=>c.id===selectedReviewId),single=cut?.ranges.length===1;
  for(const id of ['reviewOriginal','reviewEdited','reviewRestore','reviewApprove'])$(id).disabled=busy||!cut||(id==='reviewApprove'&&cut.status==='approved');
  for(const id of ['reviewStart','reviewEnd','reviewApplyBounds'])$(id).disabled=busy||!single;
  for(const button of document.querySelectorAll('[data-boundary]'))button.disabled=busy||!single;
  $('reviewClear').disabled=$('reviewCommit').disabled=busy||!reviewing;
  const pendingCuts=project.review?.cuts.filter(c=>c.status==='pending').length||0;
  $('reviewApproveAll').disabled=busy||!pendingCuts;
  if(C.isMultiSpeaker(project)){
    const spCount=tracksList().filter(t=>t.role==='speaker'&&!t.muted).length;
    const hasMusic=tracksList().some(t=>t.role==='music'&&!t.muted&&project.clips.some(c=>c.track===t.id));
    const hasRef=tracksList().some(t=>t.role==='reference'&&t.includeInExport===false);
    $('exportMultiNotice').hidden=false;
    const base=hasMusic?`Merges ${spCount} speaker track${spCount===1?'':'s'} and Music into one combined audio file.`:`Merges ${spCount} speaker track${spCount===1?'':'s'} into one combined audio file.`;
    ui($('exportMultiNotice'),hasRef?base+' Reference track is excluded.':base);
  }else{$('exportMultiNotice').hidden=true;}
  $('exportReviewNotice').hidden=!pendingCuts;ui($('exportReviewNotice'),`Includes ${pendingCuts} pending cut${pendingCuts===1?'':'s'}. Approve or restore them in Cut review before exporting.`);
  $('exportConfirm').disabled=busy||pendingCuts>0;
  updateReviewPlayback();
}
function renderSources(){
  ui($('sourceCount'),project.sources.length);
  const multi=C.isMultiSpeaker(project),voiceTrack=tracksList().find(t=>t.role==='speaker'),musicTrack=tracksList().find(t=>t.role==='music');
  $('sources').innerHTML=project.sources.map(s=>`<div class="source ${activeSource===s.id?'selected':''}" data-source="${escape(s.id)}"><div class="source-top"><span class="source-symbol">≋</span><div class="source-name"><b title="${escape(s.name)}">${escape(s.name)}</b><small>${fmt(s.duration)} · ${L(s.channels===1?'Mono':'Stereo')}</small></div></div><div class="source-controls">${multi?`<button data-add="${musicTrack?musicTrack.id:'music'}">${L('＋ Music')}</button>`:`<button data-add="${voiceTrack?voiceTrack.id:'voice'}">${L('＋ Voice')}</button><button data-add="${musicTrack?musicTrack.id:'music'}">${L('＋ Music')}</button>`}<button data-transcribe title="${escape(L('Transcribe this recording'))}">文</button></div>${s.words?.length?'<div class="source-transcribed">'+L('✓ Transcript ready')+'</div>':''}</div>`).join('');
}
function laneY(track){return laneMetrics(track).top;}
function timelineWidth(){return Math.max($('timelineScroll').clientWidth,Math.ceil((C.duration({clips:drag?.preview||project.clips})+Math.max(2,30/scale))*scale));}
let wordByKey,wordsByClip,allWords,matchKeys,fillerKeys,displayMatchKeys=new Set(),wordMenuKeys=[];
let bulkCandidateKeys=new Set(),keptMatchKeys=new Set(),keptMatchReasons=new Map(),bulkCandidateCount=0,keptMatchCount=0;
let cutActivityCache=new Map(),pendingActivityJobs=[],candidateCheckScheduled=false,candidateCheckEpoch=0;
const transcriptNodes=new Map(),captionNodes=new Map(),captionBands=new Map();
let highlightedKeys=new Set(),playingKeys=new Set();
function activityCacheKey(sr){return `${sr.source.path}\0${sr.start.toFixed(6)}\0${sr.end.toFixed(6)}`;}
function rememberActivityVerdict(sr,verdict){
  if(!sr||!verdict)return;
  if(cutActivityCache.size>10000)cutActivityCache.clear();
  cutActivityCache.set(activityCacheKey(sr),{ok:Boolean(verdict.ok),code:verdict.code||'',reason:verdict.reason||''});
}
function shortKeptReason(code){
  if(code==='partial')return L('partial token');
  if(code==='quiet')return L('quiet audio');
  if(code==='before-onset')return L('starts before speech');
  if(code==='restored')return L('restored cut');
  return L('unverified timing');
}
function wordBulkState(w){
  if(w.locked)return 'locked';
  if(bulkCandidateKeys.has(w.key))return 'candidate';
  if(keptMatchKeys.has(w.key))return 'kept';
  if((showFillers||filterLabels.size)&&fillerKeys.has(w.key))return 'filler';
  return 'normal';
}
function wordTitle(w,withText=false){
  const timeSpan=fmt(w.start,true)+' – '+fmt(w.end,true),state=wordBulkState(w);
  let note='';
  if(state==='locked')note=L('Locked · protected from bulk removal');
  else if(state==='candidate')note=L('Bulk removal candidate · right-click to lock');
  else if(state==='kept')note=L(`Not a deletion candidate (${shortKeptReason(keptMatchReasons.get(w.key)?.code)}) · no need to lock`);
  else if(state==='filler')note=L('Labeled filler · not in bulk removal');
  const parts=[];
  if(withText)parts.push(w.text.trim());
  if(note)parts.push(note);
  parts.push(timeSpan);
  return parts.join(' · ');
}
function markWord(key,state,on){
  transcriptNodes.get(key)?.classList.toggle(state,on);
  captionNodes.get(key)?.classList.toggle(state,on);
}
function indexTimeline(){
  words=C.projectWords(project);
  allWords=C.wordIndex(words);
  wordByKey=new Map();
  wordsByClip=new Map();
  const starts=new Map(project.clips.map(c=>[c.id,c.start]));
  for(const w of words){
    wordByKey.set(w.key,w);
    if(!wordsByClip.has(w.clipId))wordsByClip.set(w.clipId,[]);
    wordsByClip.get(w.clipId).push(w);
  }
  for(const [id,list] of wordsByClip)wordsByClip.set(id,{...C.wordIndex(list),origin:starts.get(id)});
  transcriptRevision++;
}
function wordClasses(w){
  const active=playing&&!previewPlayback&&time>=w.start&&time<w.end;
  return ['word',w.locked&&'locked',selected.has(w.key)&&'selected',bulkCandidateKeys.has(w.key)&&'match',
    (showFillers||filterLabels.size)&&fillerKeys.has(w.key)&&'filler',keptMatchKeys.has(w.key)&&'match-kept',active&&'playing'].filter(Boolean).join(' ');
}
function captionButton(w,left,width,label){
  const text=w.text.trim(),state=wordBulkState(w);
  const key=escape(w.key),title=escape(wordTitle(w,true));
  return `<button class="${wordClasses(w)}${label?'':' compact'}" data-key="${key}" data-word-key="${key}"${w.locked?' data-locked="true"':''} data-bulk-state="${state}" data-word-time="${w.start}" data-word-end="${w.end}" style="left:${left.toFixed(2)}px;width:${width.toFixed(2)}px" title="${title}" aria-label="${title}">${label?escape(text):''}</button>`;
}
function captionLane(clip,scroll,viewport){
  if(trackOf(clip.track)?.role!=='speaker')return '';
  const index=wordsByClip.get(clip.id);
  if(!index)return '<div class="clip-caption">'+L(clip.kind==='silence'?'Pause':'Transcribe to see words here')+'</div>';
  // Move previews share the index with the saved occurrence.
  const shift=clip.start-index.origin;
  const visStart=Math.max(clip.start,scroll/scale-.5),visEnd=Math.min(clip.start+clip.duration,(scroll+viewport)/scale+.5);
  const buttons=[];
  let right=-Infinity,lastTick=-Infinity;
  for(const w of C.wordsIn(index,visStart-shift,visEnd-shift)){
    const left=(w.start-index.origin)*scale,width=Math.max(1,(w.end-w.start)*scale);
    const text=w.text.trim();
    const estWidth=Array.from(text).reduce((sum,ch)=>sum+(/[\u3000-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(ch)?16:9.5),0);
    const minLabel=Math.max(18,Math.ceil(estWidth)+4);
    const label=left>=right&&left+minLabel<=clip.duration*scale;
    const priority=Boolean(w.locked)||selected.has(w.key)||bulkCandidateKeys.has(w.key)||keptMatchKeys.has(w.key)||(playing&&!previewPlayback&&time>=w.start&&time<w.end);
    if(label)right=left+minLabel;
    else if(!priority&&left-lastTick<3)continue;
    lastTick=left;
    buttons.push(captionButton(w,left,width,label));
  }
  return '<div class="clip-caption">'+buttons.join('')+'</div>';
}
function syncHorizontalScrollbar(width=timelineWidth()){
  const wrap=$('timelineHScrollWrap'),hScroll=$('timelineHScroll'),inner=$('timelineHScrollInner'),sc=$('timelineScroll');
  if(wrap)wrap.hidden=!$('empty').hidden;
  if(inner)inner.style.width=width+'px';
  if(hScroll&&sc&&!syncingHScroll){
    syncingHScroll=true;
    hScroll.scrollLeft=sc.scrollLeft;
    syncingHScroll=false;
  }
}
function renderTimeline(){
  renderTracksLayout();
  captionNodes.clear();captionBands.clear();
  const width=timelineWidth(),scroll=$('timelineScroll').scrollLeft,viewport=$('timelineScroll').clientWidth;
  $('timeline').style.width=width+'px';
  const step=[.1,.25,.5,1,2,5,10,15,30,60,120,300,600,1800,3600].find(s=>s*scale>=70)||3600;
  const first=Math.max(0,Math.floor(scroll/(step*scale))*step),last=Math.min(width/scale,(scroll+viewport)/scale+step);
  let ticks='';for(let t=first;t<=last;t+=step)ticks+=`<span class="tick" style="left:${t*scale}px">${fmt(t,step<1)}</span>`;$('ruler').innerHTML=ticks;
  const syncOpenings=C.isSyncLocked(project)?C.syncedOpeningRanges(project.sync):[];
  for(const lane of document.querySelectorAll('.lane')){
    const track=Number(lane.dataset.track),tMeta=trackOf(track),clips=(drag?.preview||project.clips).filter(c=>c.track===track);
    lane.classList?.toggle?.('active-track',track===activeTrack);
    const placeholder=tMeta?.role==='reference'?L('Combined reference track (excluded from export)'):tMeta?.role==='music'?L('Add a resource to the music track'):L('Import an audio file to start your episode');
    lane.innerHTML=clips.length?'':`<div class="lane-placeholder">${placeholder}</div>`;
    if(syncOpenings.length&&(tMeta?.role==='speaker'||tMeta?.role==='reference')){
      for(const gap of syncOpenings){
        if(gap.end*scale<scroll-50||gap.start*scale>scroll+viewport+50)continue;
        const gapEl=document.createElement('div');
        gapEl.className='sync-gap-band';
        gapEl.style.left=(gap.start*scale)+'px';
        gapEl.style.width=Math.max(2,(gap.end-gap.start)*scale)+'px';
        gapEl.innerHTML=`<span>♫ ${gap.duration.toFixed(1)}s</span>`;
        lane.appendChild(gapEl);
      }
    }
    if(Array.isArray(tMeta?.volumeRegions)){
      for(const reg of tMeta.volumeRegions){
        if(reg.end*scale<scroll-50||reg.start*scale>scroll+viewport+50)continue;
        if(localVol&&localVol.trackId===track&&localVol.regionId===reg.id)continue;
        const band=document.createElement('div');
        band.className='volume-region-band';
        band.dataset.volRegion=reg.id;
        band.dataset.volTrack=String(track);
        band.style.left=(reg.start*scale)+'px';
        band.style.width=Math.max(4,(reg.end-reg.start)*scale)+'px';
        band.title=`${gainLabel(reg.gain)} (${gainDbLabel(reg.gain)}) · ${fmt(reg.start,true)}–${fmt(reg.end,true)}`;
        band.innerHTML=`<span>${escape(gainDbLabel(reg.gain))}</span>`;
        lane.appendChild(band);
      }
    }
    for(const clip of clips){
      if(clip.start*scale>scroll+viewport+100||(clip.start+clip.duration)*scale<scroll-100)continue;
      const source=project.sources.find(s=>s.id===clip.sourceId);if(!source&&clip.kind!=='silence')continue;
      const el=document.createElement('div');el.className='clip'+(selectedClip===clip.id?' selected':'')+(clip.kind==='silence'?' silence':'')+(drag?.kind==='move'&&drag.moved&&drag.id===clip.id?' dragging':'');el.dataset.clip=clip.id;el.style.left=clip.start*scale+'px';el.style.width=clip.duration*scale+'px';
      if(C.isMultiSpeaker(project)&&tMeta?.color)el.style.borderColor=tMeta.color;
      const name=source?.name||L('Silence'),effect=C.normalizeClip(clip),clipWidth=clip.duration*scale;
      const handles=!project.review&&selectedClip===clip.id&&source?`<div class="fade-region in" style="width:${effect.fadeIn*scale}px"></div><div class="fade-region out" style="width:${effect.fadeOut*scale}px"></div><button class="fade-handle in" data-fade="fadeIn" aria-label="Drag fade in" title="Fade in: ${effect.fadeIn.toFixed(2)} s" style="left:${Math.max(0,Math.min(clipWidth-14,effect.fadeIn*scale-7))}px">Ⅱ</button><button class="fade-handle out" data-fade="fadeOut" aria-label="Drag fade out" title="Fade out: ${effect.fadeOut.toFixed(2)} s" style="right:${Math.max(0,Math.min(clipWidth-14,effect.fadeOut*scale-7))}px">Ⅱ</button><div class="fade-label" style="left:${Math.max(5,scroll-clip.start*scale+5)}px">↗ ${effect.fadeIn.toFixed(1)}s · ↘ ${effect.fadeOut.toFixed(1)}s · ${Math.round(effect.gain*100)}%</div>`:'';
      const headerTitle=C.isSyncedTrack(project,clip.track)?name:C.isFreeTrack(project,clip.track)?L('Drag freely · '+name):L('Drag to insert · '+name);
      el.innerHTML=`<div class="clip-header" title="${escape(headerTitle)}">${escape(name)} · ${fmt(clip.duration)}</div>${source?'<canvas></canvas>':''}${handles}${captionLane(clip,scroll,viewport)}`;lane.appendChild(el);
      const band=el.querySelector('.clip-caption');
      if(band){
        captionBands.set(clip.id,band);
        for(const button of band.querySelectorAll('[data-word-key]'))captionNodes.set(button.dataset.wordKey,button);
      }
      if(source)drawWave(el.querySelector('canvas'),source,clip,scroll,viewport);
    }
  }
  $('empty').hidden=!!project.sources.length||!!project.clips.length;
  if(!$('empty').hidden)renderRecentProjects();
  syncHorizontalScrollbar(width);
  updateSelection();updateLocalVolumeUI();updatePlayback();renderInsertionMarker();
}
function drawWave(canvas,source,clip,scroll,viewport){
  const lm=laneMetrics(clip.track),tMeta=trackOf(clip.track);
  const previewTrack=(localVol&&localVol.trackId===clip.track)?{...(tMeta||{id:clip.track,gain:1}),volumeRegions:[...(tMeta?.volumeRegions||[]).filter(r=>r.id!==localVol.regionId),{id:localVol.regionId||'__preview__',start:localVol.start,end:localVol.end,gain:localVol.gain,ramp:localVol.ramp}]}:tMeta;
  const offset=Math.max(0,scroll-clip.start*scale-10),width=Math.max(1,Math.min(clip.duration*scale-offset,viewport+20)),height=lm.waveHeight,dpr=window.devicePixelRatio||1;
  canvas.style.left=offset+'px';canvas.style.width=width+'px';canvas.style.height=height+'px';canvas.width=Math.ceil(width*dpr);canvas.height=Math.ceil(height*dpr);
  const ctx=canvas.getContext('2d');ctx.scale(dpr,dpr);ctx.strokeStyle=tMeta?.color||(tMeta?.role==='music'?'#9b98bc':'#87b9c8');ctx.lineWidth=1;
  const useProc=Boolean(project.audioProcessing?.enabled);
  const peaks=(useProc&&Array.isArray(source.processedPeaks)&&source.processedPeaks.length)?source.processedPeaks:(source.peaks||[]),pps=peaks.length/source.duration;
  ctx.beginPath();for(let x=0;x<width;x+=3){const rel=(offset+x)/scale,t=clip.sourceStart+rel,from=Math.floor(t*pps),to=Math.min(peaks.length,Math.max(from+1,Math.ceil((t+3/scale)*pps)));let v=0;for(let i=from;i<to;i++)v=Math.max(v,Math.abs(peaks[i]||0));const g=C.clipGain(clip,rel)*C.trackGainAt(previewTrack,clip.start+rel);const amp=Math.max(1,Math.min(height*.47,v*height*.48*g));ctx.moveTo(x+.5,height/2-amp);ctx.lineTo(x+.5,height/2+amp);}ctx.stroke();
}
function updateSelection(){
  const rr=range||selectionBounds();const overlay=$('rangeOverlay');overlay.hidden=!rr;
  if(rr){
    const lm=laneMetrics(rr.track);
    overlay.style.left=rr.start*scale+'px';overlay.style.width=Math.max(1,(rr.end-rr.start)*scale)+'px';overlay.style.top=lm.top+'px';overlay.style.height=lm.height+'px';
  }
  const c=project.clips.find(c=>c.id===selectedClip);$('clipPosition').hidden=!c||!!project.review||C.isSyncedTrack(project,c.track);if(c)$('clipStart').value=c.start.toFixed(2);
  const effectClip=drag?.preview?.find(x=>x.id===selectedClip)||c;$('clipEffects').hidden=!!project.review||!effectClip||effectClip.kind==='silence';
  if(effectClip){
    const effect=C.normalizeClip(effectClip),pct=Math.round(effect.gain*100);
    const tMeta=trackOf(effectClip.track);
    if($('clipEffectsTrack'))$('clipEffectsTrack').textContent=C.isMultiSpeaker(project)?(tMeta?.name||''):L(tMeta?.name||'Voice');
    for(const key of ['fadeIn','fadeOut']){$(key).value=effect[key].toFixed(2);$(key).max=effectClip.duration;}
    if($('clipGainSlider'))$('clipGainSlider').value=String(Math.min(300,pct));
    if(document.activeElement!==$('clipGain'))$('clipGain').value=String(pct);
    if($('clipGainDb'))$('clipGainDb').textContent=gainDbLabel(effect.gain);
  }
  ui($('selectionInfo'),rr?`${fmt(rr.start,true)} – ${fmt(rr.end,true)} · ${(rr.end-rr.start).toFixed(2)}s${selected.size?' · '+selected.size+' word'+(selected.size===1?'':'s'):''}`:c?`Segment · ${fmt(c.duration,true)}`:'No selection');
  for(const key of highlightedKeys)if(!selected.has(key))markWord(key,'selected',false);
  for(const key of selected)if(!highlightedKeys.has(key))markWord(key,'selected',true);
  highlightedKeys=new Set(selected);
  renderControls();
}
function selectionBounds(){
  let bounds=null;
  for(const key of selected){
    const w=wordByKey.get(key);if(!w)continue;
    if(!bounds)bounds={start:w.start,end:w.end,track:w.track};
    else {bounds.start=Math.min(bounds.start,w.start);bounds.end=Math.max(bounds.end,w.end);}
  }
  return bounds;
}
function classifyActiveMatches(){
  const nextCandidates=new Set(),nextKept=new Set(),nextReasons=new Map(),jobs=[];
  let candidateCount=0,keptCount=0;
  const proposals=C.mergeMatchProposals(matches,{joinAdjacent:false});
  for(const proposal of proposals){
    const proposalWords=proposal.matches.flatMap(m=>m.words);
    const count=proposal.matches.length||1;
    let keptInfo=null;
    if(proposal.partial){
      keptInfo={code:'partial',reason:'This token includes other speech. Select the exact audio in the waveform.'};
    }else if(proposal.ranges.some(r=>R.conflictsWithRestored(project,r))){
      keptInfo={code:'restored',reason:'This audio was restored. Use Reapply cut in Cut review.'};
    }else{
      const sourceRanges=[];
      for(const r of proposal.ranges){
        const sr=T.sourceRange(project,r);
        if(!sr){keptInfo={code:'unmappable',reason:'Could not map this word to its original recording.'};break;}
        sourceRanges.push(sr);
      }
      if(!keptInfo){
        const uncached=[];
        for(const sr of sourceRanges){
          const cached=cutActivityCache.get(activityCacheKey(sr));
          if(cached){
            if(!cached.ok){keptInfo=cached;break;}
          }else{
            uncached.push({sourceRange:sr});
          }
        }
        if(!keptInfo)jobs.push(...uncached);
      }
    }
    if(keptInfo){
      keptCount+=count;
      for(const w of proposalWords){
        if(!nextCandidates.has(w.key)){
          nextKept.add(w.key);
          if(!nextReasons.has(w.key))nextReasons.set(w.key,keptInfo);
        }
      }
    }else{
      candidateCount+=count;
      for(const w of proposalWords){
        nextCandidates.add(w.key);
        nextKept.delete(w.key);
        nextReasons.delete(w.key);
      }
    }
  }
  bulkCandidateKeys=nextCandidates;
  keptMatchKeys=nextKept;
  keptMatchReasons=nextReasons;
  bulkCandidateCount=candidateCount;
  keptMatchCount=keptCount;
  pendingActivityJobs=jobs;
  if(jobs.length&&isNative)scheduleCandidateActivityCheck();
}
function scheduleCandidateActivityCheck(){
  if(candidateCheckScheduled)return;
  candidateCheckScheduled=true;
  Promise.resolve().then(()=>{
    candidateCheckScheduled=false;
    verifyBulkCandidates();
  });
}
async function verifyBulkCandidates(){
  if(busy||!isNative||!pendingActivityJobs.length)return;
  const epoch=++candidateCheckEpoch;
  const startRevision=transcriptRevision;
  const startFilterSig=$('search').value.trim()+'\0'+[...filterLabels].sort().join('\0');
  const groups=new Map(),seen=new Set();
  for(const job of pendingActivityJobs){
    const key=activityCacheKey(job.sourceRange);
    if(seen.has(key)||cutActivityCache.has(key))continue;
    seen.add(key);
    const path=job.sourceRange.source.path;
    if(!groups.has(path))groups.set(path,[]);
    groups.get(path).push(job.sourceRange);
  }
  if(!groups.size)return;
  let anyRejected=false;
  try{
    for(const [path,list] of groups){
      for(let offset=0;offset<list.length;offset+=64){
        if(epoch!==candidateCheckEpoch||busy||transcriptRevision!==startRevision)return;
        const batch=list.slice(offset,offset+64);
        const result=await native('cutActivity',{path,ranges:batch.map(sr=>({start:sr.start,end:sr.end}))});
        if(epoch!==candidateCheckEpoch||busy||transcriptRevision!==startRevision)return;
        if(!Array.isArray(result?.windows)||result.windows.length!==batch.length)return;
        batch.forEach((sr,i)=>{
          const verdict=T.assess(result.windows[i],sr.start,sr.end);
          rememberActivityVerdict(sr,verdict);
          if(!verdict.ok)anyRejected=true;
        });
      }
    }
  }catch(_){return;}
  const currentFilterSig=$('search').value.trim()+'\0'+[...filterLabels].sort().join('\0');
  if(epoch!==candidateCheckEpoch||busy||transcriptRevision!==startRevision||currentFilterSig!==startFilterSig)return;
  if(anyRejected){
    const scrollTop=$('transcript').scrollTop||0;
    renderTranscript();
    $('transcript').scrollTop=scrollTop;
    renderTimeline();
    if(wordMenuKeys.length&&!$('wordContextMenu').hidden)renderWordContextMenu(wordMenuKeys);
  }
}
function formatMatchCount(){
  if(keptMatchCount>0){
    return lockedMatchCount
      ?`${bulkCandidateCount} to remove · ${keptMatchCount} kept · ${lockedMatchCount} locked`
      :`${bulkCandidateCount} to remove · ${keptMatchCount} kept`;
  }
  return lockedMatchCount
    ?`${matches.length} match${matches.length===1?'':'es'} · ${lockedMatchCount} locked`
    :matches.length+' match'+(matches.length===1?'':'es');
}
function refreshMatches(){
  if(fillerCacheRevision!==transcriptRevision){
    allFillerMatches=C.labels.flatMap(label=>C.findMatches(words,label));
    fillerMatches=C.filterUnlockedMatches(allFillerMatches);
    fillerCacheRevision=transcriptRevision;
  }
  const rawMatches=$('search').value.trim()?C.findMatches(words,$('search').value):allFillerMatches.filter(m=>filterLabels.has(m.label));
  matches=C.filterUnlockedMatches(rawMatches);
  lockedMatchCount=rawMatches.length-matches.length;
  displayMatchKeys=new Set(rawMatches.flatMap(m=>m.words.map(w=>w.key)));
  classifyActiveMatches();
}
function renderTranscript(){
  transcriptNodes.clear();
  refreshMatches();matchKeys=new Set(matches.flatMap(m=>m.words.map(w=>w.key)));fillerKeys=new Set(fillerMatches.flatMap(m=>m.words.map(w=>w.key)));
  ui($('fillerCount'),fillerMatches.length);
  $('fillerChips').innerHTML=C.labels.map(label=>`<button class="chip ${filterLabels.has(label)?'active':''}" data-label="${escape(label)}">${escape(label)}<small>${fillerMatches.filter(m=>m.label===label).length}</small></button>`).join('');
  const filtering=!!$('search').value.trim()||filterLabels.size>0;
  $('bulkBar').hidden=!filtering;
  const legend=$('bulkLegend');if(legend)legend.hidden=!showFillers&&!filtering;
  ui($('matchCount'),formatMatchCount());
  if(!words.length){$('transcript').innerHTML=`<div class="transcript-empty"><span>¶</span><h3><span data-i18n="Edit audio through words.">Edit audio through words.</span></h3><p>${project.sources.length?L('Select a recording, then transcribe it.'):L('Transcribe a recording to get sentences<br>with audio-linked words.')}</p><div class="tip"><span data-i18n="Click a word to select it.">Click a word to select it.</span><br><span data-i18n="Shift-click or drag to select more.">Shift-click or drag to select more.</span><br><span data-i18n="Press Delete to remove its audio.">Press Delete to remove its audio.</span><br><span data-i18n="Right-click words to lock them from bulk removal.">Right-click words to lock them from bulk removal.</span></div></div>`;I.apply(document);return;}
  const multi=C.isMultiSpeaker(project);
  $('transcript').innerHTML=C.sentences(words).filter(s=>(speakerFilter==='all'||String(s.words[0]?.track)===speakerFilter)&&(!filtering||s.words.some(w=>displayMatchKeys.has(w.key)))).map(s=>{const t=trackOf(s.words[0]?.track);const badge=multi&&t?`<span class="speaker-pill"><i style="background:${escape(t.color||'#87b9c8')}"></i>${escape(t.name)}</span>`:'';return `<section class="sentence" data-first="${escape(s.words[0].key)}"><div class="sentence-meta"><button class="sentence-time" data-time="${s.start}">${fmt(s.start)}</button>${badge}<button class="sentence-select"><span data-i18n="Select sentence">Select sentence</span></button></div><div class="sentence-text">${s.words.map((w,i)=>`${i&&/^[A-Za-z0-9]/.test(w.text.trim())?' ':''}<span class="${wordClasses(w)}" data-key="${escape(w.key)}"${w.locked?' data-locked="true"':''} data-bulk-state="${wordBulkState(w)}" title="${escape(wordTitle(w))}">${escape(w.text.trim())}</span>`).join('')}</div></section>`;}).join('')||'<div class="transcript-empty"><h3><span data-i18n="No matches">No matches</span></h3><p><span data-i18n="Try another word or filler label.">Try another word or filler label.</span></p></div>';
  for(const el of $('transcript').querySelectorAll('.word'))transcriptNodes.set(el.dataset.key,el);
  renderControls();I.apply(document);
}
function render(){indexTimeline();$('projectName').value=project.name;renderSources();renderTranscript();renderTimeline();renderReview();renderControls();I.apply(document);}
function updatePlayback(){
  const timelinePlaying=playing&&!previewPlayback;
  ui($('currentTime'),fmt(time,true));ui($('totalTime'),fmt(C.duration(project),true));$('playhead').style.left=time*scale+'px';ui($('play'),playing?'Ⅱ':'▶');$('play').setAttribute('aria-label',playing?L('Pause'):L('Play'));ui($('transportState'),previewPlayback?(playing?'PREVIEW':'PREVIEW ENDED'):(playing?'PLAYING':'READY'));
  const active=new Set();
  if(timelinePlaying)for(const w of C.wordsIn(allWords,time,time)){
    active.add(w.key);
    // A word skipped at very low zoom still needs a live play marker.
    const band=captionBands.get(w.clipId);
    if(band&&!captionNodes.has(w.key)){
      const left=(w.start-wordsByClip.get(w.clipId).origin)*scale;
      band.insertAdjacentHTML('beforeend',captionButton(w,left,Math.max(1,(w.end-w.start)*scale),false));
      const tick=band.lastElementChild;
      tick.dataset.temporary='true';captionNodes.set(w.key,tick);
    }
    markWord(w.key,'playing',true);
  }
  for(const key of playingKeys)if(!active.has(key)){
    markWord(key,'playing',false);
    const tick=captionNodes.get(key);
    if(tick?.dataset.temporary&&!selected.has(key)){tick.remove();captionNodes.delete(key);}
  }
  playingKeys=active;
  if(timelinePlaying){const sc=$('timelineScroll'),x=time*scale;if(x>sc.scrollLeft+sc.clientWidth-20||x<sc.scrollLeft){sc.scrollLeft=Math.max(0,x-sc.clientWidth*.2);syncHorizontalScrollbar();}}
  updateReviewPlayback();
}
function updateReviewPlayback(){
  const p=previewPlayback;
  ui($('reviewPlayback'),p?`${p.mode==='original'?'Original':'Edited'} · ${fmt(p.time,true)} / ${fmt(p.duration,true)}${playPending?' · loading':''}`:'Each preview includes nearby audio.');
  $('reviewStop').disabled=busy||(!p&&!playing&&!playPending);
  for(const mode of ['original','edited'])$('review'+(mode==='original'?'Original':'Edited')).classList.toggle('auditioning',!!p&&p.mode===mode&&(playing||playPending));
}
function sourcePayloads(){
  const useProcessed=Boolean(project.audioProcessing?.enabled);
  return project.sources.map(({peaks,processedPeaks,words,...s})=>({...s,useProcessed}));
}
function stop(){const needsPause=wantsPlayback||playing||playPending||!!activePlaybackId;playbackEpoch++;activePlaybackId=null;wantsPlayback=false;playPending=false;playing=false;previewPlayback=null;if(needsPause&&isNative)native('pause').catch(fail);updatePlayback();}
async function startPlayback(clips,start,preview=null,tracks=null){
  stop();const epoch=++playbackEpoch;activePlaybackId='studio-'+epoch;previewPlayback=preview;playPending=true;wantsPlayback=true;updatePlayback();
  try{await native('play',{sources:sourcePayloads(),clips,tracks:tracks||C.renderableTracks(project,{forExport:false,monitor:monitorState}),time:start,rate:Number($('rate').value),playbackId:activePlaybackId});if(epoch!==playbackEpoch)return;playPending=false;playing=true;updatePlayback();}
  catch(e){if(epoch===playbackEpoch){stop();fail(e);}}
}
async function play(){
  if(busy)return;if(playing||playPending||previewPlayback){stop();return;}if(!project.clips.length)return;
  const playable=C.renderableClips(project,{forExport:false,monitor:monitorState});
  if(!playable.length){toast('All tracks are muted.');return;}
  if(time>=C.duration(project)-.02)time=0;
  return startPlayback(playable,time);
}
async function playReview(mode){
  if(busy||!selectedReviewId)return;
  try{const result=R.preview(project,selectedReviewId,mode,1.5);stop();
    const playable=C.renderableClips({...project,clips:result.clips},{forExport:false,monitor:monitorState});
    if(!playable.length||result.duration<=0){toast('This edited preview contains no audio. Play original to hear the removed span.');return;}
    const tracks=C.renderableTracks({...project,clips:result.clips},{forExport:false,timeOffset:result.timeOffset||0,monitor:monitorState});
    return startPlayback(playable,0,{id:selectedReviewId,mode,duration:result.duration,time:0},tracks);
  }catch(e){fail(e);}
}
function seek(t){if(previewPlayback)stop();time=Math.min(C.duration(project),Math.max(0,t));if(playPending){stop();play();}else if(playing)native('seek',{time}).catch(fail);updatePlayback();}
function selectionRanges(){
  if(selected.size)return words.filter(w=>selected.has(w.key)).map(w=>({start:w.start,end:w.end,track:w.track,clipId:w.clipId}));
  if(range)return [range];
  const c=project.clips.find(c=>c.id===selectedClip);return c?[{start:c.start,end:c.start+c.duration,track:c.track,clipId:c.id}]:[];
}
function reviewSelection(){
  if(busy)return;const ranges=selectionRanges();if(!ranges.length)return;
  const text=words.filter(w=>ranges.some(r=>w.track===r.track&&(!r.clipId||r.clipId===w.clipId)&&w.end>r.start&&w.start<r.end)).slice(0,30).map(w=>w.text.trim()).join(' ');
  const proposals=[{label:text||L('Selected audio'),reason:L('Selected for review. Keep the sentence meaningful and natural.'),ranges}];
  return selected.size?applyTextProposals(proposals):addReviewProposals(proposals);
}
let timingIssues=[];
function renderTimingNotice(){
  $('cutTimingNotice').hidden=!timingIssues.length;
  $('cutTimingNotice').textContent=timingIssues.map(({label,reason})=>label+' · '+L(reason)).join(' ');
}
async function checkTextProposalsFor(targetProject,proposals){
  const isLive=targetProject===project,revision=JSON.stringify(targetProject),jobs=[];
  const rejected=new Map(),groups=new Map();
  for(const [index,proposal] of proposals.entries()){
    if(proposal.partial){rejected.set(index,'This token includes other speech. Select the exact audio in the waveform.');continue;}
    if(proposal.ranges.some(range=>R.conflictsWithRestored(targetProject,range))){
      rejected.set(index,'This audio was restored. Use Reapply cut in Cut review.');continue;
    }
    for(const range of proposal.ranges)jobs.push({index,sourceRange:T.sourceRange(targetProject,range)});
  }
  for(const job of jobs){if(!job.sourceRange){rejected.set(job.index,'Could not map this word to its original recording.');continue;}const path=job.sourceRange.source.path;if(!groups.has(path))groups.set(path,[]);groups.get(path).push(job);}
  for(const [path,list] of groups)for(let offset=0;offset<list.length;offset+=64){
    const batch=list.slice(offset,offset+64),result=await native('cutActivity',{path,ranges:batch.map(j=>({start:j.sourceRange.start,end:j.sourceRange.end}))});
    if(!Array.isArray(result.windows)||result.windows.length!==batch.length)throw Error(L('Could not verify cut timing. No text cuts were applied.'));
    batch.forEach((job,i)=>{const verdict=T.assess(result.windows[i],job.sourceRange.start,job.sourceRange.end);rememberActivityVerdict(job.sourceRange,verdict);if(!verdict.ok)rejected.set(job.index,verdict.reason);});
  }
  if(isLive&&JSON.stringify(project)!==revision)throw Error(L('The project changed while checking cut timing. Review the selection again.'));
  timingIssues=[...rejected].map(([index,reason])=>({label:proposals[index].label,reason}));
  renderTimingNotice();
  return proposals.filter((_,i)=>!rejected.has(i));
}
async function checkTextProposals(proposals){return checkTextProposalsFor(project,proposals);}
function applyRangeDeletionToProject(proj,ranges){
  const nextClips=C.deleteProjectRanges(proj,ranges);
  let nextTracks=proj.tracks;
  if(!C.isSyncLocked(proj)&&Array.isArray(proj.tracks)){
    const byTrack=new Map();
    for(const r of ranges){if(!byTrack.has(r.track))byTrack.set(r.track,[]);byTrack.get(r.track).push(r);}
    nextTracks=proj.tracks.map(t=>byTrack.has(t.id)&&Array.isArray(t.volumeRegions)?{...t,volumeRegions:C.remapVolumeRegionsForRemovals(t.volumeRegions,byTrack.get(t.id))}:t);
  }
  return {...proj,clips:nextClips,...(nextTracks?{tracks:nextTracks}:{})};
}
async function applyTextProposals(proposals,mode='selection'){
  if(busy)return;work('Checking cut boundaries');
  try{
    const safe=await checkTextProposals(proposals);
    const count=items=>items.reduce((sum,p)=>sum+(p.matches?.length||1),0);
    const removed=count(safe),skipped=count(proposals)-removed;
    if(!safe.length){toast('No cuts applied. See the timing notice for details.');return;}
    if(mode!=='remove'){
      const cuts=mode==='selection'?safe:C.mergeMatchProposals(safe.flatMap(p=>p.matches));
      if(mode==='review')for(const cut of cuts)cut.reason='Matched candidate with speech activity checked. Review its meaning and the cut boundaries in context.';
      if(addReviewProposals(cuts)&&skipped)toast(`Added ${cuts.length} cut${cuts.length===1?'':'s'} for review. Kept ${skipped} match${skipped===1?'':'es'}. See the timing notice.`);
      return;
    }
    const removedRanges=safe.flatMap(p=>p.ranges);
    let next=applyRangeDeletionToProject(project,removedRanges);
    let collapsedCount=0,collapsedSec=0;
    if(C.isSyncLocked(next)&&filterLabels.size>0&&!$('search').value.trim()){
      const collapseSpans=C.findFillerOnlySilences(next,removedRanges);
      if(collapseSpans.length){
        collapsedCount=collapseSpans.length;
        collapsedSec=collapseSpans.reduce((sum,s)=>sum+(s.end-s.start),0);
        next=C.collapseSyncedRanges(next,collapseSpans);
      }
    }
    checkpoint('remove_matches','Removed '+removed+' match'+(removed===1?'':'es'),{removed,skipped,collapsedCount,collapsedSec});
    project=next;time=safe[0].ranges[0].start;changed();
    if(collapsedCount){
      toast(`Removed ${removed} filler${removed===1?'':'s'} and collapsed ${collapsedCount} silence${collapsedCount===1?'':'s'} (${collapsedSec.toFixed(1)}s). ⌘Z to undo.`);
    }else{
      toast(skipped?`Removed ${removed} match${removed===1?'':'es'}. Kept ${skipped} match${skipped===1?'':'es'}. ⌘Z to undo.`:
        removed===1?'Removed 1 match. ⌘Z to undo.':`Removed ${removed} matches. ⌘Z to undo.`);
    }
  }
  catch(e){fail(e);}finally{finished();}
}
function addReviewProposals(proposals){
  try{const previousCount=project.review?.cuts.length||0,next=project.review?R.add(project,proposals):R.create(project,proposals);if(next.review.cuts.length===previousCount){toast('No audio in this selection to review.');return;}commitReview(next,next.review.cuts[previousCount]?.id);toast('Cuts added for review. Listen to original and edited audio before approving.');return true;}catch(e){fail(e);}
}
function commitReview(next,id=selectedReviewId){
  if(JSON.stringify(next)===JSON.stringify(project))return;
  checkpoint('review','Updated cut review');project=next;selectedReviewId=id;sidebarMode=next.review?'review':'transcript';tool='select';$('selectTool').classList.add('active');$('moveTool').classList.remove('active');changed();
}
async function deleteSelection(){if(busy)return;
  if(project.review)return reviewSelection();let ranges=selectionRanges();if(!ranges.length)return;
  if(selected.size){work('Checking cut boundaries');try{const safe=await checkTextProposals([{label:L('Selected words'),ranges}]);if(!safe.length){toast('Transcript timing needs manual boundaries. The audio is retained.');return;}ranges=safe[0].ranges;}catch(e){fail(e);return;}finally{finished();}}
  try{const next=applyRangeDeletionToProject(project,ranges);checkpoint('delete','Deleted audio selection',{count:ranges.length});project=next;time=Math.min(...ranges.map(r=>r.start));changed();toast('Selection deleted. ⌘Z to undo.');}catch(e){fail(e);}}
function deleteSelectedSegment(){
  if(busy||!selectedClip)return;
  const c=project.clips.find(x=>x.id===selectedClip);
  if(!c)return;
  if(project.review)return reviewSelection();
  try{
    const next=applyRangeDeletionToProject(project,[{start:c.start,end:c.start+c.duration,track:c.track,clipId:c.id}]);
    checkpoint('delete','Deleted selected segment',{clipId:c.id,track:c.track});
    project=next;time=Math.min(time,C.duration(project));changed();
    toast('Segment deleted. ⌘Z to undo.');
  }catch(e){fail(e);}
}
function collapseDeadAir(){
  if(busy||arrangementBlocked()||!C.isSyncLocked(project))return;
  try{
    const spans=C.findCollapsibleEditGaps(project);
    if(!spans.length){toast('No collapsible dead air found across all speakers.');return;}
    const totalSec=spans.reduce((sum,s)=>sum+(s.end-s.start),0);
    const next=C.collapseSyncedRanges(project,spans);
    checkpoint('collapse_dead_air',`Collapsed ${spans.length} dead-air gap${spans.length===1?'':'s'} (${totalSec.toFixed(1)}s)`,{count:spans.length,seconds:totalSec});
    project=next;changed();
    toast(`Collapsed ${spans.length} dead-air gap${spans.length===1?'':'s'} (${totalSec.toFixed(1)}s). ⌘Z to undo.`);
  }catch(e){fail(e);}
}
$('collapseDeadAir').onclick=collapseDeadAir;
function split(){
  if(busy||arrangementBlocked())return;
  const selectedOnActive=selectedClip?project.clips.find(c=>c.id===selectedClip&&c.track===activeTrack):null;
  const clips=selectedOnActive
    ?(time>selectedOnActive.start+.001&&time<selectedOnActive.start+selectedOnActive.duration-.001?[selectedOnActive]:[])
    :project.clips.filter(c=>c.track===activeTrack&&time>c.start+.001&&time<c.start+c.duration-.001);
  if(!clips.length)return;
  checkpoint('split','Split segment at '+fmt(time,true));
  for(const c of clips)project.clips=C.split(project.clips,c.id,time);
  changed();
}
function refreshGapMusicOptions(preferredId=null){
  const select=$('gapMusicSource');
  const speakerIds=new Set(tracksList().filter(t=>t.role==='speaker'||t.role==='reference').map(t=>t.sourceId).filter(Boolean));
  const sorted=[...project.sources].sort((a,b)=>Number(speakerIds.has(a.id))-Number(speakerIds.has(b.id)));
  select.innerHTML=`<option value="">${escape(L('Leave opening empty (place music later)'))}</option>`+sorted.map(s=>`<option value="${escape(s.id)}">${escape(s.name)} · ${fmt(s.duration)}</option>`).join('');
  if(preferredId&&project.sources.some(s=>s.id===preferredId))select.value=preferredId;
  else select.value='';
  $('gapMusicOptions').hidden=!select.value;
}
function openSplitGapDialog(){
  if(busy||arrangementBlocked())return;
  if(!project.clips.some(c=>trackOf(c.track)?.role==='speaker')){toast('Add speaker audio to the timeline first.');return;}
  const syncLocked=C.isSyncLocked(project);
  ui($('splitGapDesc'),syncLocked
    ?`Splits all speaker tracks at ${fmt(time,true)} while keeping them sync-locked, creating an opening for music.`
    :`Splits the voice track at ${fmt(time,true)} and opens space for a music track.`);
  $('gapFadeOut').disabled=!$('gapFadeOutEnabled').checked;
  $('gapFadeIn').disabled=!$('gapFadeInEnabled').checked;
  refreshGapMusicOptions();
  I.apply(document);
  $('splitGapDialog').showModal();
}
$('splitGap').onclick=openSplitGapDialog;
$('splitGapCancel').onclick=()=>$('splitGapDialog').close();
$('gapPresets').onclick=e=>{
  const btn=e.target.closest('[data-gap-preset]');if(!btn)return;
  $('gapDuration').value=btn.dataset.gapPreset;
};
$('gapFadeOutEnabled').onchange=()=>{$('gapFadeOut').disabled=!$('gapFadeOutEnabled').checked;};
$('gapFadeInEnabled').onchange=()=>{$('gapFadeIn').disabled=!$('gapFadeInEnabled').checked;};
$('gapMusicSource').onchange=()=>{$('gapMusicOptions').hidden=!$('gapMusicSource').value;};
$('gapFitMusic').onclick=()=>{
  const s=project.sources.find(x=>x.id===$('gapMusicSource').value);
  if(s)$('gapDuration').value=String(Number(s.duration.toFixed(2)));
};
$('gapImportMusic').onclick=async()=>{
  try{
    const r=await native('importAudio');
    const sources=Array.isArray(r)?r:r.sources||[];
    if(sources.length){
      await ensureProjectDirForSources();
      for(const s of sources)project.sources.push(s);
      renderSources();
      refreshGapMusicOptions(sources[0].id);
      $('gapDuration').value=String(Number(sources[0].duration.toFixed(2)));
      setDirty();scheduleAutoSave(false);
    }
  }catch(e){fail(e);}
};
$('splitGapConfirm').onclick=()=>{
  if(busy||arrangementBlocked())return;
  const gapDuration=Number($('gapDuration').value);
  const fadeOut=$('gapFadeOutEnabled').checked?Number($('gapFadeOut').value):0;
  const fadeIn=$('gapFadeInEnabled').checked?Number($('gapFadeIn').value):0;
  const musicSourceId=$('gapMusicSource').value||null;
  const musicFadeIn=musicSourceId?Number($('gapMusicFadeIn').value):0;
  const musicFadeOut=musicSourceId?Number($('gapMusicFadeOut').value):0;
  try{
    const prevTracks=tracksList().length;
    const next=C.splitSpeakersAndOpenGap(project,{time,gapDuration,fadeOut,fadeIn,musicSourceId,musicFadeIn,musicFadeOut});
    checkpoint('split_open_gap',`Split speakers and opened ${gapDuration.toFixed(1)}s gap at ${fmt(time,true)}`,{time,gapDuration,fadeOut,fadeIn,musicSourceId});
    project=next;
    if(tracksList().length!==prevTracks){renderedTracksSignature='';renderedLabelsSignature='';}
    $('splitGapDialog').close();
    changed(true);
    toast(gapDuration>0
      ?(musicSourceId?`Opened ${gapDuration.toFixed(1)}s synced gap with music. ⌘Z to undo.`:`Split speakers and opened a ${gapDuration.toFixed(1)}s synced gap. Drag music freely into it.`)
      :'Split all speaker tracks with transitions. ⌘Z to undo.');
  }catch(e){fail(e);}
};

function setSidebar(mode){
  if(previewPlayback)stop();sidebarMode=mode;renderReview();
}
function selectReviewCut(id){
  if(busy||!project.review?.cuts.some(c=>c.id===id))return;
  stop();selectedReviewId=id;renderReview();renderControls();
}
function renderReview(){
  const cuts=project.review?.cuts||[];
  if(!cuts.some(c=>c.id===selectedReviewId))selectedReviewId=(cuts.find(c=>c.status==='pending')||cuts[0])?.id||null;
  $('transcriptPane').hidden=sidebarMode!=='transcript';$('reviewPane').hidden=sidebarMode!=='review';
  $('transcriptTab').classList.toggle('active',sidebarMode==='transcript');$('reviewTab').classList.toggle('active',sidebarMode==='review');
  $('transcriptTab').setAttribute('aria-selected',String(sidebarMode==='transcript'));$('reviewTab').setAttribute('aria-selected',String(sidebarMode==='review'));
  ui($('reviewCount'),cuts.length||'');
  $('reviewEmpty').hidden=!!cuts.length;$('reviewContent').hidden=!cuts.length;$('reviewEndActions').hidden=!project.review;
  const counts={pending:0,approved:0,restored:0};for(const c of cuts)counts[c.status]++;
  ui($('reviewSummary'),`${counts.pending} pending · ${counts.approved} approved · ${counts.restored} restored`);
  $('reviewList').innerHTML=cuts.map((c,i)=>`<button class="review-item ${c.id===selectedReviewId?'selected':''}" data-review-id="${escape(c.id)}" aria-pressed="${c.id===selectedReviewId}"><span class="review-item-title">${i+1}. ${escape(c.label||L('Selected audio'))}</span><span class="review-item-meta"><span class="review-status ${escape(c.status)}">${escape(L(c.status))}</span><span>${c.ranges.length===1?fmt(c.ranges[0].sourceStart,true)+'–'+fmt(c.ranges[0].sourceEnd,true):L(c.ranges.length+' source spans')}</span></span></button>`).join('');
  const list=$('reviewList'),item=list.querySelector('.review-item.selected');
  if(item){
    const top=item.offsetTop-list.offsetTop;
    if(top<list.scrollTop||top+item.offsetHeight>list.scrollTop+list.clientHeight)list.scrollTop=top;
  }
  const cut=cuts.find(c=>c.id===selectedReviewId);$('reviewDetail').hidden=!cut;
  if(!cut){updateReviewPlayback();return;}
  const info=R.cutInfo(project,cut.id),first=info.ranges[0],source=first.source||{name:L('Inserted silence')},tMeta=trackOf(first.track);
  $('reviewTitle').textContent=cut.label||L('Selected audio');ui($('reviewReason'),cut.reason||'Listen to the change in context.');
  $('reviewSource').textContent=`${source.name||L('Recording')} · ${C.isMultiSpeaker(project)&&tMeta?tMeta.name:(first.track===0?L('Voice'):L('Music'))}${info.ranges.length>1?' · '+L('first of '+info.ranges.length+' spans'):''}`;
  ui($('reviewSpan'),`${first.source?'Source':'Silence'} ${fmt(first.sourceStart,true)}–${fmt(first.sourceEnd,true)} · ${(first.sourceEnd-first.sourceStart).toFixed(3)} s`);
  ui($('reviewBoundaryNote'),info.singleRange?(first.source?'Adjust the cut in original source seconds.':'Adjust within the inserted silence, in segment seconds.'):'This cut spans multiple ranges. Compare or restore it as a whole; boundary edits require a single range.');
  $('reviewStart').value=first.sourceStart.toFixed(3);$('reviewEnd').value=first.sourceEnd.toFixed(3);
  const baseline=project.review.baselineClips.find(c=>c.id===first.clipId);
  for(const id of ['reviewStart','reviewEnd']){$(id).min=baseline.sourceStart;$(id).max=baseline.sourceStart+baseline.duration;}
  ui($('reviewRestore'),cut.status==='restored'?'Reapply cut':'Restore this cut');
  ui($('reviewApprove'),cut.status==='approved'?'Approved':'Approve cut');
  ui($('reviewActiveNote'),cut.status==='restored'?'Restored: this audio is included in the episode.':cut.status==='approved'?'Approved: this audio is omitted from the episode.':'Pending: this audio is omitted in the preview until you approve or restore it.');
  if(sidebarMode==='review')drawReviewWave(info);
  updateReviewPlayback();
}
function drawReviewWave(info){
  if(sidebarMode!=='review'||!selectedReviewId||!project.review)return;
  info=info||R.cutInfo(project,selectedReviewId);const span=info.ranges[0],baseline=project.review.baselineClips.find(c=>c.id===span.clipId),source=span.source||{name:L('Inserted silence'),duration:baseline.duration,peaks:[]};
  ui($('reviewWaveTitle'),span.source?'Original recording · source seconds':'Inserted silence · segment seconds');
  const start=Math.max(0,span.sourceStart-1.5),end=Math.min(source.duration,span.sourceEnd+1.5),length=end-start;
  ui($('reviewWaveStart'),fmt(start,true));ui($('reviewWaveEnd'),fmt(end,true));
  $('reviewWave').setAttribute('aria-label',L(`Original recording waveform from ${start.toFixed(3)} to ${end.toFixed(3)} source seconds. Selected cut ${span.sourceStart.toFixed(3)} to ${span.sourceEnd.toFixed(3)} seconds.`));
  const markers=[];
  for(const cut of project.review.cuts)for(const r of cut.ranges){
    if(r.clipId!==span.clipId||r.sourceEnd<=start||r.sourceStart>=end)continue;
    const a=Math.max(start,r.sourceStart),b=Math.min(end,r.sourceEnd);
    markers.push(`<span class="review-wave-marker ${cut.status==='restored'?'restored':'removed'} ${cut.id===selectedReviewId?'selected':''}" style="left:${(a-start)/length*100}%;width:${(b-a)/length*100}%" title="${escape(cut.label)} · ${escape(L(cut.status))}"></span>`);
  }
  $('reviewWaveMarkers').innerHTML=markers.join('');
  const canvas=$('reviewWave'),width=Math.max(1,canvas.clientWidth||270),height=66,dpr=window.devicePixelRatio||1;
  canvas.width=Math.ceil(width*dpr);canvas.height=Math.ceil(height*dpr);
  const ctx=canvas.getContext('2d');ctx.scale(dpr,dpr);ctx.clearRect(0,0,width,height);ctx.strokeStyle='#94bac4';ctx.lineWidth=1;
  const peaks=source.peaks||[],pps=peaks.length/source.duration;
  ctx.beginPath();for(let x=0;x<width;x+=2){const a=Math.floor((start+x/width*length)*pps),b=Math.min(peaks.length,Math.max(a+1,Math.ceil((start+(x+2)/width*length)*pps)));let value=0;for(let i=a;i<b;i++)value=Math.max(value,Math.abs(peaks[i]||0));const amplitude=Math.max(1,Math.min(height*.46,value*height*.46));ctx.moveTo(x+.5,height/2-amplitude);ctx.lineTo(x+.5,height/2+amplitude);}ctx.stroke();
  // The omitted word is absent from the edited transcript. Use original source time.
  const labels=[];
  for(const w of source.words||[]){
    if(w.end<=start||w.start>=end)continue;
    const a=Math.max(w.start,start),b=Math.min(w.end,end);
    const focused=w.start<span.sourceEnd&&w.end>span.sourceStart;
    labels.push(`<span class="${focused?'focus':''}" style="left:${(a-start)/length*100}%;width:${(b-a)/length*100}%" title="${escape(w.text)}">${escape(w.text.trim())}</span>`);
  }
  $('reviewWaveWords').innerHTML=labels.join('');
  ui($('reviewWaveLegend'),peaks.length?'Red: omitted audio · green: restored audio':span.source?'Waveform unavailable in this project. Source intervals remain editable.':'Inserted silence has no waveform. Its duration remains adjustable.');
}
function setReviewStatus(status){
  if(busy||!selectedReviewId)return;
  try{
    const next=R.setStatus(project,selectedReviewId,status),cuts=next.review.cuts;
    const i=cuts.findIndex(c=>c.id===selectedReviewId);
    const pending=status!=='pending'&&(cuts.find((c,j)=>j>i&&c.status==='pending')||cuts.find(c=>c.status==='pending'));
    commitReview(next,pending?.id||selectedReviewId);
  }catch(e){fail(e);}
}
$('transcriptTab').onclick=()=>setSidebar('transcript');$('reviewTab').onclick=()=>setSidebar('review');
$('reviewSelection').onclick=reviewSelection;
$('reviewList').onclick=e=>{const item=e.target.closest('[data-review-id]');if(item)selectReviewCut(item.dataset.reviewId);};
$('reviewOriginal').onclick=()=>playReview('original');$('reviewEdited').onclick=()=>playReview('edited');$('reviewStop').onclick=stop;
$('reviewApprove').onclick=()=>setReviewStatus('approved');
$('reviewRestore').onclick=()=>{const cut=project.review?.cuts.find(c=>c.id===selectedReviewId);if(cut)setReviewStatus(cut.status==='restored'?'pending':'restored');};
$('reviewApplyBounds').onclick=()=>{if(busy||!selectedReviewId)return;try{const a=$('reviewStart').value.trim(),b=$('reviewEnd').value.trim();if(!a||!b)throw Error(L('Enter both source boundaries in seconds.'));commitReview(R.updateBounds(project,selectedReviewId,Number(a),Number(b)));}catch(e){fail(e);}};
$('reviewBoundaries').onclick=e=>{
  const button=e.target.closest('[data-boundary]');
  if(!button||busy||!selectedReviewId)return;
  const cut=project.review?.cuts.find(c=>c.id===selectedReviewId);
  if(cut?.ranges.length!==1)return;
  const {sourceStart,sourceEnd}=cut.ranges[0],delta=Number(button.dataset.ms)/1000;
  const start=button.dataset.boundary==='reviewStart';
  try{commitReview(R.updateBounds(project,cut.id,start?sourceStart+delta:sourceStart,start?sourceEnd:sourceEnd+delta));}
  catch(e){fail(e);}
};
$('reviewApproveAll').onclick=()=>{
  if(busy||!project.review)return;
  try{commitReview(R.approveAll(project));}catch(e){fail(e);}
};
$('reviewCommit').onclick=()=>{
  if(busy||!project.review)return;
  try{commitReview(R.commit(project),null);toast('Review applied. ⌘Z to undo.');}catch(e){fail(e);}
};
$('reviewClear').onclick=()=>{if(busy||!project.review)return;try{commitReview(R.clear(project),null);toast('All review cuts restored. Your earlier edits are preserved.');}catch(e){fail(e);}};

function fit(){const d=C.duration(project);scale=d?Math.max(.002,($('timelineScroll').clientWidth-20)/d):12;$('zoom').value=Math.min(100,Math.max(0,(Math.log2(scale)+3)/.13));$('timelineScroll').scrollLeft=0;syncHorizontalScrollbar();renderTimeline();}
function zoomAnchorTime(){
  if(range&&Number.isFinite(range.start)&&Number.isFinite(range.end))return (range.start+range.end)/2;
  const bounds=selected.size?selectionBounds():null;
  if(bounds&&Number.isFinite(bounds.start)&&Number.isFinite(bounds.end))return (bounds.start+bounds.end)/2;
  return Math.max(0,Number.isFinite(time)?time:0);
}
function zoom(v){
  const scroll=$('timelineScroll');
  const oldScale=scale;
  const anchorTime=zoomAnchorTime();
  const anchorViewportX=anchorTime*oldScale-scroll.scrollLeft;
  const inView=anchorViewportX>=0&&anchorViewportX<=scroll.clientWidth;
  const targetViewportX=inView?anchorViewportX:scroll.clientWidth/2;
  scale=Math.pow(2,Number(v)*.13-3);
  $('timeline').style.width=timelineWidth()+'px';
  scroll.scrollLeft=Math.max(0,anchorTime*scale-targetViewportX);
  syncHorizontalScrollbar();
  renderTimeline();
}
async function newProject(){if(busy)return;try{const r=await native('newProject');if(r&&!r.cancelled){stop();projectDir=null;lastSavedAt='';localVol=null;loadProject(r);ui($('saveState'),'New project');refreshRecentProjects();}}catch(e){fail(e);}}
function loadProject(r){try{if(!r||r.cancelled)return;closeWordContextMenu();monitorState.clear();collapsedTracks.clear();cutActivityCache.clear();candidateCheckEpoch++;timingIssues=[];renderTimingNotice();const loaded=C.validate(r.project||r);stop();const wasMulti=renderedTracksSignature!=='single';project=loaded;projectDir=r.directory||null;lastSavedAt=loaded.updatedAt?formatClock(loaded.updatedAt):'';localVol=null;selectedReviewId=null;sidebarMode=project.review?'review':'transcript';speakerFilter=loaded.uiState?.speakerFilter||'all';if(Array.isArray(loaded.uiState?.filterLabels))filterLabels=new Set(loaded.uiState.filterLabels);undoStack=[];redoStack=[];clearSelection();time=Number.isFinite(loaded.uiState?.time)?loaded.uiState.time:0;activeSource=project.sources[0]?.id;copiedClip=null;activeTrack=Number.isInteger(loaded.uiState?.activeTrack)?loaded.uiState.activeTrack:(C.projectTracks(project)[0]?.id??0);if(wasMulti||C.isMultiSpeaker(project))renderedTracksSignature='';renderedLabelsSignature='';setDirty(false);render();fit();if(!project.sources.length&&!project.clips.length)refreshRecentProjects();if(r.missingFiles?.length)toast('Missing source files: '+r.missingFiles.join(', ')+'. Restore them to their original locations.');else if(r.missingProcessedCache)toast('Preprocessed audio cache is missing. Run Preprocess again if needed.');}catch(e){fail(e);}}
function modelSize(bytes){return bytes>=1e9?(bytes/1e9).toFixed(2)+' GB':Math.round(bytes/1e6)+' MB';}
function rememberModelStatus(status){
  if(!Array.isArray(status.models)||!status.models.length)throw Error(L('The model list is unavailable. Reopen the app and try again.'));
  modelStatus=status;
  const selected=status.models.find(m=>m.id===status.model);
  ui($('modelManage'),'Model: '+L(selected?.label||status.model)+' ▾');
}
function modelPartialPercent(model){return !model?.installed&&model?.partialBytes>0&&model?.bytes>0?Math.min(99,Math.max(1,Math.floor(model.partialBytes/model.bytes*100))):0;}
function modelOptionText(m){const pct=modelPartialPercent(m);return escape(L(m.label))+' · '+modelSize(m.bytes)+' · '+(m.installed?L('Installed'):pct?L(`Partially downloaded (${pct}%)`):L('Not downloaded'));}
function renderModelChoice(){
  const model=modelStatus?.models.find(m=>m.id===modelChoice);if(!model)return;
  const pct=modelPartialPercent(model);
  ui($('modelName'),model.label);
  ui($('modelDescription'),model.detail);
  ui($('modelSize'),modelSize(model.bytes)+' download');
  ui($('modelState'),model.installed?(model.id===modelStatus.model?'Installed · currently selected':'Installed · ready to use offline'):pct?`Partially downloaded (${pct}%) · ready to resume`:'Not downloaded · internet required for setup');
  ui($('modelInstall'),model.installed?'Use model':pct?'Resume download':'Download & use');
  $('modelError').hidden=!modelError;
  if(modelError)ui($('modelError'),modelError);
}
async function showModels(sourceId=null,status=null){
  if(busy)return;
  try{
    rememberModelStatus(status||await native('modelStatus'));
    pendingTranscribe=sourceId;modelChoice=modelStatus.model;
    $('modelChoice').innerHTML=modelStatus.models.map(m=>'<option value="'+escape(m.id)+'">'+modelOptionText(m)+'</option>').join('');
    $('modelChoice').value=modelChoice;renderModelChoice();I.apply(document);$('modelDialog').showModal();
  }catch(e){pendingTranscribe=null;fail(e);}
}
async function transcribe(sourceId){
  if(busy)return;
  if(!sourceId&&C.isMultiSpeaker(project)){
    const speakerSources=tracksList().filter(t=>t.role==='speaker').map(t=>project.sources.find(s=>s.id===t.sourceId)).filter(Boolean);
    const pendingSources=speakerSources.filter(s=>!s.words?.length);
    const queue=pendingSources.length?pendingSources:(speakerSources.filter(s=>s.id===activeSource).length?[project.sources.find(s=>s.id===activeSource)]:speakerSources.slice(0,1));
    if(!queue.length)return;
    try{
      const status=await native('modelStatus');rememberModelStatus(status);
      if(!status.installed){await showModels(queue[0].id,status);return;}
      for(let i=0;i<queue.length;i++){
        activeSource=queue[i].id;
        await runTranscription(queue[i],status.model,queue.length>1?` (${i+1}/${queue.length})`:'');
      }
    }catch(e){fail(e);}
    return;
  }
  const s=project.sources.find(s=>s.id===(sourceId||activeSource))||project.sources.find(s=>!s.words?.length)||project.sources[0];if(!s)return;
  activeSource=s.id;
  try{const status=await native('modelStatus');rememberModelStatus(status);if(!status.installed){await showModels(s.id,status);return;}await runTranscription(s,status.model);}catch(e){fail(e);}
}
async function runTranscription(s,model=modelStatus?.model,suffix=''){work('Transcribing '+s.name+suffix,true);try{const r=await native('transcribe',{model,source:{id:s.id,name:s.name,path:s.path,duration:s.duration}});const ww=r.words||[];if(!ww.length){toast('No speech was detected in this recording.');return;}checkpoint('transcribe','Transcribed '+s.name,{sourceId:s.id,model:r.model,words:ww.length});s.words=ww.map((w,i)=>({...w,id:w.id||String(i)}));s.transcriptionModel=r.model;changed(true);toast('Transcript ready. Listen to the highlighted filler candidates before deleting.');}catch(e){fail(e,true);}finally{finished();}}
$('import').onclick=$('emptyImport').onclick=importAudio;$('importMusic').onclick=importMusic;$('undo').onclick=()=>history(true);$('redo').onclick=()=>history(false);$('delete').onclick=deleteSelection;$('split').onclick=split;
$('play').onclick=play;$('back').onclick=()=>seek(time-15);$('forward').onclick=()=>seek(time+30);$('rate').onchange=()=>{const rate=Number($('rate').value)||1;if(playing&&!playPending){native('setRate',{rate}).catch(()=>{if(previewPlayback)playReview(previewPlayback.mode);else{stop();play();}});}else if(playPending){if(previewPlayback)playReview(previewPlayback.mode);else{stop();play();}}};
$('zoom').oninput=e=>zoom(e.target.value);$('zoomOut').onclick=()=>{ $('zoom').value=Math.max(0,Number($('zoom').value)-8);zoom($('zoom').value);};$('zoomIn').onclick=()=>{$('zoom').value=Math.min(100,Number($('zoom').value)+8);zoom($('zoom').value);};$('fit').onclick=fit;
$('selectTool').onclick=()=>{tool='select';$('selectTool').classList.add('active');$('moveTool').classList.remove('active');};$('moveTool').onclick=()=>{if(arrangementBlocked())return;if(!tracksList().some(t=>!C.isSyncedTrack(project,t.id))){toast('Sync lock is active. Clips cannot be moved on synced tracks.');return;}tool='move';$('moveTool').classList.add('active');$('selectTool').classList.remove('active');};
$('sources').onclick=e=>{const el=e.target.closest('[data-source]');if(!el)return;activeSource=el.dataset.source;if(e.target.closest('[data-add]')){const raw=e.target.closest('[data-add]').dataset.add;addSource(activeSource,raw==='music'?'music':raw==='voice'?'voice':Number(raw));}else if(e.target.closest('[data-transcribe]'))transcribe(activeSource);renderSources();};
$('projectName').onchange=e=>{checkpoint('rename','Renamed project');project.name=e.target.value.trim()||L('Untitled episode');setDirty();renderControls();scheduleAutoSave(false);};
$('open').onclick=async()=>{try{stop();const r=await native('openProject');if(r)loadProject(r);}catch(e){fail(e);}};
async function saveCurrentProject(saveAs=false){
  try{
    const r=await native('saveProject',{project,uiState:currentUiState(),historyEntry:pendingHistoryEntry,syncDetails:lastSyncDetails,saveAs});
    if(r&&!r.cancelled){
      if(r.directory)projectDir=r.directory;
      if(r.name){project.name=r.name;$('projectName').value=r.name;}
      lastSavedAt=formatClock(r.savedAt)||lastSavedAt;
      pendingHistoryEntry=null;lastSyncDetails=null;
      setDirty(false);
      toast('Project saved. Keep the original recordings in their current locations.');
    }
  }catch(e){fail(e);}
}
$('save').onclick=()=>saveCurrentProject(false);
if($('saveAs'))$('saveAs').onclick=()=>saveCurrentProject(true);
$('saveState').onclick=()=>{if(projectDir&&isNative)native('revealFile',{path:projectDir}).catch(()=>{});};
$('recentProjectsList').onclick=async e=>{
  const btn=e.target.closest('[data-recent-path]');if(!btn||busy)return;
  try{stop();const r=await native('openProjectAtPath',{path:btn.dataset.recentPath});if(r)loadProject(r);}catch(e){fail(e);}
};
$('export').onclick=()=>{if(project.clips.length){renderControls();$('exportDialog').showModal();}};$('exportCancel').onclick=()=>$('exportDialog').close();$('exportConfirm').onclick=async()=>{if(project.review?.cuts.some(c=>c.status==='pending')){toast('Approve or restore pending cuts before exporting.');return;}const exportClips=C.renderableClips(project,{forExport:true});if(!exportClips.length){toast('No unmuted tracks are selected for export.');return;}$('exportDialog').close();stop();work('Exporting your episode');try{const r=await native('exportAudio',{sources:sourcePayloads(),clips:exportClips,tracks:C.renderableTracks(project,{forExport:true}),format:document.querySelector('[name="format"]:checked').value,name:project.name});if(r?.path)toast('Export complete: '+r.path);}catch(e){fail(e);}finally{finished();}};
$('exportSubtitles').onclick=async()=>{
  if(busy||!words.length)return;
  if(project.review?.cuts.some(c=>c.status==='pending')){toast('Approve or restore pending cuts before exporting.');return;}
  const format=$('subtitleFormat').value||'srt';
  work('Exporting subtitles');
  try{
    const text=C.exportSubtitles(words,format,C.isMultiSpeaker(project)?tracksList():null);
    const result=await native('exportSubtitles',{name:project.name,format,text});
    if(result?.path)toast('Export complete: '+result.path);
  }catch(e){fail(e);}finally{finished();}
};
$('transcribe').onclick=()=>transcribe();
$('modelManage').onclick=()=>showModels();
$('modelChoice').onchange=()=>{modelChoice=$('modelChoice').value;renderModelChoice();};
$('modelDialog').onclose=()=>{pendingTranscribe=null;};
$('modelCancel').onclick=()=>{pendingTranscribe=null;pendingMagicEdit=false;$('modelDialog').close();};
$('toast').onclick=()=>{clearTimeout(toastTimer);$('toast').hidden=true;};
$('modelInstall').onclick=async()=>{
  if(busy)return;
  const model=modelStatus?.models.find(m=>m.id===modelChoice);if(!model)return;
  const sourceId=pendingTranscribe,resumeMagic=pendingMagicEdit;pendingTranscribe=null;pendingMagicEdit=false;modelError='';$('modelError').hidden=true;$('modelDialog').close();
  work(model.installed?'Selecting transcription model':'Downloading '+model.label,true);
  try{
    if(!model.installed)await native('installModel',{model:model.id});
    rememberModelStatus(await native('selectModel',{model:model.id}));finished();
    if(resumeMagic){await runMagicEdit();return;}
    const source=project.sources.find(s=>s.id===sourceId);
    if(source)await runTranscription(source,model.id);else toast(model.label+' selected. Your other downloaded models are kept.');
  }catch(e){
    if(!isCancelled(e)){modelError=e.message;if(isNative)native('modelStatus').then(rememberModelStatus).catch(()=>{});}
    fail(e,true);
  }finally{finished();}
};
$('cancelWork').onclick=()=>{native('cancelTranscription').catch(fail);ui($('progressDetail'),'Cancelling…');};
$('search').oninput=()=>{clearSelection();renderTranscript();renderTimeline();};$('clearSearch').onclick=()=>{$('search').value='';renderTranscript();renderTimeline();};
$('fillersToggle').onclick=()=>{showFillers=!showFillers;$('fillerPanel').hidden=!showFillers;ui($('fillerChevron'),showFillers?'⌃':'⌄');renderTranscript();renderTimeline();};
$('fillerChips').onclick=e=>{const b=e.target.closest('[data-label]');if(!b)return;const label=b.dataset.label;if(filterLabels.has(label))filterLabels.delete(label);else filterLabels.add(label);$('search').value='';clearSelection();renderTranscript();renderTimeline();};
function applyMatches(removeNow){
  const activeMatches=C.filterUnlockedMatches(matches);
  if(busy||!activeMatches.length||(removeNow&&project.review))return;
  // Check adjacent tokens separately so one audible match cannot validate a
  // silent neighbor. Merge passing intervals before writing the review.
  const proposals=C.mergeMatchProposals(activeMatches,{joinAdjacent:false});
  return applyTextProposals(proposals,removeNow?'remove':'review');
}
$('bulkDelete').onclick=()=>applyMatches(false);
$('bulkRemoveNow').onclick=()=>applyMatches(true);
function commitClips(clips,id=selectedClip,action='clip_edit',summary='Edited segments'){
 if(arrangementBlocked())return false;
 if(JSON.stringify(clips)===JSON.stringify(project.clips))return false;
 try{C.validate({...project,clips});}catch(e){fail(e);return false;}
 checkpoint(action,summary);project.clips=clips;setDirty();time=Math.min(time,C.duration(project));clearSelection();selectedClip=id;render();scheduleAutoSave(false);return true;
}
function copySegment(){if(busy)return;const c=project.clips.find(c=>c.id===selectedClip);if(!c)return;copiedClip={...c};renderControls();toast('Segment copied. Place the playhead, choose a track, then paste.');}
function pasteSegment(){if(busy||!copiedClip||arrangementBlocked())return;try{const clips=C.pasteClip(project.clips,copiedClip,time,activeTrack,syncEditOptions()),added=clips.find(c=>!project.clips.some(old=>old.id===c.id));commitClips(clips,added?.id);}catch(e){fail(e);}}
$('copy').onclick=copySegment;$('paste').onclick=pasteSegment;
function setActiveTrack(trackId,{scrollIntoView=false}={}){
  const lanes=visualLanes();
  if(!lanes.some(l=>l.id===trackId))return;
  if(activeTrack!==trackId){
    activeTrack=trackId;
    $('editTrack').value=String(activeTrack);
    const cur=selectedClip?project.clips.find(c=>c.id===selectedClip):null;
    if(cur&&cur.track!==activeTrack)selectedClip=null;
    renderTimeline();
  }else{
    renderControls();
  }
  if(scrollIntoView){
    document.querySelector?.(`.lane[data-track="${activeTrack}"]`)?.scrollIntoView?.({block:'nearest'});
    document.querySelector?.(`[data-track-label="${activeTrack}"]`)?.scrollIntoView?.({block:'nearest'});
  }
}
$('editTrack').onchange=e=>{activeTrack=Number(e.target.value);renderTimeline();};
$('speakerFilter').onchange=e=>{speakerFilter=e.target.value;clearSelection();renderTranscript();};
$('trackLabels').onclick=e=>{
  if(busy)return;
  const collapseBtn=e.target.closest?.('[data-collapse-track]');
  if(collapseBtn){
    const key=Number(collapseBtn.dataset.collapseTrack);
    if(collapsedTracks.has(key))collapsedTracks.delete(key);
    else collapsedTracks.add(key);
    renderedTracksSignature='';
    renderedLabelsSignature='';
    renderTimeline();
    return;
  }
  const monSoloBtn=e.target.closest?.('[data-monitor-solo]');
  if(monSoloBtn){
    const id=Number(monSoloBtn.dataset.monitorSolo);
    const wasSolo=monitorOf(id).solo;
    monitorState.clear();
    if(!wasSolo)monitorState.set(id,{solo:true,muted:false,gain:1});
    renderTrackLabels(tracksList().filter(t=>t.role!=='reference'),C.isMultiSpeaker(project));
    refreshLivePlaybackForMonitor();
    return;
  }
  const deleteBtn=e.target.closest?.('[data-delete-track]');
  if(deleteBtn){openDeleteTrackDialog(Number(deleteBtn.dataset.deleteTrack));return;}
  const muteBtn=e.target.closest('[data-mute]'),localBtn=e.target.closest('[data-local-vol]');
  if(localBtn){toggleLocalVolume(Number(localBtn.dataset.localVol));return;}
  if(muteBtn){
    const id=Number(muteBtn.dataset.mute);
    const next=C.ensureProjectTracks(project);
    const track=next.tracks.find(t=>t.id===id);if(!track)return;
    checkpoint('mute','Toggled mute on '+track.name);
    track.muted=!track.muted;
    project=next;
    setDirty();render();scheduleAutoSave(false);
    return;
  }
  if(!e.target.closest?.('input,button')){
    const row=e.target.closest?.('[data-track-label]');
    if(row)setActiveTrack(Number(row.dataset.trackLabel));
  }
};
let trackGainSnapshot=null;
function parseTrackGainTarget(target){
  const slider=target?.closest?.('[data-track-gain]')||(target?.dataset?.trackGain!=null?target:null);
  if(slider&&slider.dataset?.trackGain!=null){
    const raw=Number(slider.value);
    return {id:Number(slider.dataset.trackGain),gain:Number.isFinite(raw)?Math.max(0,Math.min(4,raw/100)):null,source:'slider'};
  }
  const input=target?.closest?.('[data-track-gain-input]')||(target?.dataset?.trackGainInput!=null?target:null);
  if(input&&input.dataset?.trackGainInput!=null){
    const text=String(input.value??'').trim();
    if(text==='')return {id:Number(input.dataset.trackGainInput),gain:null,source:'input'};
    const raw=Number(text);
    return {id:Number(input.dataset.trackGainInput),gain:Number.isFinite(raw)?Math.max(0,Math.min(4,raw/100)):null,source:'input'};
  }
  return null;
}
$('trackLabels').oninput=e=>{
  const parsed=parseTrackGainTarget(e.target);
  if(!parsed||parsed.gain===null)return;
  const {id,gain,source}=parsed;
  if(!trackGainSnapshot)trackGainSnapshot=snapshot();
  project=C.setTrackGain(project,id,gain);
  const row=document.querySelector?.(`[data-track-label="${id}"]`);
  const pctStr=String(Math.round(gain*100));
  if(row){
    const slider=row.querySelector?.(`[data-track-gain="${id}"]`);
    const pctInput=row.querySelector?.(`[data-track-gain-input="${id}"]`);
    if(slider&&source!=='slider')slider.value=String(Math.min(300,Math.round(gain*100)));
    if(pctInput&&source!=='input')pctInput.value=pctStr;
  }
  renderTimeline();
};
$('trackLabels').onchange=e=>{
  const parsed=parseTrackGainTarget(e.target);
  if(!parsed)return;
  const id=parsed.id;
  const existing=trackOf(id)?.gain??1;
  const gain=parsed.gain!==null?parsed.gain:existing;
  if(trackGainSnapshot){
    undoStack.push(trackGainSnapshot);if(undoStack.length>60)undoStack.shift();redoStack=[];
    trackGainSnapshot=null;
  }else{checkpoint('track_volume','Adjusted track volume');}
  pendingHistoryEntry={action:'track_volume',summary:'Set track '+id+' volume to '+Math.round(gain*100)+'%',timestamp:new Date().toISOString()};
  project=C.setTrackGain(project,id,gain);
  setDirty();render();scheduleAutoSave(false);refreshLivePlaybackForMonitor();
};
$('trackLabels').onkeydown=e=>{
  if(e.key==='Enter'&&e.target?.closest?.('.track-gain-input')){
    e.preventDefault();
    e.target.blur?.();
  }
};
$('trackLabels').ondblclick=e=>{
  const slider=e.target.closest?.('[data-track-gain]');
  if(!slider||busy)return;
  const id=Number(slider.dataset.trackGain);
  checkpoint('track_volume','Reset track '+id+' volume to 100%');
  project=C.setTrackGain(project,id,1);
  changed(false);
};
function updateLocalVolumeUI(){
  const bar=$('localVolumeBar'),overlay=$('localVolOverlay');
  if(!localVol||project.review){
    bar.hidden=true;overlay.hidden=true;return;
  }
  const tMeta=trackOf(localVol.trackId),lm=laneMetrics(localVol.trackId);
  bar.hidden=false;
  $('localVolTrackName').textContent=C.isMultiSpeaker(project)?(tMeta?.name||''):L(tMeta?.name||'Voice');
  $('localVolStart').value=localVol.start.toFixed(2);
  $('localVolEnd').value=localVol.end.toFixed(2);
  const pct=Math.round(localVol.gain*100);
  $('localVolSlider').value=String(Math.min(300,pct));
  $('localVolGain').value=String(pct);
  $('localVolDb').textContent=gainDbLabel(localVol.gain);
  $('localVolRamp').value=String(Math.round((localVol.ramp||C.DEFAULT_VOLUME_RAMP)*1000));
  $('localVolDelete').hidden=!localVol.regionId;
  overlay.hidden=false;
  overlay.style.left=(localVol.start*scale)+'px';
  overlay.style.width=Math.max(4,(localVol.end-localVol.start)*scale)+'px';
  overlay.style.top=lm.top+'px';
  overlay.style.height=lm.height+'px';
  $('localVolOverlayLabel').textContent=`${pct}% (${gainDbLabel(localVol.gain)})`;
}
function toggleLocalVolume(trackId,region=null){
  if(busy||arrangementBlocked())return;
  if(!region&&localVol&&localVol.trackId===trackId){
    localVol=null;renderedLabelsSignature='';render();return;
  }
  let start,end,gain=1.0,ramp=C.DEFAULT_VOLUME_RAMP,regionId=null;
  if(region){
    start=region.start;end=region.end;gain=region.gain;ramp=region.ramp??C.DEFAULT_VOLUME_RAMP;regionId=region.id;
  }else if(range&&range.track===trackId&&range.end-range.start>=0.05){
    start=range.start;end=range.end;
  }else{
    const bounds=selected.size?selectionBounds():null;
    if(bounds&&bounds.track===trackId&&bounds.end-bounds.start>=0.05){
      start=bounds.start;end=bounds.end;
    }else{
      const total=Math.max(1,C.duration(project));
      start=Math.max(0,Math.min(Math.max(0,total-4),time-2));
      end=Math.min(total,Math.max(start+0.5,start+4));
    }
  }
  localVol={trackId,regionId,start,end,gain,ramp};
  activeTrack=trackId;$('editTrack').value=String(trackId);
  renderedLabelsSignature='';
  render();
}
function syncLocalVolInputs(source){
  if(!localVol)return;
  if(source==='slider')localVol.gain=Math.max(0,Math.min(4,Number($('localVolSlider').value)/100));
  else if(source==='number')localVol.gain=Math.max(0,Math.min(4,Number($('localVolGain').value)/100));
  const s=Number($('localVolStart').value),e=Number($('localVolEnd').value),rampMs=Number($('localVolRamp').value);
  if(Number.isFinite(s)&&s>=0)localVol.start=s;
  if(Number.isFinite(e)&&e>localVol.start+0.02)localVol.end=e;
  if(Number.isFinite(rampMs)&&rampMs>=5&&rampMs<=1000)localVol.ramp=rampMs/1000;
  updateLocalVolumeUI();
  renderTimeline();
}
$('localVolSlider').oninput=()=>syncLocalVolInputs('slider');
$('localVolGain').oninput=()=>syncLocalVolInputs('number');
$('localVolStart').onchange=$('localVolEnd').onchange=$('localVolRamp').onchange=()=>syncLocalVolInputs('bounds');
$('localVolApply').onclick=()=>{
  if(!localVol||busy||arrangementBlocked())return;
  try{
    const s=Number($('localVolStart').value),e=Number($('localVolEnd').value),g=Number($('localVolGain').value)/100,ramp=Number($('localVolRamp').value)/1000;
    const regId=localVol.regionId||C.uid();
    const next=C.upsertTrackVolumeRegion(project,localVol.trackId,{id:regId,start:s,end:e,gain:g,ramp});
    checkpoint('local_volume','Adjusted local volume on track '+localVol.trackId,{trackId:localVol.trackId,start:s,end:e,gain:g,ramp});
    project=next;localVol.regionId=regId;localVol.start=s;localVol.end=e;localVol.gain=g;localVol.ramp=ramp;
    changed(false);
    toast('Local volume window applied.');
  }catch(err){fail(err);}
};
$('localVolDelete').onclick=()=>{
  if(!localVol||!localVol.regionId||busy||arrangementBlocked())return;
  const next=C.removeTrackVolumeRegion(project,localVol.trackId,localVol.regionId);
  checkpoint('remove_local_volume','Removed local volume window on track '+localVol.trackId,{trackId:localVol.trackId,regionId:localVol.regionId});
  project=next;localVol=null;renderedLabelsSignature='';changed(false);
  toast('Local volume window removed.');
};
$('localVolClose').onclick=()=>{localVol=null;renderedLabelsSignature='';render();};
$('silence').onclick=()=>{if(busy||arrangementBlocked())return;if(C.isSyncedTrack(project,activeTrack)){toast('Sync lock is active. Silence cannot be inserted onto synced tracks.');return;}$('silenceDialog').showModal();};
$('silenceCancel').onclick=()=>$('silenceDialog').close();
$('silenceConfirm').onclick=()=>{if(busy||arrangementBlocked())return;const duration=Number($('silenceDuration').value);if(!Number.isFinite(duration)||duration<.01||duration>3600){toast('Choose a silence duration between 0.01 and 3600 seconds.');return;}try{const clips=C.insertSilence(project.clips,activeTrack,time,duration,syncEditOptions()),added=clips.find(c=>!project.clips.some(old=>old.id===c.id));$('silenceDialog').close();commitClips(clips,added?.id);}catch(e){fail(e);}};
function previewSelectedClipGain(gain){
  const c=project.clips.find(x=>x.id===selectedClip);
  if(!c||c.kind==='silence'||busy||arrangementBlocked())return;
  if(!clipGainSnapshot)clipGainSnapshot=snapshot();
  const clamped=Math.max(0,Math.min(4,gain));
  const edited=C.normalizeClip({...c,gain:clamped});
  project.clips=project.clips.map(x=>x.id===c.id?edited:x);
  if($('clipGainDb'))$('clipGainDb').textContent=gainDbLabel(clamped);
  renderTimeline();
}
function commitSelectedClipGain(gain){
  const c=project.clips.find(x=>x.id===selectedClip);
  if(!c||c.kind==='silence'||busy||arrangementBlocked()){clipGainSnapshot=null;return;}
  const clamped=Math.max(0,Math.min(4,gain));
  const edited=C.normalizeClip({...c,gain:clamped});
  if(clipGainSnapshot){
    undoStack.push(clipGainSnapshot);if(undoStack.length>60)undoStack.shift();redoStack=[];
    clipGainSnapshot=null;
  }else{
    if(Math.abs((c.gain??1)-clamped)<0.0001)return;
    checkpoint('clip_volume','Adjusted segment volume');
  }
  pendingHistoryEntry={action:'clip_volume',summary:'Set segment volume to '+Math.round(clamped*100)+'%',timestamp:new Date().toISOString()};
  project.clips=project.clips.map(x=>x.id===c.id?edited:x);
  setDirty();render();scheduleAutoSave(false);refreshLivePlaybackForMonitor();
}
if($('clipGainSlider')){
  $('clipGainSlider').oninput=e=>{
    const pct=Number(e.target.value);if(!Number.isFinite(pct))return;
    $('clipGain').value=String(Math.round(pct));
    previewSelectedClipGain(pct/100);
  };
  $('clipGainSlider').onchange=e=>{
    const pct=Number(e.target.value);if(!Number.isFinite(pct))return;
    commitSelectedClipGain(pct/100);
  };
  $('clipGainSlider').ondblclick=()=>{
    if(busy||arrangementBlocked())return;
    clipGainSnapshot=null;
    commitSelectedClipGain(1);
  };
}
$('clipGain').oninput=e=>{
  const text=String(e.target.value??'').trim();if(!text)return;
  const pct=Number(text);if(!Number.isFinite(pct)||pct<0||pct>400)return;
  if($('clipGainSlider'))$('clipGainSlider').value=String(Math.min(300,Math.round(pct)));
  previewSelectedClipGain(pct/100);
};
$('clipGain').onchange=e=>{
  const pct=Number(e.target.value);
  if(!Number.isFinite(pct)||pct<0||pct>400)return;
  commitSelectedClipGain(pct/100);
};
$('clipGain').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();e.target.blur?.();}};
$('applyEffects').onclick=()=>{if(busy||arrangementBlocked())return;const c=project.clips.find(c=>c.id===selectedClip);if(!c||c.kind==='silence')return;const fadeIn=Number($('fadeIn').value),fadeOut=Number($('fadeOut').value),gain=Number($('clipGain').value)/100;if(![fadeIn,fadeOut,gain].every(Number.isFinite)||fadeIn<0||fadeOut<0||gain<0||gain>4){toast('Use nonnegative fade durations and a volume from 0 to 400%.');return;}clipGainSnapshot=null;const edited=C.normalizeClip({...c,fadeIn,fadeOut,gain});commitClips(project.clips.map(x=>x.id===c.id?edited:x));};
$('applyPosition').onclick=()=>{if(busy||arrangementBlocked())return;const c=project.clips.find(c=>c.id===selectedClip),v=Number($('clipStart').value);if(c&&Number.isFinite(v)&&v>=0){try{commitClips(C.moveClip(project.clips,c.id,v,activeTrack,syncEditOptions()));}catch(e){fail(e);}}};
// Multi-speaker setup & synchronization workflow
function renderMultiSpeakerDialog(){
  const hasRef=!!msDraft.reference;
  const zoomRadio=document.querySelector('input[name="syncMethod"][value="zoom"]');
  if(zoomRadio)zoomRadio.disabled=!hasRef;
  if(!hasRef&&msDraft.method==='zoom')msDraft.method='clap';
  for(const radio of document.querySelectorAll('input[name="syncMethod"]'))radio.checked=radio.value===msDraft.method;
  $('msClapOptions').hidden=msDraft.method!=='clap';
  $('msClapWindow').value=String(msDraft.clapWindow||600);
  $('msClearReference').hidden=!hasRef;
  $('msReferenceInfo').textContent=hasRef?`${msDraft.reference.name} · ${fmt(msDraft.reference.duration)}`:L('No Zoom combined reference selected.');
  $('msSpeakerRows').innerHTML=msDraft.speakers.length?msDraft.speakers.map((sp,i)=>`<div class="ms-row" data-ms-idx="${i}"><span class="track-color-dot" style="background:${C.DEFAULT_COLORS[i%C.DEFAULT_COLORS.length]}"></span><input type="text" data-ms-name="${i}" value="${escape(sp.name)}" aria-label="${escape(L('Speaker name'))}"><span class="ms-file-meta" title="${escape(sp.source.name)}">${escape(sp.source.name)} · ${fmt(sp.source.duration)}</span><button type="button" data-ms-remove="${i}">${escape(L('Remove'))}</button></div>`).join(''):`<div class="subtle">${escape(L('Add two or more separate speaker recordings to synchronize.'))}</div>`;
  $('msMusicRows').innerHTML=msDraft.music.length?msDraft.music.map((m,i)=>`<div class="ms-row ms-music-row"><span class="track-color-dot" style="background:#9b98bc"></span><span class="ms-file-meta" title="${escape(m.name)}">${escape(m.name)} · ${fmt(m.duration)}</span><span class="ms-badge-ok">${escape(L('Unlocked'))}</span><button type="button" data-ms-remove-music="${i}">${escape(L('Remove'))}</button></div>`).join(''):`<div class="subtle">${escape(L('Optional: add music files. They stay unlocked and can move freely on the timeline.'))}</div>`;
  $('msTrimPreRoll').checked=!!msDraft.trimPreRoll;
  renderMultiSpeakerResults();
}
function recomputeClapOffsets(){
  if(!msDraft.results||msDraft.results.method!=='clap')return;
  const anchor=Math.max(...msDraft.results.alignments.map(a=>a.clapTime||0));
  msDraft.results.anchorTime=anchor;
  for(const a of msDraft.results.alignments)a.syncOffset=Math.max(0,anchor-(a.clapTime||0));
}
function renderMultiSpeakerResults(){
  const res=msDraft.results;
  if(!res||!res.alignments?.length){$('msResults').innerHTML='';return;}
  if(res.method==='clap'){
    $('msResults').innerHTML=res.alignments.map((a,i)=>{
      const cands=(a.candidates||[]).map(c=>`<option value="${c.time}" ${Math.abs(c.time-a.clapTime)<0.002?'selected':''}>${fmt(c.time,true)} · ${Math.round(c.score)}</option>`).join('');
      return `<div class="ms-result-row"><b>${escape(a.name)}</b><div class="ms-result-controls">${cands?`<select data-ms-cand="${i}">${cands}</select>`:''}<label>${escape(L('Clap'))} <input type="number" step="0.001" min="0" data-ms-clap="${i}" value="${Number(a.clapTime||0).toFixed(3)}"> s</label><span class="${a.lowConfidence?'ms-badge-warn':'ms-badge-ok'}">${a.lowConfidence?L('Low confidence'):Math.round((a.confidence||0)*100)+'%'}</span></div><span class="ms-result-offset">+${Number(a.syncOffset||0).toFixed(3)} s</span></div>`;
    }).join('');
  }else{
    $('msResults').innerHTML=res.alignments.map(a=>{
      const drift=Number.isFinite(a.driftPpm)?` · ${a.driftPpm>=0?'+':''}${a.driftPpm.toFixed(1)} ppm`:'';
      return `<div class="ms-result-row"><b>${escape(a.name)}</b><div class="ms-result-controls"><span class="${(a.confidence||0)>=2.5?'ms-badge-ok':'ms-badge-warn'}">${Number(a.confidence||0).toFixed(1)}×</span><span class="subtle">${escape(drift)}</span></div><span class="ms-result-offset">+${Number(a.syncOffset||0).toFixed(3)} s</span></div>`;
    }).join('');
  }
}
function openMultiSpeakerDialog(){
  if(busy||arrangementBlocked())return;
  if(C.isMultiSpeaker(project)){
    const tracks=tracksList(),srcMap=new Map(project.sources.map(s=>[s.id,s]));
    const refTrack=tracks.find(t=>t.role==='reference');
    const speakers=tracks.filter(t=>t.role==='speaker').map(t=>({name:t.name,source:srcMap.get(t.sourceId)})).filter(x=>x.source);
    const musicTrackIds=new Set(tracks.filter(t=>t.role==='music').map(t=>t.id));
    const musicSeen=new Set(),musicList=[];
    for(const c of project.clips){
      if(musicTrackIds.has(c.track)&&c.sourceId&&!musicSeen.has(c.sourceId)){
        const s=srcMap.get(c.sourceId);if(s){musicSeen.add(s.id);musicList.push(s);}
      }
    }
    msDraft={
      speakers,
      reference:refTrack?srcMap.get(refTrack.sourceId)||null:null,
      music:musicList,
      method:project.sync?.method==='zoom'?'zoom':'clap',
      clapWindow:600,
      results:{
        method:project.sync?.method==='zoom'?'zoom':'clap',
        referenceOffset:refTrack?.syncOffset??0,
        alignments:tracks.filter(t=>t.role==='speaker').map(t=>({
          sourceId:t.sourceId,name:t.name,syncOffset:t.syncOffset??0,clapTime:t.clapTime??0,confidence:t.syncConfidence??1,driftPpm:t.driftPpm,referenceOffset:refTrack?.syncOffset??0,candidates:[]
        }))
      },
      trimPreRoll:false
    };
  }else{
    msDraft={speakers:[],reference:null,music:[],method:'clap',clapWindow:600,results:null,trimPreRoll:false};
  }
  ui($('msSyncStatus'),'');
  renderMultiSpeakerDialog();
  I.apply(document);
  $('multiSpeakerDialog').showModal();
}
async function analyzeMultiSpeakerSync(){
  if(msDraft.speakers.length<2){toast('Add at least two speaker recordings first.');return null;}
  if(msDraft.method==='zoom'&&!msDraft.reference){toast('Choose a Zoom combined audio file for correlation sync.');return null;}
  ui($('msSyncStatus'),'Analyzing alignment…');
  $('msAnalyze').disabled=true;$('msApply').disabled=true;
  try{
    const payload={
      method:msDraft.method,
      searchWindowSeconds:Number($('msClapWindow').value)||600,
      tracks:msDraft.speakers.map(sp=>({id:sp.source.id,name:sp.name,path:sp.source.path})),
      ...(msDraft.method==='zoom'&&msDraft.reference?{reference:{id:msDraft.reference.id,name:msDraft.reference.name,path:msDraft.reference.path}}:{})
    };
    const res=await native('syncAudio',payload);
    msDraft.results=res;
    ui($('msSyncStatus'),'Alignment ready.');
    renderMultiSpeakerResults();
    return res;
  }catch(e){ui($('msSyncStatus'),'');fail(e,true);return null;}
  finally{$('msAnalyze').disabled=false;$('msApply').disabled=false;}
}
$('multiSpeakerSetup').onclick=$('emptyMultiSpeaker').onclick=$('openSyncDialog').onclick=openMultiSpeakerDialog;
$('msCancel').onclick=()=>$('multiSpeakerDialog').close();
$('msAddSpeakers').onclick=async()=>{
  try{
    const r=await native('importAudio');
    const sources=Array.isArray(r)?r:r.sources||[];
    for(const s of sources){
      if(!msDraft.speakers.some(x=>x.source.id===s.id)){
        msDraft.speakers.push({name:s.name.replace(/\.[^.]+$/,'')||s.name,source:s});
      }
    }
    msDraft.results=null;renderMultiSpeakerDialog();
  }catch(e){fail(e);}
};
$('msChooseReference').onclick=async()=>{
  try{
    const r=await native('importAudio');
    const sources=Array.isArray(r)?r:r.sources||[];
    if(sources.length){msDraft.reference=sources[0];msDraft.method='zoom';msDraft.results=null;renderMultiSpeakerDialog();}
  }catch(e){fail(e);}
};
$('msClearReference').onclick=()=>{msDraft.reference=null;if(msDraft.method==='zoom')msDraft.method='clap';msDraft.results=null;renderMultiSpeakerDialog();};
$('msAddMusic').onclick=async()=>{
  try{
    const r=await native('importAudio');
    const sources=Array.isArray(r)?r:r.sources||[];
    for(const s of sources){
      if(!msDraft.music.some(x=>x.id===s.id))msDraft.music.push(s);
    }
    renderMultiSpeakerDialog();
  }catch(e){fail(e);}
};
$('msMusicRows').onclick=e=>{
  const btn=e.target.closest('[data-ms-remove-music]');if(!btn)return;
  msDraft.music.splice(Number(btn.dataset.msRemoveMusic),1);
  renderMultiSpeakerDialog();
};
for(const radio of document.querySelectorAll('input[name="syncMethod"]')){
  radio.onchange=e=>{msDraft.method=e.target.value;msDraft.results=null;renderMultiSpeakerDialog();};
}
$('msSpeakerRows').oninput=e=>{
  const idx=e.target.dataset?.msName;
  if(idx!=null&&msDraft.speakers[Number(idx)])msDraft.speakers[Number(idx)].name=e.target.value;
};
$('msSpeakerRows').onclick=e=>{
  const btn=e.target.closest('[data-ms-remove]');if(!btn)return;
  msDraft.speakers.splice(Number(btn.dataset.msRemove),1);
  msDraft.results=null;renderMultiSpeakerDialog();
};
$('msResults').onchange=e=>{
  const idx=e.target.dataset?.msCand;
  if(idx!=null&&msDraft.results?.alignments[Number(idx)]){
    msDraft.results.alignments[Number(idx)].clapTime=Number(e.target.value);
    recomputeClapOffsets();renderMultiSpeakerResults();
  }
};
$('msResults').oninput=e=>{
  const idx=e.target.dataset?.msClap;
  if(idx!=null&&msDraft.results?.alignments[Number(idx)]){
    const val=Number(e.target.value);
    if(Number.isFinite(val)&&val>=0){msDraft.results.alignments[Number(idx)].clapTime=val;recomputeClapOffsets();renderMultiSpeakerResults();}
  }
};
$('msAnalyze').onclick=analyzeMultiSpeakerSync;
$('msApply').onclick=async()=>{
  if(msDraft.speakers.length<2){toast('Add at least two speaker recordings first.');return;}
  let res=msDraft.results;
  if(!res)res=await analyzeMultiSpeakerSync();
  if(!res)return;
  try{
    await ensureProjectDirForSources();
    const prevById=new Map(project.sources.map(s=>[s.id,s]));
    const allSources=[];const seen=new Set();
    for(const s of [...msDraft.speakers.map(sp=>sp.source),...(msDraft.reference?[msDraft.reference]:[]),...(msDraft.music||[])]){
      if(seen.has(s.id))continue;seen.add(s.id);
      const old=prevById.get(s.id);
      allSources.push(old?.words&&!s.words?{...s,words:old.words,transcriptionModel:old.transcriptionModel}:s);
    }
    const alignments=res.alignments.map((a,i)=>({
      ...a,
      name:msDraft.speakers[i]?.name||a.name,
      ...(msDraft.reference&&res.referenceOffset!==undefined?{referenceOffset:res.referenceOffset}:{})
    }));
    const next=C.createMultiSpeakerProject({
      name:project.name,
      sources:allSources,
      alignments,
      method:msDraft.method,
      referenceSourceId:msDraft.reference?.id||null,
      musicSources:(msDraft.music||[]).map(m=>m.id),
      trimPreRoll:$('msTrimPreRoll').checked
    });
    lastSyncDetails=res;
    checkpoint('sync','Applied '+msDraft.method+' multi-speaker sync',{method:msDraft.method,speakers:msDraft.speakers.length,trimPreRoll:$('msTrimPreRoll').checked});
    project=next;activeSource=allSources[0]?.id;activeTrack=0;speakerFilter='all';renderedTracksSignature='';renderedLabelsSignature='';
    $('multiSpeakerDialog').close();
    changed(true);fit();
    toast('Multi-speaker tracks synced and locked.');
  }catch(e){fail(e);}
};
$('trimPreRoll').onclick=()=>{
  if(busy||arrangementBlocked()||!C.isSyncLocked(project))return;
  try{
    const next=C.trimSyncedPreRoll(project);
    checkpoint('trim_preroll','Trimmed leading pre-roll to common start');
    project=next;changed(true);fit();
    toast('Trimmed leading pre-roll to common start.');
  }catch(e){fail(e);}
};
// Delete Track (with confirmation) & Add Track (Voice synced via Zoom / Unlocked Music)
function openDeleteTrackDialog(trackId){
  if(busy||arrangementBlocked())return;
  const t=trackOf(trackId);
  if(!t)return;
  pendingDeleteTrackId=trackId;
  const displayName=C.isMultiSpeaker(project)?t.name:L(t.name);
  const clipCount=project.clips.filter(c=>c.track===trackId).length;
  ui($('deleteTrackMessage'),clipCount>0
    ?`Delete track "${displayName}" and its ${clipCount} segment${clipCount===1?'':'s'}?`
    :`Delete track "${displayName}" from the timeline?`);
  I.apply(document);
  $('deleteTrackDialog').showModal();
}
$('deleteTrackCancel').onclick=()=>{pendingDeleteTrackId=null;$('deleteTrackDialog').close();};
$('deleteTrackConfirm').onclick=()=>{
  if(busy||arrangementBlocked()||pendingDeleteTrackId==null)return;
  const t=trackOf(pendingDeleteTrackId);
  if(!t){pendingDeleteTrackId=null;$('deleteTrackDialog').close();return;}
  try{
    const next=C.deleteTrack(project,t.id);
    checkpoint('delete_track','Deleted track '+t.name,{trackId:t.id,name:t.name,role:t.role});
    project=next;
    monitorState.delete(t.id);
    collapsedTracks.delete(t.id);
    if(localVol?.trackId===t.id)localVol=null;
    if(speakerFilter===String(t.id))speakerFilter='all';
    const remainingVisible=tracksList().filter(x=>x.role!=='reference');
    activeTrack=remainingVisible[0]?.id??0;
    pendingDeleteTrackId=null;
    renderedTracksSignature='';renderedLabelsSignature='';
    $('deleteTrackDialog').close();
    changed(true);
    toast(`Deleted track "${t.name}". ⌘Z to undo.`);
  }catch(e){fail(e);}
};
function findProjectReferenceSource(){
  const refTrack=tracksList().find(t=>t.role==='reference');
  return refTrack?project.sources.find(s=>s.id===refTrack.sourceId)||null:null;
}
function renderAddTrackDialog(){
  const isVoice=addTrackDraft.type==='voice';
  for(const radio of document.querySelectorAll('input[name="addTrackType"]'))radio.checked=radio.value===addTrackDraft.type;
  $('addTrackVoiceOptions').hidden=!isVoice;
  $('addTrackMusicOptions').hidden=isVoice;
  const sel=$('addTrackExistingSource');
  sel.innerHTML=`<option value="">${escape(L('Or choose from imported library…'))}</option>`+project.sources.map(s=>`<option value="${escape(s.id)}">${escape(s.name)} · ${fmt(s.duration)}</option>`).join('');
  sel.value=(addTrackDraft.source&&project.sources.some(s=>s.id===addTrackDraft.source.id))?addTrackDraft.source.id:'';
  $('addTrackFileInfo').textContent=addTrackDraft.source
    ?`${addTrackDraft.source.name} · ${fmt(addTrackDraft.source.duration)}`
    :(isVoice?L('No voice recording chosen yet.'):L('Optional: choose a music file now, or leave empty to add clips later.'));
  const existingRef=findProjectReferenceSource();
  if(addTrackDraft.reference){
    const sameAsProject=Boolean(existingRef&&addTrackDraft.reference.id===existingRef.id);
    $('addTrackRefInfo').textContent=sameAsProject
      ?`${addTrackDraft.reference.name} · ${fmt(addTrackDraft.reference.duration)} · ${L('using project reference')}`
      :`${addTrackDraft.reference.name} · ${fmt(addTrackDraft.reference.duration)}`;
    ui($('addTrackChooseRef'),'Change Zoom file');
  }else{
    $('addTrackRefInfo').textContent=L('No Zoom combined reference selected.');
    ui($('addTrackChooseRef'),'Choose Zoom file');
  }
  const hasExistingSpeakers=tracksList().some(t=>t.role==='speaker'&&(C.isSyncLocked(project)||project.clips.some(c=>c.track===t.id)));
  ui($('addTrackVoiceHint'),hasExistingSpeakers
    ?'Other tracks and their edits will stay intact while this track syncs via Zoom.'
    :'Add a Zoom combined file to sync with other tracks, or add directly as the first voice track.');
  ui($('addTrackConfirm'),isVoice?'Sync & add voice track':'Add music track');
}
function openAddTrackDialog(){
  if(busy||arrangementBlocked())return;
  addTrackDraft={type:'voice',name:'',nameEdited:false,source:null,reference:findProjectReferenceSource()};
  $('addTrackName').value='';
  $('addTrackMusicStart').value=String(Number(Math.max(0,time).toFixed(2)));
  $('addTrackMusicFadeIn').value='0';
  $('addTrackMusicFadeOut').value='0';
  ui($('addTrackStatus'),'');
  renderAddTrackDialog();
  I.apply(document);
  $('addTrackDialog').showModal();
}
$('addTrack').onclick=openAddTrackDialog;
$('addTrackCancel').onclick=()=>$('addTrackDialog').close();
$('addTrackName').oninput=e=>{addTrackDraft.name=e.target.value;addTrackDraft.nameEdited=Boolean(e.target.value.trim());};
function setAddTrackType(nextType){
  addTrackDraft.type=nextType==='music'?'music':'voice';
  ui($('addTrackStatus'),'');
  renderAddTrackDialog();
}
for(const radio of document.querySelectorAll('input[name="addTrackType"]')){
  radio.onchange=e=>setAddTrackType(e.target.value);
}
$('addTrackDialog').onchange=e=>{
  if(e.target?.name==='addTrackType')setAddTrackType(e.target.value);
};
$('addTrackChooseFile').onclick=async()=>{
  try{
    const r=await native('importAudio');
    const sources=Array.isArray(r)?r:r.sources||[];
    if(sources.length){
      addTrackDraft.source=sources[0];
      if(!addTrackDraft.nameEdited){
        const base=sources[0].name.replace(/\.[^.]+$/,'')||sources[0].name;
        addTrackDraft.name=base;
        $('addTrackName').value=base;
      }
      renderAddTrackDialog();
    }
  }catch(e){fail(e);}
};
$('addTrackExistingSource').onchange=e=>{
  const sid=e.target.value;
  const src=sid?project.sources.find(s=>s.id===sid)||null:null;
  addTrackDraft.source=src;
  if(src&&!addTrackDraft.nameEdited){
    const base=src.name.replace(/\.[^.]+$/,'')||src.name;
    addTrackDraft.name=base;
    $('addTrackName').value=base;
  }
  renderAddTrackDialog();
};
$('addTrackChooseRef').onclick=async()=>{
  try{
    const r=await native('importAudio');
    const sources=Array.isArray(r)?r:r.sources||[];
    if(sources.length){
      addTrackDraft.reference=sources[0];
      renderAddTrackDialog();
    }
  }catch(e){fail(e);}
};
$('addTrackMusicPresets').onclick=e=>{
  const btn=e.target.closest?.('[data-music-place]');
  if(!btn)return;
  const mode=btn.dataset.musicPlace;
  const target=mode==='start'?0:mode==='end'?C.duration(project):time;
  $('addTrackMusicStart').value=String(Number(Math.max(0,target).toFixed(2)));
};
$('addTrackConfirm').onclick=async()=>{
  if(busy||arrangementBlocked())return;
  const rawName=($('addTrackName').value||'').trim();
  if(addTrackDraft.type==='music'){
    const start=Number($('addTrackMusicStart').value);
    const fadeIn=Number($('addTrackMusicFadeIn').value)||0;
    const fadeOut=Number($('addTrackMusicFadeOut').value)||0;
    if(!Number.isFinite(start)||start<0){toast('Music placement time must be nonnegative.');return;}
    if(!Number.isFinite(fadeIn)||fadeIn<0||!Number.isFinite(fadeOut)||fadeOut<0){toast('Transition fade durations must be nonnegative.');return;}
    try{
      await ensureProjectDirForSources();
      const added=C.addMusicTrack(project,{name:rawName,source:addTrackDraft.source,start,fadeIn,fadeOut});
      const addedTrack=C.projectTracks(added.project).find(t=>t.id===added.trackId);
      checkpoint('add_track','Added music track '+(addedTrack?.name||'Music'),{trackId:added.trackId,role:'music',name:addedTrack?.name,start});
      project=added.project;
      activeTrack=added.trackId;
      if(addTrackDraft.source)activeSource=addTrackDraft.source.id;
      renderedTracksSignature='';renderedLabelsSignature='';
      $('addTrackDialog').close();
      setDirty();time=Math.min(time,C.duration(project));clearSelection();selectedClip=added.clipId;render();scheduleAutoSave(true);
      toast(added.clipId
        ?`Added music track "${addedTrack.name}" at ${fmt(start,true)}. Drag freely to reposition.`
        :`Added unlocked music track "${addedTrack.name}".`);
    }catch(e){fail(e);}
    return;
  }
  const newSrc=addTrackDraft.source;
  if(!newSrc){toast('Choose a voice audio file first.');return;}
  const trackName=rawName||newSrc.name.replace(/\.[^.]+$/,'')||newSrc.name;
  const existingRefTrack=tracksList().find(t=>t.role==='reference');
  const existingSpeakers=tracksList().filter(t=>t.role==='speaker');
  const refSrc=addTrackDraft.reference;
  const hasExistingSpeakerAudio=C.isSyncLocked(project)?existingSpeakers.length>0:project.clips.some(c=>existingSpeakers.some(t=>t.id===c.track));
  if((hasExistingSpeakerAudio||C.isSyncLocked(project))&&!refSrc){
    toast('Choose a Zoom combined audio file to sync this voice track.');
    return;
  }
  $('addTrackConfirm').disabled=true;
  ui($('addTrackStatus'),'Syncing voice track via Zoom…');
  try{
    await ensureProjectDirForSources();
    let syncRes=null;
    let rawOffset=0,confidence=undefined,driftPpm=undefined,existingAlignments=null;
    if(refSrc){
      const canFastSingleSync=Boolean(
        C.isSyncLocked(project)&&
        existingRefTrack&&
        existingRefTrack.sourceId===refSrc.id&&
        (project.sync?.method==='zoom'||existingSpeakers.length===0)
      );
      let syncTracks;
      if(canFastSingleSync){
        syncTracks=[{id:newSrc.id,name:trackName,path:newSrc.path}];
      }else if(C.isSyncLocked(project)){
        const spkInputs=existingSpeakers.map(t=>({t,s:project.sources.find(x=>x.id===t.sourceId)})).filter(x=>x.s);
        syncTracks=[...spkInputs.map(x=>({id:x.s.id,name:x.t.name,path:x.s.path})),{id:newSrc.id,name:trackName,path:newSrc.path}];
      }else{
        const voiceClips=project.clips.filter(c=>existingSpeakers.some(t=>t.id===c.track));
        const uniqueSrcIds=[...new Set(voiceClips.map(c=>c.sourceId).filter(Boolean))];
        const existingInputs=uniqueSrcIds.map(sid=>project.sources.find(s=>s.id===sid)).filter(Boolean).map(s=>({id:s.id,name:s.name.replace(/\.[^.]+$/,'')||s.name,path:s.path}));
        syncTracks=[...existingInputs,{id:newSrc.id,name:trackName,path:newSrc.path}];
      }
      // Deduplicate by id in case user picked an already-used source
      const seenIds=new Set();
      syncTracks=syncTracks.filter(item=>{if(seenIds.has(item.id))return false;seenIds.add(item.id);return true;});
      syncRes=await native('syncAudio',{
        method:'zoom',
        reference:{id:refSrc.id,name:refSrc.name,path:refSrc.path},
        tracks:syncTracks
      });
      const alignments=syncRes?.alignments||[];
      const newAlign=alignments.find(a=>a.sourceId===newSrc.id)||alignments.at(-1);
      if(!newAlign)throw Error(L('Zoom sync did not return an alignment for this voice track.'));
      rawOffset=Number.isFinite(newAlign.rawOffset)?newAlign.rawOffset:(Number(newAlign.syncOffset||0)-Number(syncRes?.referenceOffset||0));
      confidence=newAlign.confidence;
      driftPpm=newAlign.driftPpm;
      existingAlignments=alignments.map(a=>({
        ...a,
        rawOffset:Number.isFinite(a.rawOffset)?a.rawOffset:(Number(a.syncOffset||0)-Number(syncRes?.referenceOffset||0))
      }));
    }
    const added=C.addSyncedVoiceTrack(project,{
      source:newSrc,
      name:trackName,
      rawOffset,
      confidence,
      driftPpm,
      referenceSource:refSrc||null,
      existingSpeakerAlignments:existingAlignments
    });
    const addedTrack=C.projectTracks(added.project).find(t=>t.id===added.trackId);
    lastSyncDetails=syncRes;
    checkpoint('add_track','Added voice track '+(addedTrack?.name||trackName),{
      trackId:added.trackId,role:'speaker',name:addedTrack?.name||trackName,syncOffset:addedTrack?.syncOffset
    });
    project=added.project;
    activeTrack=added.trackId;
    activeSource=newSrc.id;
    renderedTracksSignature='';renderedLabelsSignature='';
    $('addTrackDialog').close();
    changed(true);
    toast(refSrc
      ?`Added voice track "${addedTrack.name}" synced via Zoom. Other tracks' edits kept intact.`
      :`Added voice track "${addedTrack.name}".`);
  }catch(e){
    ui($('addTrackStatus'),'');
    fail(e,true);
  }finally{
    $('addTrackConfirm').disabled=false;
  }
};
// Audio preprocessing & Magic Edit workflows
function openPreprocessDialog(){
  if(busy||arrangementBlocked())return;
  if(!project.sources.length){toast('Import audio recordings first.');return;}
  const ap=project.audioProcessing||{};
  $('ppDenoise').checked=ap.denoise!==false;
  $('ppDenoiseStrength').value=String(ap.denoiseStrength??0.65);
  $('ppEqualize').checked=ap.equalizeLoudness!==false;
  $('ppTargetLufs').value=String(ap.targetLufs??-18);
  $('ppBypass').hidden=!ap.perSource;
  if(ap.perSource){
    $('ppSummary').hidden=false;
    $('ppSummary').innerHTML=Object.entries(ap.perSource).map(([sid,info])=>{
      const src=project.sources.find(s=>s.id===sid);
      const gainStr=(info.appliedGainDb>=0?'+':'')+Number(info.appliedGainDb||0).toFixed(1)+' dB';
      return `<div class="pp-summary-row"><span>${escape(src?.name||sid)}</span><span>${Number(info.measuredLufs||-24).toFixed(1)} LUFS → ${gainStr}</span></div>`;
    }).join('');
  }else{$('ppSummary').hidden=true;$('ppSummary').innerHTML='';}
  I.apply(document);
  $('preprocessDialog').showModal();
}
$('preprocessBtn').onclick=openPreprocessDialog;
$('ppCancel').onclick=()=>$('preprocessDialog').close();
$('ppBypass').onclick=()=>{
  if(busy||!project.audioProcessing?.perSource)return;
  checkpoint('toggle_preprocess','Toggled preprocessed audio');
  project.audioProcessing={...project.audioProcessing,enabled:!project.audioProcessing.enabled};
  $('preprocessDialog').close();
  changed(true);
  toast(project.audioProcessing.enabled?'Preprocessed audio enabled.':'Using original audio.');
};
$('preprocessPill').onclick=()=>{
  if(busy||!project.audioProcessing?.perSource)return;
  checkpoint('toggle_preprocess','Toggled preprocessed audio');
  project.audioProcessing={...project.audioProcessing,enabled:!project.audioProcessing.enabled};
  changed(true);
  toast(project.audioProcessing.enabled?'Preprocessed audio enabled.':'Using original audio.');
};
$('ppRun').onclick=async()=>{
  if(busy||arrangementBlocked()||!project.sources.length)return;
  const denoise=$('ppDenoise').checked,denoiseStrength=Number($('ppDenoiseStrength').value)||0.65;
  const equalizeLoudness=$('ppEqualize').checked,targetLufs=Number($('ppTargetLufs').value)||-18;
  $('preprocessDialog').close();
  work('Preprocessing audio');
  try{
    await ensureProjectDirForSources();
    const tracks=tracksList();
    const speakerSources=C.isMultiSpeaker(project)?tracks.filter(t=>t.role==='speaker').map(t=>project.sources.find(s=>s.id===t.sourceId)).filter(Boolean):project.sources;
    const targetSources=speakerSources.length?speakerSources:project.sources;
    const res=await native('preprocessAudio',{
      projectName:project.name,
      sources:targetSources.map(s=>({id:s.id,name:s.name,path:s.path,role:'speaker'})),
      denoise,denoiseStrength,highPassHz:80,equalizeLoudness,targetLufs
    });
    const perSource={...(project.audioProcessing?.perSource||{})};
    const nextSources=project.sources.map(s=>{
      const hit=(res.results||[]).find(r=>r.sourceId===s.id);
      if(!hit)return s;
      perSource[s.id]={processedPath:hit.processedPath,measuredLufs:hit.measuredLufs,appliedGainDb:hit.appliedGainDb,noiseFloorDb:hit.noiseFloorDb,peakReductionDb:hit.peakReductionDb};
      return {...s,processedPath:hit.processedPath,processedPeaks:hit.processedPeaks};
    });
    checkpoint('preprocess','Preprocessed audio (denoise & equalize)',{denoise,denoiseStrength,equalizeLoudness,targetLufs});
    project={...project,sources:nextSources,audioProcessing:{enabled:true,denoise,denoiseStrength,highPassHz:80,equalizeLoudness,targetLufs,perSource}};
    changed(true);
    toast('Audio cleaned and equalized across speakers.');
  }catch(e){fail(e,true);}finally{finished();}
};
async function runMagicEdit({fromMultiSpeakerDialog=false}={}){
  if(busy||arrangementBlocked())return;
  if(fromMultiSpeakerDialog){
    if(msDraft.speakers.length<2){toast('Add at least two speaker recordings first.');return;}
    if(msDraft.reference)msDraft.method='zoom';
    $('multiSpeakerDialog').close();
  }else if(!project.sources.length){
    toast('Import speaker recordings first (or use Multi-speaker sync).');
    openMultiSpeakerDialog();
    return;
  }
  work('Magic Edit: preparing session',true);
  try{
    await ensureProjectDirForSources();
    let working=snapshot(),syncDetailsToSave=null,preRollTrimmed=false,syncRan=false,transcribedCount=0;

    // 1. Multi-track sync (default Zoom correlation when reference present) + cut pre-sync segments
    if(fromMultiSpeakerDialog){
      let res=msDraft.results;
      if(!res||res.method!==msDraft.method){
        ui($('progressTitle'),'Magic Edit: synchronizing tracks');
        res=await native('syncAudio',{
          method:msDraft.method,
          searchWindowSeconds:Number($('msClapWindow').value)||600,
          tracks:msDraft.speakers.map(sp=>({id:sp.source.id,name:sp.name,path:sp.source.path})),
          ...(msDraft.method==='zoom'&&msDraft.reference?{reference:{id:msDraft.reference.id,name:msDraft.reference.name,path:msDraft.reference.path}}:{})
        });
        msDraft.results=res;
        syncRan=true;
      }
      const prevById=new Map(working.sources.map(s=>[s.id,s]));
      const allSources=[],seen=new Set();
      for(const s of [...msDraft.speakers.map(sp=>sp.source),...(msDraft.reference?[msDraft.reference]:[]),...(msDraft.music||[])]){
        if(seen.has(s.id))continue;seen.add(s.id);
        const old=prevById.get(s.id);
        allSources.push(old?.words&&!s.words?{...s,words:old.words,transcriptionModel:old.transcriptionModel}:s);
      }
      const alignments=res.alignments.map((a,i)=>({
        ...a,name:msDraft.speakers[i]?.name||a.name,
        ...(msDraft.reference&&res.referenceOffset!==undefined?{referenceOffset:res.referenceOffset}:{})
      }));
      working=C.createMultiSpeakerProject({name:working.name,sources:allSources,alignments,method:msDraft.method,referenceSourceId:msDraft.reference?.id||null,musicSources:(msDraft.music||[]).map(m=>m.id),trimPreRoll:true});
      preRollTrimmed=true;
      syncDetailsToSave=res;
    }else if(!C.isMultiSpeaker(working)&&working.sources.length>=2){
      const musicTrackIds=new Set(C.projectTracks(working).filter(t=>t.role==='music').map(t=>t.id));
      const voiceSourceIds=new Set(working.clips.filter(c=>!musicTrackIds.has(c.track)).map(c=>c.sourceId));
      const musicClips=working.clips.filter(c=>musicTrackIds.has(c.track)&&c.sourceId);
      const musicOnlyIds=new Set(musicClips.map(c=>c.sourceId).filter(id=>!voiceSourceIds.has(id)));
      const nonMusicSources=working.sources.filter(s=>!musicOnlyIds.has(s.id));
      const zoomCandidates=nonMusicSources.filter(s=>/\bzoom\b|combined|mix|reference|合录/i.test(s.name));
      const ref=zoomCandidates.length===1&&nonMusicSources.length>=3?zoomCandidates[0]:null;
      const speakers=nonMusicSources.filter(s=>s.id!==ref?.id);
      if(speakers.length>=2){
        const method=ref?'zoom':'clap';
        ui($('progressTitle'),'Magic Edit: synchronizing tracks');
        const res=await native('syncAudio',{
          method,searchWindowSeconds:600,
          tracks:speakers.map(s=>({id:s.id,name:s.name.replace(/\.[^.]+$/,'')||s.name,path:s.path})),
          ...(ref?{reference:{id:ref.id,name:ref.name,path:ref.path}}:{})
        });
        const alignments=res.alignments.map((a,i)=>({
          ...a,name:speakers[i].name.replace(/\.[^.]+$/,'')||speakers[i].name,
          ...(ref&&res.referenceOffset!==undefined?{referenceOffset:res.referenceOffset}:{})
        }));
        const preservedMusic=musicClips.map(c=>({sourceId:c.sourceId,start:c.start,fadeIn:c.fadeIn,fadeOut:c.fadeOut,gain:c.gain}));
        working=C.createMultiSpeakerProject({name:working.name,sources:working.sources,alignments,method,referenceSourceId:ref?.id||null,musicSources:preservedMusic,trimPreRoll:true});
        preRollTrimmed=true;syncRan=true;syncDetailsToSave=res;
      }
    }else if(C.isMultiSpeaker(working)){
      const tracks=C.projectTracks(working),refTrack=tracks.find(t=>t.role==='reference');
      const musicTrackIds=new Set(tracks.filter(t=>t.role==='music').map(t=>t.id));
      const preservedMusic=working.clips.filter(c=>musicTrackIds.has(c.track)&&c.sourceId).map(c=>({sourceId:c.sourceId,start:c.start,fadeIn:c.fadeIn,fadeOut:c.fadeOut,gain:c.gain}));
      if(refTrack&&working.sync?.method!=='zoom'){
        const speakerTracks=tracks.filter(t=>t.role==='speaker');
        const refSrc=working.sources.find(s=>s.id===refTrack.sourceId);
        const spkInputs=speakerTracks.map(t=>({t,s:working.sources.find(x=>x.id===t.sourceId)})).filter(x=>x.s);
        if(refSrc&&spkInputs.length>=2){
          ui($('progressTitle'),'Magic Edit: Zoom correlation sync');
          const res=await native('syncAudio',{
            method:'zoom',
            tracks:spkInputs.map(x=>({id:x.s.id,name:x.t.name,path:x.s.path})),
            reference:{id:refSrc.id,name:refSrc.name,path:refSrc.path}
          });
          const alignments=res.alignments.map((a,i)=>({...a,name:spkInputs[i].t.name,referenceOffset:res.referenceOffset}));
          working=C.createMultiSpeakerProject({name:working.name,sources:working.sources,alignments,method:'zoom',referenceSourceId:refSrc.id,musicSources:preservedMusic,trimPreRoll:true});
          preRollTrimmed=true;syncRan=true;syncDetailsToSave=res;
        }
      }else if(C.isSyncLocked(working)&&tracks.some(t=>t.role==='speaker'&&t.syncOffset>0.01)){
        working=C.trimSyncedPreRoll(working);
        preRollTrimmed=true;
      }
    }

    // 2. Check transcription model and transcribe untranscribed speaker sources
    const status=await native('modelStatus');
    if(status&&Array.isArray(status.models))rememberModelStatus(status);
    if(status&&status.installed===false){
      if(syncRan||preRollTrimmed){
        lastSyncDetails=syncDetailsToSave;
        checkpoint('magic_edit_sync','Magic Edit: synced tracks & trimmed pre-roll');
        project=working;renderedTracksSignature='';renderedLabelsSignature='';changed(true);fit();
      }
      pendingMagicEdit=true;
      finished();
      await showModels(null,status);
      return;
    }

    const activeTracks=C.projectTracks(working);
    const speakerSourceIds=C.isMultiSpeaker(working)?activeTracks.filter(t=>t.role==='speaker').map(t=>t.sourceId).filter(Boolean):working.sources.map(s=>s.id);
    const toTranscribe=working.sources.filter(s=>speakerSourceIds.includes(s.id)&&(!s.words||!s.words.length));
    for(let i=0;i<toTranscribe.length;i++){
      const src=toTranscribe[i];
      ui($('progressTitle'),`Magic Edit: transcribing ${src.name} (${i+1}/${toTranscribe.length})`);
      const tr=await native('transcribe',{model:status?.model,source:{id:src.id,name:src.name,path:src.path,duration:src.duration}});
      const ww=tr?.words||[];
      if(ww.length){
        src.words=ww.map((w,j)=>({...w,id:w.id||String(j)}));
        src.transcriptionModel=tr.model;
        transcribedCount++;
      }
    }

    // 3. Keep filler words intact so the user can review and right-click lock words before bulk removal
    lastSyncDetails=syncDetailsToSave;
    checkpoint('magic_edit',`Magic Edit (${transcribedCount} transcribed${preRollTrimmed?', pre-roll trimmed':''})`,{
      syncRan,preRollTrimmed,transcribedCount
    });
    project=working;
    activeSource=project.sources[0]?.id;
    renderedTracksSignature='';renderedLabelsSignature='';
    showFillers=true;
    $('fillerPanel').hidden=false;
    ui($('fillerChevron'),'⌃');
    changed(true);
    fit();
    toast(`Magic Edit done: ${transcribedCount} transcribed. Right-click words to lock before bulk filler removal.`);
  }catch(e){fail(e,true);}finally{finished();}
}
$('magicEdit').onclick=()=>runMagicEdit({fromMultiSpeakerDialog:false});
$('msMagicEdit').onclick=()=>runMagicEdit({fromMultiSpeakerDialog:true});
// Native Edit menu dispatches the same clipboard events as keyboard shortcuts.
const editingText=()=>document.activeElement?.matches('input,textarea,[contenteditable="true"]');
window.studioWantsClipClipboard=command=>!editingText()&&(command==='paste'?!!copiedClip:!!selectedClip&&!window.getSelection()?.toString());
document.addEventListener('copy',e=>{if(!editingText()&&selectedClip&&!window.getSelection()?.toString()){e.preventDefault();copySegment();}});
document.addEventListener('paste',e=>{if(!editingText()&&copiedClip){e.preventDefault();pasteSegment();}});
let drag=null;
function timelineTime(clientX){return Math.max(0,(clientX-$('timeline').getBoundingClientRect().left)/scale);}
function trackAt(clientY){for(const lane of document.querySelectorAll('.lane')){const rect=lane.getBoundingClientRect();if(clientY>=rect.top&&clientY<=rect.bottom)return Number(lane.dataset.track);}return null;}
function isOnPlayhead(e){
  if(e.target?.closest?.('#playhead'))return true;
  if(e.target?.closest?.('[data-fade],[data-lvol-edge],[data-vol-region],[data-word-time]'))return false;
  return false;
}
function renderInsertionMarker(){const marker=$('insertionMarker'),point=drag?.kind==='move'&&drag.moved&&drag.valid?drag.point:null;marker.hidden=!point;if(point){const lm=laneMetrics(point.track);marker.style.left=point.start*scale+'px';marker.style.top=lm.top+'px';marker.style.height=lm.height+'px';const label=marker.querySelector?.('span');if(label)label.textContent=point.free?fmt(point.start,true):L('Insert here');}}
function cancelDrag(){if(!drag)return;drag=null;$('playhead')?.classList?.remove?.('scrubbing');renderTimeline();}
$('timeline').onpointerdown=e=>{
 if(busy||e.button!==0)return;
 const lvolEdge=e.target.closest?.('[data-lvol-edge]');
 if(lvolEdge&&localVol){
   const x=timelineTime(e.clientX);
   drag={kind:'lvol-edge',edge:lvolEdge.dataset.lvolEdge,x:e.clientX,y:e.clientY,pointer:e.pointerId,pointerTime:x};
   $('timeline').setPointerCapture(e.pointerId);return;
 }
 const volBand=e.target.closest?.('[data-vol-region]');
 if(volBand){
   const tid=Number(volBand.dataset.volTrack),rid=volBand.dataset.volRegion;
   const reg=trackOf(tid)?.volumeRegions?.find(r=>r.id===rid);
   if(reg){toggleLocalVolume(tid,reg);return;}
 }
 if(isOnPlayhead(e)){
   drag={kind:'scrub',x:e.clientX,y:e.clientY,pointer:e.pointerId,moved:false};
   $('playhead')?.classList?.add?.('scrubbing');
   $('timeline').setPointerCapture(e.pointerId);
   return;
 }
 const lane=e.target.closest('.lane'),clipEl=e.target.closest('[data-clip]');if(!lane&&!e.target.closest('.ruler'))return;
 const x=timelineTime(e.clientX),word=e.target.closest('[data-word-time]');
 if(word){
   const w=wordByKey.get(word.dataset.wordKey);
   if(w)selectWord(w,e.shiftKey,true);else seekAndReveal(Number(word.dataset.wordTime));
   return;
 }
 if(e.target.closest('.ruler')){
   seek(x);
   drag={kind:'scrub',x:e.clientX,y:e.clientY,pointer:e.pointerId,moved:false};
   $('playhead')?.classList?.add?.('scrubbing');
   $('timeline').setPointerCapture(e.pointerId);
   renderControls();
   return;
 }
 const clickedTrack=Number(lane.dataset.track);
 if(localVol&&localVol.trackId===clickedTrack&&!e.target.closest('[data-fade]')&&!e.target.closest('.clip-header')){
   drag={kind:'lvol-range',start:x,x:e.clientX,y:e.clientY,pointer:e.pointerId};
   $('timeline').setPointerCapture(e.pointerId);return;
 }
 clearSelection();activeTrack=clickedTrack;$('editTrack').value=String(activeTrack);const c=clipEl?project.clips.find(c=>c.id===clipEl.dataset.clip):null,fade=e.target.closest('[data-fade]');
 const canMove=!project.review&&c&&!C.isSyncedTrack(project,c.track)&&(tool==='move'||e.target.closest('.clip-header'));
 if(!project.review&&c&&(fade||canMove)){selectedClip=c.id;drag={kind:fade?'fade':'move',field:fade?.dataset.fade,id:c.id,initial:{...c},pointerTime:x,x:e.clientX,y:e.clientY,moved:false,pointer:e.pointerId,valid:true};}
 else {drag={kind:'select',start:x,track:activeTrack,clipId:c?.id||null,x:e.clientX,y:e.clientY,pointer:e.pointerId,moved:false};if(c)selectedClip=c.id;}
 $('timeline').setPointerCapture(e.pointerId);renderTimeline();
};
$('timeline').ondblclick=e=>{
 const button=e.target.closest('[data-word-key]'),w=wordByKey.get(button?.dataset.wordKey);
 if(!busy&&w){seek(w.start);return startPlayback(C.renderableClips(project,{forExport:false,monitor:monitorState}),w.start);}
 if(!busy&&(e.target.closest?.('.lane')||e.target.closest?.('.ruler'))&&!e.target.closest?.('button,input')){
   seek(timelineTime(e.clientX));
   renderControls();
 }
};
$('timeline').onclick=e=>{
 if(!busy&&e.detail===0){
   const w=wordByKey.get(e.target.closest('[data-word-key]')?.dataset.wordKey);
   if(w)selectWord(w,e.shiftKey,true);
 }
};
$('timeline').onpointermove=e=>{if(!drag)return;const dx=e.clientX-drag.x,dy=e.clientY-drag.y;if(!drag.moved&&Math.hypot(dx,dy)>3){drag.moved=true;if(drag.kind!=='select'&&drag.kind!=='lvol-edge'&&drag.kind!=='lvol-range'&&drag.kind!=='scrub')stop();}if(!drag.moved)return;
 const sc=$('timelineScroll'),rect=sc.getBoundingClientRect();
 if(e.clientX<rect.left+25){sc.scrollLeft=Math.max(0,sc.scrollLeft-14);syncHorizontalScrollbar();}
 else if(e.clientX>rect.right-25){sc.scrollLeft+=14;syncHorizontalScrollbar();}
 const x=timelineTime(e.clientX);
 if(drag.kind==='scrub'){
  seek(x);
 }else if(drag.kind==='lvol-edge'&&localVol){
  if(drag.edge==='start')localVol.start=Math.max(0,Math.min(localVol.end-0.05,x));
  else localVol.end=Math.max(localVol.start+0.05,x);
  updateLocalVolumeUI();renderTimeline();
 }else if(drag.kind==='lvol-range'&&localVol){
  const a=Math.max(0,Math.min(drag.start,x)),b=Math.max(a+0.05,Math.max(drag.start,x));
  localVol.start=a;localVol.end=b;updateLocalVolumeUI();renderTimeline();
 }else if(drag.kind==='move'){
  const track=trackAt(e.clientY);drag.valid=track!==null&&!C.isSyncedTrack(project,track);
  if(drag.valid){const opts={...syncEditOptions(),positionAfterRemoval:true};const target=Math.max(0,drag.initial.start+x-drag.pointerTime);drag.point=C.insertionPoint(project.clips,drag.id,target,track,opts);drag.preview=C.moveClip(project.clips,drag.id,target,track,opts);}
  else drag.preview=null;
  renderTimeline();
 }else if(drag.kind==='fade'){
  const c=drag.initial,other=drag.field==='fadeIn'?'fadeOut':'fadeIn',delta=(x-drag.pointerTime)*(drag.field==='fadeIn'?1:-1),value=Math.max(0,Math.min(c.duration-(c[other]||0),(c[drag.field]||0)+delta));
  const edited=C.normalizeClip({...c,[drag.field]:value});drag.preview=project.clips.map(c=>c.id===drag.id?edited:c);renderTimeline();
 }else{range={start:Math.max(0,Math.min(drag.start,x)),end:Math.min(C.duration(project),Math.max(drag.start,x)),track:drag.track};selectedClip=null;updateSelection();}
};
$('timeline').onpointerup=e=>{if(!drag)return;const ended=drag;drag=null;$('playhead')?.classList?.remove?.('scrubbing');if(ended.moved&&ended.valid&&ended.preview){const moved=ended.preview.find(c=>c.id===ended.id);if(moved){activeTrack=moved.track;$('editTrack').value=String(activeTrack);}commitClips(ended.preview,ended.id);return;}if(ended.kind==='scrub')renderControls();renderTimeline();};
$('timeline').onpointercancel=cancelDrag;$('timeline').onlostpointercapture=cancelDrag;
$('timelineScroll').onscroll=()=>{
  closeWordContextMenu();
  syncHorizontalScrollbar();
  if(!renderQueued){renderQueued=true;requestAnimationFrame(()=>{renderQueued=false;renderTimeline();});}
};
if($('timelineHScroll')){
  $('timelineHScroll').onscroll=()=>{
    if(syncingHScroll)return;
    syncingHScroll=true;
    $('timelineScroll').scrollLeft=$('timelineHScroll').scrollLeft;
    syncingHScroll=false;
    closeWordContextMenu();
    if(!renderQueued){renderQueued=true;requestAnimationFrame(()=>{renderQueued=false;renderTimeline();});}
  };
}
function seekAndReveal(t){seek(t);const sc=$('timelineScroll');if(time*scale<sc.scrollLeft||time*scale>sc.scrollLeft+sc.clientWidth){sc.scrollLeft=Math.max(0,time*scale-70);syncHorizontalScrollbar();}renderTimeline();}
function closeWordContextMenu(){
  wordMenuKeys=[];
  const menu=$('wordContextMenu');
  if(menu){menu.hidden=true;menu.innerHTML='';}
}
function setWordsLockState(keys,locked){
  if(busy)return;
  const targets=[...new Set(keys)].map(k=>wordByKey.get(k)).filter(Boolean);
  if(!targets.length)return;
  const result=C.setWordsLocked(project,targets,locked);
  if(!result.changed)return;
  checkpoint(locked?'lock_words':'unlock_words',(locked?'Locked ':'Unlocked ')+result.changed+' word'+(result.changed===1?'':'s'),{count:result.changed});
  project=result.project;
  changed(false);
  toast(locked
    ?(result.changed===1?'Locked 1 word from bulk removal.':`Locked ${result.changed} words from bulk removal.`)
    :(result.changed===1?'Unlocked 1 word.':`Unlocked ${result.changed} words.`));
}
function renderWordContextMenu(keys){
  const targetWords=keys.map(k=>wordByKey.get(k)).filter(Boolean);
  if(!targetWords.length){closeWordContextMenu();return false;}
  const unlocked=targetWords.filter(w=>!w.locked);
  const unlockedCount=unlocked.length;
  const lockedCount=targetWords.length-unlockedCount;
  const candidateWords=unlocked.filter(w=>bulkCandidateKeys.has(w.key));
  const keptWords=unlocked.filter(w=>keptMatchKeys.has(w.key));
  const fillerOnlyWords=unlocked.filter(w=>!bulkCandidateKeys.has(w.key)&&!keptMatchKeys.has(w.key)&&fillerKeys.has(w.key));
  const hasActiveFilter=Boolean($('search').value.trim()||filterLabels.size);
  let statusClass='status-normal',statusTitle='',statusDetail='';
  if(candidateWords.length>0){
    statusClass='status-candidate';
    statusTitle=candidateWords.length===1?L('Bulk removal candidate'):L(`${candidateWords.length} bulk removal candidates`);
    statusDetail=L('Will be removed by bulk delete — lock to keep.');
  }else if(unlockedCount===0){
    statusClass='status-locked';
    statusTitle=L('Locked');
    statusDetail=L('Protected from bulk removal.');
  }else if(keptWords.length>0){
    statusClass='status-kept';
    statusTitle=L('Not a deletion candidate');
    statusDetail=L(`Kept automatically (${shortKeptReason(keptMatchReasons.get(keptWords[0].key)?.code)}) — no need to lock.`);
  }else if(fillerOnlyWords.length>0){
    statusClass='status-filler';
    if(hasActiveFilter){
      statusTitle=L('Labeled filler · not a deletion candidate');
      statusDetail=L('Not in current bulk removal — no need to lock.');
    }else{
      statusTitle=L('Labeled filler');
      statusDetail=L('Select its chip for bulk removal, or lock ahead of time.');
    }
  }else{
    statusClass='status-normal';
    statusTitle=L('Not a deletion candidate');
    statusDetail=L('No need to lock.');
  }
  const items=[];
  items.push(`<div class="word-menu-status ${statusClass}" data-menu-status="${statusClass.replace('status-','')}"><strong>${escape(statusTitle)}</strong><small>${escape(statusDetail)}</small></div>`);
  if(unlockedCount>0){
    const label=unlockedCount===1?L('Lock word'):L(`Lock ${unlockedCount} words`);
    const isRecommended=candidateWords.length>0||(!hasActiveFilter&&fillerOnlyWords.length>0);
    const sub=candidateWords.length>0
      ?L('Protect from bulk removal')
      :keptWords.length>0
        ?L('No need to lock · already kept by bulk delete')
        :fillerOnlyWords.length>0
          ?(hasActiveFilter?L('No need to lock for current bulk removal'):L('Protect from future bulk removal'))
          :L('No need to lock · not a deletion candidate');
    items.push(`<button type="button" role="menuitem" class="${isRecommended?'lock-action':'lock-action muted-lock'}" data-menu-action="lock"><span>🔒 ${escape(label)}</span><small>${escape(sub)}</small></button>`);
  }
  if(lockedCount>0){
    const label=lockedCount===1?L('Unlock word'):L(`Unlock ${lockedCount} words`);
    items.push(`<button type="button" role="menuitem" class="lock-action" data-menu-action="unlock"><span>🔓 ${escape(label)}</span><small>${escape(L('Allow bulk removal'))}</small></button>`);
  }
  items.push('<hr>');
  items.push(`<button type="button" role="menuitem" data-menu-action="review"><span>${escape(L('Review selected audio'))}</span></button>`);
  items.push(`<button type="button" role="menuitem" class="danger-action" data-menu-action="delete"><span>${escape(L('Delete'))}</span></button>`);
  const menu=$('wordContextMenu');
  wordMenuKeys=keys;
  menu.innerHTML=items.join('');
  menu.hidden=false;
  return true;
}
function openWordContextMenu(e,clickedWord){
  if(busy)return;
  if(clickedWord&&!selected.has(clickedWord.key)){
    selected=new Set([clickedWord.key]);anchor=clickedWord.key;selectedClip=null;range=null;
    activeTrack=clickedWord.track;$('editTrack').value=String(activeTrack);
    updateSelection();
  }
  const keys=[...selected].filter(k=>wordByKey.has(k));
  if(!keys.length){closeWordContextMenu();return;}
  e.preventDefault?.();
  window.getSelection?.()?.removeAllRanges?.();
  if(!renderWordContextMenu(keys))return;
  const menu=$('wordContextMenu');
  const vw=window.innerWidth||1200,vh=window.innerHeight||800;
  const mw=menu.offsetWidth||240,mh=menu.offsetHeight||190;
  menu.style.left=Math.max(8,Math.min(e.clientX||0,vw-mw-8))+'px';
  menu.style.top=Math.max(8,Math.min(e.clientY||0,vh-mh-8))+'px';
}
$('wordContextMenu').onclick=e=>{
  const item=e.target.closest('[data-menu-action]');
  if(!item||item.disabled)return;
  const action=item.dataset.menuAction,keys=wordMenuKeys.slice();
  closeWordContextMenu();
  if(action==='lock')setWordsLockState(keys,true);
  else if(action==='unlock')setWordsLockState(keys,false);
  else if(action==='review')reviewSelection();
  else if(action==='delete')deleteSelection();
};
$('wordContextMenu').oncontextmenu=e=>e.preventDefault?.();
$('timeline').oncontextmenu=e=>{
  const w=wordByKey.get(e.target.closest('[data-word-key]')?.dataset.wordKey);
  if(w)openWordContextMenu(e,w);
};
$('transcript').oncontextmenu=e=>{
  const w=wordByKey.get(e.target.closest('[data-key]')?.dataset.key);
  openWordContextMenu(e,w||null);
};
$('transcript').onscroll=closeWordContextMenu;
document.addEventListener('pointerdown',e=>{
  if(!$('wordContextMenu').hidden&&!e.target?.closest?.('#wordContextMenu'))closeWordContextMenu();
});
let textDragging=false;
$('transcript').onmousedown=e=>{if(previewPlayback)stop();if(e?.button==null||e.button===0&&!e.ctrlKey)textDragging=false;};
$('transcript').onmouseup=e=>{
 if((e?.button!=null&&e.button!==0)||e?.ctrlKey)return;
 const sel=window.getSelection();if(!sel||sel.isCollapsed||!sel.rangeCount)return;
 const domRange=sel.getRangeAt(0),keys=[...$('transcript').querySelectorAll('.word')].filter(el=>domRange.intersectsNode(el)).map(el=>el.dataset.key);
 if(keys.length){textDragging=true;selected=new Set(keys);selectedClip=null;range=null;renderTimeline();sel.removeAllRanges();}
};
$('transcript').onclick=e=>{
 if(textDragging){textDragging=false;return;}const timeButton=e.target.closest('[data-time]');if(timeButton){seekAndReveal(Number(timeButton.dataset.time));return;}
 const sentenceButton=e.target.closest('.sentence-select');if(sentenceButton){selected=new Set([...sentenceButton.closest('.sentence').querySelectorAll('.word')].map(el=>el.dataset.key));selectedClip=null;range=null;renderTimeline();return;}
 const w=wordByKey.get(e.target.closest('[data-key]')?.dataset.key);
 if(w)selectWord(w,e.shiftKey,false);
};
function selectWord(w,extend,fromLane){
 selectedClip=null;range=null;
 activeTrack=w.track;$('editTrack').value=String(activeTrack);
 if(extend&&wordByKey.has(anchor)){
   const a=words.indexOf(wordByKey.get(anchor)),b=words.indexOf(w);
   selected=new Set(words.slice(Math.min(a,b),Math.max(a,b)+1).filter(x=>x.track===w.track).map(x=>x.key));
 }else{selected=new Set([w.key]);anchor=w.key;}
 if(!fromLane){seekAndReveal(w.start);return;}
 // Keep the button mounted across both pointer downs of a double click.
 seek(w.start);
 const sc=$('timelineScroll');
 if(w.start*scale<sc.scrollLeft||w.start*scale>sc.scrollLeft+sc.clientWidth)sc.scrollLeft=Math.max(0,w.start*scale-70);
 for(const el of document.querySelectorAll('.clip.selected'))el.classList.remove('selected');
 for(const el of document.querySelectorAll('[data-fade],.fade-region,.fade-label'))el.remove();
 updateSelection();
 transcriptNodes.get(w.key)?.scrollIntoView({block:'nearest'});
}
document.addEventListener('keydown',e=>{
 if(e.target.matches('input,textarea,select')||e.target.isContentEditable||e.isComposing||document.querySelector('dialog[open]'))return;
 if(!busy&&sidebarMode==='review'&&selectedReviewId&&!e.metaKey&&!e.ctrlKey&&!e.altKey&&!e.shiftKey){
   const key=e.key.toLowerCase(),id={o:'reviewOriginal',e:'reviewEdited',a:'reviewApprove',r:'reviewRestore'}[key];
   if(id){e.preventDefault();$(id).click();return;}
   if(key==='['||key===']'){
     e.preventDefault();
     const cuts=project.review.cuts,index=cuts.findIndex(c=>c.id===selectedReviewId);
     selectReviewCut(cuts[(index+(key==='['?-1:1)+cuts.length)%cuts.length].id);return;
   }
 }
 const key=(e.key||'').toLowerCase();
 if((e.metaKey||e.ctrlKey)&&key==='z'){e.preventDefault();history(!e.shiftKey);}
 else if(e.code==='Space'){e.preventDefault();play();}
 else if(e.key==='Backspace'||e.key==='Delete'){e.preventDefault();deleteSelection();}
 else if(!e.metaKey&&!e.ctrlKey&&!e.altKey&&key==='x'){e.preventDefault();split();}
 else if(!e.metaKey&&!e.ctrlKey&&!e.altKey&&!e.shiftKey&&key==='z'){if(selectedClip){e.preventDefault();deleteSelectedSegment();}}
 else if(!e.metaKey&&!e.ctrlKey&&!e.altKey&&(key==='a'||key==='d')){
   e.preventDefault();
   const dir=key==='a'?-1:1;
   const baseStep=Math.max(0.05,Math.min(5,16/Math.max(scale,0.001)));
   const step=e.shiftKey?Math.min(30,baseStep*5):baseStep;
   seekAndReveal(time+dir*step);
 }
 else if(!e.metaKey&&!e.ctrlKey&&!e.altKey&&(key==='w'||key==='s')){
   e.preventDefault();
   const ids=visualLanes().map(l=>l.id);
   if(ids.length){
     const idx=ids.indexOf(activeTrack);
     const nextIdx=idx<0?0:Math.max(0,Math.min(ids.length-1,idx+(key==='w'?-1:1)));
     setActiveTrack(ids[nextIdx],{scrollIntoView:true});
   }
 }
 else if(key==='g'&&!e.metaKey&&!e.ctrlKey&&!e.altKey)openSplitGapDialog();
 else if(e.key==='Escape'){if(!$('wordContextMenu').hidden){e.preventDefault();closeWordContextMenu();return;}stop();cancelDrag();clearSelection();renderTimeline();renderTranscript();}
});
window.addEventListener('resize',()=>{closeWordContextMenu();renderTimeline();drawReviewWave();});
window.addEventListener('blur',closeWordContextMenu);
closeWordContextMenu();
render();

if(isNative)native('modelStatus').then(rememberModelStatus).catch(()=>{});
refreshRecentProjects();

function applyLanguage(language,initial=false){
 closeWordContextMenu();displayLanguage=I.setLanguage(language);renderTimingNotice();
 if(initial&&!dirty&&!project.sources.length&&!project.clips.length&&!undoStack.length&&project.name==='Untitled episode')project.name=L('Untitled episode');
 I.apply(document);
 $('languageToggle').textContent=displayLanguage==='zh'?'English':'中文';
 const title=L(displayLanguage==='zh'?'Switch interface to English':'Switch interface to Chinese');
 $('languageToggle').setAttribute('aria-label',title);$('languageToggle').title=title;
 if(modelStatus){rememberModelStatus(modelStatus);renderModelChoice();$('modelChoice').innerHTML=modelStatus.models.map(m=>'<option value="'+escape(m.id)+'">'+modelOptionText(m)+'</option>').join('');$('modelChoice').value=modelChoice||modelStatus.model;}
 renderedLabelsSignature='';
 const titleDraft=$('projectName').value;render();$('projectName').value=titleDraft;
}
$('languageToggle').onclick=async()=>{
 if(languageChanging)return;languageChanging=true;
 try{const next=displayLanguage==='zh'?'en':'zh';if(isNative)await native('setLanguage',{language:next});applyLanguage(next);}
 catch(e){fail(e);}finally{languageChanging=false;}
};
if(isNative)native('appInfo').then(info=>applyLanguage(info.language||'en',true)).catch(()=>applyLanguage('en',true));else applyLanguage('en',true);
