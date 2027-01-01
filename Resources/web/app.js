'use strict';
const I=StudioI18n, L=value=>I.text(value);
const C=StudioCore, R=StudioReview, T=StudioCutTiming, $=id=>document.getElementById(id), isNative=!!window.webkit?.messageHandlers?.studio;
let project={version:3,name:L('Untitled episode'),sources:[],clips:[]},undoStack=[],redoStack=[],selected=new Set(),selectedClips=new Set(),selectedClipsRevision=0,selectedClip=null,range=null,anchor=null,time=0,playing=false,scale=12,tool='select',filterLabels=new Set(),showFillers=false,words=[],audibleWordCount=0,matches=[],lockedMatchCount=0,dirty=false,busy=false,activeSource=null,pendingTranscribe=null;
let modelStatus=null,modelChoice=null,modelError='';
let displayLanguage='en',languageChanging=false;
let copiedClip=null,activeTrack=0,activeLaneKey='0',selectedReviewId=null,sidebarMode='transcript',previewPlayback=null,activePlaybackId=null;
let renderedTracksSignature='single',renderedLabelsSignature='',speakerFilter='all',msDraft={speakers:[],reference:null,music:[],method:'clap',clapWindow:600,results:null,trimPreRoll:false};
let pendingDeleteTrackId=null,addTrackDraft={type:'voice',name:'',nameEdited:false,source:null,reference:null};
let pendingSopImport=null,pendingSopAfterModelInstall=null,pendingReplaceDrafts=false;
const COLLAPSED_LANE_HEIGHT=40,COMBINED_CAPTION_ROW_HEIGHT=36,COMBINED_WAVE_HEIGHT=64,SNAP_THRESHOLD_PX=10,DEFAULT_ZOOM_PRESET_SEC=10;
let monitorState=new Map();
let collapsedTracks=new Set();
let selectedTracks=new Set(),trackMenuTarget=null;
let transcriptHidden=false,libraryHidden=false,cursorSnap=true,segmentMagnet=true,rippleDelete=true,zoomPresetSeconds=DEFAULT_ZOOM_PRESET_SEC,zoomPresetFlashTimer=null,sourceMenuId=null,segmentMenuClipId=null,segmentMenuClipIds=[],pendingLaneClick=null;
let projectDir=null,localVol=null,autoSaveTimer=null,pendingHistoryEntry=null,lastSyncDetails=null,recentProjects=[],lastSavedAt='',syncingHScroll=false,clipGainSnapshot=null,missingSourceIds=new Set(),autoSaveErrorNotified=false;
let appPlatform='macOS',appDeviceName='',appCapabilities={transcription:true,transcriptionMode:'full',speechDetection:false,recording:false,cloudSync:true,localAudioVault:false,exportSourceCopies:false};
let cloudRootInfo=null,isCloudProject=false,inActiveCloudRoot=true,projectFolderName='',projectLocationDisplay='',currentCloudSync=null,currentProjectKey='',currentLocalMedia=null,cloudConflicts=[],pendingCloudUpdate=null;
let recordingState={active:false,paused:false,elapsed:0,level:0,peak:0,levelLeft:0,levelRight:0,channels:2,stereoActive:true,inputName:''};
let recordingCaptureMode='stereo';
let roomMicState={searching:false,connected:false,connectedCount:0,companions:[]};
let ipadTouchMode='pan',touchHoldSelectTimer=null,touchLongPressTimer=null,touchLongPressFired=false,pinchState=null,touchPanMomentumRaf=null;
const TOUCH_HOLD_SELECT_MS=240,TOUCH_CONTEXT_MENU_MS=780,TOUCH_PAN_SLOP_PX=10;
let spaciousLayoutState={active:false,bonusByKey:new Map()};
function isIPad(){return appPlatform==='iPadOS';}
function canTranscribe(){return appCapabilities.transcription!==false;}
function isDraftTranscriptionPlatform(){return appCapabilities.transcriptionMode==='draft'||(isIPad()&&canTranscribe());}
function canDetectSpeech(){return isNative&&appCapabilities.speechDetection===true;}
function canRecord(){return isNative&&appCapabilities.recording===true;}
function canRoomMicPair(){return isNative&&appCapabilities.roomMicPairing===true;}
function triggerHaptic(style='light'){if(isNative&&isIPad())native('haptic',{style}).catch(()=>{});}
let requestId=0,pending=new Map(),toastTimer,renderQueued=false,playbackEpoch=0,playPending=false,wantsPlayback=false,transcriptRevision=0;
function native(action,payload={}) {if(!isNative)return Promise.reject(Error(L('Open the macOS app to use audio, transcription, and project files.')));return new Promise((resolve,reject)=>{const id=String(++requestId);pending.set(id,{resolve,reject});window.webkit.messageHandlers.studio.postMessage({id,action,payload});});}
window.nativeResult=(id,result,error)=>{const p=pending.get(String(id));if(!p)return;pending.delete(String(id));if(error)p.reject(Error(typeof error==='string'?error:error.message||JSON.stringify(error)));else p.resolve(result);};
window.nativeEvent=(name,data)=>{
  if(name==='playback'){
    if(!wantsPlayback||data.playbackId!==activePlaybackId||(playPending&&!data.playing))return;
    const duration=previewPlayback?previewPlayback.duration:timelineIndex(project.clips).duration,position=Math.min(duration,Math.max(0,data.time||0));
    if(previewPlayback)previewPlayback.time=position;else time=position;
    playing=!!data.playing;if(!playing&&position>=duration-.02)wantsPlayback=false;updatePlayback();
  }
  if(name==='ready'&&data&&data.platform){
    applyPlatformMode({platform:data.platform});
  }
  if(name==='command'){
    if(data.command==='new'){newProject();return;}
    if(data.command==='import'){importAudio();return;}
    if(data.command==='open'){openCurrentProject();return;}
    if(data.command==='save'){saveCurrentProject(false);return;}
    if(data.command==='saveAs'){saveCurrentProject(true);return;}
    if(data.command==='relink'){relinkMissingAudio();return;}
    if(data.command==='export'){openExportDialog();return;}
    if(data.command==='cloudSync'){openCloudSyncDialog();return;}
    if(data.command==='syncToCloud'){syncCurrentProjectToCloud();return;}
    if(data.command==='exportSourceCopies'){exportSourceCopiesForIPad();return;}
    if(data.command==='flushAutoSave'){flushAutoSave(false);return;}
    if(['undo','redo'].includes(data.command)&&document.activeElement?.matches('input,textarea')){document.execCommand(data.command);return;}
    if(data.command==='undo'){history(true);return;}
    if(data.command==='redo'){history(false);return;}
    if(data.command==='copy'){copySegment();return;}
    if(data.command==='paste'){pasteSegment();return;}
    if(data.command==='split'){split();return;}
    if(data.command==='silence'){openSilenceDialog();return;}
    if(data.command==='delete'){deleteSelection();return;}
    if(data.command==='preprocess'){openPreprocessDialog();return;}
    if(data.command==='cheatsheet'){openCheatsheetDialog();return;}
    if(data.command==='toggleLanguage'){toggleLanguage();return;}
  }
  if(name==='projectOpened')loadProject(data);
  if(name==='recordingStatus')handleRecordingStatusEvent(data);
  if(name==='roomMicStatus')handleRoomMicStatusEvent(data);
  if(name==='companionRecordingReady')handleCompanionRecordingReady(data);
  if(name==='roomMicSyncProgress'){
    if(busy){
      $('progressValue').value=data.progress??0;
      if(data.message)$('progressDetail').textContent=L(data.message);
    }else if(data.message){
      toast(data.message);
    }
  }
  if(name==='cloudSyncUpdate')handleRemoteCloudSyncUpdate(data);
  if(name==='cloudSyncConflict'){
    cloudConflicts=Array.isArray(data?.conflicts)?data.conflicts:[];
    renderCloudSyncBanner();
    if($('cloudSyncDialog')?.open)renderCloudSyncDialogContent();
  }
  if(name==='appForegrounded'){
    refreshRecentProjects();
    if(isCloudProject&&projectDir)native('checkCloudUpdates',{sources:project.sources}).catch(()=>{});
  }
  if(name==='error')fail(Error(data.message||L('Could not open project.')));
  if(['transcriptionProgress','modelProgress','importProgress','exportProgress','syncProgress','preprocessProgress','speechDetectProgress'].includes(name)){
    $('progressValue').value=data.progress??data.fraction??0;
    const defaultWorking=isIPad()?'Working locally on your iPad…':'Working locally on your Mac…';
    const detail=data.message||data.detail||data.name||((data.progress!=null)?Math.round(data.progress*100)+'%':defaultWorking);
    ui($('progressDetail'),detail);
    if(name==='syncProgress'&&$('multiSpeakerDialog')?.open)ui($('msSyncStatus'),detail);
    if(name==='syncProgress'&&$('addTrackDialog')?.open)ui($('addTrackStatus'),detail);
  }
};
function escape(s){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function fmt(t,precise=false){t=Math.max(0,t||0);const ticks=precise?Math.round(t*100):Math.floor(t)*100,min=Math.floor(ticks/6000),sec=Math.floor(ticks/100)%60;return String(min).padStart(2,'0')+':'+String(sec).padStart(2,'0')+(precise?'.'+String(ticks%100).padStart(2,'0'):'');}
function ui(element,value){
  const raw=String(value??''),text=L(raw);
  if(element.dataset.uiText!==raw)element.dataset.uiText=raw;
  if(element.textContent!==text)element.textContent=text;
}
function toast(message,persistent=false){clearTimeout(toastTimer);ui($('toast'),message);$('toast').classList.toggle('error',!!persistent);$('toast').hidden=false;if(!persistent)toastTimer=setTimeout(()=>$('toast').hidden=true,6000);}
function isCancelled(e){const m=String(e?.message||'').trim();return m==='Cancelled.'||m===L('Cancelled.');}
function fail(e,persistent=false){if(!isCancelled(e))toast(e.message,persistent);}
function formatClock(iso){
  if(!iso)return '';
  const d=new Date(iso);
  if(Number.isNaN(d.getTime()))return '';
  return String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');
}
function updateSaveBadge(){renderSpaciousTopMenu();}
function setDirty(value=true){
  dirty=value;
  updateSaveBadge();
  if(isNative)native('dirtyState',{dirty,title:project.name}).catch(()=>{});
}
// Project roots are persistent. Edit by replacing the root and the changed
// records only. Media arrays are never edited in place, including on restore.
function snapshot(){return project;}
function checkpoint(action='edit',summary='',details=null){
  undoStack.push(snapshot());
  if(undoStack.length>60)undoStack.shift();
  redoStack=[];
  pendingHistoryEntry={action,summary:summary||action,timestamp:new Date().toISOString(),...(details?{details}:{})};
  stop();
}
function currentUiState(){
  return {time,scale,activeTrack,activeLaneKey,speakerFilter,filterLabels:[...filterLabels],transcriptHidden,libraryHidden,cursorSnap,segmentMagnet,rippleDelete,zoomPresetSeconds};
}
function scheduleAutoSave(immediate=false){
  if(!isNative||(!project.sources.length&&!project.clips.length))return;
  clearTimeout(autoSaveTimer);
  if(immediate)return flushAutoSave();
  autoSaveTimer=setTimeout(()=>{flushAutoSave();},450);
}
// ProjectStore caches waveform peaks and per-source transcripts in the project
// directory. Acknowledge only successful writes. Keep the full payload on the
// first save, a new destination, changed media/transcripts, preprocessing,
// word-lock/transcription edits and explicit saves.
let savedMedia=null,saveEpoch=0;
function rememberSavedMedia(current,directory,{excludePeaksIds=null,excludeWordsIds=null}={}){
  savedMedia={
    directory,
    sources:new Map(current.sources.map(s=>[s.id,{
      source:s,
      peaksCached:!excludePeaksIds?.has(s.id),
      wordsCached:!excludeWordsIds?.has(s.id)
    }]))
  };
}
function normalizePeaksForSave(peaks){
  return ArrayBuffer.isView(peaks)?Array.from(peaks):peaks;
}
const B64_CHARS='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function decodeBase64Bytes(b64){
  if(typeof b64!=='string'||!b64)return null;
  if(typeof atob==='function'){
    const bin=atob(b64),out=new Uint8Array(bin.length);
    for(let i=0;i<bin.length;i++)out[i]=bin.charCodeAt(i);
    return out;
  }
  const clean=b64.replace(/[^A-Za-z0-9+/=]/g,'');
  const bytes=[];
  for(let i=0;i<clean.length;i+=4){
    const a=B64_CHARS.indexOf(clean[i]),b=B64_CHARS.indexOf(clean[i+1]);
    const c=clean[i+2]==='='?-1:B64_CHARS.indexOf(clean[i+2]);
    const d=clean[i+3]==='='?-1:B64_CHARS.indexOf(clean[i+3]);
    if(a<0||b<0)break;
    bytes.push((a<<2)|(b>>4));
    if(c>=0){bytes.push(((b&15)<<4)|(c>>2));if(d>=0)bytes.push(((c&3)<<6)|d);}
  }
  return new Uint8Array(bytes);
}
function encodeBytesBase64(bytes){
  if(!bytes||!bytes.length)return '';
  if(typeof btoa==='function'){
    let bin='';
    for(let i=0;i<bytes.length;i+=8192){
      bin+=String.fromCharCode.apply(null,bytes.subarray(i,Math.min(bytes.length,i+8192)));
    }
    return btoa(bin);
  }
  let out='';
  for(let i=0;i<bytes.length;i+=3){
    const b0=bytes[i],b1=i+1<bytes.length?bytes[i+1]:0,b2=i+2<bytes.length?bytes[i+2]:0;
    out+=B64_CHARS[b0>>2]+B64_CHARS[((b0&3)<<4)|(b1>>4)]+(i+1<bytes.length?B64_CHARS[((b1&15)<<2)|(b2>>6)]:'=')+(i+2<bytes.length?B64_CHARS[b2&63]:'=');
  }
  return out;
}
function decodeProbsU8(b64){
  const bytes=decodeBase64Bytes(b64);
  if(!bytes||!bytes.length)return null;
  const out=new Float32Array(bytes.length);
  for(let i=0;i<bytes.length;i++)out[i]=bytes[i]/255;
  return out;
}
function encodeProbsU8(probs){
  if(!probs||!probs.length)return '';
  const bytes=new Uint8Array(probs.length);
  for(let i=0;i<probs.length;i++){
    const v=Number(probs[i]);
    bytes[i]=Number.isFinite(v)?Math.max(0,Math.min(255,Math.round(v*255))):0;
  }
  return encodeBytesBase64(bytes);
}
function serializableProjectPayload(current,{omitCachedPeaks=false,omitCachedWords=false}={}){
  const hasCache=(omitCachedPeaks||omitCachedWords)&&projectDir&&savedMedia?.directory===projectDir;
  let changed=false;
  const sources=current.sources.map(source=>{
    const rec=hasCache?savedMedia.sources.get(source.id):null;
    const prev=rec?.source;
    const dropPeaks=Boolean(omitCachedPeaks&&rec?.peaksCached&&prev&&
      prev.path===source.path&&prev.peaks===source.peaks&&
      prev.processedPath===source.processedPath&&prev.processedPeaks===source.processedPeaks);
    const dropVad=Boolean(omitCachedPeaks&&rec?.peaksCached&&prev&&
      prev.path===source.path&&prev.speechProbs===source.speechProbs&&
      prev.speechProbHop===source.speechProbHop);
    const dropWords=Boolean(omitCachedWords&&rec?.wordsCached&&prev&&
      prev.words===source.words&&
      prev.transcriptionModel===source.transcriptionModel&&
      prev.transcriptionEngine===source.transcriptionEngine&&
      prev.transcriptionQuality===source.transcriptionQuality&&
      prev.transcriptionLanguage===source.transcriptionLanguage);
    const needPeaks=!dropPeaks&&ArrayBuffer.isView(source.peaks);
    const needProc=!dropPeaks&&ArrayBuffer.isView(source.processedPeaks);
    const hasVad=Boolean(source.speechProbs&&source.speechProbs.length);
    const needVadEncode=!dropVad&&hasVad;
    if(!dropPeaks&&!dropVad&&!dropWords&&!needPeaks&&!needProc&&!needVadEncode)return source;
    changed=true;
    const next={...source};
    if(dropPeaks){delete next.peaks;delete next.processedPeaks;}
    else{
      if(needPeaks)next.peaks=normalizePeaksForSave(source.peaks);
      if(needProc)next.processedPeaks=normalizePeaksForSave(source.processedPeaks);
    }
    if(dropVad){delete next.speechProbs;delete next.speechProbsU8;}
    else if(needVadEncode){
      next.speechProbsU8=encodeProbsU8(source.speechProbs);
      delete next.speechProbs;
    }
    if(dropWords)delete next.words;
    return next;
  });
  return changed?{...current,sources}:current;
}
function autoSavePayload(current,entry,force){
  const omitCachedPeaks=!force&&!['preprocess','magic_edit','detect_speech','remove_silence','remove_silence_in_place'].includes(entry?.action);
  const omitCachedWords=!force&&!['transcribe','replace_draft_transcript','magic_edit','lock_words','unlock_words'].includes(entry?.action);
  return serializableProjectPayload(current,{omitCachedPeaks,omitCachedWords});
}
async function flushAutoSave(forceTranscripts=false){
  if(!isNative||(!project.sources.length&&!project.clips.length))return null;
  const entry=pendingHistoryEntry;
  const syncDet=lastSyncDetails;
  pendingHistoryEntry=null;
  lastSyncDetails=null;
  try{
    const current=project,epoch=++saveEpoch;
    const payload=autoSavePayload(current,entry,forceTranscripts);
    if(payload.sources.some(s=>s.peaks!==undefined||s.processedPeaks!==undefined||s.speechProbsU8!==undefined||s.speechProbs!==undefined||s.words!==undefined)){
      savedMedia=null;
    }
    const res=await native('autoSaveProject',{project:payload,uiState:currentUiState(),historyEntry:entry,syncDetails:syncDet,forceWriteTranscripts:forceTranscripts});
    if(epoch!==saveEpoch)return res;
    if(res&&(res.path||res.directory||res.savedAt)){
      if(res.directory){
        projectDir=res.directory;
        rememberSavedMedia(current,projectDir);
      }
      if(typeof res.isCloud==='boolean')isCloudProject=res.isCloud;
      if(typeof res.inActiveCloudRoot==='boolean')inActiveCloudRoot=res.inActiveCloudRoot;
      if(typeof res.projectFolderName==='string')projectFolderName=res.projectFolderName;
      if(typeof res.projectLocationDisplay==='string')projectLocationDisplay=res.projectLocationDisplay;
      if(res.cloudSync){
        currentCloudSync=res.cloudSync;
        if(project===current)project={...project,cloudSync:res.cloudSync};
      }
      if(res.projectKey)currentProjectKey=res.projectKey;
      if(res.localMedia)currentLocalMedia=res.localMedia;
      autoSaveErrorNotified=false;
      lastSavedAt=formatClock(res.savedAt)||lastSavedAt;
      if(project===current)setDirty(false);
      renderCloudSyncStatus();
    }
    return res;
  }catch(e){
    if(!autoSaveErrorNotified){
      autoSaveErrorNotified=true;
      toast('Auto-save failed: '+(e?.message||L('Check folder permissions or cloud sync.')));
    }
    return null;
  }
}
async function ensureProjectDirForSources(){
  if(!isNative||projectDir)return projectDir;
  try{
    const res=await native('ensureProjectDir',{name:project.name});
    if(res?.directory){
      projectDir=res.directory;
      if(typeof res.isCloud==='boolean')isCloudProject=res.isCloud;
      if(typeof res.inActiveCloudRoot==='boolean')inActiveCloudRoot=res.inActiveCloudRoot;
      if(typeof res.projectFolderName==='string')projectFolderName=res.projectFolderName;
      if(typeof res.projectLocationDisplay==='string')projectLocationDisplay=res.projectLocationDisplay;
      updateSaveBadge();
      renderCloudSyncStatus();
    }
    return projectDir;
  }catch(_){return null;}
}
function renderRecentProjects(){
  const box=$('recentProjects'),list=$('recentProjectsList');
  const items=(recentProjects||[]).slice(0,12);
  if(box&&list){
    box.hidden=!items.length;
    list.innerHTML=items.slice(0,8).map(p=>{
      const cloudBadge=p.isCloud?`<span class="recent-cloud-badge">☁ ${escape(L('iCloud'))}</span>`:'';
      const mediaBadge=(isIPad()&&Number(p.localMediaTotal)>0)?`<span class="recent-media-badge${p.localMediaCached===p.localMediaTotal?' ready':''}">${Number(p.localMediaCached)||0}/${Number(p.localMediaTotal)} ${escape(L('audio'))}</span>`:'';
      return `<button type="button" class="recent-item" data-recent-path="${escape(p.path)}"><span><b>${escape(p.name)}</b>${cloudBadge}${mediaBadge}</span><small>${escape(p.mode==='multispeaker'?L('Multi-speaker'):L('Single'))} · ${escape(formatClock(p.updatedAt)||(p.updatedAt||'').slice(0,10))}</small></button>`;
    }).join('');
  }
  if($('ipadProjectsDialog')?.open)renderIPadProjectsList();
}
function refreshRecentProjects(){
  if(!isNative)return;
  native('listRecentProjects').then(r=>{recentProjects=r?.projects||[];renderRecentProjects();}).catch(()=>{});
}
function changed(autoSaveImmediate=false,{clipsOnly=false}={}){
  setDirty();
  time=Math.min(time,timelineIndex(project.clips).duration);
  clearSelection();
  if(clipsOnly){
    indexTimeline();
    const sc=$('timelineScroll'),viewport=sc.clientWidth,scroll=sc.scrollLeft;
    renderTranscript({edit:true});
    renderTimeline({layout:false,viewport,scroll});
  }else render();
  scheduleAutoSave(autoSaveImmediate);
}
function isCollapsedSegId(id){return typeof id==='string'&&id.startsWith('cseg:');}
const collapsedSegCache=new WeakMap();
function collapsedSegState(clipsRef=project.clips){
  const groups=C.projectCollapsedGroups(project);
  if(!groups.length)return {byGroup:new Map(),byId:new Map()};
  let cached=collapsedSegCache.get(clipsRef);
  if(cached&&cached.groups===project.collapsedTrackGroups)return cached;
  const proj=clipsRef===project.clips?project:{...project,clips:clipsRef};
  const byGroup=new Map(),byId=new Map();
  for(const g of groups){
    const segs=C.collapsedGroupSegments(proj,g.id);
    byGroup.set(g.id,segs);
    for(const s of segs)byId.set(s.id,s);
  }
  cached={groups:project.collapsedTrackGroups,byGroup,byId};
  collapsedSegCache.set(clipsRef,cached);
  return cached;
}
function collapsedSegmentsFor(groupId,clipsRef=drag?.preview||project.clips){
  return collapsedSegState(clipsRef).byGroup.get(groupId)||[];
}
function collapsedSegmentsInWindow(segs,startTime,endTime){
  if(!segs||!segs.length)return [];
  let lo=0,hi=segs.length;
  while(lo<hi){
    const mid=(lo+hi)>>1;
    if(segs[mid].end<startTime)lo=mid+1;else hi=mid;
  }
  const out=[];
  for(let i=lo;i<segs.length&&segs[i].start<=endTime;i++)out.push(segs[i]);
  return out;
}
function collapsedSegmentById(id,clipsRef=project.clips){
  if(!isCollapsedSegId(id))return null;
  return collapsedSegState(clipsRef).byId.get(id)||null;
}
function collapsedSegmentAtPoint(groupId,t,clipsRef=drag?.preview||project.clips){
  const segs=collapsedSegmentsFor(groupId,clipsRef);
  if(!segs.length)return null;
  const tol=4/Math.max(scale,0.001);
  let lo=0,hi=segs.length;
  while(lo<hi){
    const mid=(lo+hi)>>1;
    if(segs[mid].end<t-tol)lo=mid+1;else hi=mid;
  }
  let best=null,bestDist=tol;
  for(let i=lo;i<segs.length&&segs[i].start<=t+tol;i++){
    const s=segs[i];
    if(t>=s.start&&t<=s.end)return s;
    const d=t<s.start?s.start-t:t-s.end;
    if(d>=0&&d<=bestDist){bestDist=d;best=s;}
  }
  return best;
}
function validSelectedId(id){return Boolean(clipById(id)||collapsedSegmentById(id));}
function isClipSelected(id){return id!=null&&(selectedClips.has(id)||selectedClip===id);}
function selectedClipIds(){
  if(selectedClips.size){
    const ids=[];
    for(const id of selectedClips)if(validSelectedId(id))ids.push(id);
    if(ids.length)return ids;
  }
  return selectedClip&&validSelectedId(selectedClip)?[selectedClip]:[];
}
function selectedClipList(){return selectedClipIds().map(id=>clipById(id)).filter(Boolean);}
function selectedCollapsedSegments(ids=selectedClipIds()){return (ids||[]).map(id=>collapsedSegmentById(id)).filter(Boolean);}
function selectedUnits(ids=selectedClipIds()){
  const out=[];
  for(const id of ids||[]){
    const c=clipById(id);
    if(c){out.push({kind:'clip',id:c.id,laneKey:laneKeyForTrack(c.track),track:c.track,muted:Boolean(c.muted),starred:Boolean(c.starred),start:c.start,end:c.start+c.duration,duration:c.duration,clip:c});continue;}
    const s=collapsedSegmentById(id);
    if(s)out.push({kind:'collapsed',id:s.id,laneKey:'group:'+s.groupId,groupId:s.groupId,muted:Boolean(s.muted),starred:Boolean(s.starred),start:s.start,end:s.end,duration:s.duration,segment:s});
  }
  return out;
}
function setSelectedClips(ids){
  const valid=[];
  const seen=new Set();
  for(const id of ids||[]){
    if(!seen.has(id)&&validSelectedId(id)){seen.add(id);valid.push(id);}
  }
  const sameSize=valid.length===selectedClips.size;
  const sameSingle=(valid.length===1?valid[0]:null)===selectedClip;
  if(sameSize&&sameSingle&&valid.every(id=>selectedClips.has(id)))return false;
  selectedClips=new Set(valid);
  selectedClip=valid.length===1?valid[0]:null;
  selectedClipsRevision++;
  return true;
}
function setSingleSelectedClip(id){return setSelectedClips(id?[id]:[]);}
function clearSelection(){if(previewPlayback)stop();selected.clear();if(selectedClips.size||selectedClip!==null)selectedClipsRevision++;selectedClips.clear();selectedClip=null;range=null;anchor=null;}
function restore(saved){
  closeWordContextMenu();closeSourceContextMenu();closeSegmentContextMenu();closeTrackContextMenu();cancelPendingLaneClick();stop();
  clearTimingNotice();
  const reviewing=!!project.review;
  const clipsOnly=!reviewing&&!saved.review&&project.clips!==saved.clips&&
    [...Object.keys(project),...Object.keys(saved)].every(k=>k==='clips'||project[k]===saved[k]);
  project=saved;
  selectedTracks.clear();
  if(reviewing!==!!project.review)sidebarMode=project.review?'review':'transcript';
  localVol=null;clearSelection();setDirty();
  time=Math.min(time,timelineIndex(project.clips).duration);
  if(clipsOnly){indexTimeline();renderTranscript({edit:true});renderTimeline({layout:false});}
  else {renderedTracksSignature='';renderedLabelsSignature='';render();}
  scheduleAutoSave(false);
}
function history(back){const from=back?undoStack:redoStack,to=back?redoStack:undoStack;if(!from.length||busy)return;to.push(snapshot());restore(from.pop());}
function work(title,cancellable=false){stop();clearTimeout(toastTimer);$('toast').hidden=true;busy=true;ui($('progressTitle'),title);ui($('progressDetail'),isIPad()?'Working locally on your iPad…':'Working locally on your Mac…');$('progressValue').removeAttribute('value');$('cancelWork').hidden=!cancellable;$('progress').hidden=false;renderControls();}
function finished(){busy=false;$('progress').hidden=true;renderControls();}
async function applyManualImportSources(sources,{silentToast=false}={}){
  if(!sources?.length)return;
  await ensureProjectDirForSources();
  checkpoint('import','Imported '+sources.map(s=>s.name).join(', '),{sources:sources.map(s=>s.name)});
  activeSource=sources[0].id;
  const library=project.sources.concat(sources);
  if(C.isSyncLocked(project)){
    project={...project,sources:library};
    changed(true);
    if(!silentToast)toast(sources.length===1?'Imported to library. Add to an unlocked Music track if needed.':sources.length+' recordings imported to library.');
    return;
  }
  const tracks=tracksList();
  let voice=tracks.find(t=>t.role==='speaker');
  if(!voice){
    voice={id:C.nextTrackId(tracks),name:'Voice',role:'speaker',color:C.DEFAULT_COLORS[0],muted:false,solo:false,gain:1,includeInExport:true};
    project={...project,tracks:[voice,...tracks]};
    renderedTracksSignature='';renderedLabelsSignature='';
  }
  const clips=project.clips.slice();
  let start=clips.reduce((end,c)=>c.track===voice.id?Math.max(end,c.start+c.duration):end,0);
  for(const source of sources){
    clips.push({id:C.uid(),sourceId:source.id,sourceStart:0,duration:source.duration,start,track:voice.id});
    start+=source.duration;
  }
  project={...project,sources:library,clips};activeTrack=voice.id;activeLaneKey=laneKeyForTrack(voice.id);
  setFitScale();changed(true);
  if(!silentToast)toast(sources.length===1?'Recording imported. Ready to transcribe.':sources.length+' recordings imported.');
}
function sopSummaryText(sources,plan){
  if(plan.kind==='stereo')return L(`Stereo recording detected (${sources[0].name}) — Left/Right split and mic bleed suppression will run automatically.`);
  if(plan.kind==='multi'){
    if(plan.syncMethod==='zoom'&&plan.reference)return L(`${sources.length} tracks imported — Zoom reference detected (${plan.reference.name}).`);
    if(plan.syncMethod==='auto')return L(`${sources.length} tracks imported — will auto-detect Zoom reference (or fall back to clap sync).`);
    return L(`${sources.length} tracks imported — will align with simultaneous clap sync.`);
  }
  return L(`Single mono recording imported (${sources[0].name}).`);
}
function selectedSilenceMode(selectId){
  const raw=$(selectId)?.value;
  if(raw==='amplitude')return 'amplitude';
  if(canDetectSpeech())return 'speech';
  return 'auto';
}
function syncSilenceModeUI(){
  const vadAvail=canDetectSpeech();
  for(const [selId,fieldId] of [['silenceInPlaceMode','silenceInPlaceThresholdField'],['silenceMode','silenceThresholdField']]){
    const sel=$(selId),field=$(fieldId);
    const mode=selectedSilenceMode(selId);
    if(sel&&!sel.value)sel.value=vadAvail?'speech':'amplitude';
    const hideThreshold=vadAvail&&mode==='speech';
    if(field){
      field.hidden=hideThreshold;
      field.parentElement?.classList?.toggle?.('single-field',hideThreshold);
    }
  }
}
function silenceTargetSources(inPlace){
  const trackIds=inPlace?C.inPlaceSilenceTrackIds(project):(C.isSingleTrackProject(project)?[project.clips[0].track]:[]);
  if(!trackIds.length)return [];
  const trackSet=new Set(trackIds);
  const srcIds=new Set();
  for(const c of (project.clips||[])){
    if(c&&c.kind!=='silence'&&trackSet.has(c.track)&&c.sourceId)srcIds.add(c.sourceId);
  }
  return project.sources.filter(s=>srcIds.has(s.id));
}
async function ensureSpeechProbsForSources(sources){
  if(!canDetectSpeech()||!Array.isArray(sources)||!sources.length)return false;
  const seen=new Set();
  const need=sources.filter(s=>{
    if(!s||seen.has(s.id))return false;
    seen.add(s.id);
    return !(s.speechProbs&&s.speechProbs.length)&&Boolean(s.path)&&!missingSourceIds.has(s.id);
  });
  if(!need.length)return sources.some(s=>s?.speechProbs?.length>0);
  try{
    const res=await native('detectSpeech',{
      sources:need.map(s=>({
        id:s.id,name:s.name,path:s.path,
        ...(Number.isInteger(s.channelIndex)?{channelIndex:s.channelIndex}:{})
      }))
    });
    const list=Array.isArray(res?.results)?res.results:[];
    if(!list.length)return sources.some(s=>s?.speechProbs?.length>0);
    const byId=new Map();
    for(const item of list){
      if(!item?.sourceId)continue;
      const probs=item.speechProbsU8
        ?decodeProbsU8(item.speechProbsU8)
        :(Array.isArray(item.speechProbs)?Float32Array.from(item.speechProbs):null);
      if(probs&&probs.length){
        byId.set(item.sourceId,{speechProbs:probs,speechProbHop:Number(item.speechProbHop)||0.032});
      }
    }
    if(byId.size){
      project={
        ...project,
        sources:project.sources.map(src=>{
          const upd=byId.get(src.id);
          return upd?{...src,...upd}:src;
        })
      };
      return true;
    }
  }catch(_e){
    // Fall back gracefully to waveform amplitude silence detection if VAD is unavailable
  }
  return sources.some(s=>project.sources.find(src=>src.id===s.id)?.speechProbs?.length>0);
}
function applyTranscriptResultToSource(s,r){
  const rawWords=(r.words||[]).map((w,idx)=>({...w,id:w.id||String(idx)}));
  const finalWords=(Array.isArray(s.words)&&s.words.length)?C.transferWordLocks(s.words,rawWords):rawWords;
  const model=r.model||s.transcriptionModel;
  const engine=r.engine||(String(model||'').startsWith('tinyasr-')?'tinyasr':'whisper');
  const quality=r.quality||(engine==='tinyasr'?'draft':'full');
  const updated={
    ...s,
    words:finalWords,
    transcriptionModel:model,
    transcriptionEngine:engine,
    transcriptionQuality:quality,
    ...(r.language?{transcriptionLanguage:r.language}:{})
  };
  C.prepareTranscript(updated.words);
  return updated;
}
function sopStepDescriptions(plan){
  const canTrans=canTranscribe();
  const draftMode=canTrans&&isDraftTranscriptionPlatform();
  const vadMode=canDetectSpeech();
  const step1Detail=plan.kind==='stereo'
    ?L('Split stereo into aligned Left & Right tracks (already synced)')
    :plan.kind==='multi'
      ?(plan.syncMethod==='zoom'&&plan.reference
        ?L(`Sync tracks using detected Zoom reference (${plan.reference.name})`)
        :plan.syncMethod==='auto'
          ?L('Auto-detect Zoom reference; use Zoom sync if present, else clap sync')
          :L('Align tracks using simultaneous clap sync'))
      :L('Single mono track (no sync needed)');
  const step3Detail=plan.removeSilenceMode==='in-place'
    ?(vadMode?L('Cut non-speech silences in place across speaker tracks (Speech AI)'):L('Cut quiet silences in place across speaker tracks'))
    :(vadMode?L('Shorten non-speech silences on the voice track (Speech AI)'):L('Shorten quiet silences on the voice track'));
  const step5Detail=L('Equalize speakers and level volume drift over time (-18 LUFS)');
  const step6Detail=!canTrans
    ?L('Unavailable on iPad (transcribe on Mac)')
    :(draftMode?L('Generate offline draft transcript on iPad (replaceable on Mac)'):L('Transcribe speaker audio locally'));
  const step7Detail=!canTrans
    ?L('Runs after transcription on Mac')
    :(draftMode?L('Skipped for draft transcripts (run on Mac with Whisper)'):L('Verify timing and reversibly mute high-confidence fillers (um, uh, 呃, 嗯…)'));
  return [
    {title:L('Auto-sync'),detail:step1Detail,skipped:plan.kind==='mono'},
    {title:L('Suppress mic bleed'),detail:plan.suppressBleed?L('Clean Left & Right channels by suppressing secondary mic bleed'):L('Stereo input only (skipped)'),skipped:!plan.suppressBleed},
    {title:L('Remove silence in place'),detail:step3Detail,skipped:false},
    {title:L('Collapse dead air'),detail:plan.collapseDeadAir?L('Close edit-created gaps where all speakers are silent'):L('Multi-track only (skipped)'),skipped:!plan.collapseDeadAir},
    {title:L('Stabilize spoken volume'),detail:step5Detail,skipped:false},
    {title:L('Start transcription'),detail:step6Detail,skipped:!canTrans},
    {title:L('Mute high-confidence filler words'),detail:step7Detail,skipped:!canTrans||draftMode}
  ];
}
function updateSopSetupModeUI(){
  const manual=Boolean($('sopModeManual')?.checked);
  $('sopStepsList')?.classList?.toggle?.('dimmed',manual);
  const confirmBtn=$('sopSetupConfirm');
  if(confirmBtn)ui(confirmBtn,manual?'Import manually':'Start initial setup');
}
function openSopSetupDialog(sources){
  const plan=C.classifyInitialImport(sources);
  const dlg=$('sopSetupDialog');
  if(!dlg){
    runInitialImportSop(sources,plan);
    return;
  }
  pendingSopImport={sources,plan};
  if($('sopModeAuto'))$('sopModeAuto').checked=true;
  if($('sopModeManual'))$('sopModeManual').checked=false;
  if($('sopSetupSummary'))$('sopSetupSummary').textContent=sopSummaryText(sources,plan);
  if($('sopStepsList')){
    $('sopStepsList').innerHTML=sopStepDescriptions(plan).map(step=>`<li class="${step.skipped?'skipped':''}"><strong>${escape(step.title)}</strong><small>${escape(step.detail)}</small></li>`).join('');
  }
  I.apply(dlg);
  updateSopSetupModeUI();
  dlg.showModal();
}
async function runInitialSopTranscribeAndMute({modelOverride=null,summaryParts=[]}={}){
  if(!canTranscribe()){
    toast(summaryParts.length
      ?L(`Initial setup complete (${summaryParts.join(' · ')}). Transcribe on Mac to finish filler muting.`)
      :L('Initial setup complete. ⌘Z to undo.'));
    return;
  }
  let chosenModel=modelOverride;
  try{
    const status=await native('modelStatus');
    rememberModelStatus(status);
    if(status?.supported===false){
      toast(summaryParts.length
        ?L(`Initial setup complete (${summaryParts.join(' · ')}). Transcribe on Mac to finish filler muting.`)
        :L('Initial setup complete. ⌘Z to undo.'));
      return;
    }
    if(!chosenModel&&!status?.installed){
      const firstSource=C.isMultiSpeaker(project)
        ?(tracksList().filter(t=>t.role==='speaker').map(t=>project.sources.find(s=>s.id===t.sourceId)).find(Boolean)||project.sources[0])
        :project.sources[0];
      pendingSopAfterModelInstall={summaryParts:[...summaryParts]};
      await showModels(firstSource?.id||null,status);
      return;
    }
    chosenModel=chosenModel||status.model;
  }catch(e){
    fail(e,true);
    return;
  }

  // Step 5: Start transcription across all un-transcribed speaker tracks
  const rawQueue=C.isMultiSpeaker(project)
    ?tracksList().filter(t=>t.role==='speaker').map(t=>project.sources.find(s=>s.id===t.sourceId)).filter(Boolean)
    :project.sources.slice();
  const seenIds=new Set();
  const queue=rawQueue.filter(s=>{if(!s||s.words?.length||seenIds.has(s.id))return false;seenIds.add(s.id);return true;});
  let transcribedCount=0,draftCount=0;
  for(let i=0;i<queue.length;i++){
    const s=project.sources.find(src=>src.id===queue[i].id)||queue[i];
    if(!s)continue;
    activeSource=s.id;
    const suffix=queue.length>1?` (${i+1}/${queue.length})`:'';
    work(L(`Initial setup (6/7): Transcribing ${s.name}`)+suffix,true);
    try{
      const activeRanges=C.sourceActiveRanges(project,s.id);
      const r=await native('transcribe',{
        model:chosenModel,
        source:{id:s.id,name:s.name,path:s.path,duration:s.duration,...(Number.isInteger(s.channelIndex)?{channelIndex:s.channelIndex}:{})},
        ...(activeRanges?{activeRanges}:{})
      });
      const result=r.words||[];
      if(result.length){
        const updated=applyTranscriptResultToSource(s,r);
        checkpoint('transcribe','Transcribed '+s.name,{sourceId:s.id,model:updated.transcriptionModel,engine:updated.transcriptionEngine,quality:updated.transcriptionQuality,words:result.length});
        project={...project,sources:project.sources.map(src=>src.id===s.id?updated:src)};
        changed(true);
        transcribedCount++;
        if(C.isDraftTranscript(updated))draftCount++;
      }
    }catch(e){
      finished();
      if(isCancelled(e)){
        toast('Initial setup paused after cancellation. Completed steps were kept.');
        return;
      }
      fail(e,true);
      return;
    }finally{finished();}
  }
  if(transcribedCount>0){
    if(draftCount===transcribedCount){
      summaryParts.push(transcribedCount===1?L('1 draft track transcribed'):L(`${transcribedCount} draft tracks transcribed`));
    }else{
      summaryParts.push(transcribedCount===1?L('1 track transcribed'):L(`${transcribedCount} tracks transcribed`));
    }
  }

  // Step 6: Mute high-confidence filler words (skipped on iPad draft transcripts since TinyASR strips fillers)
  if(isDraftTranscriptionPlatform()||(transcribedCount>0&&draftCount===transcribedCount)){
    toast(summaryParts.length
      ?L(`Initial setup complete (${summaryParts.join(' · ')}). Open on Mac to replace with Whisper and mute fillers.`)
      :L('Initial setup complete. Open on Mac to replace with Whisper and mute fillers.'));
    return;
  }
  indexTimeline();
  const rawMatches=[];
  const clipIndices=orderedClipsWithWords();
  for(const label of C.magicFillerLabels){
    for(const idx of clipIndices){
      for(const m of idx.fillers.get(label)||[])rawMatches.push(m);
    }
  }
  const activeMatches=C.filterUnlockedMatches(rawMatches);
  if(activeMatches.length){
    work('Initial setup (7/7): Muting high-confidence filler words…');
    ui($('progressDetail'),L('Checking cut timing for high-confidence filler words…'));
    try{
      const proposals=C.mergeMatchProposals(activeMatches,{joinAdjacent:false});
      const safe=await checkTextProposalsFor(project,proposals);
      if(safe.length){
        const mutedCount=safe.reduce((sum,p)=>sum+(p.matches?.length||1),0);
        const skippedCount=proposals.reduce((sum,p)=>sum+(p.matches?.length||1),0)-mutedCount;
        const matchedRanges=safe.flatMap(p=>p.ranges);
        const res=C.muteProjectRanges(project,matchedRanges);
        checkpoint('mute_matches','Initial setup: Muted '+mutedCount+' high-confidence filler'+(mutedCount===1?'':'s'),{muted:mutedCount,skipped:skippedCount,mutedClipIds:res.mutedClipIds});
        project=res.project;
        changed(true);
        summaryParts.push(mutedCount===1?L('1 filler muted'):L(`${mutedCount} fillers muted`));
      }
    }catch(e){
      fail(e,true);
      return;
    }finally{finished();}
  }

  toast(summaryParts.length
    ?L(`Initial setup complete: ${summaryParts.join(' · ')}. ⌘Z to undo.`)
    :L('Initial setup complete. ⌘Z to undo.'));
}
async function runInitialImportSop(sources,plan){
  if(!sources?.length)return;
  const summaryParts=[];
  work('Initial setup (1/7): Auto-syncing tracks…');
  try{
    await ensureProjectDirForSources();
    if(plan.kind==='stereo'){
      const s=sources[0];
      ui($('progressDetail'),L('Splitting stereo recording into Left & Right tracks…'));
      const splitRes=await native('splitStereoSource',{path:s.path,name:s.name});
      const splitSources=Array.isArray(splitRes)?splitRes:(splitRes?.sources||[]);
      if(splitSources.length<2)throw Error(L('Could not split stereo recording into Left and Right tracks.'));
      const speakers=splitSources.map(src=>({name:src.name.replace(/\.[^.]+$/,'')||src.name,source:src}));
      const alignedRes=buildAlignedResults(speakers);
      const next=C.createMultiSpeakerProject({
        name:project.name,
        sources:splitSources,
        alignments:alignedRes.alignments,
        method:'aligned',
        trimPreRoll:false
      });
      lastSyncDetails=alignedRes;
      checkpoint('sop_import_sync','Initial setup: Split stereo recording into aligned L/R tracks',{mode:'stereo',source:s.name});
      project=next;activeSource=splitSources[0]?.id||null;activeTrack=0;activeLaneKey='0';selectedTracks.clear();speakerFilter='all';renderedTracksSignature='';renderedLabelsSignature='';
      setFitScale();changed(true);
      summaryParts.push(L('Stereo L/R ready'));
    }else if(plan.kind==='multi'){
      let syncPayload;
      if(plan.syncMethod==='zoom'&&plan.reference){
        ui($('progressDetail'),L(`Syncing ${plan.speakers.length} tracks to Zoom reference ${plan.reference.name}…`));
        syncPayload={
          method:'zoom',
          searchWindowSeconds:600,
          tracks:plan.speakers.map(s=>({id:s.id,name:s.name.replace(/\.[^.]+$/,'')||s.name,path:s.path,...(Number.isInteger(s.channelIndex)?{channelIndex:s.channelIndex}:{})})),
          reference:{id:plan.reference.id,name:plan.reference.name,path:plan.reference.path}
        };
      }else if(plan.syncMethod==='auto'){
        ui($('progressDetail'),L('Detecting Zoom reference and aligning tracks…'));
        syncPayload={
          method:'auto',
          searchWindowSeconds:600,
          tracks:sources.map(s=>({id:s.id,name:s.name.replace(/\.[^.]+$/,'')||s.name,path:s.path,...(Number.isInteger(s.channelIndex)?{channelIndex:s.channelIndex}:{})}))
        };
      }else{
        ui($('progressDetail'),L(`Aligning ${sources.length} tracks using clap sync…`));
        syncPayload={
          method:'clap',
          searchWindowSeconds:600,
          tracks:sources.map(s=>({id:s.id,name:s.name.replace(/\.[^.]+$/,'')||s.name,path:s.path,...(Number.isInteger(s.channelIndex)?{channelIndex:s.channelIndex}:{})}))
        };
      }
      const syncRes=await native('syncAudio',syncPayload);
      const actualMethod=syncRes?.detectedMethod||syncRes?.method||(plan.syncMethod==='zoom'?'zoom':'clap');
      const refId=actualMethod==='zoom'?(syncRes?.referenceId||plan.reference?.id||null):null;
      const alignments=(syncRes?.alignments||[]).map(a=>({
        ...a,
        ...(refId&&syncRes?.referenceOffset!==undefined?{referenceOffset:syncRes.referenceOffset}:{})
      }));
      if(alignments.length<2)throw Error(L('Auto-sync could not align at least two speaker tracks.'));
      const next=C.createMultiSpeakerProject({
        name:project.name,
        sources,
        alignments,
        method:actualMethod,
        referenceSourceId:refId,
        musicSources:[],
        trimPreRoll:false
      });
      lastSyncDetails=syncRes;
      checkpoint('sop_import_sync',`Initial setup: Auto-synced ${alignments.length} tracks (${actualMethod})`,{mode:'multi',method:actualMethod,referenceId:refId});
      project=next;activeSource=alignments[0]?.sourceId||sources[0]?.id||null;activeTrack=0;activeLaneKey='0';selectedTracks.clear();speakerFilter='all';renderedTracksSignature='';renderedLabelsSignature='';
      setFitScale();changed(true);
      summaryParts.push(actualMethod==='zoom'?L('Zoom synced'):L('Clap synced'));
    }else{
      await applyManualImportSources(sources,{silentToast:true});
      summaryParts.push(L('Mono imported'));
    }

    // Step 2: Stereo input only — suppress mic bleed to get clean L/R tracks
    if(plan.suppressBleed&&C.canSuppressMicBleed(project)){
      ui($('progressTitle'),L('Initial setup (2/7): Suppressing mic bleed…'));
      ui($('progressDetail'),L('Cleaning secondary mic pickups between Left & Right tracks…'));
      const rawMargin=Number($('bleedMarginDb')?.value),rawGuard=Number($('bleedGuardSec')?.value);
      const minMarginDb=Number.isFinite(rawMargin)&&rawMargin>=6&&rawMargin<=30?rawMargin:12;
      const guardSec=Number.isFinite(rawGuard)&&rawGuard>=0&&rawGuard<=1?rawGuard:0.15;
      const bleedRes=C.suppressMicBleed(project,{minMarginDb,guardSec});
      if(bleedRes.count>0){
        checkpoint('suppress_mic_bleed',`Initial setup: Suppressed ${bleedRes.count} mic bleed segments (${bleedRes.removedSeconds.toFixed(1)}s)`,{count:bleedRes.count,seconds:bleedRes.removedSeconds,minMarginDb,guardSec});
        project=bleedRes.project;changed(true);
        summaryParts.push(L(`${bleedRes.count} bleed suppressed`));
      }
    }

    // Step 3: Remove silence in place (or single-track silence removal for mono)
    if(plan.removeSilenceMode==='in-place'&&C.canRemoveSilenceInPlace(project)){
      ui($('progressTitle'),L('Initial setup (3/7): Removing silence in place…'));
      const rawDb=Number($('silenceInPlaceThresholdDb')?.value),rawGap=Number($('silenceInPlaceKeepGap')?.value);
      const thresholdDb=Number.isFinite(rawDb)&&rawDb>=-80&&rawDb<=-5?rawDb:-40;
      const keepGap=Number.isFinite(rawGap)&&rawGap>=0&&rawGap<=10?rawGap:0.35;
      const mode=selectedSilenceMode('silenceInPlaceMode');
      if(mode!=='amplitude'&&canDetectSpeech()){
        ui($('progressDetail'),L('Detecting speech with Silero VAD…'));
        await ensureSpeechProbsForSources(silenceTargetSources(true));
      }
      ui($('progressDetail'),L('Cutting quiet silences on each speaker track…'));
      const silRes=C.removeSilencesInPlace(project,{thresholdDb,keepGap,mode});
      if(silRes.count>0){
        checkpoint('remove_silence_in_place',`Initial setup: Removed ${silRes.count} silences in place (${silRes.removedSeconds.toFixed(1)}s)`,{count:silRes.count,seconds:silRes.removedSeconds,thresholdDb,keepGap,mode,usedSpeechDetection:silRes.usedSpeechDetection});
        project=silRes.project;changed(true);
        summaryParts.push(L(`${silRes.count} silences cut`));
      }
    }else if(plan.removeSilenceMode==='single'&&C.isSingleTrackProject(project)){
      ui($('progressTitle'),L('Initial setup (3/7): Removing silence…'));
      const rawDb=Number($('silenceThresholdDb')?.value),rawGap=Number($('silenceKeepGap')?.value);
      const thresholdDb=Number.isFinite(rawDb)&&rawDb>=-80&&rawDb<=-5?rawDb:-40;
      const keepGap=Number.isFinite(rawGap)&&rawGap>=0&&rawGap<=10?rawGap:0.35;
      const mode=selectedSilenceMode('silenceMode');
      if(mode!=='amplitude'&&canDetectSpeech()){
        ui($('progressDetail'),L('Detecting speech with Silero VAD…'));
        await ensureSpeechProbsForSources(silenceTargetSources(false));
      }
      ui($('progressDetail'),L('Shortening quiet silences…'));
      const silRes=C.removeSingleTrackSilences(project,{thresholdDb,keepGap,mode});
      if(silRes.count>0){
        checkpoint('remove_silence',`Initial setup: Removed ${silRes.count} silences (${silRes.removedSeconds.toFixed(1)}s)`,{count:silRes.count,seconds:silRes.removedSeconds,thresholdDb,keepGap,mode,usedSpeechDetection:silRes.usedSpeechDetection});
        project=silRes.project;changed(true);
        summaryParts.push(L(`${silRes.count} silences cut`));
      }
    }

    // Step 4: Collapse dead air (for sync-locked multi-track / stereo projects)
    if(plan.collapseDeadAir&&C.isSyncLocked(project)){
      ui($('progressTitle'),L('Initial setup (4/7): Collapsing dead air…'));
      ui($('progressDetail'),L('Closing gaps where all speakers are silent…'));
      const spans=C.findCollapsibleEditGaps(project);
      if(spans.length>0){
        const totalSec=spans.reduce((sum,s)=>sum+(s.end-s.start),0);
        const collapsed=C.collapseSyncedRanges(project,spans);
        checkpoint('collapse_dead_air',`Initial setup: Collapsed ${spans.length} dead-air gaps (${totalSec.toFixed(1)}s)`,{count:spans.length,seconds:totalSec});
        project=collapsed;changed(true);
        summaryParts.push(L(`${spans.length} dead-air collapsed`));
      }
    }

    // Step 5: Stabilize spoken volume across speakers and over time (BS.1770-4, -18 LUFS)
    if(project.sources.length){
      ui($('progressTitle'),L('Initial setup (5/7): Stabilizing spoken volume…'));
      ui($('progressDetail'),L('Equalizing speakers and leveling volume drift over time…'));
      const tracks=tracksList();
      const speakerSources=C.isMultiSpeaker(project)?tracks.filter(t=>t.role==='speaker').map(t=>project.sources.find(s=>s.id===t.sourceId)).filter(Boolean):project.sources;
      const targetSources=speakerSources.length?speakerSources:project.sources;
      const ppRes=await native('preprocessAudio',{
        projectName:project.name,
        sources:targetSources.map(s=>{
          const activeRanges=C.sourceActiveRanges(project,s.id);
          return {id:s.id,name:s.name,path:s.path,role:'speaker',...(Number.isInteger(s.channelIndex)?{channelIndex:s.channelIndex}:{}),...(activeRanges?{activeRanges}:{})};
        }),
        denoise:false,denoiseStrength:0.65,highPassHz:80,equalizeLoudness:true,levelOverTime:true,targetLufs:-18
      });
      if(ppRes&&Array.isArray(ppRes.results)&&ppRes.results.length){
        const perSource={...(project.audioProcessing?.perSource||{})};
        const nextSources=project.sources.map(s=>{
          const hit=ppRes.results.find(r=>r.sourceId===s.id);
          if(!hit)return s;
          perSource[s.id]={processedPath:hit.processedPath,measuredLufs:hit.measuredLufs,appliedGainDb:hit.appliedGainDb,noiseFloorDb:hit.noiseFloorDb,peakReductionDb:hit.peakReductionDb,...(Array.isArray(hit.channelGainsDb)?{channelGainsDb:hit.channelGainsDb}:{}),...(Array.isArray(hit.levelerRangeDb)?{levelerRangeDb:hit.levelerRangeDb}:{})};
          return {...s,processedPath:hit.processedPath,processedPeaks:hit.processedPeaks};
        });
        checkpoint('preprocess','Initial setup: Stabilized spoken volume (-18 LUFS)',{denoise:false,denoiseStrength:0.65,equalizeLoudness:true,levelOverTime:true,targetLufs:-18});
        project={...project,sources:nextSources,audioProcessing:{enabled:true,denoise:false,denoiseStrength:0.65,highPassHz:80,equalizeLoudness:true,levelOverTime:true,targetLufs:-18,perSource}};
        changed(true);
        summaryParts.push(L('Volume stabilized'));
      }
    }
  }catch(e){
    fail(e,true);
    finished();
    return;
  }
  finished();

  // Steps 6 & 7: Transcription + Mute high-confidence filler words
  await runInitialSopTranscribeAndMute({summaryParts});
}
async function importAudio(){
  if(busy||recordingState.active||arrangementBlocked())return;
  const isFirstImport=!project.sources.length&&!project.clips.length;
  work('Importing audio');
  let importedSources=null;
  try{
    const r=await native('importAudio');
    const sources=Array.isArray(r)?r:r.sources||[];
    if(!sources.length)return;
    importedSources=sources;
    if(!isFirstImport){
      await applyManualImportSources(sources);
    }
  }catch(e){fail(e);}finally{finished();}
  if(importedSources&&isFirstImport){
    openSopSetupDialog(importedSources);
  }
}
function fmtRecTime(seconds){
  const s=Math.max(0,Number(seconds)||0);
  const mins=Math.floor(s/60);
  const secs=Math.floor(s%60);
  const tenths=Math.floor((s*10)%10);
  return `${String(mins).padStart(2,'0')}:${String(secs).padStart(2,'0')}.${tenths}`;
}
function handleRecordingStatusEvent(data){
  if(!data)return;
  const st=data.state||'idle';
  const wasActive=recordingState.active;
  const active=st==='recording'||st==='paused';
  const level=Number.isFinite(Number(data.level))?Math.max(0,Math.min(1,Number(data.level))):0;
  const levelLeft=Number.isFinite(Number(data.levelLeft))?Math.max(0,Math.min(1,Number(data.levelLeft))):level;
  const levelRight=Number.isFinite(Number(data.levelRight))?Math.max(0,Math.min(1,Number(data.levelRight))):levelLeft;
  const channels=Number.isFinite(Number(data.channels))?Number(data.channels):(recordingCaptureMode==='stereo'?2:1);
  const stereoActive=typeof data.stereoActive==='boolean'?data.stereoActive:channels>=2;
  recordingState={
    active,
    paused:st==='paused',
    elapsed:Number.isFinite(Number(data.elapsed))?Number(data.elapsed):0,
    level,
    peak:Number.isFinite(Number(data.peak))?Math.max(0,Math.min(1,Number(data.peak))):0,
    levelLeft,
    levelRight,
    channels,
    stereoActive,
    inputName:typeof data.inputName==='string'?data.inputName:recordingState.inputName
  };
  renderRecordingBar();
  renderIPadToolbar();
  if(wasActive!==active)renderControls();
}
function handleRoomMicStatusEvent(data){
  if(!data||typeof data!=='object')return;
  roomMicState={
    searching:Boolean(data.searching),
    connected:Boolean(data.connected),
    connectedCount:Number(data.connectedCount)||0,
    companions:Array.isArray(data.companions)?data.companions:[]
  };
  renderIPadToolbar();
  renderRecordingBar();
  if($('roomMicDialog')?.open)renderRoomMicDialogContent();
}
function renderRoomMicDialogContent(){
  if($('roomMicModeStereo'))$('roomMicModeStereo').checked=recordingCaptureMode==='stereo';
  if($('roomMicModeMono'))$('roomMicModeMono').checked=recordingCaptureMode==='mono';
  if($('roomMicModeStereo'))$('roomMicModeStereo').disabled=recordingState.active;
  if($('roomMicModeMono'))$('roomMicModeMono').disabled=recordingState.active;
  const connected=Boolean(roomMicState.connected);
  const searching=Boolean(roomMicState.searching);
  if($('roomMicStatusBadge')){
    const key=connected?'iPhone connected':(searching?'Searching…':'Not paired');
    $('roomMicStatusBadge').textContent=L(key);
    $('roomMicStatusBadge').classList?.toggle?.('synced',connected);
  }
  if($('roomMicPeerList')){
    const peers=roomMicState.companions||[];
    if(!peers.length){
      $('roomMicPeerList').innerHTML=`<div class="subtle">${escape(L(searching?'Searching nearby local Wi-Fi for an iPhone running Two Of Coins Studio…':'Open Two Of Coins Studio on your iPhone, then tap Pair iPhone over Wi-Fi.'))}</div>`;
    }else{
      $('roomMicPeerList').innerHTML=peers.map(p=>{
        const st=p.recordingState==='transferring'&&p.transferProgress!=null
          ?`${L('Transferring')} ${Math.round(p.transferProgress*100)}%`
          :(p.recordingState==='syncing'?L('Syncing 4 tracks…'):(p.recordingState==='recording'?L('Recording'):L(p.connected?'Ready':'Connecting…')));
        const chLabel=p.stereoActive!==false?L('Stereo 2ch'):L('Mono');
        return `<div class="cloud-media-row"><div><b>📱 ${escape(p.name)}</b><small>${escape(chLabel)}${p.inputName?' · '+escape(p.inputName):''}</small></div><span class="cloud-media-pill${p.connected?' cached':''}">${escape(st)}</span></div>`;
      }).join('');
    }
  }
  if($('roomMicPairBtn')){
    ui($('roomMicPairBtn'),searching?'Searching for iPhone…':'Pair iPhone over Wi-Fi');
    $('roomMicPairBtn').disabled=searching;
  }
  if($('roomMicDisconnectBtn'))$('roomMicDisconnectBtn').hidden=!connected&&!searching;
  if($('roomMicRecordNowBtn')){
    const totalCh=(recordingCaptureMode==='stereo'?2:1)+(connected?2:0);
    ui($('roomMicRecordNowBtn'),connected?`● Record ${totalCh} synced tracks`:(recordingCaptureMode==='stereo'?'● Record stereo (2 tracks)':'● Start recording'));
    $('roomMicRecordNowBtn').disabled=busy||recordingState.active||!!project.review;
  }
}
async function openRoomMicDialog(){
  if(busy)return;
  if(isNative&&canRoomMicPair()){
    try{
      const status=await native('roomMicStatus');
      if(status)handleRoomMicStatusEvent(status);
    }catch(_){}
  }
  renderRoomMicDialogContent();
  I.apply($('roomMicDialog'));
  $('roomMicDialog')?.showModal?.();
}
function renderRecordingBar(){
  const bar=$('recordingBar');
  if(!bar)return;
  bar.hidden=!recordingState.active;
  if(!recordingState.active)return;
  if($('recordingDot'))$('recordingDot').classList?.toggle?.('paused',recordingState.paused);
  if($('recordingStateLabel'))ui($('recordingStateLabel'),recordingState.paused?'Paused':'Recording');
  if($('recordingModeBadge')){
    ui($('recordingModeBadge'),recordingState.stereoActive?'Stereo 2ch':'Mono 1ch');
  }
  if($('recordingTimer'))$('recordingTimer').textContent=fmtRecTime(recordingState.elapsed);
  if($('recordingInputName'))$('recordingInputName').textContent=recordingState.inputName||'';
  if($('recordingMeterFill'))$('recordingMeterFill').style.width=`${Math.round((recordingState.level||0)*100)}%`;
  if($('recordingStereoMeters')&&$('recordingMeterFill')){
    const stereo=Boolean(recordingState.stereoActive);
    $('recordingStereoMeters').hidden=!stereo;
    $('recordingMeterFill').hidden=stereo;
    if(stereo){
      if($('recordingMeterLeftFill'))$('recordingMeterLeftFill').style.width=`${Math.round((recordingState.levelLeft||0)*100)}%`;
      if($('recordingMeterRightFill'))$('recordingMeterRightFill').style.width=`${Math.round((recordingState.levelRight||0)*100)}%`;
    }
  }
  if($('recordingCompanionStatus')){
    const activePeer=(roomMicState.companions||[]).find(p=>p.connected);
    if(activePeer){
      $('recordingCompanionStatus').hidden=false;
      const pct=Math.round(Math.max(activePeer.levelLeft||0,activePeer.levelRight||0)*100);
      $('recordingCompanionStatus').textContent=`📱 ${activePeer.name} · ${L(activePeer.stereoActive!==false?'2ch':'1ch')} (${pct}%)`;
    }else{
      $('recordingCompanionStatus').hidden=true;
    }
  }
  if($('recordingPauseBtn')){
    ui($('recordingPauseBtn'),recordingState.paused?'Resume':'Pause');
    $('recordingPauseBtn').disabled=busy;
  }
  if($('recordingCancelBtn'))$('recordingCancelBtn').disabled=busy;
  if($('recordingStopBtn')){
    $('recordingStopBtn').disabled=busy;
    ui($('recordingStopBtn'),roomMicState.connected?'⏹ Stop & sync 4 tracks':'⏹ Stop & transcribe');
  }
}
async function addRecordedSourcesToProject(sources,{awaitingCompanion=false}={}){
  const list=(Array.isArray(sources)?sources:[sources]).filter(Boolean);
  if(!list.length)return;
  await ensureProjectDirForSources();
  checkpoint('record_audio','Recorded '+list.map(s=>s.name).join(', '),{
    sourceIds:list.map(s=>s.id),
    channels:list.length,
    duration:list[0].duration
  });
  activeSource=list[0].id;

  // Stereo 2-track default capture on an empty or single-track project: build sync-locked L/R tracks!
  if(list.length>=2&&!C.isSyncLocked(project)&&project.clips.length===0){
    const existingMusic=project.sources.filter(s=>tracksList().some(t=>t.role==='music'&&project.clips.some(c=>c.track===t.id&&c.sourceId===s.id)));
    const alignments=list.map(s=>({sourceId:s.id,name:s.name,syncOffset:0}));
    const next=C.createMultiSpeakerProject({
      name:project.name,
      sources:[...project.sources,...list],
      alignments,
      method:'aligned',
      musicSources:existingMusic,
      trimPreRoll:false
    });
    project=next;
    renderedTracksSignature='';renderedLabelsSignature='';
    activeTrack=0;
    activeLaneKey=laneKeyForTrack(0);
    setFitScale();
    changed(true);
    return;
  }

  // Already sync-locked or has existing clips: add sources & append tracks/clips cleanly
  const library=project.sources.concat(list);
  if(C.isSyncLocked(project)){
    project={...project,sources:library};
    changed(true);
    return;
  }
  const tracks=tracksList().slice();
  const clips=project.clips.slice();
  if(list.length>=2){
    const start=clips.reduce((end,c)=>Math.max(end,c.start+c.duration),0);
    let firstTrackId=null;
    for(const src of list){
      const tid=C.nextTrackId(tracks);
      if(firstTrackId==null)firstTrackId=tid;
      tracks.push({
        id:tid,
        name:src.name,
        role:'speaker',
        color:C.DEFAULT_COLORS[tracks.length%C.DEFAULT_COLORS.length],
        muted:false,solo:false,gain:1,includeInExport:true,
        sourceId:src.id,
        syncOffset:start,
        syncMethod:'aligned'
      });
      clips.push({id:C.uid(),sourceId:src.id,sourceStart:0,duration:src.duration,start,track:tid});
    }
    project={...project,mode:'multispeaker',sources:library,tracks,clips};
    renderedTracksSignature='';renderedLabelsSignature='';
    activeTrack=firstTrackId??0;
    activeLaneKey=laneKeyForTrack(activeTrack);
    setFitScale();
    changed(true);
    return;
  }

  const source=list[0];
  let voice=tracks.find(t=>t.role==='speaker');
  if(!voice){
    voice={id:C.nextTrackId(tracks),name:'Voice',role:'speaker',color:C.DEFAULT_COLORS[0],muted:false,solo:false,gain:1,includeInExport:true};
    tracks.unshift(voice);
    project={...project,tracks};
    renderedTracksSignature='';renderedLabelsSignature='';
  }
  const start=clips.reduce((end,c)=>c.track===voice.id?Math.max(end,c.start+c.duration):end,0);
  clips.push({id:C.uid(),sourceId:source.id,sourceStart:0,duration:source.duration,start,track:voice.id});
  project={...project,sources:library,clips};
  activeTrack=voice.id;
  activeLaneKey=laneKeyForTrack(voice.id);
  setFitScale();
  changed(true);
}
async function addRecordedSourceToProject(source){
  return addRecordedSourcesToProject(source?[source]:[]);
}
async function handleCompanionRecordingReady(data){
  if(!data||!Array.isArray(data.sources)||!data.sources.length)return;
  const companionSources=data.sources;
  const anchorIds=new Set(Array.isArray(data.anchorSourceIds)?data.anchorSourceIds:[]);
  const anchorSyncOffset=Math.max(0,Number(data.anchorSyncOffset)||0);
  const companionSyncOffset=Math.max(0,Number(data.companionSyncOffset)||0);
  const rawOffset=Number.isFinite(Number(data.rawOffset))?Number(data.rawOffset):0;
  const confidence=Number.isFinite(Number(data.confidence))?Number(data.confidence):undefined;
  const driftPpm=Number.isFinite(Number(data.driftPpm))?Number(data.driftPpm):undefined;
  const peerName=data.peerName||L('iPhone');

  await ensureProjectDirForSources();
  checkpoint('room_mic_sync',`Synced ${peerName} (${companionSources.length}ch)`,{
    peerName,
    channels:companionSources.length,
    rawOffset,
    ...(driftPpm!=null?{driftPpm}:{}),
    driftCorrected:Boolean(data.driftCorrected)
  });

  const existingTracks=tracksList().map(t=>({...t}));
  let existingClips=project.clips.map(c=>({...c}));
  const existingSources=project.sources.slice();

  // Compute timeline placement relative to the anchor iPad track(s)
  const anchorTracks=existingTracks.filter(t=>t.role==='speaker'&&(anchorIds.size?anchorIds.has(t.sourceId):true));
  const anchorBase=anchorTracks.length?Math.min(...anchorTracks.map(t=>Number(t.syncOffset)||0)):0;
  let shiftExisting=0;
  let compOffset=anchorBase+rawOffset;
  if(compOffset<0){
    shiftExisting=-compOffset;
    compOffset=0;
  }
  if(shiftExisting>1e-6){
    for(const t of existingTracks){
      if(t.role==='speaker'||t.role==='reference'){
        t.syncOffset=(Number(t.syncOffset)||0)+shiftExisting;
      }
    }
    existingClips=existingClips.map(c=>{
      const tr=existingTracks.find(t=>t.id===c.track);
      if(tr&&(tr.role==='speaker'||tr.role==='reference')){
        return {...c,start:(Number(c.start)||0)+shiftExisting};
      }
      return c;
    });
  }else if(!anchorTracks.length){
    compOffset=companionSyncOffset;
  }

  // Ensure existing anchor tracks carry sourceId/syncOffset for sync-locked mode
  for(const t of existingTracks){
    if(t.role==='speaker'){
      if(!t.sourceId){
        const c=existingClips.find(x=>x.track===t.id&&x.sourceId);
        if(c)t.sourceId=c.sourceId;
      }
      if(!Number.isFinite(t.syncOffset))t.syncOffset=anchorSyncOffset;
      if(!t.syncMethod)t.syncMethod='room';
    }
  }

  const nextTracks=existingTracks.slice();
  const nextClips=existingClips.slice();
  for(const src of companionSources){
    const tid=C.nextTrackId(nextTracks);
    nextTracks.push({
      id:tid,
      name:src.name,
      role:'speaker',
      color:C.DEFAULT_COLORS[nextTracks.length%C.DEFAULT_COLORS.length],
      muted:false,
      solo:false,
      gain:1,
      includeInExport:true,
      sourceId:src.id,
      syncOffset:compOffset,
      syncMethod:'room',
      ...(confidence!=null?{syncConfidence:confidence}:{}),
      ...(driftPpm!=null?{driftPpm}:{})
    });
    nextClips.push({
      id:C.uid(),
      sourceId:src.id,
      sourceStart:0,
      duration:src.duration,
      start:compOffset,
      track:tid
    });
  }

  const speakerCount=nextTracks.filter(t=>t.role==='speaker').length;
  project={
    ...project,
    mode:'multispeaker',
    sources:[...existingSources,...companionSources],
    tracks:nextTracks,
    clips:nextClips,
    sync:{
      ...(project.sync||{}),
      locked:true,
      method:'room'
    }
  };
  renderedTracksSignature='';renderedLabelsSignature='';
  setFitScale();
  changed(true);
  const driftMsg=data.driftCorrected&&driftPpm!=null
    ?` (${L('drift corrected')}: ${driftPpm>=0?'+':''}${driftPpm.toFixed(1)} ppm)`
    :'';
  toast(`Synced ${speakerCount} room tracks with ${peerName}${driftMsg}. Use Mic bleed suppression & Preprocess for clear speakers.`);
}
async function startIPadRecording(){
  if(busy||recordingState.active||!canRecord()||arrangementBlocked())return;
  stop();
  triggerHaptic('medium');
  try{
    const res=await native('startRecording',{
      projectName:project.name,
      captureMode:recordingCaptureMode,
      includeCompanion:true
    });
    handleRecordingStatusEvent(res||{state:'recording',elapsed:0,level:0,peak:0,channels:recordingCaptureMode==='stereo'?2:1,stereoActive:recordingCaptureMode==='stereo'});
  }catch(e){
    fail(e,true);
  }
}
async function togglePauseIPadRecording(){
  if(busy||!recordingState.active)return;
  triggerHaptic('light');
  try{
    const res=await native(recordingState.paused?'resumeRecording':'pauseRecording');
    handleRecordingStatusEvent(res||{state:recordingState.paused?'recording':'paused',elapsed:recordingState.elapsed,level:0,peak:0,levelLeft:0,levelRight:0,channels:recordingState.channels,stereoActive:recordingState.stereoActive,inputName:recordingState.inputName});
  }catch(e){
    fail(e,true);
  }
}
async function cancelIPadRecording(){
  if(busy||!recordingState.active)return;
  triggerHaptic('light');
  try{
    await native('cancelRecording');
  }catch(e){
    fail(e);
  }
  recordingState={active:false,paused:false,elapsed:0,level:0,peak:0,levelLeft:0,levelRight:0,channels:recordingCaptureMode==='stereo'?2:1,stereoActive:recordingCaptureMode==='stereo',inputName:''};
  renderRecordingBar();
  renderControls();
  renderIPadToolbar();
  toast('Recording discarded.');
}
async function stopIPadRecording(){
  if(busy||!recordingState.active)return;
  triggerHaptic('medium');
  recordingState={active:false,paused:false,elapsed:0,level:0,peak:0,levelLeft:0,levelRight:0,channels:recordingCaptureMode==='stereo'?2:1,stereoActive:recordingCaptureMode==='stereo',inputName:''};
  renderRecordingBar();
  work('Saving recording…');
  let recordedSources=[];
  let awaitingCompanion=false;
  try{
    const r=await native('stopRecording');
    if(r?.projectKey&&!currentProjectKey)currentProjectKey=r.projectKey;
    awaitingCompanion=Boolean(r?.awaitingCompanion);
    recordedSources=Array.isArray(r?.sources)&&r.sources.length?r.sources:(r?.source?[r.source]:[]);
    if(recordedSources.length){
      await addRecordedSourcesToProject(recordedSources,{awaitingCompanion});
    }
  }catch(e){
    fail(e,true);
  }finally{
    finished();
  }
  if(!recordedSources.length)return;
  if(awaitingCompanion){
    toast('iPad stereo tracks saved. Receiving & syncing iPhone stereo tracks…');
    return;
  }
  if(canTranscribe()){
    if(transcriptHidden)setTranscriptHidden(false);
    await transcribe(recordedSources[0].id);
  }else{
    toast(recordedSources.length>=2?'Stereo recording saved into 2 synced tracks.':'Recording saved to timeline.');
  }
}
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
      const next=ensured.project,musicTrackId=ensured.trackId;
      let firstClipId=null,cursor=null;
      for(const s of sources){
        next.sources.push(s);
        const start=cursor==null?musicStartFor(musicTrackId,s.duration,time):cursor;
        const clip={id:C.uid(),sourceId:s.id,sourceStart:0,duration:s.duration,start,track:musicTrackId};
        next.clips=C.placeOnFreeTrack(next.clips,clip,start,musicTrackId);
        if(!firstClipId)firstClipId=clip.id;
        cursor=start+s.duration;
      }
      project=next;
      activeSource=sources[0].id;
      activeTrack=musicTrackId;
      if(tracksList().length!==prevTrackCount){renderedTracksSignature='';renderedLabelsSignature='';}
      setDirty();time=Math.min(time,timelineIndex(project.clips).duration);clearSelection();setSingleSelectedClip(firstClipId);render();scheduleAutoSave(true);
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
  project={...project,clips:free?C.placeOnFreeTrack(project.clips,clip,start,targetTrack):[...project.clips,clip]};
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
function collapsedGroupOf(groupId){return C.collapsedGroupById(project,groupId);}
function laneKeyForTrack(trackId){
  const g=C.collapsedGroupOfTrack(project,trackId);
  return g?('group:'+g.id):String(trackId);
}
function activeCollapsedGroupId(){
  return typeof activeLaneKey==='string'&&activeLaneKey.startsWith('group:')?activeLaneKey.slice(6):null;
}
function monitorOf(key){
  const cur=monitorState.get(key)??monitorState.get(String(key));
  return cur?{solo:Boolean(cur.solo),muted:Boolean(cur.muted),gain:Number.isFinite(cur.gain)?cur.gain:1}:{solo:false,muted:false,gain:1};
}
function setMonitor(key,patch){
  const next={...monitorOf(key),...patch};
  if(!next.solo&&!next.muted&&Math.abs(next.gain-1)<0.0001){monitorState.delete(key);monitorState.delete(String(key));}
  else monitorState.set(key,next);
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
function isTrackCollapsed(key){
  return collapsedTracks.has(key)||collapsedTracks.has(String(key));
}
function buildCollapsedGroupLane(group,multi){
  const memberTracks=group.trackIds.map(id=>trackOf(id)).filter(Boolean);
  const speakerTracks=memberTracks.filter(t=>t.role==='speaker');
  const laneKey='group:'+group.id;
  const minimized=isTrackCollapsed(laneKey);
  const captionLines=speakerTracks.length;
  const captionRowHeight=COMBINED_CAPTION_ROW_HEIGHT;
  const gap=multi?12:14;
  const height=minimized?COLLAPSED_LANE_HEIGHT:(captionLines>0?110+captionLines*captionRowHeight:102);
  const waveHeight=minimized?18:COMBINED_WAVE_HEIGHT;
  return {
    kind:'collapsed-group',
    laneKey,
    id:laneKey,
    groupId:group.id,
    group,
    memberTracks,
    speakerTracks,
    collapsed:minimized,
    height,
    labelHeight:height+gap,
    waveHeight,
    captionLines,
    captionRowHeight
  };
}
function baseVisualLanes(){
  const tracks=tracksList();
  const multi=C.isMultiSpeaker(project);
  const emittedGroups=new Set();
  const lanes=[];
  const ordered=multi
    ?[...tracks.filter(t=>t.role==='speaker'),...tracks.filter(t=>t.role!=='speaker'&&t.role!=='reference')]
    :tracks.filter(t=>t.role!=='reference');
  for(const t of ordered){
    const group=C.collapsedGroupOfTrack(project,t.id);
    if(group){
      if(emittedGroups.has(group.id))continue;
      emittedGroups.add(group.id);
      lanes.push(buildCollapsedGroupLane(group,multi));
      continue;
    }
    const collapsed=isTrackCollapsed(t.id);
    if(!multi){
      if(collapsed){
        lanes.push({kind:'track',laneKey:String(t.id),id:t.id,track:t,collapsed:true,height:COLLAPSED_LANE_HEIGHT,labelHeight:COLLAPSED_LANE_HEIGHT+14,waveHeight:18});
      }else{
        const isMusic=t.role==='music';
        const height=isMusic?92:164;
        lanes.push({kind:'track',laneKey:String(t.id),id:t.id,track:t,collapsed:false,height,labelHeight:height+14,waveHeight:isMusic?48:80});
      }
    }else{
      const height=collapsed?COLLAPSED_LANE_HEIGHT:(t.role==='speaker'?142:92);
      const waveHeight=collapsed?18:(t.role==='speaker'?58:48);
      lanes.push({kind:'track',laneKey:String(t.id),id:t.id,track:t,collapsed,height,labelHeight:height+12,waveHeight});
    }
  }
  return lanes;
}
function renderSpaciousTopMenu(){
  const bar=$('spaciousTopMenu');
  if(!bar)return;
  const show=Boolean(spaciousLayoutState.active&&!isIPad());
  bar.hidden=!show;
  if($('topMenuOpenBtn'))$('topMenuOpenBtn').disabled=busy;
  if($('topMenuSaveBtn')){
    $('topMenuSaveBtn').disabled=busy;
    $('topMenuSaveBtn').classList?.toggle?.('has-unsaved',Boolean(dirty));
  }
  if($('topMenuSaveAsBtn'))$('topMenuSaveAsBtn').disabled=busy;
  if($('topMenuNewBtn'))$('topMenuNewBtn').disabled=busy;
  if($('topMenuUndoBtn'))$('topMenuUndoBtn').disabled=busy||!undoStack.length;
  if($('topMenuRedoBtn'))$('topMenuRedoBtn').disabled=busy||!redoStack.length;
  if($('topMenuPreprocessBtn'))$('topMenuPreprocessBtn').disabled=busy||!!project.review||!project.sources.length;
  if($('topMenuCloudBtn')){
    $('topMenuCloudBtn').disabled=busy;
    const synced=Boolean(isCloudProject);
    const hasWarn=Boolean(cloudConflicts.length||pendingCloudUpdate);
    $('topMenuCloudBtn').classList?.toggle?.('synced',synced&&!hasWarn);
    $('topMenuCloudBtn').classList?.toggle?.('warning',hasWarn);
  }
  if($('topMenuExportBtn'))$('topMenuExportBtn').disabled=busy||!project.clips.length;
  if($('topMenuCheatsheetBtn'))$('topMenuCheatsheetBtn').disabled=busy;
  if($('topMenuLangBtn')){
    $('topMenuLangBtn').disabled=busy||languageChanging;
    $('topMenuLangBtn').textContent=displayLanguage==='zh'?'EN':'中文';
  }
}
function computeSpaciousLayout(baseLanes,gap){
  const empty={active:false,bonusByKey:new Map()};
  if(!project.sources.length&&!project.clips.length)return empty;
  const editor=document.querySelector?.('.editor');
  const editorH=Number(editor?.clientHeight)||0;
  if(editorH<640)return empty;
  const transportH=Number(document.querySelector?.('.transport')?.offsetHeight)||(isIPad()?96:116);
  const topMenuH=isIPad()?0:((Number($('spaciousTopMenu')?.offsetHeight)||42)+16);
  const selBar=document.querySelector?.('.selection-bar');
  const selBarH=(Number(selBar?.offsetHeight)||48)+20;
  const cloudBanner=$('cloudSyncBanner'),ipadBanner=$('ipadLocalAudioBanner');
  const bannersH=(cloudBanner&&!cloudBanner.hidden?(Number(cloudBanner.offsetHeight)||44)+10:0)
    +(ipadBanner&&!ipadBanner.hidden?(Number(ipadBanner.offsetHeight)||44)+10:0);
  const hScrollH=(Number($('timelineHScrollWrap')?.offsetHeight)||(isIPad()?30:22))+10;
  const usableStageH=editorH-transportH-topMenuH-selBarH-bannersH-hScrollH;
  const baseTimelineH=32+baseLanes.reduce((sum,l)=>sum+l.height+gap,0);
  const rawSpare=usableStageH-baseTimelineH;
  const expandable=baseLanes.filter(l=>!l.collapsed);
  if(!expandable.length||rawSpare<130)return empty;
  const maxTotalBoost=expandable.length===1?116:(expandable.length===2?104:84);
  const totalExtra=Math.max(0,Math.min(maxTotalBoost,Math.floor((rawSpare-90)*0.45)));
  const weights=expandable.map(l=>(l.kind==='track'&&l.track?.role==='music')?0.35:1);
  const totalWeight=weights.reduce((a,b)=>a+b,0)||1;
  const bonusByKey=new Map();
  expandable.forEach((l,i)=>{
    const perLaneCap=(l.kind==='track'&&l.track?.role==='music')?40:(expandable.length===1?116:58);
    const bonus=Math.max(0,Math.min(perLaneCap,Math.round(totalExtra*(weights[i]/totalWeight))));
    if(bonus>0)bonusByKey.set(l.laneKey,bonus);
  });
  return {active:true,bonusByKey};
}
function syncSpaciousLayout(){
  const multi=C.isMultiSpeaker(project),gap=multi?12:14;
  const baseLanes=baseVisualLanes();
  const next=computeSpaciousLayout(baseLanes,gap);
  spaciousLayoutState=next;
  const editor=document.querySelector?.('.editor');
  editor?.classList?.toggle?.('spacious-layout',next.active);
  renderSpaciousTopMenu();
}
function visualLanes(){
  const lanes=baseVisualLanes();
  if(!spaciousLayoutState.active||!spaciousLayoutState.bonusByKey.size)return lanes;
  return lanes.map(l=>{
    const bonus=spaciousLayoutState.bonusByKey.get(l.laneKey)||0;
    if(!bonus)return l;
    return {...l,height:l.height+bonus,labelHeight:l.labelHeight+bonus,waveHeight:l.waveHeight+bonus};
  });
}
function syncEditOptions(){const tracks=tracksList();return {validTracks:C.validTrackIds(project),lockedTracks:new Set(tracks.filter(t=>C.isSyncedTrack(project,t.id)).map(t=>t.id)),freeTracks:new Set(tracks.filter(t=>t.role==='music').map(t=>t.id))};}
function laneMetrics(trackOrKey){
  const lanes=visualLanes();
  const multi=C.isMultiSpeaker(project);
  const gap=multi?12:14;
  const resolvedKey=typeof trackOrKey==='number'?laneKeyForTrack(trackOrKey):String(trackOrKey);
  let top=32;
  for(let i=0;i<lanes.length;i++){
    const l=lanes[i];
    if(l.laneKey===resolvedKey||l.id===trackOrKey){
      return {top,height:l.height,waveHeight:l.waveHeight,collapsed:l.collapsed,captionLines:l.captionLines||0,captionRowHeight:l.captionRowHeight||0};
    }
    top+=l.height+gap;
  }
  return {top:32,height:multi?142:164,waveHeight:multi?58:80,collapsed:false,captionLines:0,captionRowHeight:0};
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
function expandGroupButtonHtml(groupId){
  const title=L('Expand to separate tracks (reversible)');
  return `<button class="track-ms-btn expand-group" data-expand-group="${escape(String(groupId))}" title="${escape(title)}" aria-label="${escape(title)}">⤢</button>`;
}
function renderTrackLabels(tracks,multi){
  const lanes=visualLanes();
  const validLaneKeys=new Set(lanes.map(l=>l.laneKey));
  for(const k of [...selectedTracks])if(!validLaneKeys.has(k))selectedTracks.delete(k);
  const selTrackSig=[...selectedTracks].sort().join(',');
  const labelSig=JSON.stringify(lanes.map(l=>{
    if(l.kind==='collapsed-group'){
      const g=l.group;
      return {kind:'group',id:g.id,name:g.name,trackIds:g.trackIds,colors:l.memberTracks.map(t=>t.color),muted:!!g.muted,monSolo:monitorOf(l.laneKey).solo,collapsed:l.collapsed,height:l.labelHeight,locked:l.memberTracks.some(t=>C.isSyncedTrack(project,t.id)),local:localVol?.groupId===g.id,active:l.laneKey===activeLaneKey,sel:selectedTracks.has(l.laneKey)};
    }
    return {kind:'track',id:l.track.id,name:l.track.name,role:l.track.role,color:l.track.color,muted:!!l.track.muted,monSolo:monitorOf(l.track.id).solo,collapsed:l.collapsed,height:l.labelHeight,locked:C.isSyncedTrack(project,l.track.id),local:localVol?.trackId===l.track.id,active:l.laneKey===activeLaneKey,sel:selectedTracks.has(l.laneKey)};
  }))+':'+multi+':'+displayLanguage+':'+selTrackSig+':'+Boolean(project.review);
  if(labelSig===renderedLabelsSignature){
    for(const l of lanes){
      if(l.kind==='collapsed-group'){
        const g=l.group;
        const row=document.querySelector?.(`[data-group-label="${g.id}"]`);
        if(!row)continue;
        row.classList?.toggle?.('active-track',l.laneKey===activeLaneKey);
        row.classList?.toggle?.('track-selected',selectedTracks.has(l.laneKey));
        const slider=row.querySelector?.(`[data-group-gain="${g.id}"]`);
        const pctInput=row.querySelector?.(`[data-group-gain-input="${g.id}"]`);
        const pctStr=String(Math.round((g.gain??1)*100));
        if(slider)slider.value=String(Math.min(300,Math.round((g.gain??1)*100)));
        if(pctInput&&document.activeElement!==pctInput)pctInput.value=pctStr;
      }else{
        const t=l.track;
        const row=document.querySelector?.(`[data-track-label="${t.id}"]`);
        if(!row)continue;
        row.classList?.toggle?.('active-track',l.laneKey===activeLaneKey);
        row.classList?.toggle?.('track-selected',selectedTracks.has(l.laneKey));
        const slider=row.querySelector?.(`[data-track-gain="${t.id}"]`);
        const pctInput=row.querySelector?.(`[data-track-gain-input="${t.id}"]`);
        const pctStr=String(Math.round((t.gain??1)*100));
        if(slider)slider.value=pctStr;
        if(pctInput&&document.activeElement!==pctInput)pctInput.value=pctStr;
      }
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
  const collapseActionTitle=L('Combine selected tracks into one unified audio and transcript track (reversible)');
  const headerSpacer=selectedTracks.size>=2&&!project.review
    ?`<div class="track-label-row header-spacer has-action"><button type="button" class="track-collapse-selected-btn" data-collapse-selected-tracks="1" title="${escape(collapseActionTitle)}">⇶ ${escape(L(`Collapse (${selectedTracks.size})`))}</button></div>`
    :'<div class="track-label-row header-spacer"></div>';
  const renderCollapsedGroupRow=l=>{
    const g=l.group,gVal=Number.isFinite(g.gain)?g.gain:1,pct=Math.round(gVal*100);
    const lvActive=localVol?.groupId===g.id,mon=monitorOf(l.laneKey),isActive=l.laneKey===activeLaneKey,isSel=selectedTracks.has(l.laneKey);
    const locked=l.memberTracks.some(t=>C.isSyncedTrack(project,t.id));
    const dots=l.memberTracks.map(t=>`<span class="track-color-dot" style="background:${escape(t.color||'#87b9c8')}"></span>`).join('');
    const badgeTitle=L(`Collapsed track (${l.memberTracks.length} tracks) · Right-click to expand`);
    const controls=`<div class="track-ms-controls"><button class="track-ms-btn mute ${g.muted?'active':''}" data-group-mute="${escape(g.id)}" title="${escape(muteTitle)}">M</button><button class="track-ms-btn monitor-solo ${mon.solo?'active':''}" data-monitor-solo="${escape(l.laneKey)}" aria-pressed="${mon.solo}" title="${escape(monSoloTitle)}">🎧</button>${l.collapsed?'':`<button class="track-ms-btn local-vol ${lvActive?'active':''}" data-group-local-vol="${escape(g.id)}" title="${escape(localVolTitle)}">◫</button>`}${expandGroupButtonHtml(g.id)}</div>`;
    if(l.collapsed){
      return `<div class="track-label-row combined-track-row collapsed-row ${isActive?'active-track':''} ${isSel?'track-selected':''}" style="height:${l.labelHeight}px" data-group-label="${escape(g.id)}" data-collapsed-group="${escape(g.id)}" data-lane-key="${escape(l.laneKey)}"><div class="track-label-top">${collapseButtonHtml(l.laneKey,true)}<span class="track-color-dots">${dots}</span><span class="track-name" title="${escape(g.name)}">${escape(g.name)}</span>${controls}</div></div>`;
    }
    return `<div class="track-label-row combined-track-row ${isActive?'active-track':''} ${isSel?'track-selected':''}" style="height:${l.labelHeight}px" data-group-label="${escape(g.id)}" data-collapsed-group="${escape(g.id)}" data-lane-key="${escape(l.laneKey)}"><div class="track-label-top">${collapseButtonHtml(l.laneKey,false)}<span class="track-color-dots">${dots}</span><span class="track-name" title="${escape(g.name)}">${escape(g.name)}</span><span class="track-badge combined" title="${escape(badgeTitle)}">⇶ ${l.memberTracks.length}</span>${locked?'<span class="track-badge" title="'+escape(L('Sync locked'))+'">🔒</span>':''}</div>${controls}<div class="track-gain-row"><input type="range" class="track-gain-slider" min="0" max="300" step="1" value="${Math.min(300,pct)}" data-group-gain="${escape(g.id)}" aria-label="${escape(gainAria)}" title="${escape(gainTitle)}"><span class="track-gain-input-wrap"><input type="number" class="track-gain-input" min="0" max="400" step="1" value="${pct}" data-group-gain-input="${escape(g.id)}" aria-label="${escape(gainInputAria)}" title="${escape(gainInputTitle)}"><span class="track-gain-unit">%</span></span></div></div>`;
  };
  if(!multi){
    labels.innerHTML=headerSpacer+lanes.map((l,idx)=>{
      if(l.kind==='collapsed-group')return renderCollapsedGroupRow(l);
      const t=l.track,g=Number.isFinite(t.gain)?t.gain:1,pct=Math.round(g*100),lvActive=localVol?.trackId===t.id,mon=monitorOf(t.id),isActive=l.laneKey===activeLaneKey,isSel=selectedTracks.has(l.laneKey);
      const controls=`<div class="track-ms-controls"><button class="track-ms-btn mute ${t.muted?'active':''}" data-mute="${t.id}" title="${escape(muteTitle)}">M</button><button class="track-ms-btn monitor-solo ${mon.solo?'active':''}" data-monitor-solo="${t.id}" aria-pressed="${mon.solo}" title="${escape(monSoloTitle)}">🎧</button>${l.collapsed?'':`<button class="track-ms-btn local-vol ${lvActive?'active':''}" data-local-vol="${t.id}" title="${escape(localVolTitle)}">◫</button>`}${deleteTrackButtonHtml(t.id)}</div>`;
      if(l.collapsed){
        return `<div class="track-label-row single-row collapsed-row ${isActive?'active-track':''} ${isSel?'track-selected':''}" style="height:${l.labelHeight}px" data-track-label="${t.id}" data-lane-key="${escape(l.laneKey)}"><div class="track-label-top">${collapseButtonHtml(t.id,true)}<b>${escape(L(t.name))}</b>${controls}</div></div>`;
      }
      return `<div class="track-label-row single-row ${isActive?'active-track':''} ${isSel?'track-selected':''}" style="height:${l.labelHeight}px" data-track-label="${t.id}" data-lane-key="${escape(l.laneKey)}"><div class="track-label-top">${collapseButtonHtml(t.id,false)}<span>0${idx+1}</span><b>${escape(L(t.name))}</b></div>${controls}<div class="track-gain-row"><input type="range" class="track-gain-slider" min="0" max="300" step="1" value="${Math.min(300,pct)}" data-track-gain="${t.id}" aria-label="${escape(gainAria)}" title="${escape(gainTitle)}"><span class="track-gain-input-wrap"><input type="number" class="track-gain-input" min="0" max="400" step="1" value="${pct}" data-track-gain-input="${t.id}" aria-label="${escape(gainInputAria)}" title="${escape(gainInputTitle)}"><span class="track-gain-unit">%</span></span></div></div>`;
    }).join('');
    return;
  }
  labels.innerHTML=headerSpacer+lanes.map(l=>{
    if(l.kind==='collapsed-group')return renderCollapsedGroupRow(l);
    const t=l.track,locked=C.isSyncedTrack(project,t.id),g=Number.isFinite(t.gain)?t.gain:1,pct=Math.round(g*100),lvActive=localVol?.trackId===t.id,mon=monitorOf(t.id),isActive=l.laneKey===activeLaneKey,isSel=selectedTracks.has(l.laneKey);
    const controls=`<div class="track-ms-controls"><button class="track-ms-btn mute ${t.muted?'active':''}" data-mute="${t.id}" title="${escape(muteTitle)}">M</button><button class="track-ms-btn monitor-solo ${mon.solo?'active':''}" data-monitor-solo="${t.id}" aria-pressed="${mon.solo}" title="${escape(monSoloTitle)}">🎧</button>${l.collapsed?'':`<button class="track-ms-btn local-vol ${lvActive?'active':''}" data-local-vol="${t.id}" title="${escape(localVolTitle)}">◫</button>`}${deleteTrackButtonHtml(t.id)}</div>`;
    if(l.collapsed){
      return `<div class="track-label-row collapsed-row ${isActive?'active-track':''} ${isSel?'track-selected':''}" style="height:${l.labelHeight}px" data-track-label="${t.id}" data-lane-key="${escape(l.laneKey)}"><div class="track-label-top">${collapseButtonHtml(t.id,true)}<span class="track-color-dot" style="background:${escape(t.color||'#87b9c8')}"></span><span class="track-name" title="${escape(t.name)}">${escape(t.name)}</span>${controls}</div></div>`;
    }
    return `<div class="track-label-row ${isActive?'active-track':''} ${isSel?'track-selected':''}" style="height:${l.labelHeight}px" data-track-label="${t.id}" data-lane-key="${escape(l.laneKey)}"><div class="track-label-top">${collapseButtonHtml(t.id,false)}<span class="track-color-dot" style="background:${escape(t.color||'#87b9c8')}"></span><span class="track-name" title="${escape(t.name)}">${escape(t.name)}</span>${locked?'<span class="track-badge" title="'+escape(L('Sync locked'))+'">🔒</span>':''}${t.role==='music'?'<span class="track-badge music" title="'+escape(L('Unlocked music track · drag freely'))+'">♫</span>':''}</div>${controls}<div class="track-gain-row"><input type="range" class="track-gain-slider" min="0" max="300" step="1" value="${Math.min(300,pct)}" data-track-gain="${t.id}" aria-label="${escape(gainAria)}" title="${escape(gainTitle)}"><span class="track-gain-input-wrap"><input type="number" class="track-gain-input" min="0" max="400" step="1" value="${pct}" data-track-gain-input="${t.id}" aria-label="${escape(gainInputAria)}" title="${escape(gainInputTitle)}"><span class="track-gain-unit">%</span></span></div></div>`;
  }).join('');
}
function renderTracksLayout(){
  syncSpaciousLayout();
  const multi=C.isMultiSpeaker(project),tracks=tracksList(),lanes=visualLanes();
  const visibleTracks=tracks.filter(t=>t.role!=='reference');
  if(!lanes.some(l=>l.laneKey===activeLaneKey)){
    const fallback=lanes.find(l=>l.kind==='collapsed-group'&&l.group.trackIds.includes(activeTrack))||lanes.find(l=>l.kind==='track'&&l.id===activeTrack)||lanes[0];
    if(fallback){
      activeLaneKey=fallback.laneKey;
      activeTrack=fallback.kind==='collapsed-group'?fallback.group.trackIds[0]:fallback.id;
    }
  }
  const sig=(multi?'multi:':'single:')+(spaciousLayoutState.active?'spacious:':'compact:')+JSON.stringify(lanes.map(l=>{
    if(l.kind==='collapsed-group')return {kind:'group',id:l.groupId,trackIds:l.group.trackIds,name:l.group.name,muted:!!l.group.muted,collapsed:l.collapsed,height:l.height,waveHeight:l.waveHeight};
    return {kind:'track',id:l.track.id,name:l.track.name,role:l.track.role,color:l.track.color,muted:!!l.track.muted,collapsed:l.collapsed,height:l.height,waveHeight:l.waveHeight,locked:C.isSyncedTrack(project,l.track.id)};
  }));
  const tc=document.querySelector?.('.tracks-container');if(tc)tc.classList.toggle('multispeaker',multi);
  renderTrackLabels(visibleTracks,multi);
  if(sig===renderedTracksSignature){
    for(const lane of document.querySelectorAll('.lane')){
      const lk=lane.dataset.laneKey||(lane.dataset.collapsedGroup?'group:'+lane.dataset.collapsedGroup:lane.dataset.track);
      lane.classList?.toggle?.('active-track',lk===activeLaneKey);
    }
    return;
  }
  renderedTracksSignature=sig;
  captionBands.clear();captionNodes.clear();
  if(!visibleTracks.some(t=>t.id===activeTrack))activeTrack=visibleTracks[0]?.id??0;
  renderTrackLabels(visibleTracks,multi);
  const speakers=tracks.filter(t=>t.role==='speaker');
  $('speakerFilterRow').hidden=!multi||speakers.length<2;
  $('speakerFilter').innerHTML=`<option value="all">${escape(L('All speakers'))}</option>`+speakers.map(t=>`<option value="${t.id}">${escape(t.name)}</option>`).join('');
  if(speakerFilter!=='all'&&!speakers.some(t=>String(t.id)===speakerFilter))speakerFilter='all';
  $('speakerFilter').value=speakerFilter;
  const timeline=$('timeline');
  const gap=multi?12:14;
  for(const old of [...document.querySelectorAll('.lane')])old.remove?.();
  for(const l of lanes){
    const lane=document.createElement('div');
    if(l.kind==='collapsed-group'){
      lane.className='lane combined-lane'+(l.collapsed?' collapsed-lane':'')+(l.group.muted?' muted-lane':'')+(l.laneKey===activeLaneKey?' active-track':'');
      lane.dataset.collapsedGroup=l.groupId;
      lane.dataset.laneKey=l.laneKey;
      lane.style.height=l.height+'px';
    }else{
      const t=l.track;
      lane.className='lane'+(t.role==='music'?' music-lane':'')+(l.collapsed?' collapsed-lane':'')+(t.muted?' muted-lane':'')+(l.laneKey===activeLaneKey?' active-track':'');
      lane.dataset.track=String(t.id);
      lane.dataset.laneKey=l.laneKey;
      if(l.collapsed||spaciousLayoutState.active)lane.style.height=l.height+'px';
    }
    if(lane.style?.setProperty)lane.style.setProperty('--wave-h',l.waveHeight+'px');
    else if(lane.style)lane.style['--wave-h']=l.waveHeight+'px';
    timeline.insertBefore?.(lane,$('insertionMarker'));
  }
  timeline.style.height=Math.max(120,32+lanes.reduce((sum,l)=>sum+l.height+gap,0))+'px';
}
let controlInputs;
function renderControls(selectionUpdate=false){
  const reviewing=!!project.review,syncLocked=C.isSyncLocked(project),activeSynced=C.isSyncedTrack(project,activeTrack),hasSelection=selected.size||selectedClips.size||selectedClip||range;
  const selectedClipObj=clipById(selectedClip);
  const selectedClipSynced=selectedClipObj?C.isSyncedTrack(project,selectedClipObj.track):activeSynced;
  const present=timelineIndex(project.clips).tracks;
  // Clip edits and cursor changes usually leave every other control alone.
  // Full renders still initialize new library/track nodes and refresh i18n.
  const inputs=[busy,project.sources,project.tracks,project.collapsedTrackGroups,project.sync,project.review,activeTrack,activeLaneKey,
    previewPlayback,selectedReviewId,matches.length,!!audibleWordCount,displayLanguage,zoomPresetSeconds,
    ...present.keys()];
  if(selectionUpdate&&controlInputs&&inputs.length===controlInputs.length&&inputs.every((v,i)=>v===controlInputs[i])){
    $('reviewSelection').disabled=busy||!hasSelection;
    $('applyPosition').disabled=busy||reviewing||selectedClipSynced;
    if($('zoomReadout')&&!$('zoomReadout').hidden)updateZoomReadout();
    renderIPadToolbar();
    renderSpaciousTopMenu();
    return;
  }
  controlInputs=inputs;
  const singleTrack=!syncLocked&&present.size===1;
  const canInPlace=!singleTrack&&tracksList().some(t=>t.role==='speaker'&&present.has(t.id));
  $('collapseDeadAir').hidden=!syncLocked;
  $('collapseDeadAir').disabled=busy||reviewing||!syncLocked;
  if($('collapseDeadAirIncludeMuted')){
    $('collapseDeadAirIncludeMuted').hidden=!syncLocked;
    $('collapseDeadAirIncludeMuted').disabled=busy||reviewing||!syncLocked;
  }
  if($('silenceInPlacePanel'))$('silenceInPlacePanel').hidden=!(syncLocked||canInPlace);
  if($('removeSilenceInPlaceBtn'))$('removeSilenceInPlaceBtn').disabled=busy||reviewing||!canInPlace;
  const canBleed=C.canSuppressMicBleed(project);
  if($('bleedSuppressionPanel'))$('bleedSuppressionPanel').hidden=!canBleed;
  if($('suppressBleedBtn'))$('suppressBleedBtn').disabled=busy||reviewing||!canBleed;
  $('silenceRemovalPanel').hidden=!singleTrack;
  $('removeSilenceBtn').disabled=busy||reviewing||!singleTrack;
  $('reviewSelection').disabled=busy||!hasSelection;
  $('applyPosition').disabled=busy||reviewing||selectedClipSynced;
  const recActive=recordingState.active;
  const showRecord=canRecord();
  if($('recordAudioBtn')){$('recordAudioBtn').hidden=!showRecord;$('recordAudioBtn').disabled=busy||reviewing||recActive;}
  if($('emptyRecord')){$('emptyRecord').hidden=!showRecord;$('emptyRecord').disabled=busy||reviewing||recActive;}
  if($('ipadRecordBtn'))$('ipadRecordBtn').hidden=!showRecord;
  for(const id of ['applyEffects','import','importMusic','emptyImport','multiSpeakerSetup','emptyMultiSpeaker','addTrack'])$(id).disabled=busy||reviewing||recActive;
  for(const el of document.querySelectorAll('[data-delete-track]'))el.disabled=busy||reviewing||recActive;
  $('play').disabled=busy||recActive||(!project.clips.length&&!previewPlayback);
  if($('transcribeRow'))$('transcribeRow').hidden=!canTranscribe();
  $('modelManage').disabled=busy||recActive||!canTranscribe();
  if($('transcribe'))$('transcribe').disabled=busy||recActive||!project.sources.length||!canTranscribe();
  syncSilenceModeUI();
  renderRecordingBar();
  renderDraftTranscriptBanner();
  renderIPadToolbar();
  renderCloudSyncStatus();
  $('bulkDelete').disabled=busy||!matches.length;
  $('bulkRemoveNow').disabled=busy||reviewing||!matches.length;
  $('bulkRemoveNow').title=reviewing?L('Finish review to mute matches directly.') : L('Segment and mute matches with verified timing. Undo with ⌘Z.');
  $('subtitleFormat').disabled=busy||!audibleWordCount;
  $('exportSubtitles').disabled=busy||!audibleWordCount;
  if($('zoomPreset'))$('zoomPreset').disabled=busy;
  renderZoomPresetButton();
  if($('zoomReadout')&&!$('zoomReadout').hidden)updateZoomReadout();
  for(const el of document.querySelectorAll('[data-add]'))el.disabled=busy||reviewing||(el.dataset.add!=='music'&&C.isSyncedTrack(project,Number(el.dataset.add)));
  const cut=project.review?.cuts.find(c=>c.id===selectedReviewId),single=cut?.ranges.length===1;
  for(const id of ['reviewOriginal','reviewEdited','reviewRestore','reviewApprove'])$(id).disabled=busy||!cut||(id==='reviewApprove'&&cut.status==='approved');
  for(const id of ['reviewStart','reviewEnd','reviewApplyBounds'])$(id).disabled=busy||!single;
  for(const button of document.querySelectorAll('[data-boundary]'))button.disabled=busy||!single;
  $('reviewClear').disabled=$('reviewCommit').disabled=busy||!reviewing;
  const pendingCuts=project.review?.cuts.filter(c=>c.status==='pending').length||0;
  $('reviewApproveAll').disabled=busy||!pendingCuts;
  const collapsedGroups=C.projectCollapsedGroups(project);
  if(collapsedGroups.length){
    const activeLanes=visualLanes().filter(l=>l.kind==='collapsed-group'?!l.group.muted:!l.track.muted);
    const hasRef=tracksList().some(t=>t.role==='reference'&&t.includeInExport===false);
    $('exportMultiNotice').hidden=false;
    if(!activeLanes.length){
      ui($('exportMultiNotice'),'All tracks are muted.');
    }else{
      let base;
      if(activeLanes.length===1&&activeLanes[0].kind==='collapsed-group'){
        base=`Exports the collapsed track (${activeLanes[0].group.name}) as a single combined audio file.`;
      }else{
        base=`Exports ${activeLanes.length} tracks (including collapsed tracks) into one combined audio file.`;
      }
      ui($('exportMultiNotice'),hasRef?base+' Reference track is excluded.':base);
    }
  }else if(C.isMultiSpeaker(project)){
    const spCount=tracksList().filter(t=>t.role==='speaker'&&!t.muted).length;
    const hasMusic=tracksList().some(t=>t.role==='music'&&!t.muted&&present.has(t.id));
    const hasRef=tracksList().some(t=>t.role==='reference'&&t.includeInExport===false);
    $('exportMultiNotice').hidden=false;
    const base=hasMusic?`Merges ${spCount} speaker track${spCount===1?'':'s'} and Music into one combined audio file.`:`Merges ${spCount} speaker track${spCount===1?'':'s'} into one combined audio file.`;
    ui($('exportMultiNotice'),hasRef?base+' Reference track is excluded.':base);
  }else{$('exportMultiNotice').hidden=true;}
  $('exportReviewNotice').hidden=!pendingCuts;ui($('exportReviewNotice'),`Includes ${pendingCuts} pending cut${pendingCuts===1?'':'s'}. Approve or restore them in Cut review before exporting.`);
  $('exportConfirm').disabled=busy||pendingCuts>0;
  if($('relinkAudioBtn'))$('relinkAudioBtn').disabled=busy||!project.sources.length;
  updateReviewPlayback();
}
function renderMissingMediaBanner(){
  const banner=$('missingMediaBanner');
  if(!banner)return;
  const count=missingSourceIds.size;
  banner.hidden=count===0;
  if(count>0){
    const textEl=$('missingMediaText');
    if(textEl)ui(textEl,count===1?'1 missing audio file':`${count} missing audio files`);
  }
  const btn=$('relinkAudioBtn');
  if(btn)btn.disabled=busy||!project.sources.length;
}
function sourceChannelLabel(s){
  if(Number.isInteger(s?.channelIndex)){
    if(s.channelIndex===0)return L('Left ch');
    if(s.channelIndex===1)return L('Right ch');
    return `${L('Ch')} ${s.channelIndex+1}`;
  }
  return L(s?.channels===1?'Mono':'Stereo');
}
function renderSources(){
  ui($('sourceCount'),project.sources.length);
  renderMissingMediaBanner();
  renderIPadLocalAudioBanner();
  renderDraftTranscriptBanner();
  const multi=C.isMultiSpeaker(project),voiceTrack=tracksList().find(t=>t.role==='speaker'),musicTrack=tracksList().find(t=>t.role==='music');
  const transcribeBtnHtml=canTranscribe()?`<button data-transcribe title="${escape(L('Transcribe this recording'))}">文</button>`:'';
  $('sources').innerHTML=project.sources.map(s=>{
    const transcriptBadge=s.words?.length
      ?(C.isDraftTranscript(s)
        ?'<div class="source-transcribed source-draft-badge">'+L('✓ Draft transcript (iPad)')+'</div>'
        :'<div class="source-transcribed">'+L('✓ Transcript ready')+'</div>')
      :'';
    return `<div class="source ${activeSource===s.id?'selected':''}${missingSourceIds.has(s.id)?' missing':''}" data-source="${escape(s.id)}"><div class="source-top"><span class="source-symbol">≋</span><div class="source-name"><b title="${escape(s.name)}">${escape(s.name)}</b><small>${fmt(s.duration)} · ${escape(sourceChannelLabel(s))}</small></div></div><div class="source-controls">${multi?`<button data-add="${musicTrack?musicTrack.id:'music'}">${L('＋ Music')}</button>`:`<button data-add="${voiceTrack?voiceTrack.id:'voice'}">${L('＋ Voice')}</button><button data-add="${musicTrack?musicTrack.id:'music'}">${L('＋ Music')}</button>`}${transcribeBtnHtml}</div>${missingSourceIds.has(s.id)?'<div class="source-missing">'+L(isIPad()?'⚠ Needs local audio copy':'⚠ Audio file missing')+'</div>':''}${transcriptBadge}</div>`;
  }).join('');
}
function laneY(track){return laneMetrics(track).top;}
// Studio edits replace the clips array. Keep spatial data private to this UI
// (Core also accepts mutable input). Overlapping music needs prefix maxima,
// and project order still determines stacking and hit-test priority.
const clipIndexes=new WeakMap();
function timelineIndex(clips){
  let index=clipIndexes.get(clips);
  if(index)return index;
  const previous=clips===project.clips&&indexedClips&&clipIndexes.get(indexedClips);
  const delta=previous&&clipDelta(indexedClips,clips);
  const tracks=new Map(delta?previous.tracks:[]);
  // Unaffected lanes keep their sorted arrays, prefix maxima and rasters.
  const changed=delta&&new Set([...delta.old,...delta.current].map(c=>c.track));
  if(changed)for(const id of changed)tracks.delete(id);
  let duration=0;
  for(const c of clips){
    duration=Math.max(duration,c.start+c.duration);
    if(changed&&!changed.has(c.track))continue;
    let track=tracks.get(c.track);
    if(!track)tracks.set(c.track,track={list:[],ends:null});
    track.list.push(c);
  }
  index={tracks,duration};
  clipIndexes.set(clips,index);
  return index;
}
// Only the active revision needs an ID map. History keeps shared lanes
// without retaining a full hash table for each split or gain adjustment.
let lookupClips;
const activeClipsById=new Map();
function clipById(id){
  if(!id)return null;
  if(project.clips!==lookupClips){
    const delta=clipDelta(lookupClips,project.clips);
    if(delta)for(const c of delta.old)activeClipsById.delete(c.id);
    else activeClipsById.clear();
    for(const c of delta?delta.current:project.clips)activeClipsById.set(c.id,c);
    lookupClips=project.clips;
  }
  return activeClipsById.get(id);
}
let groupLookupClips;
const activeGroupsById=new Map();
function clipGroupsMap(){
  if(project.clips!==groupLookupClips){
    activeGroupsById.clear();
    const raw=new Map();
    for(const c of project.clips){
      if(typeof c.groupId==='string'&&c.groupId){
        let list=raw.get(c.groupId);
        if(!list)raw.set(c.groupId,list=[]);
        list.push(c);
      }
    }
    for(const [gid,list] of raw)if(list.length>=2)activeGroupsById.set(gid,list);
    groupLookupClips=project.clips;
  }
  return activeGroupsById;
}
function groupIdOf(clip){
  if(!clip||typeof clip.groupId!=='string'||!clip.groupId)return null;
  return clipGroupsMap().has(clip.groupId)?clip.groupId:null;
}
function groupMemberIds(groupId){
  const list=clipGroupsMap().get(groupId);
  return list?list.map(c=>c.id):[];
}
function expandIdsWithGroups(ids){
  const groups=clipGroupsMap();
  const out=[],seen=new Set(),seenGroups=new Set();
  for(const id of ids||[]){
    if(isCollapsedSegId(id)){
      if(collapsedSegmentById(id)&&!seen.has(id)){seen.add(id);out.push(id);}
      continue;
    }
    const c=clipById(id);
    if(!c)continue;
    const gid=groupIdOf(c);
    if(gid&&!seenGroups.has(gid)){
      seenGroups.add(gid);
      for(const m of groups.get(gid)){
        if(!seen.has(m.id)){seen.add(m.id);out.push(m.id);}
      }
    }else if(!seen.has(c.id)){
      seen.add(c.id);out.push(c.id);
    }
  }
  return out;
}
function inWindow(index,track,start,end,changes){
  const lane=index.tracks.get(track);
  if(!lane)return [];
  const {list}=lane;
  if(!lane.ends){
    let max=0;
    if(list.some((c,i)=>i&&c.start<list[i-1].start)){
      lane.order=new Map(list.map((c,i)=>[c.id,i]));
      list.sort((a,b)=>a.start-b.start);
    }
    lane.ends=list.map(c=>max=Math.max(max,c.start+c.duration));
  }
  let lo=0,hi=list.length;
  while(lo<hi){
    const mid=(lo+hi)>>1;
    if(lane.ends[mid]<start)lo=mid+1;else hi=mid;
  }
  const result=[];
  for(let i=lo;i<list.length&&list[i].start<=end;i++){
    const c=list[i];
    if(c.start+c.duration>=start&&!changes?.has(c.id))result.push(c);
  }
  if(changes)for(const c of changes.values()){
    if(c.track===track&&c.start<=end&&c.start+c.duration>=start)result.push(c);
  }
  return result;
}
function projectOrder(index){
  return (a,b)=>{
    const lane=index.tracks.get(a.track);
    if(lane?.order)return lane.order.get(a.id)-lane.order.get(b.id);
    return a.start-b.start;
  };
}
function previewDuration(){
  const saved=timelineIndex(drag?.preview||project.clips).duration;
  if(!drag?.changes?.size)return saved;
  let max=0;
  for(const c of drag.changes.values()){
    max=Math.max(max,c.start+c.duration);
    const original=clipById(c.id);
    if(original.start+original.duration===saved&&c.start+c.duration<saved){
      return project.clips.reduce((end,clip)=>{
        const current=drag.changes.get(clip.id)||clip;
        return Math.max(end,current.start+current.duration);
      },0);
    }
  }
  return Math.max(max,saved);
}
function timelineWidth(viewport=$('timelineScroll').clientWidth){return Math.max(viewport,Math.ceil((previewDuration()+Math.max(2,30/scale))*scale));}
const wordByKey=new Map(),fillerKeys=new Set(),fillerCounts=new Map();
let wordsByClip=new Map(),allWords,displayMatchKeys=new Set(),wordMenuKeys=[];
let bulkCandidateKeys=new Set(),keptMatchKeys=new Set(),keptMatchReasons=new Map(),bulkCandidateCount=0,keptMatchCount=0;
let cutActivityCache=new Map(),pendingActivityJobs=[],candidateCheckScheduled=false,candidateCheckEpoch=0;
const transcriptNodes=new Map(),captionNodes=new Map(),captionBands=new Map();
let highlightedKeys=new Set(),playingKeys=new Set();
function activityCacheKey(sr){const ch=Number.isInteger(sr?.source?.channelIndex)?sr.source.channelIndex:'';return `${sr.source.path}\0${ch}\0${sr.start.toFixed(6)}\0${sr.end.toFixed(6)}`;}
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
  if(w.mutedClip)return 'muted';
  if(w.locked)return 'locked';
  if(bulkCandidateKeys.has(w.key))return 'candidate';
  if(keptMatchKeys.has(w.key))return 'kept';
  if((showFillers||filterLabels.size)&&fillerKeys.has(w.key))return 'filler';
  return 'normal';
}
function wordTitle(w,withText=false){
  const timeSpan=fmt(w.start,true)+' – '+fmt(w.end,true),state=wordBulkState(w);
  let note='';
  if(state==='muted')note=L('Muted segment · press R to unmute');
  else if(state==='locked')note=L('Locked · protected from bulk removal');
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
// A clip projection owns its occurrences, sentences and searchable text.
// Edit boundaries can split a token or a phrase, so only reuse whole,
// unchanged projections (including their source word-array identity).
function projectClip(clip,sourceWords){
  const rawList=C.projectTranscriptClip(clip,sourceWords);
  const mutedClip=Boolean(clip.muted);
  const list=mutedClip?rawList.map(w=>({...w,mutedClip:true})):rawList;
  const search=mutedClip?[]:C.searchIndex(list),fillers=new Map();
  if(!mutedClip){
    for(const label of C.labels){
      const found=C.findIndexedMatches(search,label);
      if(found.length)fillers.set(label,found);
    }
  }
  return {...C.wordIndex(list),clip,sourceWords,origin:clip.start,search,fillers,sentences:C.sentences(list)};
}
function sameSourceInterval(index,c,sourceWords){
  const prev=index?.clip;
  return prev&&index.sourceWords===sourceWords&&prev.sourceId===c.sourceId&&prev.track===c.track&&
    prev.sourceStart===c.sourceStart&&prev.duration===c.duration&&Boolean(prev.muted)===Boolean(c.muted);
}
// These are private UI projections, never the source words in history.
// Recompute from source timestamps so repeated ripple edits cannot drift.
function repositionProjection(index,clip){
  const {list,maxEnds}=index;
  let max=-Infinity;
  for(let i=0;i<list.length;i++){
    const w=list[i];
    w.start=clip.start+w.sourceWordStart-clip.sourceStart;
    w.end=clip.start+w.sourceWordEnd-clip.sourceStart;
    maxEnds[i]=max=Math.max(max,w.end);
  }
  for(const s of index.sentences){
    s.start=s.words[0].start;s.end=s.words.at(-1).end;
  }
  for(const found of index.fillers.values())for(const m of found){
    m.start=m.words[0].start;
    m.end=m.words.reduce((end,w)=>Math.max(end,w.end),-Infinity);
  }
  index.origin=clip.start;
  index.clip=clip;
}
// A small contiguous replacement is the common case for cuts, flags,
// locked deletions and history. Fall back to reconciliation for bulk edits.
let indexedClips,indexedSources,sentenceRows;
function clipDelta(before,after){
  if(!before||Math.abs(before.length-after.length)>16)return null;
  if(before===after)return {start:0,old:[],current:[]};
  let i=0,a=before.length,b=after.length;
  while(i<a&&i<b&&before[i]===after[i])i++;
  while(a>i&&b>i&&before[a-1]===after[b-1]){a--;b--;}
  return a+b-2*i<=16?{start:i,old:before.slice(i,a),current:after.slice(i,b)}:null;
}
function compareRows(a,b){
  if(a.start!==b.start)return a.start-b.start;
  const x=wordsByClip.get(a.clipId),y=wordsByClip.get(b.clipId);
  if(x===y)return x.sentences.indexOf(a)-y.sentences.indexOf(b);
  return x.list[0].start-y.list[0].start||x.clip.track-y.clip.track||project.clips.indexOf(x.clip)-project.clips.indexOf(y.clip);
}
function spliceSentences(rows,indices,adding){
  for(const index of indices)for(const row of index.sentences){
    let lo=0,hi=rows.length;
    while(lo<hi){
      const mid=(lo+hi)>>1;
      if(rows[mid].start<row.start)lo=mid+1;else hi=mid;
    }
    if(adding){
      while(lo<rows.length&&compareRows(rows[lo],row)<0)lo++;
      rows.splice(lo,0,row);
    }else{
      while(rows[lo]!==row&&lo<rows.length)lo++;
      if(lo<rows.length)rows.splice(lo,1);
    }
  }
}
function indexTimeline(){
  const delta=project.sources===indexedSources&&clipDelta(indexedClips,project.clips);
  timelineIndex(project.clips);
  const sources=new Map(project.sources.map(s=>[s.id,s.words]));
  const next=delta?wordsByClip:new Map(),added=[],removed=[];
  let wordOffset=0;
  if(delta&&!delta.old.length&&!delta.current.length){indexedClips=project.clips;return;}
  if(delta){
    // Locate the next occurrence by identity. Empty clips own no slots.
    wordOffset=words.length;
    for(let i=delta.start;i<indexedClips.length;i++){
      const first=wordsByClip.get(indexedClips[i].id)?.list[0];
      if(first){wordOffset=words.indexOf(first);break;}
    }
    for(const c of delta.old){
      const prev=next.get(c.id);
      if(prev)removed.push(prev);
      next.delete(c.id);
    }
  }
  const reordered=!delta&&indexedClips!==project.clips;
  indexedClips=project.clips;indexedSources=project.sources;
  let moved=false;
  for(const clip of delta?delta.current:project.clips){
    const sourceWords=sources.get(clip.sourceId);
    if(!sourceWords?.length)continue;
    let index=wordsByClip.get(clip.id);
    if(!sameSourceInterval(index,clip,sourceWords)){
      index=projectClip(clip,sourceWords);
      added.push(index);
    }else if(index.origin!==clip.start){
      repositionProjection(index,clip);
      moved=true;
    }
    index.clip=clip;
    next.set(clip.id,index);
  }
  if(!delta)for(const [id,index] of wordsByClip)if(index!==next.get(id))removed.push(index);
  wordsByClip=next;
  if(!added.length&&!removed.length&&!moved&&!reordered)return;
  // Update key lookup and label counts in proportion to the edited clips.
  for(const index of removed.concat(added)){
    if(!index.list.length)continue;
    const adding=next.get(index.clip.id)===index;
    const count=adding?index.list.length:-index.list.length;
    if(!index.clip.muted)audibleWordCount+=count;
    for(const w of index.list){
      if(adding)wordByKey.set(w.key,w);
      else {wordByKey.delete(w.key);fillerKeys.delete(w.key);}
    }
    for(const [label,found] of index.fillers){
      let count=fillerCounts.get(label)||0;
      for(const match of found)if(!C.isMatchLocked(match)){
        count+=adding?1:-1;
        if(adding)for(const w of match.words)fillerKeys.add(w.key);
      }
      fillerCounts.set(label,count);
    }
  }
  const removedCount=removed.reduce((n,idx)=>n+idx.list.length,0);
  if(delta&&added.every(idx=>idx.list.length<1000)){
    words.splice(wordOffset,removedCount,...added.flatMap(idx=>idx.list));
  }else{
    words=[];
    for(const idx of next.values())for(const w of idx.list)words.push(w);
  }
  if(delta&&sentenceRows&&removed.concat(added).every(idx=>idx.sentences.length<64)){
    spliceSentences(sentenceRows,removed,false);
    spliceSentences(sentenceRows,added,true);
  }else sentenceRows=null;
  allWords=null;
  transcriptRevision++;
}
function chronologicalIndex(){
  return allWords??=C.wordIndex(words.slice().sort((a,b)=>a.start-b.start||a.track-b.track));
}
function* playingWords(){
  const index=timelineIndex(project.clips);
  for(const track of index.tracks.keys()){
    for(const c of inWindow(index,track,time,time))yield* C.wordsIn(wordsByClip.get(c.id),time,time);
  }
}
function orderedClipsWithWords(){
  return project.clips.map(c=>wordsByClip.get(c.id)).filter(idx=>idx?.list.length)
    .sort((a,b)=>a.list[0].start-b.list[0].start||a.clip.track-b.clip.track);
}
function wordClasses(w){
  const active=playing&&!previewPlayback&&time>=w.start&&time<w.end;
  return ['word',w.mutedClip&&'muted-clip',w.locked&&'locked',selected.has(w.key)&&'selected',bulkCandidateKeys.has(w.key)&&'match',
    (showFillers||filterLabels.size)&&fillerKeys.has(w.key)&&'filler',keptMatchKeys.has(w.key)&&'match-kept',active&&'playing'].filter(Boolean).join(' ');
}
function captionButton(w,left,width,displayText){
  const text=typeof displayText==='string'?displayText:(displayText?w.text.trim():'');
  const state=wordBulkState(w);
  const key=escape(w.key),title=escape(wordTitle(w,true));
  return `<button class="${wordClasses(w)}${text?'':' compact'}" data-key="${key}" data-word-key="${key}"${w.locked?' data-locked="true"':''} data-bulk-state="${state}" data-word-time="${w.start}" data-word-end="${w.end}" style="left:${left.toFixed(2)}px;width:${width.toFixed(2)}px" title="${title}" aria-label="${title}">${text?escape(text):''}</button>`;
}
const CAPTION_CJK_RE=/[\u3000-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;
const CAPTION_CJK_LETTER_RE=/[\u3400-\u9FFF\uF900-\uFAFF]/;
const CAPTION_PUNCT_RE=/^[\p{P}\p{S}\s]+$/u;
const CAPTION_ELLIPSIS='...';
const CAPTION_ELLIPSIS_W=20;
const CAPTION_CHUNK_MAX_PX=128;
const CAPTION_CHUNK_GAP_PX=8;
const CAPTION_PAUSE_SEC=0.45;
const CAPTION_MIN_CHARS=2;
function captionCharWidth(ch){
  return CAPTION_CJK_RE.test(ch)?19:10.5;
}
function measureCaptionText(str){
  let sum=0;
  for(const ch of Array.from(str))sum+=captionCharWidth(ch);
  return sum;
}
function captionContentCharCount(str){
  let count=0;
  for(const ch of Array.from(str))if(!CAPTION_PUNCT_RE.test(ch))count++;
  return count;
}
function sliceCaptionPrefix(str,maxPx,minContentChars=1){
  const chars=Array.from(str);
  if(!chars.length)return null;
  const fullW=Math.ceil(measureCaptionText(str))+4;
  const totalContent=captionContentCharCount(str);
  if(fullW<=maxPx)return {text:str,width:fullW,contentChars:totalContent||chars.length,truncated:false};
  const floor=Math.max(1,minContentChars);
  const useRaw=totalContent===0;
  let acc=0,out='',content=0,count=0;
  for(const ch of chars){
    const cw=captionCharWidth(ch);
    const metFloor=useRaw?count>=floor:content>=floor;
    if(metFloor&&Math.ceil(acc+cw)+4>maxPx)break;
    acc+=cw;out+=ch;count++;
    if(!CAPTION_PUNCT_RE.test(ch))content++;
  }
  return {text:out,width:Math.ceil(acc)+4,contentChars:useRaw?count:content,truncated:count<chars.length};
}
function nextNonEmptyWordIndex(list,from){
  for(let k=from;k<list.length;k++)if(list[k].text.trim())return k;
  return -1;
}
function layoutCaptionButtons(visWords,originTime,clipEndPx){
  const buttons=[];
  let cursorRight=-Infinity,hasCaptionText=false,prevNonEmpty=null;
  const isPriority=w=>Boolean(w.locked)||selected.has(w.key)||bulkCandidateKeys.has(w.key)||keptMatchKeys.has(w.key)||(playing&&!previewPlayback&&time>=w.start&&time<w.end);
  for(let i=0;i<visWords.length;i++){
    const w=visWords[i];
    const left=(w.start-originTime)*scale,rawWidth=Math.max(1,(w.end-w.start)*scale);
    const text=w.text.trim();
    if(!text)continue;
    const prevWord=prevNonEmpty;
    prevNonEmpty=w;
    if(left<cursorRight){
      if(isPriority(w))buttons.push(captionButton(w,left,rawWidth,''));
      continue;
    }
    const wordW=Math.ceil(measureCaptionText(text))+4;
    const nextIdx=nextNonEmptyWordIndex(visWords,i+1);
    const nextW=nextIdx>=0?visWords[nextIdx]:null;
    const nextLeft=nextW?(nextW.start-originTime)*scale:Infinity;
    const collidesNext=nextLeft<left+wordW;
    const overflowsClip=left+wordW>clipEndPx;
    if(!collidesNext&&!overflowsClip){
      buttons.push(captionButton(w,left,Math.max(rawWidth,wordW),text));
      cursorRight=left+wordW;
      hasCaptionText=true;
      continue;
    }
    if(hasCaptionText&&clipEndPx-left<19){
      if(isPriority(w))buttons.push(captionButton(w,left,rawWidth,''));
      continue;
    }
    if(prevWord&&w.start-prevWord.end<=CAPTION_PAUSE_SEC){
      if(nextW&&nextW.start-w.end>CAPTION_PAUSE_SEC&&captionContentCharCount(text)<CAPTION_MIN_CHARS&&nextLeft<left+wordW+CAPTION_ELLIPSIS_W){
        if(isPriority(w))buttons.push(captionButton(w,left,rawWidth,''));
        continue;
      }
      let snapToNextChunk=false,scanPrev=w;
      for(let k=i+1;k<visWords.length;k++){
        const kw=visWords[k];
        if(!kw.text.trim())continue;
        const kwLeft=(kw.start-originTime)*scale;
        if(kwLeft>left+12||kwLeft>clipEndPx-19)break;
        if(kw.start-scanPrev.end>CAPTION_PAUSE_SEC){snapToNextChunk=true;break;}
        scanPrev=kw;
      }
      if(snapToNextChunk){
        if(isPriority(w))buttons.push(captionButton(w,left,rawWidth,''));
        continue;
      }
    }
    let nextPauseLeft=clipEndPx;
    let prevScan=w;
    for(let k=i+1;k<visWords.length&&(visWords[k].start-w.start)*scale<=CAPTION_CHUNK_MAX_PX+4;k++){
      const kw=visWords[k];
      if(!kw.text.trim())continue;
      if(kw.start-prevScan.end>CAPTION_PAUSE_SEC){
        nextPauseLeft=(kw.start-originTime)*scale-4;
        break;
      }
      prevScan=kw;
    }
    const chunkRight=Math.min(clipEndPx,nextPauseLeft,left+CAPTION_CHUNK_MAX_PX);
    const textLimit=chunkRight-CAPTION_ELLIPSIS_W;
    const maxPackRight=left+CAPTION_CHUNK_MAX_PX-CAPTION_ELLIPSIS_W;
    let xPos=left,packed=0,packedContent=0,truncated=false,lastPackedIdx=i,prevPacked=null;
    for(let j=i;j<visWords.length;j++){
      const cw=visWords[j];
      const ct=cw.text.trim();
      if(!ct)continue;
      if(prevPacked&&cw.start-prevPacked.end>CAPTION_PAUSE_SEC)break;
      const cwPx=Math.ceil(measureCaptionText(ct))+4;
      const cwContent=captionContentCharCount(ct)||Array.from(ct).length;
      const needFloor=packed===0||packedContent<CAPTION_MIN_CHARS;
      const afterCurIdx=nextNonEmptyWordIndex(visWords,j+1);
      const afterCurW=afterCurIdx>=0?visWords[afterCurIdx]:null;
      const afterCurLeft=afterCurW?(afterCurW.start-originTime)*scale:Infinity;
      const fitsCleanChunkEnd=!afterCurW||(afterCurW.start-cw.end>CAPTION_PAUSE_SEC&&afterCurLeft>=xPos+cwPx+CAPTION_CHUNK_GAP_PX);
      const wordLimit=fitsCleanChunkEnd?chunkRight:textLimit;
      if(!needFloor&&xPos+cwPx>wordLimit)break;
      let displayText=ct,displayW=cwPx,displayContent=cwContent;
      if(xPos+cwPx>wordLimit){
        const isCjkWord=CAPTION_CJK_LETTER_RE.test(ct);
        if(isCjkWord){
          const need=Math.max(1,CAPTION_MIN_CHARS-packedContent);
          const avail=Math.max(0,textLimit-xPos);
          const sliced=sliceCaptionPrefix(ct,avail,need);
          if(!sliced)break;
          displayText=sliced.text;displayW=sliced.width;displayContent=sliced.contentChars;
          truncated=sliced.truncated;
        }else{
          const hardAvail=Math.max(0,maxPackRight-xPos);
          if(cwPx>hardAvail){
            const need=packed===0?CAPTION_MIN_CHARS:Math.max(1,CAPTION_MIN_CHARS-packedContent);
            const sliced=sliceCaptionPrefix(ct,hardAvail,need);
            if(!sliced)break;
            displayText=sliced.text;displayW=sliced.width;displayContent=sliced.contentChars;
            truncated=sliced.truncated;
          }
        }
      }
      buttons.push(captionButton(cw,xPos,Math.max(1,displayW),displayText));
      xPos+=displayW;
      packed++;
      packedContent+=displayContent;
      lastPackedIdx=j;
      prevPacked=cw;
      if(truncated)break;
    }
    if(packed>0){
      const afterIdx=nextNonEmptyWordIndex(visWords,lastPackedIdx+1);
      const afterW=afterIdx>=0?visWords[afterIdx]:null;
      const afterLeft=afterW?(afterW.start-originTime)*scale:Infinity;
      const omitted=truncated||(afterW&&(afterW.start-prevPacked.end<=CAPTION_PAUSE_SEC||afterLeft<xPos+CAPTION_CHUNK_GAP_PX));
      if(omitted&&xPos+CAPTION_ELLIPSIS_W<=clipEndPx){
        buttons.push(`<span class="caption-ellipsis" style="left:${xPos.toFixed(2)}px" aria-hidden="true">${CAPTION_ELLIPSIS}</span>`);
        xPos+=CAPTION_ELLIPSIS_W;
      }
      cursorRight=xPos+CAPTION_CHUNK_GAP_PX;
      hasCaptionText=true;
      prevNonEmpty=prevPacked;
      i=lastPackedIdx;
    }
  }
  return buttons.join('');
}
function captionLane(clip,scroll,viewport){
  if(trackOf(clip.track)?.role!=='speaker')return '';
  const index=wordsByClip.get(clip.id);
  if(!index?.list.length)return '<div class="clip-caption">'+L(clip.kind==='silence'?'Pause':'Transcribe to see words here')+'</div>';
  // Move previews share the index with the saved occurrence.
  const shift=clip.start-index.origin;
  const visStart=Math.max(clip.start,scroll/scale-.5),visEnd=Math.min(clip.start+clip.duration,(scroll+viewport)/scale+.5);
  const visWords=[...C.wordsIn(index,visStart-shift,visEnd-shift)];
  return '<div class="clip-caption">'+layoutCaptionButtons(visWords,index.origin,clip.duration*scale)+'</div>';
}
let transcribedTracksRev=-1,transcribedTracksSet=new Set();
function trackHasTranscriptWords(trackId){
  if(transcribedTracksRev!==transcriptRevision){
    transcribedTracksSet=new Set();
    for(const idx of wordsByClip.values()){
      if(idx?.list?.length&&idx.clip)transcribedTracksSet.add(idx.clip.track);
    }
    transcribedTracksRev=transcriptRevision;
  }
  return transcribedTracksSet.has(trackId);
}
function desaturateHexColor(value){
  if(!/^#[0-9a-f]{6}$/i.test(value))return value;
  const rgb=[1,3,5].map(i=>parseInt(value.slice(i,i+2),16));
  const y=rgb[0]*.213+rgb[1]*.715+rgb[2]*.072;
  return 'rgb('+rgb.map(n=>Math.round(n*.45+y*.55)).join(',')+')';
}
function buildSourcePeakMap(sourcesById,useProcessed){
  const map=new Map();
  for(const [id,src] of sourcesById){
    if(!src||!src.duration)continue;
    const peaks=useProcessed&&src.processedPeaks?.length?src.processedPeaks:src.peaks;
    if(!peaks?.length)continue;
    map.set(id,{peaks,len:peaks.length,pps:peaks.length/src.duration});
  }
  return map;
}
function combinedCaptionLinesHtml(seg,speakerTracks,spatial,scroll,viewport){
  if(!speakerTracks.length)return '';
  const visStart=Math.max(seg.start,scroll/scale-.5),visEnd=Math.min(seg.end,(scroll+viewport)/scale+.5);
  const segEndPx=seg.duration*scale;
  let anyTranscribed=false;
  const rowsData=speakerTracks.map(tMeta=>{
    const hasWords=trackHasTranscriptWords(tMeta.id);
    if(hasWords)anyTranscribed=true;
    const visWords=[];
    if(hasWords){
      const trackClips=inWindow(spatial,tMeta.id,visStart,visEnd);
      let prevWs=-Infinity,needsSort=false;
      for(const c of trackClips){
        if(c.start+c.duration<=seg.start+0.000001||c.start>=seg.end-0.000001)continue;
        const index=wordsByClip.get(c.id);
        if(!index?.list.length)continue;
        const shift=c.start-index.origin;
        const qStart=Math.max(seg.start,visStart,c.start)-shift;
        const qEnd=Math.min(seg.end,visEnd,c.start+c.duration)-shift;
        if(qEnd<=qStart)continue;
        for(const w of C.wordsIn(index,qStart,qEnd)){
          const ws=w.start+shift,we=w.end+shift;
          if(we<=seg.start+0.000001||ws>=seg.end-0.000001)continue;
          if(ws<prevWs)needsSort=true;
          prevWs=ws;
          visWords.push(shift?{...w,start:ws,end:we}:w);
        }
      }
      if(needsSort)visWords.sort((a,b)=>a.start-b.start);
    }
    return {tMeta,visWords};
  });
  const rowsHtml=rowsData.map(({tMeta,visWords},idx)=>{
    const inner=visWords.length
      ?layoutCaptionButtons(visWords,seg.start,segEndPx)
      :(!anyTranscribed&&idx===0?`<span class="clip-caption-row-placeholder">${escape(L(seg.allSilence?'Pause':'Transcribe to see words here'))}</span>`:'');
    return `<div class="clip-caption-row" data-member-track="${tMeta.id}" style="border-left:3px solid ${escape(tMeta.color||'#87b9c8')}" title="${escape(tMeta.name)}">${inner}</div>`;
  }).join('');
  return `<div class="clip-caption-multi" style="height:${speakerTracks.length*COMBINED_CAPTION_ROW_HEIGHT}px">${rowsHtml}</div>`;
}
function drawCombinedWave(canvas,group,memberTracks,seg,spatial,sourcesById,scroll,viewport,lm=laneMetrics('group:'+group.id)){
  const height=lm.collapsed?16:lm.waveHeight,dpr=window.devicePixelRatio||1;
  const color=seg.starred?'#f07575':(group.color||'#7bb6c7');
  const cached=waveCache.get(canvas);
  const segPx=seg.duration*scale;
  const stride=cached?.scale===scale&&segPx>viewport+192?Math.min(576,Math.max(96,Math.ceil(viewport/96)*96)):96;
  const relScroll=Math.min(segPx,Math.max(0,scroll-seg.start*scale));
  const relVisEnd=Math.min(segPx,Math.max(0,scroll+viewport-seg.start*scale));
  const offset=Math.max(0,Math.floor((relScroll-48)/stride)*stride);
  const width=Math.max(1,Math.min(segPx-offset,viewport+stride+96));
  const useProcessed=Boolean(project.audioProcessing?.enabled);
  const previewGroup=(localVol&&localVol.groupId===group.id)
    ?{...group,volumeRegions:[...(group.volumeRegions||[]).filter(r=>r.id!==localVol.regionId),{id:localVol.regionId||'__preview__',start:localVol.start,end:localVol.end,gain:localVol.gain,ramp:localVol.ramp}]}
    :group;
  const activeMembers=memberTracks.filter(t=>!t.muted);
  const key=[group.id,seg.start,seg.end,seg.muted,seg.starred,scale,height,dpr,color,useProcessed,
    group.gain,group.volumeRegions,project.sources,drag?.preview||project.clips,
    localVol?.groupId===group.id?localVol.regionId:null,localVol?.groupId===group.id?localVol.start:null,
    localVol?.groupId===group.id?localVol.end:null,localVol?.groupId===group.id?localVol.gain:null,
    localVol?.groupId===group.id?localVol.ramp:null,
    ...activeMembers.map(t=>t.id+':'+(t.gain??1)+':'+(t.volumeRegions?.length||0))];
  if(cached&&cached.scale===scale&&relScroll>=cached.left&&relVisEnd<=cached.right&&
      cached.key.length===key.length&&key.every((v,i)=>v===cached.key[i]))return;
  waveCache.set(canvas,{scale,left:offset,right:offset+width,key});
  const bufferWidth=Math.max(24,width);
  canvas.style.left=offset+'px';canvas.style.width=bufferWidth+'px';canvas.style.height=height+'px';
  const w=Math.ceil(bufferWidth*dpr),h=Math.ceil(height*dpr);
  const ctx=canvas.getContext('2d');
  if(!ctx)return;
  if(canvas.width!==w||canvas.height!==h||!ctx.setTransform){
    if(canvas.width!==w)canvas.width=w;
    if(canvas.height!==h)canvas.height=h;
    ctx.scale(dpr,dpr);
  }else{
    ctx.setTransform(dpr,0,0,dpr,0,0);
    ctx.clearRect(0,0,w/dpr,h/dpr);
  }
  ctx.strokeStyle=color;ctx.lineWidth=1;
  const peakMap=buildSourcePeakMap(sourcesById,useProcessed);
  const winStart=seg.start+offset/scale,winEnd=seg.start+(offset+width)/scale;
  const gBaseGain=Number.isFinite(previewGroup.gain)?previewGroup.gain:1;
  const gHasRegions=Boolean(previewGroup.volumeRegions?.length);
  const memberSlices=activeMembers.map(tMeta=>{
    const clips=inWindow(spatial,tMeta.id,winStart,winEnd).filter(c=>{
      if(c.kind==='silence')return false;
      if(!seg.muted&&c.muted)return false;
      return true;
    });
    return {tMeta,clips,cursor:0,baseGain:Number.isFinite(tMeta.gain)?tMeta.gain:1,hasRegions:Boolean(tMeta.volumeRegions?.length)};
  });
  ctx.beginPath();
  for(let x=0;x<width;x+=3){
    const colStart=seg.start+(offset+x)/scale;
    const colEnd=colStart+3/scale;
    const midTl=(colStart+colEnd)/2;
    let sumSq=0,anySample=false;
    for(let m=0;m<memberSlices.length;m++){
      const ms=memberSlices[m],clips=ms.clips;
      while(ms.cursor<clips.length&&clips[ms.cursor].start+clips[ms.cursor].duration<=colStart)ms.cursor++;
      let trackPeak=0;
      const tGain=ms.hasRegions?C.trackGainAt(ms.tMeta,midTl):ms.baseGain;
      for(let j=ms.cursor;j<clips.length&&clips[j].start<colEnd;j++){
        const c=clips[j];
        const info=peakMap.get(c.sourceId);
        if(!info)continue;
        const a=Math.max(c.start,colStart),b=Math.min(c.start+c.duration,colEnd);
        if(b<=a)continue;
        const rel=a-c.start;
        const srcA=c.sourceStart+rel,srcB=c.sourceStart+(b-c.start);
        const from=Math.max(0,Math.floor(srcA*info.pps));
        const endLim=Math.min(info.len,Math.ceil((c.sourceStart+c.duration)*info.pps));
        const to=Math.min(endLim,Math.max(from+1,Math.ceil(srcB*info.pps)));
        const eff=clipEffect(c);
        const cGain=(!eff.fadeIn&&!eff.fadeOut)?eff.gain:C.normalizedClipGain(eff,rel);
        const v=peakMax(info.peaks,from,to)*cGain*tGain;
        if(v>trackPeak)trackPeak=v;
        anySample=true;
      }
      if(trackPeak>0)sumSq+=trackPeak*trackPeak;
    }
    const gGain=gHasRegions?C.collapsedGroupGainAt(previewGroup,midTl):gBaseGain;
    const combined=Math.sqrt(sumSq)*gGain;
    const amp=anySample?Math.max(1,Math.min(height*.47,combined*height*.48)):1;
    ctx.moveTo(x+.5,height/2-amp);ctx.lineTo(x+.5,height/2+amp);
  }
  ctx.stroke();
}
function drawCollapsedWaveStrip(canvas,group,memberTracks,allSegs,spatial,sourcesById,scroll,viewport,totalWidth,lm,laneSelSig){
  const prevCache=waveCache.get(canvas);
  const stride=prevCache?.scale===scale?Math.min(576,Math.max(96,Math.ceil(viewport/96)*96)):96;
  const offset=Math.max(0,Math.floor((scroll-48)/stride)*stride);
  const width=Math.max(1,Math.min(totalWidth-offset,viewport+stride+96));
  const height=lm.collapsed?16:lm.waveHeight,dpr=window.devicePixelRatio||1;
  const baseColor=group.color||'#7bb6c7';
  const useProcessed=Boolean(project.audioProcessing?.enabled);
  const previewGroup=(localVol&&localVol.groupId===group.id)
    ?{...group,volumeRegions:[...(group.volumeRegions||[]).filter(r=>r.id!==localVol.regionId),{id:localVol.regionId||'__preview__',start:localVol.start,end:localVol.end,gain:localVol.gain,ramp:localVol.ramp}]}
    :group;
  const activeMembers=memberTracks.filter(t=>!t.muted);
  const key=[group.id,scale,height,dpr,baseColor,useProcessed,group.gain,group.volumeRegions,
    project.sources,allSegs,laneSelSig,
    localVol?.groupId===group.id?localVol.regionId:null,localVol?.groupId===group.id?localVol.start:null,
    localVol?.groupId===group.id?localVol.end:null,localVol?.groupId===group.id?localVol.gain:null,
    localVol?.groupId===group.id?localVol.ramp:null,
    ...activeMembers.flatMap(t=>[t.id,t.gain??1,t.volumeRegions,spatial.tracks.get(t.id)])];
  if(prevCache&&prevCache.scale===scale&&scroll>=prevCache.left&&Math.min(totalWidth,scroll+viewport)<=prevCache.right&&
      prevCache.key.length===key.length&&key.every((v,i)=>v===prevCache.key[i]))return;
  waveCache.set(canvas,{scale,left:offset,right:offset+width,key});
  const ctx=canvas.getContext('2d');
  if(!ctx)return;
  canvas.style.left=offset+'px';
  canvas.style.width=width+'px';
  canvas.style.height=height+'px';
  const w=Math.ceil(width*dpr),h=Math.ceil(height*dpr);
  if(canvas.width!==w||canvas.height!==h||!ctx.setTransform){
    if(canvas.width!==w)canvas.width=w;
    if(canvas.height!==h)canvas.height=h;
    ctx.scale(dpr,dpr);
  }else{
    ctx.setTransform(dpr,0,0,dpr,0,0);
    ctx.clearRect(0,0,width,height);
  }
  const winStart=offset/scale,winEnd=(offset+width)/scale;
  const winSegs=collapsedSegmentsInWindow(allSegs,winStart,winEnd);
  if(!winSegs.length)return;
  const peakMap=buildSourcePeakMap(sourcesById,useProcessed);
  const gBaseGain=Number.isFinite(previewGroup.gain)?previewGroup.gain:1;
  const gHasRegions=Boolean(previewGroup.volumeRegions?.length);
  const memberSlices=activeMembers.map(tMeta=>{
    const clips=inWindow(spatial,tMeta.id,winStart,winEnd).filter(c=>c.kind!=='silence');
    return {tMeta,clips,cursor:0,baseGain:Number.isFinite(tMeta.gain)?tMeta.gain:1,hasRegions:Boolean(tMeta.volumeRegions?.length)};
  });
  const bars=[[],[],[],[]];
  const colors=[baseColor,desaturateHexColor(baseColor),'#f07575',desaturateHexColor('#f07575')];
  let segCursor=0;
  for(let x=0;x<width;x+=3){
    const colStart=(offset+x)/scale;
    const colEnd=(offset+x+3)/scale;
    while(segCursor<winSegs.length&&winSegs[segCursor].end<=colStart)segCursor++;
    if(segCursor>=winSegs.length||winSegs[segCursor].start>=colEnd)continue;
    let seg=winSegs[segCursor];
    // If multiple tiny segments share this 3px column, prefer an unmuted/starred non-skipped one.
    if(segCursor+1<winSegs.length&&winSegs[segCursor+1].start<colEnd){
      for(let s=segCursor+1;s<winSegs.length&&winSegs[s].start<colEnd;s++){
        const cand=winSegs[s];
        if(cand.starred||(!cand.muted&&seg.muted))seg=cand;
      }
    }
    if(seg.muted&&isClipSelected(seg.id))continue;
    const midTl=(colStart+colEnd)/2;
    let sumSq=0,anySample=false;
    for(let m=0;m<memberSlices.length;m++){
      const ms=memberSlices[m],clips=ms.clips;
      while(ms.cursor<clips.length&&clips[ms.cursor].start+clips[ms.cursor].duration<=colStart)ms.cursor++;
      let trackPeak=0;
      const tGain=ms.hasRegions?C.trackGainAt(ms.tMeta,midTl):ms.baseGain;
      for(let j=ms.cursor;j<clips.length&&clips[j].start<colEnd;j++){
        const c=clips[j];
        if(!seg.muted&&c.muted)continue;
        const info=peakMap.get(c.sourceId);
        if(!info)continue;
        const a=Math.max(c.start,colStart),b=Math.min(c.start+c.duration,colEnd);
        if(b<=a)continue;
        const rel=a-c.start;
        const srcA=c.sourceStart+rel,srcB=c.sourceStart+(b-c.start);
        const from=Math.max(0,Math.floor(srcA*info.pps));
        const endLim=Math.min(info.len,Math.ceil((c.sourceStart+c.duration)*info.pps));
        const to=Math.min(endLim,Math.max(from+1,Math.ceil(srcB*info.pps)));
        const eff=clipEffect(c);
        const cGain=(!eff.fadeIn&&!eff.fadeOut)?eff.gain:C.normalizedClipGain(eff,rel);
        const v=peakMax(info.peaks,from,to)*cGain*tGain;
        if(v>trackPeak)trackPeak=v;
        anySample=true;
      }
      if(trackPeak>0)sumSq+=trackPeak*trackPeak;
    }
    const gGain=gHasRegions?C.collapsedGroupGainAt(previewGroup,midTl):gBaseGain;
    const combined=Math.sqrt(sumSq)*gGain;
    const amp=anySample?Math.max(1,Math.min(height*.47,combined*height*.48)):1;
    const style=(seg.muted?1:0)+(seg.starred?2:0);
    bars[style].push(x+.5,amp);
  }
  for(let i=0;i<bars.length;i++){
    const path=bars[i];
    if(!path.length)continue;
    ctx.strokeStyle=colors[i];
    ctx.globalAlpha=i%2?.42:1;
    ctx.lineWidth=1;
    ctx.beginPath();
    for(let j=0;j<path.length;j+=2){
      ctx.moveTo(path[j],height/2-path[j+1]);ctx.lineTo(path[j],height/2+path[j+1]);
    }
    ctx.stroke();
  }
  ctx.globalAlpha=1;
}
function drawCollapsedLaneOverview(canvas,group,memberTracks,allSegs,spatial,sourcesById,scroll,viewport,totalWidth,lm,laneSelSig){
  const prevCache=laneOverviewCache.get(canvas);
  const stride=prevCache?.scale===scale?Math.min(768,Math.max(96,Math.ceil(viewport/96)*96)):96;
  const offset=Math.max(0,Math.floor((scroll-48)/stride)*stride);
  const width=Math.max(1,Math.min(totalWidth-offset,viewport+stride+96));
  const laneH=Math.max(24,lm.height);
  const waveTop=lm.collapsed?19:33;
  const waveH=Math.max(10,lm.collapsed?16:lm.waveHeight);
  const dpr=window.devicePixelRatio||1;
  const baseColor=group.color||'#7bb6c7';
  const useProcessed=Boolean(project.audioProcessing?.enabled);
  const previewGroup=(localVol&&localVol.groupId===group.id)
    ?{...group,volumeRegions:[...(group.volumeRegions||[]).filter(r=>r.id!==localVol.regionId),{id:localVol.regionId||'__preview__',start:localVol.start,end:localVol.end,gain:localVol.gain,ramp:localVol.ramp}]}
    :group;
  const activeMembers=memberTracks.filter(t=>!t.muted);
  const cacheSig=[group.id,scale,laneH,waveH,dpr,baseColor,useProcessed,
    group.gain,group.volumeRegions,
    localVol?.groupId===group.id?localVol.regionId:null,localVol?.groupId===group.id?localVol.gain:null,
    localVol?.groupId===group.id?localVol.start:null,localVol?.groupId===group.id?localVol.end:null,
    localVol?.groupId===group.id?localVol.ramp:null,
    project.sources,allSegs,laneSelSig,
    ...activeMembers.flatMap(t=>[t.id,t.gain??1,t.volumeRegions,spatial.tracks.get(t.id)])];
  if(prevCache&&prevCache.scale===scale&&scroll>=prevCache.left&&Math.min(totalWidth,scroll+viewport)<=prevCache.right&&
      prevCache.key.length===cacheSig.length&&cacheSig.every((v,i)=>v===prevCache.key[i]))return;
  laneOverviewCache.set(canvas,{scale,left:offset,right:offset+width,key:cacheSig});

  canvas.style.left=offset+'px';
  canvas.style.width=width+'px';
  canvas.style.height=laneH+'px';
  const cw=Math.ceil(width*dpr),ch=Math.ceil(laneH*dpr);
  const ctx=canvas.getContext('2d');
  if(!ctx)return;
  if(canvas.width!==cw||canvas.height!==ch||!ctx.setTransform){
    if(canvas.width!==cw)canvas.width=cw;
    if(canvas.height!==ch)canvas.height=ch;
    ctx.scale(dpr,dpr);
  }else{
    ctx.setTransform(dpr,0,0,dpr,0,0);
    ctx.clearRect(0,0,width,laneH);
  }

  const winStart=offset/scale,winEnd=(offset+width)/scale;
  const winSegs=collapsedSegmentsInWindow(allSegs,winStart,winEnd);
  if(!winSegs.length)return;
  const boxTop=lm.collapsed?3:6;
  const boxH=Math.max(8,laneH-boxTop*2);
  const normalFill='#283f47';
  const mutedFill='rgba(40,63,71,0.42)';
  const starredFill='#5a2024';
  const silenceFill='#252c2f';

  // Pass 1: Coalesced segment backgrounds + top accent line
  let runStart=-1,runEnd=-1,runKind='';
  const flushRun=()=>{
    if(runStart<0)return;
    const rx=Math.max(0,runStart),rw=Math.max(1,Math.min(width,runEnd)-rx);
    if(rw<=0){runStart=-1;return;}
    ctx.fillStyle=runKind==='starred'?starredFill:runKind==='muted'?mutedFill:runKind==='silence'?silenceFill:normalFill;
    ctx.fillRect(rx,boxTop,rw,boxH);
    ctx.fillStyle=runKind==='starred'?'#eb5e5e':runKind==='muted'?'rgba(123,182,199,0.32)':baseColor;
    ctx.fillRect(rx,boxTop,rw,2);
    runStart=-1;
  };
  for(const seg of winSegs){
    const x0=Math.floor(seg.start*scale-offset);
    const x1=Math.ceil(seg.end*scale-offset);
    if(x1<=0||x0>=width)continue;
    const kind=seg.starred?'starred':seg.muted?'muted':seg.allSilence?'silence':'normal';
    if(runStart>=0&&kind===runKind&&x0<=runEnd+1){
      if(x1>runEnd)runEnd=x1;
    }else{
      flushRun();
      runStart=x0;runEnd=Math.max(x0+1,x1);runKind=kind;
    }
  }
  flushRun();

  // Pass 2: Single-sweep combined RMS waveform bars (O(N + width/3))
  const waveMid=waveTop+waveH/2;
  const peakMap=buildSourcePeakMap(sourcesById,useProcessed);
  const gBaseGain=Number.isFinite(previewGroup.gain)?previewGroup.gain:1;
  const gHasRegions=Boolean(previewGroup.volumeRegions?.length);
  const memberSlices=activeMembers.map(tMeta=>{
    const clips=inWindow(spatial,tMeta.id,winStart,winEnd).filter(c=>c.kind!=='silence');
    return {tMeta,clips,cursor:0,baseGain:Number.isFinite(tMeta.gain)?tMeta.gain:1,hasRegions:Boolean(tMeta.volumeRegions?.length)};
  });
  const normalBars=[],mutedBars=[],starredBars=[];
  let segCursor=0;
  for(let x=0;x<width;x+=3){
    const colStart=(offset+x)/scale;
    const colEnd=(offset+x+3)/scale;
    while(segCursor<winSegs.length&&winSegs[segCursor].end<=colStart)segCursor++;
    if(segCursor>=winSegs.length||winSegs[segCursor].start>=colEnd)continue;
    let hasNormalSeg=false,hasMutedSeg=false,hasStarredSeg=false;
    for(let s=segCursor;s<winSegs.length&&winSegs[s].start<colEnd;s++){
      const sg=winSegs[s];
      if(sg.starred)hasStarredSeg=true;
      if(sg.muted)hasMutedSeg=true;
      else hasNormalSeg=true;
    }
    const midTl=(colStart+colEnd)/2;
    let sumSqUnmuted=0,sumSqMuted=0,sumSqStarred=0,anyUnmuted=false,anyMuted=false,anyStarred=false;
    for(let m=0;m<memberSlices.length;m++){
      const ms=memberSlices[m],clips=ms.clips;
      while(ms.cursor<clips.length&&clips[ms.cursor].start+clips[ms.cursor].duration<=colStart)ms.cursor++;
      let pkUnmuted=0,pkMuted=0,pkStarred=0;
      const tGain=ms.hasRegions?C.trackGainAt(ms.tMeta,midTl):ms.baseGain;
      for(let j=ms.cursor;j<clips.length&&clips[j].start<colEnd;j++){
        const c=clips[j];
        const info=peakMap.get(c.sourceId);
        if(!info)continue;
        const a=Math.max(c.start,colStart),b=Math.min(c.start+c.duration,colEnd);
        if(b<=a)continue;
        const rel=a-c.start;
        const srcA=c.sourceStart+rel,srcB=c.sourceStart+(b-c.start);
        const from=Math.max(0,Math.floor(srcA*info.pps));
        const endLim=Math.min(info.len,Math.ceil((c.sourceStart+c.duration)*info.pps));
        const to=Math.min(endLim,Math.max(from+1,Math.ceil(srcB*info.pps)));
        const eff=clipEffect(c);
        const cGain=(!eff.fadeIn&&!eff.fadeOut)?eff.gain:C.normalizedClipGain(eff,rel);
        const v=peakMax(info.peaks,from,to)*cGain*tGain;
        if(c.starred){if(v>pkStarred)pkStarred=v;anyStarred=true;}
        if(c.muted){if(v>pkMuted)pkMuted=v;anyMuted=true;}
        else{if(v>pkUnmuted)pkUnmuted=v;anyUnmuted=true;}
      }
      if(pkUnmuted>0)sumSqUnmuted+=pkUnmuted*pkUnmuted;
      if(pkMuted>0)sumSqMuted+=pkMuted*pkMuted;
      if(pkStarred>0)sumSqStarred+=pkStarred*pkStarred;
    }
    const gGain=gHasRegions?C.collapsedGroupGainAt(previewGroup,midTl):gBaseGain;
    if(hasNormalSeg&&(anyUnmuted||!hasMutedSeg)){
      const amp=anyUnmuted?Math.max(1,Math.min(waveH*.47,Math.sqrt(sumSqUnmuted)*gGain*waveH*.48)):1;
      normalBars.push(x+.5,amp);
    }else if(hasMutedSeg){
      const amp=anyMuted?Math.max(1,Math.min(waveH*.47,Math.sqrt(sumSqMuted)*gGain*waveH*.48)):1;
      mutedBars.push(x+.5,amp);
    }
    if(hasStarredSeg){
      const sq=anyStarred?sumSqStarred:(anyUnmuted?sumSqUnmuted:sumSqMuted);
      const amp=sq>0?Math.max(1,Math.min(waveH*.47,Math.sqrt(sq)*gGain*waveH*.48)):1;
      starredBars.push(x+.5,amp);
    }
  }
  const strokeBars=(bars,strokeStyle,alpha)=>{
    if(!bars.length)return;
    ctx.save();
    ctx.globalAlpha=alpha;
    ctx.strokeStyle=strokeStyle;
    ctx.lineWidth=1;
    ctx.beginPath();
    for(let i=0;i<bars.length;i+=2){
      const x=bars[i],amp=bars[i+1];
      ctx.moveTo(x,waveMid-amp);
      ctx.lineTo(x,waveMid+amp);
    }
    ctx.stroke();
    ctx.restore();
  };
  strokeBars(normalBars,baseColor,1);
  strokeBars(mutedBars,baseColor,0.38);
  strokeBars(starredBars,'#f07575',1);

  // Pass 3: Warm amber highlight for selected segments
  if(selectedClips.size||selectedClip){
    let selStart=-1,selEnd=-1;
    const flushSel=()=>{
      if(selStart<0)return;
      const rx=Math.max(0,selStart),rw=Math.max(2,Math.min(width,selEnd)-rx);
      if(rw>0){
        ctx.fillStyle='rgba(237,193,110,0.16)';
        ctx.fillRect(rx,boxTop,rw,boxH);
        ctx.fillStyle='#edc16e';
        ctx.fillRect(rx,boxTop,rw,2);
        ctx.fillRect(rx,boxTop+boxH-2,rw,2);
      }
      selStart=-1;
    };
    for(const seg of winSegs){
      if(!isClipSelected(seg.id))continue;
      const x0=Math.floor(seg.start*scale-offset);
      const x1=Math.ceil(seg.end*scale-offset);
      if(x1<=0||x0>=width)continue;
      if(selStart>=0&&x0<=selEnd+1){
        if(x1>selEnd)selEnd=x1;
      }else{
        flushSel();
        selStart=x0;selEnd=Math.max(x0+2,x1);
      }
    }
    flushSel();
  }
}
function registerCombinedCaption(view){
  if(!view?.wordButtons?.length)return;
  for(let i=0;i<view.wordButtons.length;i++){
    const btn=view.wordButtons[i];
    captionNodes.set(btn.dataset.wordKey,btn);
  }
}
function renderCombinedSegmentContent(el,group,memberTracks,speakerTracks,seg,spatial,sourcesById,header,controls,scroll,viewport,lm,ownWave=true,headerTitle='',headerLabel=''){
  if(!el.insertAdjacentHTML){
    const captionsHtml=lm.collapsed?'':combinedCaptionLinesHtml(seg,speakerTracks,spatial,scroll,viewport);
    el.innerHTML=header+controls+(ownWave?'<canvas></canvas>':'')+captionsHtml;
    if(ownWave){
      const canvas=el.querySelector('canvas');
      if(canvas)drawCombinedWave(canvas,group,memberTracks,seg,spatial,sourcesById,scroll,viewport,lm);
    }
    return;
  }
  let view=el.combinedView;
  if(!view||!!ownWave!==!!view.canvas){
    el.innerHTML='<div class="clip-header"></div>'+(ownWave?'<canvas></canvas>':'')+'<div class="clip-tools"></div>';
    view=el.combinedView={canvas:ownWave?el.querySelector('canvas'):null,tools:el.querySelector('.clip-tools'),wordButtons:[]};
  }
  if(view.header!==header){
    if(!seg.muted&&!seg.starred&&headerLabel&&el.firstElementChild?.style?.setProperty){
      el.firstElementChild.title=headerTitle;
      el.firstElementChild.textContent=headerLabel;
    }else el.firstElementChild.outerHTML=header;
    view.header=header;
  }
  if(view.controls!==controls){view.tools.innerHTML=controls;view.controls=controls;}
  if(lm.collapsed||!speakerTracks.length){
    if(view.band){view.band.remove();view.band=null;}
    view.wordButtons=[];view.caption='';view.captionKey=null;
  }else{
    const left=seg.start*scale,right=seg.end*scale;
    const capStart=Math.max(left,Math.floor((scroll-48)/96)*96);
    const capEnd=Math.min(right,Math.ceil((scroll+viewport+48)/96)*96);
    const capKey=[seg.id,seg.start,seg.end,seg.allSilence,left,right,capStart,capEnd,scale,captionRevision,transcriptRevision,displayLanguage,drag?.preview||project.clips];
    if(!view.captionKey||view.captionKey.length!==capKey.length||capKey.some((v,i)=>v!==view.captionKey[i])){
      const captionsHtml=combinedCaptionLinesHtml(seg,speakerTracks,spatial,capStart,Math.max(0,capEnd-capStart));
      if(captionsHtml!==view.caption||view.revision!==captionRevision){
        view.band?.remove();
        if(captionsHtml)el.insertAdjacentHTML('beforeend',captionsHtml);
        view.band=captionsHtml?el.lastElementChild:null;
        view.wordButtons=view.band?[...view.band.querySelectorAll('[data-word-key]')]:[];
        view.caption=captionsHtml;view.revision=captionRevision;
      }
      view.captionKey=capKey;
    }
    registerCombinedCaption(view);
  }
  if(ownWave&&view.canvas)drawCombinedWave(view.canvas,group,memberTracks,seg,spatial,sourcesById,scroll,viewport,lm);
}
function horizontalScrollMetrics(width){
  const sc=$('timelineScroll'),hScroll=$('timelineHScroll');
  const viewport=Math.max(1,sc?.clientWidth||hScroll?.clientWidth||1000);
  const desiredWidth=Number.isFinite(width)?width:timelineWidth(viewport);
  const scrollW=Number.isFinite(sc?.scrollWidth)&&sc.scrollWidth>0?sc.scrollWidth:0;
  const contentWidth=Math.max(viewport,desiredWidth,scrollW);
  const maxScroll=Math.max(0,contentWidth-viewport);
  const barW=hScroll?.clientWidth||viewport;
  const pad=2;
  const trackW=Math.max(48,barW-pad*2);
  const scrollable=maxScroll>0.5;
  const thumbW=scrollable?Math.max(48,Math.min(Math.max(48,trackW-12),Math.round(trackW*(viewport/contentWidth)))):trackW;
  const maxThumbX=Math.max(0,trackW-thumbW);
  return {sc,hScroll,viewport,contentWidth,maxScroll,pad,trackW,scrollable,thumbW,maxThumbX};
}
function syncHorizontalScrollbar(width=timelineWidth(),left=$('timelineScroll').scrollLeft){
  const wrap=$('timelineHScrollWrap'),hScroll=$('timelineHScroll'),inner=$('timelineHScrollInner'),thumb=$('timelineHScrollThumb');
  if(wrap)wrap.hidden=!$('empty').hidden;
  const m=horizontalScrollMetrics(width);
  if(inner)inner.style.width=m.contentWidth+'px';
  const clamped=Math.max(0,Math.min(m.maxScroll,Number.isFinite(left)?left:0));
  syncedLeft=clamped;
  const thumbX=m.scrollable&&m.maxThumbX>0?(clamped/m.maxScroll)*m.maxThumbX:0;
  const offsetPx=m.pad+thumbX;
  if(thumb){
    thumb.style.width=m.thumbW+'px';
    if(thumb.style.setProperty){
      thumb.style.left='0px';
      thumb.style.transform=`translate3d(${offsetPx.toFixed(1)}px,0,0)`;
    }else{
      thumb.style.left=offsetPx.toFixed(1)+'px';
    }
    thumb.classList?.toggle?.('full',!m.scrollable);
    thumb.dataset.thumbLeft=offsetPx.toFixed(1);
    thumb.dataset.thumbWidth=String(m.thumbW);
  }
  if(hScroll){
    hScroll.setAttribute?.('aria-valuenow',String(m.maxScroll>0?Math.round((clamped/m.maxScroll)*100):0));
  }
}
// Keep live clip elements keyed by occurrence, including their canvas and
// caption band. Detached canvases are recycled only within the current lane.
const laneViews=new WeakMap();
let hasNarrowWords=false,captionRevision=0,captionSelection=new Set(),lastScroll=0,syncedLeft=null,lastTicks='';
function beginLane(lane,visible){
  if(!lane.insertAdjacentHTML){
    lane.innerHTML='';
    return ()=>{const el=document.createElement('div');lane.appendChild(el);return el;};
  }
  let view=laneViews.get(lane);
  if(!view){
    view={nodes:new Map(),pool:[]};
    laneViews.set(lane,view);
  }
  for(const [key,el] of view.nodes)if(!visible.has(key)){
    el.remove();view.nodes.delete(key);
    if(el.dataset.clip&&view.pool.length<((el.clipView?.canvas||el.combinedView?.canvas)?4:96))view.pool.push(el);
  }
  let cursor=lane.firstElementChild;
  return (key,recycle=false)=>{
    let el=view.nodes.get(key);
    if(!el){
      el=(recycle&&view.pool.pop())||document.createElement('div');
      view.nodes.set(key,el);
    }
    if(el!==cursor)lane.insertBefore(el,cursor);
    cursor=el.nextElementSibling;
    return el;
  };
}
function renderClipContent(el,clip,source,header,controls,scroll,viewport,headerTitle,label){
  if(!el.insertAdjacentHTML){
    el.innerHTML=header+controls+(source?'<canvas></canvas>':'')+captionLane(clip,scroll,viewport);
    if(source)drawWave(el.querySelector('canvas'),source,clip,scroll,viewport);
    return;
  }
  let view=el.clipView;
  if(!view||!!source!==!!view.canvas){
    el.innerHTML='<div class="clip-header"></div>'+(source?'<canvas></canvas>':'')+'<div class="clip-tools"></div>';
    view=el.clipView={canvas:el.querySelector('canvas'),tools:el.querySelector('.clip-tools')};
  }
  if(view.header!==header){
    if(!clip.muted&&!clip.starred&&el.firstElementChild?.style?.setProperty){
      el.firstElementChild.title=headerTitle;
      el.firstElementChild.textContent=label;
    }else el.firstElementChild.outerHTML=header;
    view.header=header;
  }
  if(view.controls!==controls){view.tools.innerHTML=controls;view.controls=controls;}
  const index=wordsByClip.get(clip.id);
  const left=clip.start*scale,right=left+clip.duration*scale;
  const start=Math.max(left,Math.floor((scroll-48)/96)*96);
  const end=Math.min(right,Math.ceil((scroll+viewport+48)/96)*96);
  const key=[clip.id,clip.track,clip.kind,left,right,start,end,scale,captionRevision,displayLanguage];
  if(view.index!==index||!view.key||key.some((v,i)=>v!==view.key[i])){
    const html=captionLane(clip,start,Math.max(0,end-start));
    if(html!==view.caption||view.revision!==captionRevision){
      view.band?.remove();
      if(html)el.insertAdjacentHTML('beforeend',html);
      view.band=html?el.lastElementChild:null;
      view.caption=html;view.revision=captionRevision;
    }
    view.index=index;view.key=key;
  }
  registerCaption(el,clip);
  if(source)drawWave(view.canvas,source,clip,scroll,viewport);
}
// A narrow occurrence has no room for a complete CJK character. Keep the
// clipped word as a native button for focus, keyboard and context menus.
// Use the full caption layout as soon as there can be a second visible word,
// an ellipsis, a priority marker, a badge, or a selection.
function canBatchNarrow(clip){
  if(clip.duration*scale>=20||clip.starred||isClipSelected(clip.id)||groupIdOf(clip))return false;
  const index=wordsByClip.get(clip.id);
  return index?.list.length&&CAPTION_CJK_LETTER_RE.test(index.list[0].text.trim()[0])&&
    !index.list.some(w=>w.locked);
}
function renderNarrowWords(layer,clips,scroll,viewport){
  let band=layer.wordBand;
  if(!band){
    band=layer.wordBand=document.createElement('div');
    band.className='clip-caption narrow-words';
    layer.appendChild(band);
    band.buttons=new Map();
    band.pool=[];
  }
  if(!layer.parentElement.onpointermove){
    // Keep the source tooltip without placing a hit target over the tools.
    const lane=layer.parentElement;
    lane.onpointermove=e=>{
      if(drag||e.target!==lane||e.offsetY<7||e.offsetY>=31){
        lane.removeAttribute('title');lane.style.cursor='';return;
      }
      const c=clipAtTimelinePoint(Number(lane.dataset.track),timelineTime(e.clientX));
      lane.title=project.sources.find(s=>s.id===c?.sourceId)?.name||'';
      lane.style.cursor=c?'grab':'';
    };
  }
  const visible=new Set(clips.filter(c=>c.start*scale<=scroll+viewport+12&&(c.start+c.duration)*scale>=scroll-12));
  for(const [c,b] of band.buttons)if(!visible.has(c)){
    b.remove();band.buttons.delete(c);band.pool.push(b);
  }
  let cursor=band.firstElementChild;
  for(const c of visible){
    const index=wordsByClip.get(c.id),w=index.list[0];
    let b=band.buttons.get(c);
    if(!b){
      b=band.pool.pop()||document.createElement('button');
      band.buttons.set(c,b);
    }
    if(b.word!==w||b.scale!==scale||b.language!==displayLanguage||b.revision!==captionRevision){
      b.revision=captionRevision;
      const title=wordTitle(w,true);
      b.word=w;b.scale=scale;b.language=displayLanguage;
      b.dataset.key=b.dataset.wordKey=w.key;
      b.dataset.wordTime=w.start;
      b.dataset.wordEnd=w.end;
      b.dataset.bulkState=wordBulkState(w);
      b.title=title;
      b.setAttribute('aria-label',title);
      b.className=wordClasses(w);
      const inset=(w.start-index.origin)*scale;
      b.style.left=(c.start*scale+inset)+'px';
      b.style.width=Math.max(0,Math.max(2,c.duration*scale)-inset)+'px';
      b.textContent=w.text.trim();
    }
    if(cursor!==b)band.insertBefore(b,cursor);
    cursor=b.nextElementSibling;
    captionNodes.set(w.key,b);
  }
}
function registerCaption(el,clip){
  const band=el.clipView?.band;
  if(band){
    captionBands.set(clip.id,band);
    for(const button of band.querySelectorAll('[data-word-key]'))captionNodes.set(button.dataset.wordKey,button);
  }
}
const DENSE_LANE_THRESHOLD=150;
// On synced lanes bars never have to be composited through overlapping
// clips. Batch all paths into one strip, retaining each occurrence's own
// 3px sample grid, gain envelope and source cutoff.
function drawWaveStrip(canvas,clips,meta,sources,scroll,viewport,narrow){
  const lm=laneMetrics(meta.id),height=lm.waveHeight,dpr=window.devicePixelRatio||1;
  const offset=Math.max(0,Math.floor((scroll-48)/96)*96);
  const width=viewport+192,processed=!!project.audioProcessing?.enabled;
  const region=localVol?.trackId===meta.id?localVol:null;
  const key=[offset,width,height,dpr,scale,processed,narrow,narrow?(selectedClips.size>1?selectedClipsRevision:selectedClip):null,project.sources,meta.color,meta.gain,meta.volumeRegions,
    region?.regionId,region?.start,region?.end,region?.gain,region?.ramp];
  const cache=waveCache.get(canvas);
  if(cache&&cache.clips.length===clips.length&&key.every((v,i)=>v===cache.key[i])&&
      clips.every((c,i)=>c===cache.clips[i]))return;
  waveCache.set(canvas,{key,clips});
  const track=region?{...meta,volumeRegions:[...(meta.volumeRegions||[]).filter(r=>r.id!==region.regionId),region]}:meta;
  const ctx=canvas.getContext('2d');
  canvas.style.left=offset+'px';
  canvas.style.width=width+'px';
  const stripHeight=narrow?lm.height-2:height;
  canvas.style.height=(lm.collapsed?16:stripHeight)+'px';
  const w=Math.ceil(width*dpr),h=Math.ceil(stripHeight*dpr);
  if(canvas.width!==w)canvas.width=w;
  if(canvas.height!==h)canvas.height=h;
  ctx.setTransform(dpr,0,0,dpr,0,0);
  ctx.clearRect(0,0,width,stripHeight);
  if(narrow){
    const gradient=ctx.createLinearGradient(0,7,0,stripHeight-7);
    gradient.addColorStop(0,'#33494f');
    gradient.addColorStop(1,'#293b41');
    const mutedGradient=ctx.createLinearGradient(0,7,0,stripHeight-7);
    mutedGradient.addColorStop(0,'#3d4749');
    mutedGradient.addColorStop(1,'#31393c');
    for(const c of clips){
      if(!canBatchNarrow(c))continue;
      const x=c.start*scale-offset,len=Math.max(2,c.duration*scale);
      ctx.globalAlpha=c.muted ? .42 : 1;
      ctx.fillStyle=c.muted?mutedGradient:gradient;ctx.fillRect(x,7,len,stripHeight-14);
      ctx.fillStyle=meta.color||'#58818b';
      ctx.fillRect(x,6,len,1);ctx.fillRect(x,stripHeight-7,len,1);
      ctx.fillStyle='#ffffff04';ctx.fillRect(x,7,len,23);
      ctx.fillStyle='#ffffff0a';ctx.fillRect(x,30,len,1);
      ctx.fillStyle='#14252994';ctx.fillRect(x,stripHeight-51,len,44);
    }
    ctx.translate(0,33);
  }
  const bars=[[],[],[],[]];
  const color=meta.color||'#87b9c8';
  // Match the old saturate(.45) on a shared path without a filter layer per clip.
  const desaturate=value=>{
    if(!/^#[0-9a-f]{6}$/i.test(value))return value;
    const rgb=[1,3,5].map(i=>parseInt(value.slice(i,i+2),16));
    const y=rgb[0]*.213+rgb[1]*.715+rgb[2]*.072;
    return 'rgb('+rgb.map(n=>Math.round(n*.45+y*.55)).join(',')+')';
  };
  const colors=[color,desaturate(color),'#f07575',desaturate('#f07575')];
  for(const c of clips){
    const source=sources.get(c.sourceId);
    if(!source)continue;
    const peaks=processed&&source.processedPeaks?.length?source.processedPeaks:source.peaks;
    const pps=(peaks?.length||0)/source.duration;
    const end=Math.min(peaks?.length||0,Math.ceil((c.sourceStart+c.duration)*pps));
    const effect=clipEffect(c),left=c.start*scale-offset;
    const right=Math.min(c.duration*scale,width-left);
    const style=(c.muted?1:0)+(c.starred?2:0),path=bars[style];
    for(let x=Math.max(0,Math.floor(-left/3)*3);x<right;x+=3){
      const rel=x/scale,t=c.sourceStart+rel,from=Math.floor(t*pps);
      const to=Math.min(end,Math.max(from+1,Math.ceil((t+3/scale)*pps)));
      const gain=C.normalizedClipGain(effect,rel)*C.trackGainAt(track,c.start+rel);
      const amp=Math.max(1,Math.min(height*.47,peakMax(peaks,from,to)*height*.48*gain));
      // The last stroke used to be clipped by its own DOM box.
      const pixels=Math.min(1,Math.max(2,c.duration*scale)-x);
      if(pixels===1)path.push(left+x+.5,amp);
      else{
        ctx.fillStyle=colors[style];
        ctx.globalAlpha=c.muted ? .42 : 1;
        ctx.fillRect(left+x,height/2-amp,pixels,amp*2);
      }
    }
  }
  for(let i=0;i<bars.length;i++){
    const path=bars[i];
    if(!path.length)continue;
    ctx.strokeStyle=colors[i];
    ctx.globalAlpha=i%2 ? .42 : 1;
    ctx.beginPath();
    for(let j=0;j<path.length;j+=2){
      ctx.moveTo(path[j],height/2-path[j+1]);ctx.lineTo(path[j],height/2+path[j+1]);
    }
    ctx.stroke();
  }
  ctx.globalAlpha=1;
}
const laneOverviewCache=new WeakMap(),normalizedEffects=new WeakMap();
function clipEffect(c){
  let effect=normalizedEffects.get(c);
  if(!effect){effect=C.normalizeClip(c);normalizedEffects.set(c,effect);}
  return effect;
}
function clipAtTimelinePoint(track,t){
  const tol=4/Math.max(scale,0.001),index=timelineIndex(drag?.preview||project.clips);
  const clips=inWindow(index,track,t-tol,t+tol,drag?.changes).sort(projectOrder(index));
  let direct=null;
  for(const c of clips){
    if(t>=c.start&&t<=c.start+c.duration){direct=c;break;}
  }
  if(direct)return direct;
  let best=null,bestDist=tol;
  for(const c of clips){
    const d=t<c.start?c.start-t:t-(c.start+c.duration);
    if(d>=0&&d<=bestDist){bestDist=d;best=c;}
  }
  return best;
}
function drawLaneOverview(canvas,spatial,track,tMeta,sourcesById,scroll,viewport,totalWidth){
  const lm=laneMetrics(track);
  // Fixed-size overscan anchored on the same 3px sample grid. On small
  // scrolls the compositor exposes a new part of the existing raster.
  const prevCache=laneOverviewCache.get(canvas);
  const stride=prevCache?.scale===scale?Math.min(768,Math.max(96,Math.ceil(viewport/96)*96)):96;
  const offset=Math.max(0,Math.floor((scroll-48)/stride)*stride);
  const width=Math.max(1,Math.min(totalWidth-offset,viewport+stride+96));
  const laneH=Math.max(24,lm.height);
  const waveTop=lm.collapsed?15:26;
  const waveH=Math.max(10,lm.waveHeight);
  const dpr=window.devicePixelRatio||1;
  const baseColor=tMeta?.color||(tMeta?.role==='music'?'#9b98bc':'#87b9c8');
  const useProcessed=Boolean(project.audioProcessing?.enabled);
  const previewTrack=(localVol&&localVol.trackId===track)?{...(tMeta||{id:track,gain:1}),volumeRegions:[...(tMeta?.volumeRegions||[]).filter(r=>r.id!==localVol.regionId),{id:localVol.regionId||'__preview__',start:localVol.start,end:localVol.end,gain:localVol.gain,ramp:localVol.ramp}]}:tMeta;
  const dragChanges=drag?.tracks?.has(track)?drag.changes:(drag?.initial?.track===track?drag.changes:null);
  const trackSelSig=selectedClips.size>1?selectedClipsRevision:selectedClip;
  const cacheSig=[track,scale,laneH,waveH,dpr,baseColor,useProcessed,
    tMeta?.gain,tMeta?.volumeRegions?.length||0,
    localVol?.trackId===track?localVol.regionId:null,localVol?.trackId===track?localVol.gain:null,
    tMeta?.volumeRegions,localVol?.start,localVol?.end,localVol?.ramp,project.sources,
    spatial.tracks.get(track),dragChanges,trackSelSig];
  if(prevCache&&scroll>=prevCache.left&&Math.min(totalWidth,scroll+viewport)<=prevCache.right&&
      cacheSig.every((v,i)=>v===prevCache.key[i]))return;
  laneOverviewCache.set(canvas,{scale,left:offset,right:offset+width,key:cacheSig});
  const visibleClips=inWindow(spatial,track,offset/scale,(offset+width)/scale,dragChanges);

  canvas.style.left=offset+'px';
  canvas.style.width=width+'px';
  canvas.style.height=laneH+'px';
  const cw=Math.ceil(width*dpr),ch=Math.ceil(laneH*dpr);
  const ctx=canvas.getContext('2d');
  if(!ctx)return;
  if(canvas.width!==cw||canvas.height!==ch||!ctx.setTransform){
    if(canvas.width!==cw)canvas.width=cw;
    if(canvas.height!==ch)canvas.height=ch;
    ctx.scale(dpr,dpr);
  }else{
    ctx.setTransform(dpr,0,0,dpr,0,0);
    ctx.clearRect(0,0,width,laneH);
  }

  const ordered=drag?.changes?visibleClips.slice().sort((a,b)=>a.start-b.start):visibleClips;
  const boxTop=lm.collapsed?3:6;
  const boxH=Math.max(8,laneH-boxTop*2);
  const isMusic=tMeta?.role==='music';
  const normalFill=isMusic?'#36344a':'#2d3b42';
  const mutedFill=isMusic?'rgba(54,52,74,0.42)':'rgba(45,59,66,0.42)';
  const starredFill='#5a2024';
  const silenceFill='#252c2f';

  // Pass 1: Clip backgrounds (coalesce sub-pixel adjacent clips of the same style)
  let runStart=-1,runEnd=-1,runKind='';
  const flushRun=()=>{
    if(runStart<0)return;
    const rx=Math.max(0,runStart),rw=Math.max(1,Math.min(width,runEnd)-rx);
    if(rw<=0){runStart=-1;return;}
    ctx.fillStyle=runKind==='starred'?starredFill:runKind==='muted'?mutedFill:runKind==='silence'?silenceFill:normalFill;
    ctx.fillRect(rx,boxTop,rw,boxH);
    ctx.fillStyle=runKind==='starred'?'#eb5e5e':runKind==='muted'?'rgba(135,185,200,0.32)':baseColor;
    ctx.fillRect(rx,boxTop,rw,2);
    runStart=-1;
  };
  for(const clip of ordered){
    const x0=Math.floor(clip.start*scale-offset);
    const x1=Math.ceil((clip.start+clip.duration)*scale-offset);
    if(x1<=0||x0>=width)continue;
    const kind=clip.starred?'starred':clip.muted?'muted':clip.kind==='silence'?'silence':'normal';
    if(runStart>=0&&kind===runKind&&x0<=runEnd+1){
      if(x1>runEnd)runEnd=x1;
    }else{
      flushRun();
      runStart=x0;runEnd=Math.max(x0+1,x1);runKind=kind;
    }
  }
  flushRun();

  // Pass 2: Single-sweep waveform bars (O(N + width/3) across the lane)
  const waveMid=waveTop+waveH/2;
  const normalBars=[],mutedBars=[],starredBars=[];
  let ci=0;
  for(let x=0;x<width;x+=3){
    const colStart=(offset+x)/scale;
    const colEnd=(offset+x+3)/scale;
    while(ci<ordered.length&&ordered[ci].start+ordered[ci].duration<=colStart)ci++;
    let bestNormal=0,bestMuted=0,bestStarred=0;
    for(let j=ci;j<ordered.length&&ordered[j].start<colEnd;j++){
      const clip=ordered[j];
      if(clip.kind==='silence')continue;
      const source=sourcesById.get(clip.sourceId);
      if(!source||!source.duration)continue;
      const peaks=useProcessed&&source.processedPeaks?.length?source.processedPeaks:source.peaks;
      if(!peaks?.length)continue;
      const pps=peaks.length/source.duration;
      const a=Math.max(clip.start,colStart),b=Math.min(clip.start+clip.duration,colEnd);
      if(b<=a)continue;
      const rel=(a-clip.start);
      const srcA=clip.sourceStart+rel,srcB=clip.sourceStart+(b-clip.start);
      const from=Math.max(0,Math.floor(srcA*pps));
      const endLimit=Math.min(peaks.length,Math.ceil((clip.sourceStart+clip.duration)*pps));
      const to=Math.min(endLimit,Math.max(from+1,Math.ceil(srcB*pps)));
      const v=peakMax(peaks,from,to);
      const g=C.normalizedClipGain(clipEffect(clip),rel)*C.trackGainAt(previewTrack,a);
      const amp=Math.max(1,Math.min(waveH*.47,v*waveH*.48*g));
      if(clip.starred){if(amp>bestStarred)bestStarred=amp;}
      else if(clip.muted){if(amp>bestMuted)bestMuted=amp;}
      else if(amp>bestNormal)bestNormal=amp;
    }
    if(bestNormal>0)normalBars.push(x+.5,bestNormal);
    else if(bestMuted>0)mutedBars.push(x+.5,bestMuted);
    if(bestStarred>0)starredBars.push(x+.5,bestStarred);
  }
  const strokeBars=(bars,strokeStyle,alpha)=>{
    if(!bars.length)return;
    ctx.save();
    ctx.globalAlpha=alpha;
    ctx.strokeStyle=strokeStyle;
    ctx.lineWidth=1;
    ctx.beginPath();
    for(let i=0;i<bars.length;i+=2){
      const x=bars[i],amp=bars[i+1];
      ctx.moveTo(x,waveMid-amp);
      ctx.lineTo(x,waveMid+amp);
    }
    ctx.stroke();
    ctx.restore();
  };
  strokeBars(normalBars,baseColor,1);
  strokeBars(mutedBars,baseColor,0.38);
  strokeBars(starredBars,'#f07575',1);

  // Pass 2.5: Reduced-saliency amber highlight for unfocused grouped segments in dense overview
  if(clipGroupsMap().size){
    let grpStart=-1,grpEnd=-1;
    const flushGrp=()=>{
      if(grpStart<0)return;
      const rx=Math.max(0,grpStart),rw=Math.max(2,Math.min(width,grpEnd)-rx);
      if(rw>0){
        ctx.fillStyle='rgba(237,193,110,0.07)';
        ctx.fillRect(rx,boxTop,rw,boxH);
        ctx.fillStyle='rgba(237,193,110,0.42)';
        ctx.fillRect(rx,boxTop,rw,1);
        ctx.fillRect(rx,boxTop+boxH-1,rw,1);
      }
      grpStart=-1;
    };
    for(const clip of ordered){
      if(!groupIdOf(clip)||isClipSelected(clip.id))continue;
      const x0=Math.floor(clip.start*scale-offset);
      const x1=Math.ceil((clip.start+clip.duration)*scale-offset);
      if(x1<=0||x0>=width)continue;
      if(grpStart>=0&&x0<=grpEnd+1){
        if(x1>grpEnd)grpEnd=x1;
      }else{
        flushGrp();
        grpStart=x0;grpEnd=Math.max(x0+2,x1);
      }
    }
    flushGrp();
  }

  // Pass 3: Highlight selected segments directly in dense overview canvas (warm amber, no blue shading)
  if(selectedClips.size||selectedClip){
    let selStart=-1,selEnd=-1;
    const flushSel=()=>{
      if(selStart<0)return;
      const rx=Math.max(0,selStart),rw=Math.max(2,Math.min(width,selEnd)-rx);
      if(rw>0){
        ctx.fillStyle='rgba(237,193,110,0.16)';
        ctx.fillRect(rx,boxTop,rw,boxH);
        ctx.fillStyle='#edc16e';
        ctx.fillRect(rx,boxTop,rw,2);
        ctx.fillRect(rx,boxTop+boxH-2,rw,2);
      }
      selStart=-1;
    };
    for(const clip of ordered){
      if(!isClipSelected(clip.id))continue;
      const x0=Math.floor(clip.start*scale-offset);
      const x1=Math.ceil((clip.start+clip.duration)*scale-offset);
      if(x1<=0||x0>=width)continue;
      if(selStart>=0&&x0<=selEnd+1){
        if(x1>selEnd)selEnd=x1;
      }else{
        flushSel();
        selStart=x0;selEnd=Math.max(x0+2,x1);
      }
    }
    flushSel();
  }
}
function renderTimeline({layout=true,scrollOnly=false,viewport,scroll}={}){
  if(layout)renderTracksLayout();
  const sc=$('timelineScroll');
  viewport??=sc.clientWidth;
  scroll??=sc.scrollLeft;
  const width=timelineWidth(viewport);
  lastScroll=scroll;
  if(selected.size!==captionSelection.size||[...selected].some(k=>!captionSelection.has(k))){
    captionSelection=new Set(selected);captionRevision++;
  }
  hasNarrowWords=false;
  $('timeline').style.width=width+'px';
  const step=[.1,.25,.5,1,2,5,10,15,30,60,120,300,600,1800,3600].find(s=>s*scale>=70)||3600;
  const first=Math.max(0,Math.floor(scroll/(step*scale))*step),last=Math.min(width/scale,(scroll+viewport)/scale+step);
  let ticks='';for(let t=first;t<=last;t+=step)ticks+=`<span class="tick" style="left:${t*scale}px">${fmt(t,step<1)}</span>`;
  if(ticks!==lastTicks){$('ruler').innerHTML=ticks;lastTicks=ticks;}
  const syncOpenings=C.isSyncLocked(project)?C.syncedOpeningRanges(project.sync):[];
  const sourcesById=new Map(project.sources.map(s=>[s.id,s]));
  const spatial=timelineIndex(drag?.preview||project.clips);
  const focus=drag?.changes?.get(selectedClip)||clipById(selectedClip);
  const activeSelIds=selectedClipIds();
  const multiSelected=activeSelIds.length>1;
  const selectedTrackSet=new Set();
  const selectedLaneSet=new Set();
  for(const id of activeSelIds){
    const c=drag?.changes?.get(id)||clipById(id);
    if(c){selectedTrackSet.add(c.track);selectedLaneSet.add(laneKeyForTrack(c.track));continue;}
    const seg=collapsedSegmentById(id);
    if(seg)selectedLaneSet.add('group:'+seg.groupId);
  }
  const dragIds=drag?.kind==='slide-group'?new Set(drag.ids||[]):null;
  const laneMetricsByKey=new Map();
  {
    const lanes=visualLanes(),multi=C.isMultiSpeaker(project),gap=multi?12:14;
    let y=32;
    for(const l of lanes){
      laneMetricsByKey.set(l.laneKey,{top:y,height:l.height,waveHeight:l.waveHeight,collapsed:l.collapsed,captionLines:l.captionLines||0,captionRowHeight:l.captionRowHeight||0});
      y+=l.height+gap;
    }
  }
  for(const lane of document.querySelectorAll('.lane')){
    if(lane.dataset.collapsedGroup){
      const gid=lane.dataset.collapsedGroup;
      const group=collapsedGroupOf(gid);
      if(!group)continue;
      const laneKey='group:'+gid;
      const memberTracks=group.trackIds.map(id=>trackOf(id)).filter(Boolean);
      const speakerTracks=memberTracks.filter(t=>t.role==='speaker');
      lane.classList?.toggle?.('active-track',laneKey===activeLaneKey);
      lane.classList?.toggle?.('selected-track',selectedLaneSet.has(laneKey));
      const lm=laneMetricsByKey.get(laneKey)||laneMetrics(laneKey);
      const region=localVol?.groupId===gid?localVol:null;
      const laneSelSig=multiSelected?(selectedLaneSet.has(laneKey)?'m:'+selectedClipsRevision:''):(isCollapsedSegId(selectedClip)&&selectedClip.startsWith('cseg:'+gid+':')?selectedClip:null);
      const clipsRef=drag?.preview||project.clips;
      const allSegs=collapsedSegmentsFor(gid,clipsRef);
      const isGroupDragging=Boolean(drag?.moved&&drag.kind==='collapsed-slide'&&drag.groupIds?.has(gid));
      const signature=[allSegs,project.sources,project.audioProcessing?.enabled,project.sync,
        group.name,group.color,group.gain,group.muted,group.volumeRegions,
        lm.collapsed,lm.height,lm.waveHeight,
        region?.regionId,region?.start,region?.end,region?.gain,region?.ramp,
        scroll,viewport,width,scale,window.devicePixelRatio,
        captionRevision,transcriptRevision,displayLanguage,project.review,playing,
        laneSelSig,isGroupDragging,
        ...memberTracks.flatMap(t=>[t.id,t.name,t.color,t.muted,t.gain,t.volumeRegions,spatial.tracks.get(t.id)])];
      const prior=laneViews.get(lane);
      if(prior?.signature&&prior.signature.length===signature.length&&signature.every((v,i)=>v===prior.signature[i])){
        continue;
      }
      if(prior?.wordButtonSets){
        for(const buttons of prior.wordButtonSets){
          for(let i=0;i<buttons.length;i++){
            const button=buttons[i];
            if(captionNodes.get(button.dataset.wordKey)===button)captionNodes.delete(button.dataset.wordKey);
          }
        }
      }
      const inView=(a,b)=>b*scale>=scroll-100&&a*scale<=scroll+viewport+100;
      const visibleSegs=collapsedSegmentsInWindow(allSegs,(scroll-100)/scale,(scroll+viewport+100)/scale);
      const gaps=memberTracks.some(t=>t.role==='speaker'||t.role==='reference')?syncOpenings.filter(g=>inView(g.start,g.end)):[];
      const regions=(group.volumeRegions||[]).filter(r=>inView(r.start,r.end)&&!(localVol?.groupId===gid&&localVol.regionId===r.id));
      const canBatch=typeof lane.insertAdjacentHTML==='function';
      const dense=(visibleSegs.length>DENSE_LANE_THRESHOLD||(visibleSegs.length>64&&visibleSegs.length*14>viewport))&&canBatch;
      const strip=!dense&&allSegs.length>=32&&visibleSegs.length>0&&canBatch&&typeof lane.style.setProperty==='function';
      if(strip!==!!prior?.strip)lane.classList.toggle('shared-wave',strip);
      const visibleSelected=visibleSegs.filter(s=>isClipSelected(s.id));
      const selectedInView=dense&&!multiSelected&&selectedClip?visibleSegs.find(s=>s.id===selectedClip):null;
      const domSegs=dense?(selectedInView?[selectedInView]:[]):visibleSegs;
      const showGroupMoveBar=!project.review&&multiSelected&&visibleSelected.length>0;
      const keys=new Set(domSegs.map(s=>'cseg:'+s.id));
      if(dense||strip)keys.add('overview');
      if(!allSegs.length)keys.add('placeholder');
      for(const gap of gaps)keys.add('gap:'+gap.start);
      for(const reg of regions)keys.add('volume:'+reg.id);
      if(showGroupMoveBar)keys.add('group-move-bar');
      const node=beginLane(lane,keys);
      const view=laneViews.get(lane);
      if(view){view.signature=signature;view.strip=strip;view.bands=[];view.wordButtonSets=[];view.wordBand=null;}
      if(!allSegs.length){
        const el=node('placeholder');
        el.className='lane-placeholder';
        ui(el,'No audio segments in collapsed track');
      }
      if(dense||strip){
        const ov=node('overview');
        const layer=strip?'lane-wave':'lane-overview';
        if(ov.className!==layer){
          ov.className=layer;
          if(ov.overviewCanvas){
            waveCache.delete(ov.overviewCanvas);
            laneOverviewCache.delete(ov.overviewCanvas);
          }
        }
        let ovCanvas=ov.overviewCanvas;
        if(!ovCanvas){
          ov.innerHTML='<canvas></canvas>';
          ovCanvas=ov.overviewCanvas=ov.querySelector('canvas');
        }
        if(ovCanvas){
          if(strip)drawCollapsedWaveStrip(ovCanvas,group,memberTracks,allSegs,spatial,sourcesById,scroll,viewport,width,lm,laneSelSig);
          else drawCollapsedLaneOverview(ovCanvas,group,memberTracks,allSegs,spatial,sourcesById,scroll,viewport,width,lm,laneSelSig);
        }
      }
      for(const gap of gaps){
        const el=node('gap:'+gap.start);
        el.className='sync-gap-band';
        el.style.left=gap.start*scale+'px';
        el.style.width=Math.max(2,(gap.end-gap.start)*scale)+'px';
        const html=`<span>♫ ${gap.duration.toFixed(1)}s</span>`;
        if(el.innerHTML!==html)el.innerHTML=html;
      }
      for(const reg of regions){
        const el=node('volume:'+reg.id);
        el.className='volume-region-band';
        el.dataset.volRegion=reg.id;el.dataset.volGroup=gid;
        el.style.left=reg.start*scale+'px';
        el.style.width=Math.max(4,(reg.end-reg.start)*scale)+'px';
        el.title=`${gainLabel(reg.gain)} (${gainDbLabel(reg.gain)}) · ${fmt(reg.start,true)}–${fmt(reg.end,true)}`;
        const html=`<span>${escape(gainDbLabel(reg.gain))}</span>`;
        if(el.innerHTML!==html)el.innerHTML=html;
      }
      for(const seg of domSegs){
        const el=node('cseg:'+seg.id,true);
        const isSelected=isClipSelected(seg.id);
        const isSingleSelected=!multiSelected&&selectedClip===seg.id;
        const isDragging=isGroupDragging;
        const segLeftPx=seg.start*scale,segRightPx=seg.end*scale;
        const fullInView=segLeftPx>=scroll-48&&segRightPx<=scroll+viewport+48;
        const state=el.renderState;
        if(strip&&!isSelected&&!isDragging&&state&&state.seg===seg&&state.scale===scale&&
            state.groupName===group.name&&state.collapsed===lm.collapsed&&
            state.revision===captionRevision&&state.transcriptRev===transcriptRevision&&
            state.language===displayLanguage&&state.clipsRef===clipsRef&&
            ((state.scroll===scroll&&state.viewport===viewport)||(fullInView&&state.full))){
          registerCombinedCaption(el.combinedView);
          if(view&&el.combinedView?.wordButtons?.length)view.wordButtonSets.push(el.combinedView.wordButtons);
          continue;
        }
        el.renderState=strip&&!isSelected&&!isDragging?{seg,scale,groupName:group.name,collapsed:lm.collapsed,
          revision:captionRevision,transcriptRev:transcriptRevision,language:displayLanguage,clipsRef,
          scroll,viewport,full:fullInView}:null;
        const segWidth=seg.duration*scale;
        const cls='clip combined-clip'+(segWidth<20?' narrow':'')+(isSelected?' selected':'')+(isSelected&&multiSelected?' group-selected':'')+(seg.muted?' muted':'')+(seg.starred?' starred':'')+(isDragging?' dragging':'');
        if(el.className!==cls)el.className=cls;
        if(el.dataset.clip!==seg.id)el.dataset.clip=seg.id;
        el.dataset.collapsedGroup=gid;
        el.style.left=segLeftPx+'px';el.style.width=Math.max(2,segWidth)+'px';
        let moveBarHtml='';
        if(!project.review&&isSingleSelected){
          const visLeft=Math.max(segLeftPx,scroll),visRight=Math.min(segRightPx,scroll+viewport);
          const visSpan=Math.max(0,visRight-visLeft);
          const barW=Math.max(14,Math.min(92,Math.floor(Math.min(Math.max(14,segWidth-4),visSpan>0?visSpan*0.45:segWidth*0.45))));
          const centerInSeg=visSpan>0?((visLeft+visRight)/2-segLeftPx):segWidth/2;
          const barLeft=Math.max(2,Math.min(Math.max(2,segWidth-barW-2),centerInSeg-barW/2));
          const moveBarLabel=escape(L('Drag to move segment in time'));
          moveBarHtml=`<button type="button" class="clip-move-bar" data-clip-move-bar="${escape(seg.id)}" style="left:${barLeft.toFixed(1)}px;width:${barW}px" aria-label="${moveBarLabel}" title="${moveBarLabel}"><span></span></button>`;
        }
        const edgeHandles=!project.review&&isSingleSelected?`<button type="button" class="edge-handle left" data-edge="left" aria-label="${escape(L('Drag left boundary'))}" title="${escape(L('Drag left cut boundary'))}">Ⅱ</button><button type="button" class="edge-handle right" data-edge="right" aria-label="${escape(L('Drag right boundary'))}" title="${escape(L('Drag right cut boundary'))}">Ⅱ</button>`:'';
        const headerTitle=isSelected&&multiSelected?L('Drag to move selected segments together in time'):L('Combined track · drag header to move across all channels');
        const badges=(seg.starred?'<span class="clip-badge star" title="'+escape(L('Starred'))+'">★</span>':'')+(seg.muted?'<span class="clip-badge muted" title="'+escape(L('Muted (excluded from playback & export)'))+'">🔇</span>':'');
        const headerLabel=`${group.name} · ${fmt(seg.duration)}`;
        const header=`<div class="clip-header" title="${escape(headerTitle)}">${badges}${escape(headerLabel)}</div>`;
        const ownWave=!strip||(isSelected&&seg.muted);
        renderCombinedSegmentContent(el,group,memberTracks,speakerTracks,seg,spatial,sourcesById,header,moveBarHtml+edgeHandles,scroll,viewport,lm,ownWave,headerTitle,headerLabel);
        if(view&&el.combinedView?.wordButtons?.length)view.wordButtonSets.push(el.combinedView.wordButtons);
      }
      if(showGroupMoveBar){
        const el=node('group-move-bar');
        let spanLeft=Infinity,spanRight=-Infinity;
        for(const s of visibleSelected){
          const l=s.start*scale,r=s.end*scale;
          if(l<spanLeft)spanLeft=l;
          if(r>spanRight)spanRight=r;
        }
        const spanW=Math.max(14,spanRight-spanLeft);
        const visLeft=Math.max(spanLeft,scroll),visRight=Math.min(spanRight,scroll+viewport);
        const visSpan=Math.max(0,visRight-visLeft);
        const barW=Math.max(24,Math.min(110,Math.floor(Math.min(Math.max(24,spanW-4),visSpan>0?visSpan*0.45:spanW*0.45))));
        const centerPx=visSpan>0?(visLeft+visRight)/2:(spanLeft+spanRight)/2;
        const barLeft=Math.max(0,centerPx-barW/2);
        const label=L('Drag to move selected segments together in time');
        el.className='clip-move-bar group-move-bar';
        el.dataset.groupMoveBar='1';
        el.dataset.collapsedGroup=gid;
        el.style.left=barLeft.toFixed(1)+'px';
        el.style.width=barW+'px';
        el.title=label;
        el.setAttribute?.('aria-label',label);
        if(el.innerHTML!=='<span></span>')el.innerHTML='<span></span>';
      }
      continue;
    }
    const track=Number(lane.dataset.track),tMeta=trackOf(track),clips=spatial.tracks.get(track)?.list||[];
    lane.classList?.toggle?.('active-track',String(track)===activeLaneKey);
    lane.classList?.toggle?.('selected-track',selectedTrackSet.has(track));
    const region=localVol?.trackId===track?localVol:null;
    const trackDragChanges=drag?.tracks?.has(track)?drag.changes:(drag?.initial?.track===track?drag.changes:null);
    const trackSelSig=multiSelected?(selectedTrackSet.has(track)?'m:'+selectedClipsRevision:''):(focus?.track===track?selectedClip:null);
    const signature=[spatial.tracks.get(track),project.sources,project.audioProcessing?.enabled,project.sync,
      tMeta?.color,tMeta?.gain,tMeta?.volumeRegions,tMeta?.role,isTrackCollapsed(track),
      region?.regionId,region?.start,region?.end,region?.gain,region?.ramp,
      scroll,viewport,width,scale,window.devicePixelRatio,captionRevision,displayLanguage,project.review,playing,
      trackSelSig,trackDragChanges];
    const prior=laneViews.get(lane);
    if(prior?.signature&&signature.every((v,i)=>v===prior.signature[i])){
      if(prior.wordBand)hasNarrowWords=true;
      continue;
    }
    if(prior){
      if(prior.wordBand){
        lane.onpointermove=null;lane.removeAttribute('title');lane.style.cursor='';
      }
      if(prior.wordBand)for(const b of prior.wordBand.buttons.values()){
        if(captionNodes.get(b.word.key)===b)captionNodes.delete(b.word.key);
      }
      for(const [id,band] of prior.bands){
        if(captionBands.get(id)===band)captionBands.delete(id);
        for(const button of band.querySelectorAll('[data-word-key]')){
          if(captionNodes.get(button.dataset.wordKey)===button)captionNodes.delete(button.dataset.wordKey);
        }
      }
    }
    const inView=(a,b)=>b*scale>=scroll-100&&a*scale<=scroll+viewport+100;
    const gaps=tMeta?.role==='speaker'||tMeta?.role==='reference'?syncOpenings.filter(g=>inView(g.start,g.end)):[];
    const regions=(tMeta?.volumeRegions||[]).filter(r=>inView(r.start,r.end)&&!(localVol?.trackId===track&&localVol.regionId===r.id));
    const visible=inWindow(spatial,track,(scroll-100)/scale,(scroll+viewport+100)/scale,drag?.changes);
    const synced=C.isSyncedTrack(project,track)&&typeof lane.insertAdjacentHTML==='function';
    const dense=visible.length>DENSE_LANE_THRESHOLD&&typeof lane.insertAdjacentHTML==='function';
    const strip=!dense&&synced&&clips.length>=32&&visible.length>0&&typeof lane.style.setProperty==='function';
    if(strip!==!!prior?.strip)lane.classList.toggle('shared-wave',strip);
    const narrow=strip&&visible.length>48&&!isTrackCollapsed(track)&&!playing&&!drag?.moved&&
      !selected.size&&!showFillers&&!filterLabels.size&&!$('search').value.trim()&&
      visible.every(c=>c.duration*scale<20);
    const batched=narrow?visible.filter(canBatchNarrow):[];
    const visibleSelected=visible.filter(c=>isClipSelected(c.id));
    const selectedInView=dense&&!multiSelected&&selectedClip?visible.find(c=>c.id===selectedClip):null;
    const domClips=dense?(selectedInView?[selectedInView]:[]):(narrow?visible.filter(c=>!canBatchNarrow(c)):visible).sort(projectOrder(spatial));
    const showGroupMoveBar=!project.review&&multiSelected&&visibleSelected.length>0;
    const keys=new Set(domClips.map(c=>'clip:'+c.id));
    if(dense||strip)keys.add('overview');
    if(!clips.length)keys.add('placeholder');
    for(const gap of gaps)keys.add('gap:'+gap.start);
    for(const reg of regions)keys.add('volume:'+reg.id);
    if(showGroupMoveBar)keys.add('group-move-bar');
    const node=beginLane(lane,keys);
    const view=laneViews.get(lane);
    if(view){view.signature=signature;view.strip=strip;view.bands=[];view.wordBand=null;}
    if(!clips.length){
      const el=node('placeholder');
      el.className='lane-placeholder';
      ui(el,tMeta?.role==='reference'?'Combined reference track (excluded from export)':tMeta?.role==='music'?'Add a resource to the music track':'Import an audio file to start your episode');
    }
    if(dense||strip){
      const ov=node('overview');
      const layer=narrow?'lane-wave narrow-wave':strip?'lane-wave':'lane-overview';
      if(ov.className!==layer){
        ov.className=layer;
        if(ov.wordBand){ov.wordBand.remove();ov.wordBand=null;}
        if(ov.overviewCanvas){
          waveCache.delete(ov.overviewCanvas);
          laneOverviewCache.delete(ov.overviewCanvas);
        }
      }
      let ovCanvas=ov.overviewCanvas;
      if(!ovCanvas){
        ov.innerHTML='<canvas></canvas>';
        ovCanvas=ov.overviewCanvas=ov.querySelector('canvas');
      }
      if(ovCanvas){
        if(narrow){
          hasNarrowWords=true;
          renderNarrowWords(ov,batched,scroll,viewport);
          view.wordBand=ov.wordBand;
        }else view.wordBand=null;
        if(strip){
          const left=Math.max(0,Math.floor((scroll-48)/96)*96);
          const buffered=inWindow(spatial,track,left/scale,(left+viewport+192)/scale,drag?.changes);
          const stripClips=buffered.filter(c=>!(c.muted&&isClipSelected(c.id)));
          drawWaveStrip(ovCanvas,stripClips,tMeta,sourcesById,scroll,viewport,narrow);
        }else drawLaneOverview(ovCanvas,spatial,track,tMeta,sourcesById,scroll,viewport,width);
      }
    }
    for(const gap of gaps){
      const el=node('gap:'+gap.start);
      el.className='sync-gap-band';
      el.style.left=gap.start*scale+'px';
      el.style.width=Math.max(2,(gap.end-gap.start)*scale)+'px';
      const html=`<span>♫ ${gap.duration.toFixed(1)}s</span>`;
      if(el.innerHTML!==html)el.innerHTML=html;
    }
    for(const reg of regions){
      const el=node('volume:'+reg.id);
      el.className='volume-region-band';
      el.dataset.volRegion=reg.id;el.dataset.volTrack=String(track);
      el.style.left=reg.start*scale+'px';
      el.style.width=Math.max(4,(reg.end-reg.start)*scale)+'px';
      el.title=`${gainLabel(reg.gain)} (${gainDbLabel(reg.gain)}) · ${fmt(reg.start,true)}–${fmt(reg.end,true)}`;
      const html=`<span>${escape(gainDbLabel(reg.gain))}</span>`;
      if(el.innerHTML!==html)el.innerHTML=html;
    }
    for(const clip of domClips){
      const source=sourcesById.get(clip.sourceId);if(!source&&clip.kind!=='silence')continue;
      const el=node('clip:'+clip.id,true);
      const isSelected=isClipSelected(clip.id);
      const isSingleSelected=!multiSelected&&selectedClip===clip.id;
      const isDragging=Boolean(drag?.moved&&(((drag.kind==='move'||drag.kind==='slide')&&drag.id===clip.id)||(drag.kind==='slide-group'&&dragIds?.has(clip.id))));
      const state=el.renderState;
      if(strip&&!isSelected&&state&&state.clip===clip&&state.source===source&&state.scale===scale&&
          state.color===tMeta.color&&state.revision===captionRevision&&state.index===wordsByClip.get(clip.id)&&
          state.language===displayLanguage&&(state.scroll===scroll&&state.viewport===viewport||
            clip.start*scale>=scroll-48&&(clip.start+clip.duration)*scale<=scroll+viewport+48&&state.full)){
        registerCaption(el,clip);
        if(el.clipView?.band)view.bands.push([clip.id,el.clipView.band]);
        continue;
      }
      el.renderState=strip&&!isSelected?{clip,source,scale,color:tMeta.color,index:wordsByClip.get(clip.id),
        revision:captionRevision,language:displayLanguage,scroll,viewport,
        full:clip.start*scale>=scroll-48&&(clip.start+clip.duration)*scale<=scroll+viewport+48}:null;
      const clipGroupId=groupIdOf(clip);
      const inGroup=Boolean(clipGroupId);
      const cls='clip'+(clip.duration*scale<20?' narrow':'')+(isSelected?' selected':'')+(isSelected&&multiSelected?' group-selected':'')+(inGroup?' in-group':'')+(clip.kind==='silence'?' silence':'')+(clip.muted?' muted':'')+(clip.starred?' starred':'')+(isDragging?' dragging':'');
      if(el.className!==cls)el.className=cls;
      if(el.dataset.clip!==clip.id)el.dataset.clip=clip.id;
      if(clipGroupId){if(el.dataset.groupId!==clipGroupId)el.dataset.groupId=clipGroupId;}
      else if(el.dataset.groupId)delete el.dataset.groupId;
      el.style.left=clip.start*scale+'px';el.style.width=clip.duration*scale+'px';
      if(clip.starred)el.style.borderColor='';
      else if(C.isMultiSpeaker(project)&&tMeta?.color)el.style.borderColor=tMeta.color;
      else el.style.borderColor='';
      const clipWidth=clip.duration*scale;
      const name=source?.name||L('Silence'),effect=isSingleSelected?C.normalizeClip(clip):null;
      let moveBarHtml='';
      if(!project.review&&isSingleSelected){
        const clipLeftPx=clip.start*scale,clipRightPx=clipLeftPx+clipWidth;
        const visLeft=Math.max(clipLeftPx,scroll),visRight=Math.min(clipRightPx,scroll+viewport);
        const visSpan=Math.max(0,visRight-visLeft);
        const barW=Math.max(14,Math.min(92,Math.floor(Math.min(Math.max(14,clipWidth-4),visSpan>0?visSpan*0.45:clipWidth*0.45))));
        const centerInClip=visSpan>0?((visLeft+visRight)/2-clipLeftPx):clipWidth/2;
        const barLeft=Math.max(2,Math.min(Math.max(2,clipWidth-barW-2),centerInClip-barW/2));
        const moveBarLabel=escape(L('Drag to move segment in time'));
        moveBarHtml=`<button type="button" class="clip-move-bar" data-clip-move-bar="${escape(clip.id)}" style="left:${barLeft.toFixed(1)}px;width:${barW}px" aria-label="${moveBarLabel}" title="${moveBarLabel}"><span></span></button>`;
      }
      const fadeOverlay=!project.review&&isSingleSelected&&source?`<div class="fade-region in" style="width:${effect.fadeIn*scale}px"></div><div class="fade-region out" style="width:${effect.fadeOut*scale}px"></div><div class="fade-label" style="left:${Math.max(5,scroll-clip.start*scale+5)}px">↗ ${effect.fadeIn.toFixed(1)}s · ↘ ${effect.fadeOut.toFixed(1)}s · ${Math.round(effect.gain*100)}%</div>`:'';
      const edgeHandles=!project.review&&isSingleSelected?`<button type="button" class="edge-handle left" data-edge="left" aria-label="${escape(L('Drag left boundary'))}" title="${escape(L('Drag left cut boundary'))}">Ⅱ</button><button type="button" class="edge-handle right" data-edge="right" aria-label="${escape(L('Drag right boundary'))}" title="${escape(L('Drag right cut boundary'))}">Ⅱ</button>`:'';
      const handles=fadeOverlay+edgeHandles;
      const headerTitle=isSelected&&multiSelected?L('Drag to move selected segments together in time'):inGroup?L('Drag to move grouped segments together in time'):C.isSyncedTrack(project,clip.track)?name:C.isFreeTrack(project,clip.track)?L('Drag freely · '+name):L('Drag to insert · '+name);
      const badges=(clip.starred?'<span class="clip-badge star" title="'+escape(L('Starred'))+'">★</span>':'')+(clip.muted?'<span class="clip-badge muted" title="'+escape(L('Muted (excluded from playback & export)'))+'">🔇</span>':'');
      const header=`<div class="clip-header" title="${escape(headerTitle)}">${badges}${escape(name)} · ${fmt(clip.duration)}</div>`;
      const ownWave=!strip||isSelected&&clip.muted;
      renderClipContent(el,clip,ownWave?source:null,header,moveBarHtml+handles,scroll,viewport,headerTitle,name+' · '+fmt(clip.duration));
      if(view&&el.clipView?.band)view.bands.push([clip.id,el.clipView.band]);
    }
    if(showGroupMoveBar){
      const el=node('group-move-bar');
      let spanLeft=Infinity,spanRight=-Infinity;
      for(const c of visibleSelected){
        const l=c.start*scale,r=(c.start+c.duration)*scale;
        if(l<spanLeft)spanLeft=l;
        if(r>spanRight)spanRight=r;
      }
      const spanW=Math.max(14,spanRight-spanLeft);
      const visLeft=Math.max(spanLeft,scroll),visRight=Math.min(spanRight,scroll+viewport);
      const visSpan=Math.max(0,visRight-visLeft);
      const barW=Math.max(24,Math.min(110,Math.floor(Math.min(Math.max(24,spanW-4),visSpan>0?visSpan*0.45:spanW*0.45))));
      const centerPx=visSpan>0?(visLeft+visRight)/2:(spanLeft+spanRight)/2;
      const barLeft=Math.max(0,centerPx-barW/2);
      const label=L('Drag to move selected segments together in time');
      el.className='clip-move-bar group-move-bar';
      el.dataset.groupMoveBar='1';
      el.dataset.track=String(track);
      el.style.left=barLeft.toFixed(1)+'px';
      el.style.width=barW+'px';
      el.title=label;
      el.setAttribute?.('aria-label',label);
      if(el.innerHTML!=='<span></span>')el.innerHTML='<span></span>';
    }
  }
  renderGroupBoxes(scroll,viewport);
  if(!scrollOnly){
    $('empty').hidden=!!project.sources.length||!!project.clips.length;
    if(!$('empty').hidden)renderRecentProjects();
    syncHorizontalScrollbar(width,scroll);
    updateSelection();updateLocalVolumeUI();renderInsertionMarker();renderSnapGuide();renderMarqueeBox();
  }else{
    syncHorizontalScrollbar(width,scroll);
    if(drag?.kind==='select'&&drag.moved)renderMarqueeBox();
  }
  if(playing||(!scrollOnly&&!drag?.changes))updatePlayback();
}
let lastGroupBoxesHtml='';
function renderGroupBoxes(scroll,viewport){
  const container=$('groupBoxes');
  if(!container)return;
  const groups=clipGroupsMap();
  if(!groups.size){
    if(lastGroupBoxesHtml){container.innerHTML='';lastGroupBoxesHtml='';}
    return;
  }
  const lanes=visualLanes();
  const metricsByTrack=new Map();
  const multi=C.isMultiSpeaker(project);
  const gap=multi?12:14;
  let y=32;
  for(const l of lanes){
    metricsByTrack.set(l.id,{top:y,height:l.height,collapsed:l.collapsed});
    y+=l.height+gap;
  }
  const visMin=scroll-120,visMax=scroll+viewport+120;
  const parts=[];
  for(const [gid,members] of groups){
    let minStart=Infinity,maxEnd=-Infinity,minTop=Infinity,maxBottom=-Infinity,allSelected=true,visibleCount=0;
    for(const raw of members){
      const c=drag?.changes?.get(raw.id)||raw;
      const lm=metricsByTrack.get(c.track);
      if(!lm)continue;
      visibleCount++;
      if(!isClipSelected(c.id))allSelected=false;
      if(c.start<minStart)minStart=c.start;
      const end=c.start+c.duration;
      if(end>maxEnd)maxEnd=end;
      const pad=lm.collapsed?1:2;
      const t=lm.top+pad,b=lm.top+lm.height-pad;
      if(t<minTop)minTop=t;
      if(b>maxBottom)maxBottom=b;
    }
    if(visibleCount<2||!Number.isFinite(minStart))continue;
    const leftPx=minStart*scale,rightPx=maxEnd*scale;
    if(rightPx<visMin||leftPx>visMax)continue;
    const inset=Math.min(1.5,Math.max(0,(rightPx-leftPx-4)/2));
    const boxLeft=leftPx+inset;
    const boxWidth=Math.max(4,(rightPx-leftPx)-inset*2);
    const boxHeight=Math.max(8,maxBottom-minTop);
    const cls='group-boundary-box'+(allSelected?' focused':'');
    parts.push(`<div class="${cls}" data-group-box="${escape(gid)}" style="left:${boxLeft.toFixed(1)}px;top:${minTop.toFixed(1)}px;width:${boxWidth.toFixed(1)}px;height:${boxHeight.toFixed(1)}px"></div>`);
  }
  const html=parts.join('');
  if(html!==lastGroupBoxesHtml){
    container.innerHTML=html;
    lastGroupBoxesHtml=html;
  }
}
// A sparse table over 16-sample blocks. For any pixel interval, read two
// overlapping maxima and at most 30 edge samples. Never include peaks beyond
// a cut, even at fit-to-episode zoom. Keep serializable source arrays intact.
const peakTables=new WeakMap();
const peakBlock=16;
function peakTable(peaks){
  let levels=peakTables.get(peaks);
  if(levels)return levels;
  const blocks=new Float32Array(Math.floor(peaks.length/peakBlock));
  for(let b=0,i=0;b<blocks.length;b++){
    let max=0;
    for(let j=0;j<peakBlock;j++)max=Math.max(max,Math.abs(peaks[i++]||0));
    blocks[b]=max;
  }
  levels=[blocks];
  for(let step=1;2*step<=blocks.length;step*=2){
    const prev=levels.at(-1),level=new Float32Array(prev.length-step);
    for(let i=0;i<level.length;i++)level[i]=Math.max(prev[i],prev[i+step]);
    levels.push(level);
  }
  peakTables.set(peaks,levels);
  return levels;
}
function peakMax(peaks,from,to){
  let max=0;
  const a=Math.ceil(from/peakBlock),b=Math.floor(to/peakBlock);
  if(b>a){
    const k=31-Math.clz32(b-a),level=peakTable(peaks)[k];
    max=Math.max(level[a],level[b-(1<<k)]);
    for(;from<a*peakBlock;from++)max=Math.max(max,Math.abs(peaks[from]||0));
    from=b*peakBlock;
  }
  for(;from<to;from++)max=Math.max(max,Math.abs(peaks[from]||0));
  return max;
}
const waveCache=new WeakMap();
function drawWave(canvas,source,clip,scroll,viewport){
  const lm=laneMetrics(clip.track),tMeta=trackOf(clip.track);
  const previewTrack=(localVol&&localVol.trackId===clip.track)?{...(tMeta||{id:clip.track,gain:1}),volumeRegions:[...(tMeta?.volumeRegions||[]).filter(r=>r.id!==localVol.regionId),{id:localVol.regionId||'__preview__',start:localVol.start,end:localVol.end,gain:localVol.gain,ramp:localVol.ramp}]}:tMeta;
  const peaks=project.audioProcessing?.enabled&&source.processedPeaks?.length?source.processedPeaks:source.peaks;
  const height=lm.waveHeight,dpr=window.devicePixelRatio||1;
  const color=clip.starred?'#f07575':(tMeta?.color||(tMeta?.role==='music'?'#9b98bc':'#87b9c8'));
  // Align the buffer to the 3 px waveform grid. Small scrolls reuse it.
  const offset=Math.max(0,Math.floor((scroll-clip.start*scale-48)/96)*96);
  const width=Math.max(1,Math.min(clip.duration*scale-offset,viewport+192));
  // Below one column the interval is the entire clip at any zoom. Its
  // parent clips the buffer, so the same raster remains exact.
  const singleColumn=clip.duration*scale<=3;
  const regions=tMeta?.volumeRegions?.length?tMeta.volumeRegions:null;
  const preview=localVol?.trackId===clip.track?localVol:null;
  const key=[source.duration,clip.sourceStart,clip.duration,singleColumn?0:scale,offset,singleColumn?3:width,height,dpr,color,
    clip.gain,clip.fadeIn,clip.fadeOut,previewTrack?.gain,regions||preview?clip.start:0,
    preview?.regionId,preview?.start,preview?.end,preview?.gain,preview?.ramp];
  const cached=waveCache.get(canvas);
  if(cached&&cached.peaks===peaks&&cached.regions===regions&&key.every((v,i)=>v===cached.key[i]))return;
  waveCache.set(canvas,{peaks,regions,key});
  // Reuse the backing store while small clips change size in a zoom sweep.
  const bufferWidth=Math.max(24,width);
  canvas.style.left=offset+'px';canvas.style.width=bufferWidth+'px';canvas.style.height=height+'px';
  const w=Math.ceil(bufferWidth*dpr),h=Math.ceil(height*dpr);
  const ctx=canvas.getContext('2d');
  if(canvas.width!==w||canvas.height!==h||!ctx.setTransform){
    if(canvas.width!==w)canvas.width=w;
    if(canvas.height!==h)canvas.height=h;
    ctx.scale(dpr,dpr);
  }else{
    ctx.setTransform(dpr,0,0,dpr,0,0);
    ctx.clearRect(0,0,w/dpr,h/dpr);
  }
  ctx.strokeStyle=color;ctx.lineWidth=1;
  const pps=(peaks?.length||0)/source.duration,effect=C.normalizeClip(clip);
  const end=Math.min(peaks?.length||0,Math.ceil((clip.sourceStart+clip.duration)*pps));
  ctx.beginPath();
  for(let x=0;x<width;x+=3){
    const rel=(offset+x)/scale,t=clip.sourceStart+rel;
    const from=Math.floor(t*pps),to=Math.min(end,Math.max(from+1,Math.ceil((t+3/scale)*pps)));
    const v=peakMax(peaks,from,to);
    const g=C.normalizedClipGain(effect,rel)*C.trackGainAt(previewTrack,clip.start+rel);
    const amp=Math.max(1,Math.min(height*.47,v*height*.48*g));
    ctx.moveTo(x+.5,height/2-amp);ctx.lineTo(x+.5,height/2+amp);
  }
  ctx.stroke();
}
function inspectActiveMergeSelection(ids=selectedClipIds()){
  const list=(ids||[]).filter(validSelectedId);
  if(list.length<2)return {canMerge:false,reason:'too_few',timelineContiguous:false,kind:'none'};
  const collapsedSegs=list.map(id=>collapsedSegmentById(id)).filter(Boolean);
  const normalClips=list.map(id=>clipById(id)).filter(Boolean);
  if(collapsedSegs.length===list.length){
    const gids=new Set(collapsedSegs.map(s=>s.groupId));
    if(gids.size!==1)return {canMerge:false,reason:'multiple_tracks',timelineContiguous:false,kind:'collapsed'};
    const gid=collapsedSegs[0].groupId;
    return {...C.inspectCollapsedGroupMerge(project,gid,collapsedSegs),kind:'collapsed',groupId:gid,segments:collapsedSegs};
  }
  if(normalClips.length===list.length){
    return {...C.inspectMergeSelection(project,normalClips.map(c=>c.id)),kind:'clip'};
  }
  return {canMerge:false,reason:'multiple_tracks',timelineContiguous:false,kind:'mixed'};
}
function updateSelection(){
  const rr=range||selectionBounds();const overlay=$('rangeOverlay');overlay.hidden=!rr;
  if(rr){
    const lm=laneMetrics(rr.track);
    overlay.style.left=rr.start*scale+'px';overlay.style.width=Math.max(1,(rr.end-rr.start)*scale)+'px';overlay.style.top=lm.top+'px';overlay.style.height=lm.height+'px';
  }
  const selIds=selectedClipIds();
  const selUnits=selectedUnits(selIds);
  const multiSelected=selUnits.length>1;
  const singleCollapsed=!multiSelected?collapsedSegmentById(selectedClip):null;
  const c=!multiSelected&&!singleCollapsed?clipById(selectedClip):null;
  const effectClip=!multiSelected&&!singleCollapsed?(drag?.changes?.get(selectedClip)||drag?.preview?.find(x=>x.id===selectedClip)||c):null;
  $('clipPosition').hidden=!effectClip||!!project.review||C.isSyncedTrack(project,effectClip.track);if(effectClip)$('clipStart').value=effectClip.start.toFixed(2);
  $('clipEffects').hidden=!!project.review||!effectClip||effectClip.kind==='silence';
  if(effectClip){
    const effect=clipEffect(effectClip),pct=Math.round(effect.gain*100);
    const tMeta=trackOf(effectClip.track);
    const trackName=C.isMultiSpeaker(project)?(tMeta?.name||''):L(tMeta?.name||'Voice');
    if($('clipEffectsTrack')&&$('clipEffectsTrack').textContent!==trackName)$('clipEffectsTrack').textContent=trackName;
    for(const key of ['fadeIn','fadeOut']){$(key).value=effect[key].toFixed(2);$(key).max=effectClip.duration;}
    if($('clipGainSlider'))$('clipGainSlider').value=String(Math.min(300,pct));
    if(document.activeElement!==$('clipGain'))$('clipGain').value=String(pct);
    if($('clipGainDb')&&$('clipGainDb').textContent!==gainDbLabel(effect.gain))$('clipGainDb').textContent=gainDbLabel(effect.gain);
  }
  const singleTouch=$('singleClipTouchActions');
  if(singleTouch){
    const singleTarget=singleCollapsed||effectClip;
    const showSingleTouch=isIPad()&&!!singleTarget&&!multiSelected&&!project.review;
    singleTouch.hidden=!showSingleTouch;
    if(showSingleTouch&&singleTarget){
      const isMuted=Boolean(singleTarget.muted);
      const isStarred=Boolean(singleTarget.starred);
      if($('singleMuteBtn')){$('singleMuteBtn').disabled=busy;$('singleMuteBtn').innerHTML=(isMuted?'🔊 ':'🔇 ')+escape(L(isMuted?'Unmute':'Mute'));}
      if($('singleStarBtn')){$('singleStarBtn').disabled=busy;$('singleStarBtn').innerHTML=(isStarred?'☆ ':'★ ')+escape(L(isStarred?'Un-star':'Star'));}
      if($('singleCopyBtn')){$('singleCopyBtn').hidden=Boolean(singleCollapsed);$('singleCopyBtn').disabled=busy||Boolean(singleCollapsed);}
      if($('singleDeleteBtn'))$('singleDeleteBtn').disabled=busy;
    }
  }
  const multiActions=$('multiClipActions');
  const allNormal=multiSelected&&selUnits.every(u=>u.kind==='clip');
  const groupInfo=allNormal?C.inspectGroupSelection(project,selUnits.map(u=>u.id)):null;
  const mergeInfo=multiSelected?inspectActiveMergeSelection(selIds):null;
  if(multiActions){
    multiActions.hidden=!multiSelected||!!project.review;
    if(multiSelected&&!project.review){
      const mutedCount=selUnits.filter(x=>x.muted).length;
      const unmutedCount=selUnits.length-mutedCount;
      const mergeBtn=$('multiMergeBtn');
      if(mergeBtn){
        mergeBtn.hidden=!mergeInfo?.canMerge;
        mergeBtn.disabled=busy||!mergeInfo?.canMerge;
      }
      const grpBtn=$('multiGroupBtn');
      if(grpBtn){
        const act=allNormal?(groupInfo?.action||'group'):'none';
        grpBtn.hidden=act==='none';
        grpBtn.disabled=busy;
        const label=act==='ungroup'?'⧓ '+L('Ungroup'):act==='expand'?'⊞ '+L('Expand group'):act==='merge'?'⊞ '+L('Merge groups'):'⊞ '+L('Group');
        const tip=act==='ungroup'?L('Unlink grouped segments (G)'):act==='expand'?L('Add selected segments to group (G)'):act==='merge'?L('Combine selected segments into one group (G)'):L('Link selected segments to move and mute together (G)');
        if(grpBtn.textContent!==label)grpBtn.textContent=label;
        grpBtn.title=tip;
      }
      if($('multiMuteBtn')){$('multiMuteBtn').hidden=unmutedCount===0;$('multiMuteBtn').disabled=busy;}
      if($('multiUnmuteBtn')){$('multiUnmuteBtn').hidden=mutedCount===0;$('multiUnmuteBtn').disabled=busy;}
    }
  }
  const trackSelActions=$('trackSelectionActions');
  if(trackSelActions){
    trackSelActions.hidden=selectedTracks.size<2||!!project.review;
    if($('collapseSelectedTracksBtn'))$('collapseSelectedTracksBtn').disabled=busy||!!project.review;
  }
  let infoText='No selection';
  if(rr){
    infoText=`${fmt(rr.start,true)} – ${fmt(rr.end,true)} · ${(rr.end-rr.start).toFixed(2)}s${selected.size?' · '+selected.size+' word'+(selected.size===1?'':'s'):''}`;
  }else if(multiSelected){
    const trackCount=new Set(selUnits.map(x=>x.laneKey)).size;
    const mutedCount=selUnits.filter(x=>x.muted).length;
    const isGrouped=allNormal&&groupInfo?.action==='ungroup';
    const baseInfo=trackCount===1
      ?(mutedCount?`${selUnits.length} segments · 1 track · ${mutedCount} muted`:`${selUnits.length} segments · 1 track`)
      :(mutedCount?`${selUnits.length} segments · ${trackCount} tracks · ${mutedCount} muted`:`${selUnits.length} segments · ${trackCount} tracks`);
    infoText=isGrouped?`${baseInfo} · Grouped`:baseInfo;
  }else if(singleCollapsed){
    infoText=`Segment · ${fmt(singleCollapsed.duration,true)}`;
  }else if(effectClip){
    infoText=`Segment · ${fmt(effectClip.duration,true)}`;
  }else if(selectedTracks.size>=2){
    infoText=`${selectedTracks.size} tracks selected`;
  }
  ui($('selectionInfo'),infoText);
  updateActiveTrackClasses();
  for(const key of highlightedKeys)if(!selected.has(key))markWord(key,'selected',false);
  for(const key of selected)if(!highlightedKeys.has(key))markWord(key,'selected',true);
  highlightedKeys=new Set(selected);
  if(!drag?.changes)renderControls(true);
  else {renderIPadToolbar();renderSpaciousTopMenu();}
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
    const ch=Number.isInteger(job.sourceRange.source.channelIndex)?job.sourceRange.source.channelIndex:null;
    const groupKey=`${path}\0${ch??''}`;
    if(!groups.has(groupKey))groups.set(groupKey,{path,channelIndex:ch,list:[]});
    groups.get(groupKey).list.push(job.sourceRange);
  }
  if(!groups.size)return;
  let anyRejected=false;
  try{
    for(const {path,channelIndex,list} of groups.values()){
      for(let offset=0;offset<list.length;offset+=64){
        if(epoch!==candidateCheckEpoch||busy||transcriptRevision!==startRevision)return;
        const batch=list.slice(offset,offset+64);
        const result=await native('cutActivity',{path,...(channelIndex!==null?{channelIndex}:{}),ranges:batch.map(sr=>({start:sr.start,end:sr.end}))});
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
  const query=$('search').value.trim(),rawMatches=[];
  if(query||filterLabels.size){
    const clips=orderedClipsWithWords();
    if(query){
      for(const idx of clips)for(const m of C.findIndexedMatches(idx.search,query))rawMatches.push(m);
    }else{
      for(const label of C.labels)if(filterLabels.has(label)){
        for(const idx of clips)for(const m of idx.fillers.get(label)||[])rawMatches.push(m);
      }
    }
  }
  matches=C.filterUnlockedMatches(rawMatches);
  lockedMatchCount=rawMatches.length-matches.length;
  displayMatchKeys=new Set(rawMatches.flatMap(m=>m.words.map(w=>w.key)));
  classifyActiveMatches();
}
function renderDraftTranscriptBanner(){
  const banner=$('draftTranscriptBanner');
  if(!banner)return;
  const drafts=C.draftTranscriptSources(project);
  if(!drafts.length){banner.hidden=true;return;}
  banner.hidden=false;
  const canUpgrade=canTranscribe()&&!isDraftTranscriptionPlatform();
  const textEl=$('draftTranscriptText');
  if(textEl){
    if(canUpgrade){
      ui(textEl,drafts.length===1
        ?'On-device iPad draft transcript. Replace with Whisper for full accuracy and filler words.'
        :`${drafts.length} tracks have iPad draft transcripts. Replace with Whisper for full accuracy and filler words.`);
    }else{
      ui(textEl,'Offline draft transcript (TinyASR). Open on Mac to replace with Whisper.');
    }
  }
  const btn=$('replaceDraftTranscriptBtn');
  if(btn){
    btn.hidden=!canUpgrade;
    btn.disabled=busy;
  }
}
function renderTranscript({edit=false}={}){
  renderDraftTranscriptBanner();
  const filtering=!!$('search').value.trim()||filterLabels.size>0;
  if(!edit||filtering){refreshMatches();captionRevision++;}
  ui($('fillerCount'),[...fillerCounts.values()].reduce((sum,n)=>sum+n,0));
  const chips=C.labels.map(label=>`<button class="chip ${filterLabels.has(label)?'active':''}" data-label="${escape(label)}">${escape(label)}<small>${fillerCounts.get(label)||0}</small></button>`).join('');
  if(chips!==lastChips){$('fillerChips').innerHTML=chips;lastChips=chips;}
  $('bulkBar').hidden=!filtering;
  const legend=$('bulkLegend');if(legend)legend.hidden=!showFillers&&!filtering;
  ui($('matchCount'),formatMatchCount());
  if(!words.length){
    resetTranscript();
    if(!canTranscribe()){
      $('transcript').innerHTML=`<div class="transcript-empty"><span>¶</span><h3><span data-i18n="Edit audio through words.">Edit audio through words.</span></h3><p><span data-i18n="Transcribe on your Mac — transcripts sync automatically over iCloud.">Transcribe on your Mac — transcripts sync automatically over iCloud.</span></p><div class="tip"><span data-i18n="Tap a word to jump and select it.">Tap a word to jump and select it.</span><br><span data-i18n="Long-press a word to lock it from bulk removal.">Long-press a word to lock it from bulk removal.</span><br><span data-i18n="Use Cut review to compare original and edited cuts.">Use Cut review to compare original and edited cuts.</span></div></div>`;
    }else{
      $('transcript').innerHTML=`<div class="transcript-empty"><span>¶</span><h3><span data-i18n="Edit audio through words.">Edit audio through words.</span></h3><p>${project.sources.length?L('Select a recording, then transcribe it.'):L('Transcribe a recording to get sentences<br>with audio-linked words.')}</p><div class="tip"><span data-i18n="Click a word to select it.">Click a word to select it.</span><br><span data-i18n="Shift-click or drag to select more.">Shift-click or drag to select more.</span><br><span data-i18n="Press Delete to remove its audio.">Press Delete to remove its audio.</span><br><span data-i18n="Right-click words to lock them from bulk removal.">Right-click words to lock them from bulk removal.</span></div></div>`;
    }
    I.apply($('transcript'));
    return;
  }
  if(!sentenceRows){
    sentenceRows=[];
    for(const index of orderedClipsWithWords())for(const s of index.sentences)sentenceRows.push(s);
    sentenceRows.sort((a,b)=>a.start-b.start);
  }
  let rows=sentenceRows;
  if(speakerFilter!=='all')rows=rows.filter(s=>String(s.words[0].track)===speakerFilter);
  if(filtering)rows=rows.filter(s=>s.words.some(w=>displayMatchKeys.has(w.key)));
  showSentences(rows,edit&&!filtering);
  if(!edit)renderControls();
}
function sentenceMarkup(s){
  const t=trackOf(s.words[0].track);
  const badge=C.isMultiSpeaker(project)&&t?`<span class="speaker-pill"><i style="background:${escape(t.color||'#87b9c8')}"></i>${escape(t.name)}</span>`:'';
  const content=s.words.map((w,i)=>`${i&&/^[A-Za-z0-9]/.test(w.text.trim())?' ':''}<span class="${wordClasses(w)}" data-key="${escape(w.key)}"${w.locked?' data-locked="true"':''} data-bulk-state="${wordBulkState(w)}" title="${escape(wordTitle(w))}">${escape(w.text.trim())}</span>`).join('');
  return `<section class="sentence" data-first="${escape(s.words[0].key)}"><div class="sentence-meta"><button class="sentence-time" data-time="${s.start}">${fmt(s.start)}</button>${badge}<button class="sentence-select">${escape(L('Select sentence'))}</button></div><div class="sentence-text">${content}</div></section>`;
}

// Use measured row heights for wrapping text. Two spacers preserve the native
// scroll range while the mounted rows remain selectable browser text.
let transcriptView=null,lastChips='',selectingText=false;
const rowHeights=new WeakMap();
function rowOffsets(rows){
  const offsets=new Float64Array(rows.length+1);
  for(let i=0;i<rows.length;i++)offsets[i+1]=offsets[i]+(rowHeights.get(rows[i])||110);
  return offsets;
}
function rowAt(offsets,y){
  let lo=0,hi=offsets.length-1;
  while(lo+1<hi){const mid=(lo+hi)>>1;if(offsets[mid]<=y)lo=mid;else hi=mid;}
  return lo;
}
function resetTranscript(){
  transcriptView?.observer?.disconnect();
  transcriptView=null;
  transcriptNodes.clear();
}
function showSentences(rows,reuse){
  const box=$('transcript');
  if(!rows.length||typeof box.scrollTop!=='number'||!box.insertAdjacentHTML||(!box.clientHeight&&!transcriptHidden&&!$('transcriptPane').hidden)){
    resetTranscript();
    box.innerHTML=rows.map(sentenceMarkup).join('')||`<div class="transcript-empty"><h3>${escape(L('No matches'))}</h3><p>${escape(L('Try another word or filler label.'))}</p></div>`;
    for(const el of box.querySelectorAll('.word'))transcriptNodes.set(el.dataset.key,el);
    return;
  }
  const top=box.scrollTop;
  const reset=!transcriptView||!reuse;
  if(reset){
    resetTranscript();
    box.innerHTML='<div aria-hidden="true"></div><div aria-hidden="true"></div>';
    const view=transcriptView={before:box.firstElementChild,after:box.lastElementChild,mounted:new Map()};
    if(typeof ResizeObserver==='function'&&typeof requestAnimationFrame==='function'){
      view.observer=new ResizeObserver(entries=>{
        if(view!==transcriptView||!box.clientHeight)return;
        for(const {target} of entries){
          const row=target.sentence;
          if(!row||view.mounted.get(row)!==target)continue;
          const height=target.getBoundingClientRect().height;
          if(height)rowHeights.set(row,height);
        }
        // Mounting rows inside the observation callback can create a resize
        // loop. Re-anchor using the latest scroll position on the next frame.
        if(view.queued)return;
        view.queued=true;
        requestAnimationFrame(()=>{
          view.queued=false;
          if(view!==transcriptView||!box.clientHeight)return;
          const y=box.scrollTop,anchor=rowAt(view.offsets,y);
          const prev=view.offsets[anchor];
          view.offsets=rowOffsets(view.rows);
          renderSentenceWindow(y+view.offsets[anchor]-prev);
        });
      });
      view.observer.observe(box);
    }
  }
  const view=transcriptView,offsets=rowOffsets(rows);
  const stable=!reset&&view.end<rows.length&&view.first!=null&&top===view.top&&
    view.height===box.clientHeight&&offsets[view.first]===view.offsets[view.first]&&
    view.windowRows?.every((row,i)=>rows[view.first+i]===row&&view.mounted.get(row)?.rowStart===row.start);
  view.rows=rows;
  view.offsets=offsets;
  if(stable)view.after.style.height=(offsets.at(-1)-offsets[view.end])+'px';
  else renderSentenceWindow(reset?top:undefined);
}
function renderSentenceWindow(targetTop){
  const view=transcriptView;
  if(!view)return;
  const box=$('transcript'),height=box.clientHeight||600;
  const {rows,offsets,before,after,mounted,observer}=view;
  const y=Math.min(Math.max(0,targetTop??box.scrollTop),Math.max(0,offsets.at(-1)-height));
  let first=rowAt(offsets,y-height),end=rowAt(offsets,y+2*height)+1;
  // While dragging, keep the native selection anchor in the document.
  if(selectingText&&view.first!=null){
    first=Math.min(view.first,first);
    end=Math.min(rows.length,Math.max(view.end,end));
  }
  view.first=first;view.end=end;
  view.windowRows=rows.slice(first,end);view.top=y;view.height=height;
  const visible=new Set(view.windowRows);
  for(const [row,el] of mounted)if(!visible.has(row)||el.rowStart!==row.start){
    for(const w of row.words)transcriptNodes.delete(w.key);
    observer?.unobserve(el);
    mounted.delete(row);el.remove();
  }
  let cursor=before;
  for(const row of visible){
    let el=mounted.get(row);
    if(!el){
      cursor.insertAdjacentHTML('afterend',sentenceMarkup(row));
      el=cursor.nextElementSibling;
      el.sentence=row;el.rowStart=row.start;
      mounted.set(row,el);
      for(const word of el.querySelectorAll('.word'))transcriptNodes.set(word.dataset.key,word);
      observer?.observe(el);
    }else if(cursor.nextElementSibling!==el)box.insertBefore(el,cursor.nextElementSibling);
    cursor=el;
  }
  before.style.height=offsets[first]+'px';
  after.style.height=(offsets.at(-1)-offsets[end])+'px';
  if(targetTop!=null&&y!==box.scrollTop)box.scrollTop=y;
}
function revealTranscriptWord(w){
  if(transcriptView&&!transcriptNodes.has(w.key)){
    const i=transcriptView.rows.findIndex(s=>s.clipId===w.clipId&&s.words.includes(w));
    if(i>=0)renderSentenceWindow(transcriptView.offsets[i]);
  }
  transcriptNodes.get(w.key)?.scrollIntoView?.({block:'nearest'});
}
function render(){indexTimeline();renderSources();renderTranscript();renderTimeline();renderReview();renderControls();I.apply(document);}
let transportState;
function moveMarker(el,time){
  if(el.style.setProperty){
    el.style.left='0px';
    el.style.transform='translate3d('+time*scale+'px,0,0)';
  }else el.style.left=time*scale+'px';
}
function updatePlayback(){
  const timelinePlaying=playing&&!previewPlayback;
  const sc=$('timelineScroll'),x=time*scale;
  const scroll=timelinePlaying?sc.scrollLeft:0,viewport=timelinePlaying?sc.clientWidth:0;
  ui($('currentTime'),fmt(time,true));
  moveMarker($('playhead'),time);
  const state=[playing,previewPlayback,playPending,busy,displayLanguage,timelineIndex(project.clips).duration];
  const refresh=previewPlayback||!transportState||state.some((v,i)=>v!==transportState[i]);
  if(refresh){
    transportState=state;
    ui($('totalTime'),fmt(timelineIndex(project.clips).duration,true));
    ui($('play'),playing?'Ⅱ':'▶');
    $('play').setAttribute('aria-label',playing?L('Pause'):L('Play'));
    ui($('transportState'),previewPlayback?(playing?'PREVIEW':'PREVIEW ENDED'):(playing?'PLAYING':'READY'));
    updateReviewPlayback();
  }
  const active=new Set();
  if(timelinePlaying&&hasNarrowWords){
    // Playback can promote a previously clipped word to a play marker.
    renderTimeline({layout:false,scrollOnly:true});
    return;
  }
  if(timelinePlaying)for(const w of playingWords()){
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
  if(timelinePlaying&&(x>scroll+viewport-20||x<scroll)){
    sc.scrollLeft=Math.max(0,x-viewport*.2);
    syncHorizontalScrollbar();
  }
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
function stop(){const needsPause=wantsPlayback||playing||playPending||!!activePlaybackId;if(!needsPause&&!previewPlayback)return;playbackEpoch++;activePlaybackId=null;wantsPlayback=false;playPending=false;playing=false;previewPlayback=null;if(needsPause&&isNative)native('pause').catch(fail);updatePlayback();}
async function startPlayback(clips,start,preview=null,tracks=null){
  stop();const epoch=++playbackEpoch;activePlaybackId='studio-'+epoch;previewPlayback=preview;playPending=true;wantsPlayback=true;updatePlayback();
  try{await native('play',{sources:sourcePayloads(),clips,tracks:tracks||C.renderableTracks(project,{forExport:false,monitor:monitorState}),time:start,rate:Number($('rate').value),playbackId:activePlaybackId});if(epoch!==playbackEpoch)return;playPending=false;playing=true;updatePlayback();}
  catch(e){if(epoch===playbackEpoch){stop();fail(e);}}
}
async function play(){
  if(busy)return;if(playing||playPending||previewPlayback){stop();return;}if(!project.clips.length)return;
  const playable=C.renderableClips(project,{forExport:false,monitor:monitorState});
  if(!playable.length){toast('All tracks are muted.');return;}
  if(time>=timelineIndex(project.clips).duration-.02)time=0;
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
function seek(t){if(previewPlayback)stop();time=Math.min(timelineIndex(project.clips).duration,Math.max(0,t));if(playPending){stop();play();}else if(playing)native('seek',{time}).catch(fail);updatePlayback();}
function selectionRanges(){
  if(selected.size)return chronologicalIndex().list.filter(w=>selected.has(w.key)).map(w=>({start:w.start,end:w.end,track:w.track,clipId:w.clipId}));
  if(range)return [range];
  const units=selectedUnits();
  if(units.length){
    const out=[];
    for(const u of units){
      if(u.kind==='clip'){
        out.push({start:u.start,end:u.end,track:u.track,clipId:u.id});
      }else{
        const grp=collapsedGroupOf(u.groupId);
        if(grp)for(const tid of grp.trackIds)out.push({start:u.start,end:u.end,track:tid});
      }
    }
    return out;
  }
  return [];
}
function reviewSelection(){
  if(busy)return;const ranges=selectionRanges();if(!ranges.length)return;
  const text=chronologicalIndex().list.filter(w=>ranges.some(r=>w.track===r.track&&(!r.clipId||r.clipId===w.clipId)&&w.end>r.start&&w.start<r.end)).slice(0,30).map(w=>w.text.trim()).join(' ');
  const proposals=[{label:text||L('Selected audio'),reason:L('Selected for review. Keep the sentence meaningful and natural.'),ranges}];
  return selected.size?applyTextProposals(proposals):addReviewProposals(proposals);
}
let timingIssues=[],timingNoticeTimer=null;
function clearTimingNotice(){
  clearTimeout(timingNoticeTimer);timingNoticeTimer=null;
  timingIssues=[];renderTimingNotice();
}
function scheduleTimingNoticeDismiss(){
  clearTimeout(timingNoticeTimer);timingNoticeTimer=null;
  if(!timingIssues.length)return;
  timingNoticeTimer=setTimeout(clearTimingNotice,8000);
}
function renderTimingNotice(autoHide=false){
  const el=$('cutTimingNotice');
  if(!el)return;
  el.hidden=!timingIssues.length;
  el.textContent=timingIssues.map(({label,reason})=>label+' · '+L(reason)).join(' ');
  el.title=L('Click to dismiss');
  if(autoHide&&timingIssues.length)scheduleTimingNoticeDismiss();
  else if(!timingIssues.length){clearTimeout(timingNoticeTimer);timingNoticeTimer=null;}
}
if($('cutTimingNotice')){
  $('cutTimingNotice').onclick=clearTimingNotice;
  $('cutTimingNotice').addEventListener?.('mouseenter',()=>{clearTimeout(timingNoticeTimer);timingNoticeTimer=null;});
  $('cutTimingNotice').addEventListener?.('mouseleave',()=>scheduleTimingNoticeDismiss());
}
async function checkTextProposalsFor(targetProject,proposals){
  const isLive=targetProject===project,jobs=[];
  const rejected=new Map(),groups=new Map();
  for(const [index,proposal] of proposals.entries()){
    if(proposal.partial){rejected.set(index,'This token includes other speech. Select the exact audio in the waveform.');continue;}
    if(proposal.ranges.some(range=>R.conflictsWithRestored(targetProject,range))){
      rejected.set(index,'This audio was restored. Use Reapply cut in Cut review.');continue;
    }
    for(const range of proposal.ranges)jobs.push({index,sourceRange:T.sourceRange(targetProject,range)});
  }
  for(const job of jobs){if(!job.sourceRange){rejected.set(job.index,'Could not map this word to its original recording.');continue;}const path=job.sourceRange.source.path;const ch=Number.isInteger(job.sourceRange.source.channelIndex)?job.sourceRange.source.channelIndex:null;const groupKey=`${path}\0${ch??''}`;if(!groups.has(groupKey))groups.set(groupKey,{path,channelIndex:ch,list:[]});groups.get(groupKey).list.push(job);}
  for(const {path,channelIndex,list} of groups.values())for(let offset=0;offset<list.length;offset+=64){
    const batch=list.slice(offset,offset+64),result=await native('cutActivity',{path,...(channelIndex!==null?{channelIndex}:{}),ranges:batch.map(j=>({start:j.sourceRange.start,end:j.sourceRange.end}))});
    if(!Array.isArray(result.windows)||result.windows.length!==batch.length)throw Error(L('Could not verify cut timing. No text cuts were applied.'));
    batch.forEach((job,i)=>{const verdict=T.assess(result.windows[i],job.sourceRange.start,job.sourceRange.end);rememberActivityVerdict(job.sourceRange,verdict);if(!verdict.ok)rejected.set(job.index,verdict.reason);});
  }
  if(isLive&&project!==targetProject)throw Error(L('The project changed while checking cut timing. Review the selection again.'));
  timingIssues=[...rejected].map(([index,reason])=>({label:proposals[index].label,reason}));
  renderTimingNotice(true);
  return proposals.filter((_,i)=>!rejected.has(i));
}
async function checkTextProposals(proposals){return checkTextProposalsFor(project,proposals);}
function applyRangeDeletionToProject(proj,ranges,{ripple=rippleDelete}={}){
  const nextClips=C.deleteProjectRanges(proj,ranges,{ripple});
  let nextTracks=proj.tracks;
  let nextGroups=proj.collapsedTrackGroups;
  if(ripple&&!C.isSyncLocked(proj)){
    const byTrack=new Map();
    for(const r of ranges){if(!byTrack.has(r.track))byTrack.set(r.track,[]);byTrack.get(r.track).push(r);}
    if(Array.isArray(proj.tracks)){
      nextTracks=proj.tracks.map(t=>byTrack.has(t.id)&&Array.isArray(t.volumeRegions)?{...t,volumeRegions:C.remapVolumeRegionsForRemovals(t.volumeRegions,byTrack.get(t.id))}:t);
    }
    if(Array.isArray(proj.collapsedTrackGroups)){
      nextGroups=proj.collapsedTrackGroups.map(g=>{
        if(!Array.isArray(g.volumeRegions))return g;
        const hitTid=g.trackIds.find(tid=>byTrack.has(tid));
        return hitTid!=null?{...g,volumeRegions:C.remapVolumeRegionsForRemovals(g.volumeRegions,byTrack.get(hitTid))}:g;
      });
    }
  }
  return {...proj,clips:nextClips,...(nextTracks?{tracks:nextTracks}:{}),...(nextGroups?{collapsedTrackGroups:nextGroups}:{})};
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
    const matchedRanges=safe.flatMap(p=>p.ranges);
    const res=C.muteProjectRanges(project,matchedRanges);
    checkpoint('mute_matches','Muted '+removed+' match'+(removed===1?'':'es'),{muted:removed,skipped,mutedClipIds:res.mutedClipIds});
    project=res.project;time=safe[0].ranges[0].start;changed();
    toast(skipped?`Muted ${removed} match${removed===1?'':'es'}. Kept ${skipped} match${skipped===1?'':'es'}. ⌘Z to undo.`:
      removed===1?'Muted 1 match. ⌘Z to undo.':`Muted ${removed} matches. ⌘Z to undo.`);
  }
  catch(e){fail(e);}finally{finished();}
}
function addReviewProposals(proposals){
  try{const previousCount=project.review?.cuts.length||0,next=project.review?R.add(project,proposals):R.create(project,proposals);if(next.review.cuts.length===previousCount){toast('No audio in this selection to review.');return;}commitReview(next,next.review.cuts[previousCount]?.id);toast('Cuts added for review. Listen to original and edited audio before approving.');return true;}catch(e){fail(e);}
}
function commitReview(next,id=selectedReviewId){
  if(JSON.stringify(next.review)===JSON.stringify(project.review)&&JSON.stringify(next.clips)===JSON.stringify(project.clips))return;
  checkpoint('review','Updated cut review');project=next;selectedReviewId=id;sidebarMode=next.review?'review':'transcript';if(next.review&&transcriptHidden)setTranscriptHidden(false);tool='select';changed();
}
async function deleteSelection(){if(busy)return;
  if(project.review)return reviewSelection();
  if(!selected.size&&!range&&selectedClipIds().length){deleteSelectedSegment();return;}
  let ranges=selectionRanges();if(!ranges.length)return;
  if(selected.size){work('Checking cut boundaries');try{const safe=await checkTextProposals([{label:L('Selected words'),ranges}]);if(!safe.length){toast('Transcript timing needs manual boundaries. The audio is retained.');return;}ranges=safe[0].ranges;}catch(e){fail(e);return;}finally{finished();}}
  // If deleting words/range on a track currently in a collapsed group, propagate the cut to all underlying channels.
  const expandedRanges=[];
  for(const r of ranges){
    const grp=C.collapsedGroupOfTrack(project,r.track);
    if(grp){
      for(const tid of grp.trackIds)expandedRanges.push({start:r.start,end:r.end,track:tid});
    }else{
      expandedRanges.push(r);
    }
  }
  try{const next=applyRangeDeletionToProject(project,expandedRanges,{ripple:rippleDelete});checkpoint('delete',rippleDelete?'Deleted audio selection':'Deleted audio selection in place',{count:expandedRanges.length});project=next;time=Math.min(...expandedRanges.map(r=>r.start));changed(false,{clipsOnly:true});toast(rippleDelete?'Selection deleted. ⌘Z to undo.':'Selection deleted in place. ⌘Z to undo.');}catch(e){fail(e);}}
function deleteSelectedSegments(clipIds=selectedClipIds(),{ripple=rippleDelete}={}){
  if(busy)return;
  const units=selectedUnits(clipIds);
  if(!units.length)return;
  if(project.review)return reviewSelection();
  try{
    const normalClips=units.filter(u=>u.kind==='clip').map(u=>u.clip);
    const byGroup=new Map();
    for(const u of units){
      if(u.kind==='collapsed'){
        if(!byGroup.has(u.groupId))byGroup.set(u.groupId,[]);
        byGroup.get(u.groupId).push(u.segment);
      }
    }
    let next=project;
    if(byGroup.size===0&&normalClips.length===1&&C.isSyncedTrack(project,normalClips[0].track)){
      next=C.editLockedSegment(project,normalClips[0].id,'delete');
    }else{
      for(const [gid,segs] of byGroup)next=C.deleteCollapsedGroupSegments(next,gid,segs,{ripple}).project;
      if(normalClips.length)next=C.deleteClips(next,normalClips.map(c=>c.id),{ripple});
    }
    const count=units.length;
    checkpoint('delete',ripple?(count===1?'Deleted selected segment':`Deleted ${count} selected segments`):(count===1?'Deleted selected segment in place':`Deleted ${count} selected segments in place`),{count,ripple});
    project=next;changed(false,{clipsOnly:true});
    toast(ripple?(count===1?'Segment deleted. ⌘Z to undo.':`${count} segments deleted. ⌘Z to undo.`):(count===1?'Segment deleted in place. ⌘Z to undo.':`${count} segments deleted in place. ⌘Z to undo.`));
  }catch(e){fail(e);}
}
function deleteSelectedSegment(){deleteSelectedSegments(selectedClipIds());}
function collapseDeadAir({includeMuted=false}={}){
  if(busy||arrangementBlocked()||!C.isSyncLocked(project))return;
  try{
    const spans=C.findCollapsibleEditGaps(project,{includeMuted});
    if(!spans.length){
      toast(includeMuted
        ? 'No collapsible dead air (including muted) found across all speakers.'
        : 'No collapsible dead air found across all speakers.');
      return;
    }
    const totalSec=spans.reduce((sum,s)=>sum+(s.end-s.start),0);
    const next=C.collapseSyncedRanges(project,spans);
    checkpoint(
      'collapse_dead_air',
      includeMuted
        ? `Collapsed ${spans.length} dead-air gap${spans.length===1?'':'s'} including muted (${totalSec.toFixed(1)}s)`
        : `Collapsed ${spans.length} dead-air gap${spans.length===1?'':'s'} (${totalSec.toFixed(1)}s)`,
      {count:spans.length,seconds:totalSec,includeMuted}
    );
    project=next;changed();
    toast(includeMuted
      ? `Collapsed ${spans.length} dead-air gap${spans.length===1?'':'s'} including muted (${totalSec.toFixed(1)}s). ⌘Z to undo.`
      : `Collapsed ${spans.length} dead-air gap${spans.length===1?'':'s'} (${totalSec.toFixed(1)}s). ⌘Z to undo.`);
  }catch(e){fail(e);}
}
$('collapseDeadAir').onclick=()=>collapseDeadAir({includeMuted:false});
if($('collapseDeadAirIncludeMuted'))$('collapseDeadAirIncludeMuted').onclick=()=>collapseDeadAir({includeMuted:true});
function finishSingleTrackSilenceRemoval({thresholdDb,keepGap,mode}){
  try{
    const res=C.removeSingleTrackSilences(project,{thresholdDb,keepGap,mode});
    if(!res.count){
      toast(res.usedSpeechDetection
        ?`No non-speech silences longer than ${keepGap.toFixed(2)}s found.`
        :`No silences longer than ${keepGap.toFixed(2)}s found below ${thresholdDb} dB.`);
      return;
    }
    checkpoint('remove_silence',`Removed ${res.count} silence${res.count===1?'':'s'} (${res.removedSeconds.toFixed(1)}s)`,{count:res.count,seconds:res.removedSeconds,thresholdDb,keepGap,mode,usedSpeechDetection:res.usedSpeechDetection});
    project=res.project;
    changed(true);
    toast(`Removed ${res.count} silence${res.count===1?'':'s'} (${res.removedSeconds.toFixed(1)}s). ⌘Z to undo.`);
  }catch(e){fail(e);}
}
function removeSingleTrackSilence(){
  if(busy||arrangementBlocked()||!C.isSingleTrackProject(project))return;
  const thresholdDb=Number($('silenceThresholdDb')?.value);
  const keepGap=Number($('silenceKeepGap')?.value);
  const mode=selectedSilenceMode('silenceMode');
  const targets=silenceTargetSources(false);
  const needsVad=mode!=='amplitude'&&canDetectSpeech()&&targets.some(s=>!(s.speechProbs&&s.speechProbs.length)&&s.path&&!missingSourceIds.has(s.id));
  if(!needsVad){
    finishSingleTrackSilenceRemoval({thresholdDb,keepGap,mode});
    return;
  }
  return (async()=>{
    work('Detecting speech…');
    ui($('progressDetail'),L('Detecting speech with Silero VAD…'));
    try{await ensureSpeechProbsForSources(targets);}finally{finished();}
    finishSingleTrackSilenceRemoval({thresholdDb,keepGap,mode});
  })();
}
if($('removeSilenceBtn'))$('removeSilenceBtn').onclick=removeSingleTrackSilence;
function finishSilenceInPlaceRemoval({thresholdDb,keepGap,mode}){
  try{
    const res=C.removeSilencesInPlace(project,{thresholdDb,keepGap,mode});
    if(!res.count){
      toast(res.usedSpeechDetection
        ?`No non-speech silences longer than ${keepGap.toFixed(2)}s found.`
        :`No silences longer than ${keepGap.toFixed(2)}s found below ${thresholdDb} dB.`);
      return;
    }
    const trackSuffix=res.trackCount===1?'':'s';
    checkpoint('remove_silence_in_place',`Removed ${res.count} silence${res.count===1?'':'s'} in place across ${res.trackCount} track${trackSuffix} (${res.removedSeconds.toFixed(1)}s)`,{count:res.count,trackCount:res.trackCount,seconds:res.removedSeconds,thresholdDb,keepGap,mode,usedSpeechDetection:res.usedSpeechDetection});
    project=res.project;
    changed(true);
    toast(`Removed ${res.count} silence${res.count===1?'':'s'} in place across ${res.trackCount} track${trackSuffix} (${res.removedSeconds.toFixed(1)}s). ⌘Z to undo.`);
  }catch(e){fail(e);}
}
function removeSilenceInPlace(){
  if(busy||arrangementBlocked()||!C.canRemoveSilenceInPlace(project))return;
  const thresholdDb=Number($('silenceInPlaceThresholdDb')?.value);
  const keepGap=Number($('silenceInPlaceKeepGap')?.value);
  const mode=selectedSilenceMode('silenceInPlaceMode');
  const targets=silenceTargetSources(true);
  const needsVad=mode!=='amplitude'&&canDetectSpeech()&&targets.some(s=>!(s.speechProbs&&s.speechProbs.length)&&s.path&&!missingSourceIds.has(s.id));
  if(!needsVad){
    finishSilenceInPlaceRemoval({thresholdDb,keepGap,mode});
    return;
  }
  return (async()=>{
    work('Detecting speech…');
    ui($('progressDetail'),L('Detecting speech with Silero VAD…'));
    try{await ensureSpeechProbsForSources(targets);}finally{finished();}
    finishSilenceInPlaceRemoval({thresholdDb,keepGap,mode});
  })();
}
if($('removeSilenceInPlaceBtn'))$('removeSilenceInPlaceBtn').onclick=removeSilenceInPlace;
if($('silenceInPlaceMode'))$('silenceInPlaceMode').onchange=syncSilenceModeUI;
if($('silenceMode'))$('silenceMode').onchange=syncSilenceModeUI;
function suppressMicBleed(){
  if(busy||arrangementBlocked()||!C.canSuppressMicBleed(project))return;
  const minMarginDb=Number($('bleedMarginDb')?.value);
  const guardSec=Number($('bleedGuardSec')?.value);
  try{
    const res=C.suppressMicBleed(project,{minMarginDb,guardSec});
    if(!res.count){
      toast(`No high-confidence mic bleed found above ${minMarginDb} dB separation.`);
      return;
    }
    const trackSuffix=res.trackCount===1?'':'s';
    const wordSuffix=res.removedWords===1?'':'s';
    const summary=res.removedWords>0
      ?`Suppressed ${res.count} mic bleed segment${res.count===1?'':'s'} across ${res.trackCount} track${trackSuffix} (${res.removedSeconds.toFixed(1)}s, ${res.removedWords} transcript word${wordSuffix} removed)`
      :`Suppressed ${res.count} mic bleed segment${res.count===1?'':'s'} across ${res.trackCount} track${trackSuffix} (${res.removedSeconds.toFixed(1)}s)`;
    checkpoint('suppress_mic_bleed',summary,{count:res.count,trackCount:res.trackCount,seconds:res.removedSeconds,removedWords:res.removedWords,minMarginDb,guardSec,pairIsolation:res.pairIsolation});
    project=res.project;
    changed(true);
    toast(summary+'. ⌘Z to undo.');
  }catch(e){fail(e);}
}
if($('suppressBleedBtn'))$('suppressBleedBtn').onclick=suppressMicBleed;
function setTranscriptHidden(hidden){
  transcriptHidden=Boolean(hidden);
  document.querySelector?.('.workspace')?.classList?.toggle?.('transcript-hidden',transcriptHidden);
  if($('transcriptPanel'))$('transcriptPanel').hidden=transcriptHidden;
  if($('showTranscript'))$('showTranscript').hidden=!transcriptHidden;
  renderTimeline();
}
if($('hideTranscript'))$('hideTranscript').onclick=()=>setTranscriptHidden(true);
if($('showTranscript'))$('showTranscript').onclick=()=>setTranscriptHidden(false);
function setLibraryHidden(hidden){
  libraryHidden=Boolean(hidden);
  document.querySelector?.('.workspace')?.classList?.toggle?.('library-hidden',libraryHidden);
  const lib=document.querySelector?.('.library');
  if(lib)lib.hidden=libraryHidden;
  if($('showLibrary'))$('showLibrary').hidden=!libraryHidden;
  renderTimeline();
}
if($('hideLibrary'))$('hideLibrary').onclick=()=>setLibraryHidden(true);
if($('showLibrary'))$('showLibrary').onclick=()=>setLibraryHidden(false);
if($('cursorSnap')){$('cursorSnap').checked=cursorSnap;$('cursorSnap').onchange=e=>{cursorSnap=Boolean(e.target.checked);scheduleAutoSave(false);};}
if($('segmentMagnet')){$('segmentMagnet').checked=segmentMagnet;$('segmentMagnet').onchange=e=>{segmentMagnet=Boolean(e.target.checked);scheduleAutoSave(false);};}
if($('rippleDelete')){$('rippleDelete').checked=rippleDelete;$('rippleDelete').onchange=e=>{rippleDelete=Boolean(e.target.checked);scheduleAutoSave(false);};}
function openCheatsheetDialog(){
  const dlg=$('cheatsheetDialog');
  if(!dlg)return;
  if(dlg.open){dlg.close();return;}
  I.apply(document);
  dlg.showModal();
}
if($('cheatsheetClose'))$('cheatsheetClose').onclick=()=>$('cheatsheetDialog').close();
function split(){
  if(busy||arrangementBlocked())return;
  const gid=activeCollapsedGroupId();
  if(gid&&collapsedGroupOf(gid)){
    const selSeg=collapsedSegmentById(selectedClip);
    const withinSegment=selSeg?.groupId===gid?selSeg:null;
    const res=C.splitCollapsedGroupAt(project,gid,time,{withinSegment});
    if(!res.splitCount)return;
    checkpoint('split','Split collapsed track at '+fmt(time,true),{groupId:gid,time});
    project=res.project;
    changed(false,{clipsOnly:true});
    return;
  }
  const current=clipById(selectedClip);
  const selectedOnActive=current?.track===activeTrack?current:null;
  const clips=selectedOnActive
    ?(time>selectedOnActive.start+.001&&time<selectedOnActive.start+selectedOnActive.duration-.001?[selectedOnActive]:[])
    :inWindow(timelineIndex(project.clips),activeTrack,time,time).filter(c=>time>c.start+.001&&time<c.start+c.duration-.001);
  if(!clips.length)return;
  checkpoint('split','Split segment at '+fmt(time,true));
  const next=project.clips.slice();
  for(const c of clips)next.splice(next.indexOf(c),1,...C.split([c],c.id,time));
  project={...project,clips:next};
  changed(false,{clipsOnly:true});
}

function setSidebar(mode){
  if(previewPlayback)stop();sidebarMode=mode;renderReview();
}
function selectReviewCut(id){
  if(busy||!project.review?.cuts.some(c=>c.id===id))return;
  stop();selectedReviewId=id;renderReview();renderControls();
}
let lastReviewListRef=null,lastReviewSelectedId=null,lastReviewLang='';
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
  if(lastReviewListRef!==project.review||lastReviewSelectedId!==selectedReviewId||lastReviewLang!==displayLanguage){
    $('reviewList').innerHTML=cuts.map((c,i)=>`<button class="review-item ${c.id===selectedReviewId?'selected':''}" data-review-id="${escape(c.id)}" aria-pressed="${c.id===selectedReviewId}"><span class="review-item-title">${i+1}. ${escape(c.label||L('Selected audio'))}</span><span class="review-item-meta"><span class="review-status ${escape(c.status)}">${escape(L(c.status))}</span><span>${c.ranges.length===1?fmt(c.ranges[0].sourceStart,true)+'–'+fmt(c.ranges[0].sourceEnd,true):L(c.ranges.length+' source spans')}</span></span></button>`).join('');
    lastReviewListRef=project.review||null;lastReviewSelectedId=selectedReviewId;lastReviewLang=displayLanguage;
  }
  const list=$('reviewList'),item=list.querySelector('.review-item.selected');
  if(item){
    const top=item.offsetTop-list.offsetTop;
    if(top<list.scrollTop||top+item.offsetHeight>list.scrollTop+list.clientHeight)list.scrollTop=top;
  }
  const cut=cuts.find(c=>c.id===selectedReviewId);$('reviewDetail').hidden=!cut;
  if(!cut){updateReviewPlayback();return;}
  const info=R.cutInfo(project,cut.id,{skipValidate:true}),first=info.ranges[0],source=first.source||{name:L('Inserted silence')},tMeta=trackOf(first.track);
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
  info=info||R.cutInfo(project,selectedReviewId,{skipValidate:true});const span=info.ranges[0],baseline=project.review.baselineClips.find(c=>c.id===span.clipId),source=span.source||{name:L('Inserted silence'),duration:baseline.duration,peaks:[]};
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
  ctx.beginPath();for(let x=0;x<width;x+=2){const a=Math.floor((start+x/width*length)*pps),b=Math.min(peaks.length,Math.max(a+1,Math.ceil((start+(x+2)/width*length)*pps)));const value=peakMax(peaks,a,b);const amplitude=Math.max(1,Math.min(height*.46,value*height*.46));ctx.moveTo(x+.5,height/2-amplitude);ctx.lineTo(x+.5,height/2+amplitude);}ctx.stroke();
  // The omitted word is absent from the edited transcript. Use original source time.
  const labels=[];
  const srcWords=source.words||[];
  if(srcWords.length){
    let lo=0,hi=srcWords.length;
    while(lo<hi){const mid=(lo+hi)>>1;if(srcWords[mid].end<=start)lo=mid+1;else hi=mid;}
    for(let i=Math.max(0,lo-4);i<srcWords.length;i++){
      const w=srcWords[i];
      if(w.start>=end)break;
      if(w.end<=start)continue;
      const a=Math.max(w.start,start),b=Math.min(w.end,end);
      const focused=w.start<span.sourceEnd&&w.end>span.sourceStart;
      labels.push(`<span class="${focused?'focus':''}" style="left:${(a-start)/length*100}%;width:${(b-a)/length*100}%" title="${escape(w.text)}">${escape(w.text.trim())}</span>`);
    }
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

function timelineViewportWidth(){
  return Math.max(1,$('timelineScroll')?.clientWidth||1000);
}
function normalizeZoomSeconds(sec){
  const raw=Number(sec);
  if(!Number.isFinite(raw)||raw<=0)return DEFAULT_ZOOM_PRESET_SEC;
  const clamped=Math.max(0.1,Math.min(86400,raw));
  return clamped<10?Math.round(clamped*10)/10:Math.round(clamped);
}
function visibleWindowSeconds(sc=scale){
  return timelineViewportWidth()/Math.max(Number(sc)||scale||0.0001,0.0001);
}
function formatZoomSeconds(sec){
  const n=normalizeZoomSeconds(sec);
  const num=n<10?(Number.isInteger(n)?String(n):n.toFixed(1)):String(Math.round(n));
  return L(`${num} sec`);
}
function sliderValueForScale(sc){
  return Math.min(100,Math.max(0,(Math.log2(Math.max(sc,0.0001))+3)/.13));
}
function scaleForSliderValue(v){
  return Math.pow(2,Number(v)*.13-3);
}
function renderZoomPresetButton(){
  const btn=$('zoomPreset');
  if(!btn)return;
  const label=formatZoomSeconds(zoomPresetSeconds);
  if(btn.textContent!==label)btn.textContent=label;
  btn.title=L(`Zoom to ${label} visible window`);
  btn.setAttribute('aria-label',btn.title);
}
function updateZoomReadout(targetScale=scale,sliderVal=null){
  const readout=$('zoomReadout');
  if(!readout)return;
  const sec=normalizeZoomSeconds(visibleWindowSeconds(targetScale));
  const label=formatZoomSeconds(sec);
  readout.dataset.seconds=String(sec);
  readout.textContent=label;
  readout.title=L(`Click to save ${label} to zoom button`);
  readout.setAttribute('aria-label',readout.title);
  const v=sliderVal!=null&&Number.isFinite(Number(sliderVal))?Number(sliderVal):Number($('zoom')?.value);
  if(Number.isFinite(v)){
    const pct=Math.max(12,Math.min(88,v));
    readout.style.left=pct+'%';
  }
}
function showZoomReadout(targetScale=scale,sliderVal=null){
  const readout=$('zoomReadout');
  if(!readout)return;
  updateZoomReadout(targetScale,sliderVal);
  readout.hidden=false;
}
function hideZoomReadout(){
  const readout=$('zoomReadout');
  if(readout)readout.hidden=true;
}
function saveZoomPresetFromReadout(){
  const readout=$('zoomReadout');
  const raw=readout?.dataset?.seconds?Number(readout.dataset.seconds):visibleWindowSeconds(scale);
  zoomPresetSeconds=normalizeZoomSeconds(raw);
  renderZoomPresetButton();
  hideZoomReadout();
  const btn=$('zoomPreset');
  if(btn){
    btn.classList?.add('just-saved');
    clearTimeout(zoomPresetFlashTimer);
    zoomPresetFlashTimer=setTimeout(()=>btn.classList?.remove('just-saved'),750);
  }
  scheduleAutoSave(false);
  toast(`Zoom button set to ${formatZoomSeconds(zoomPresetSeconds)}.`);
}
function setFitScale(){
  pendingZoom=null;
  const duration=timelineIndex(project.clips).duration,scroll=$('timelineScroll');
  scale=duration?Math.max(.002,(scroll.clientWidth-20)/duration):12;
  $('zoom').value=sliderValueForScale(scale);
  syncingHScroll=true;
  scroll.scrollLeft=0;
  syncingHScroll=false;
  hideZoomReadout();
}
function fit(){setFitScale();renderTimeline();}
function zoomToSeconds(seconds=zoomPresetSeconds){
  const targetSec=normalizeZoomSeconds(seconds);
  pendingZoom=null;
  const scroll=$('timelineScroll');
  const oldScale=scale;
  const anchorTime=zoomAnchorTime();
  const anchorViewportX=anchorTime*oldScale-scroll.scrollLeft;
  const inView=anchorViewportX>=0&&anchorViewportX<=scroll.clientWidth;
  const targetViewportX=inView?anchorViewportX:scroll.clientWidth/2;
  scale=Math.min(2048,Math.max(.002,timelineViewportWidth()/targetSec));
  $('zoom').value=sliderValueForScale(scale);
  $('timeline').style.width=timelineWidth()+'px';
  syncingHScroll=true;
  scroll.scrollLeft=Math.max(0,anchorTime*scale-targetViewportX);
  syncingHScroll=false;
  hideZoomReadout();
  renderTimeline({layout:false});
}
function zoomAnchorTime(){
  if(range&&Number.isFinite(range.start)&&Number.isFinite(range.end))return (range.start+range.end)/2;
  const bounds=selected.size?selectionBounds():null;
  if(bounds&&Number.isFinite(bounds.start)&&Number.isFinite(bounds.end))return (bounds.start+bounds.end)/2;
  return Math.max(0,Number.isFinite(time)?time:0);
}
function applyZoom(v){
  const scroll=$('timelineScroll');
  const oldScale=scale;
  const anchorTime=zoomAnchorTime();
  const anchorViewportX=anchorTime*oldScale-scroll.scrollLeft;
  const inView=anchorViewportX>=0&&anchorViewportX<=scroll.clientWidth;
  const targetViewportX=inView?anchorViewportX:scroll.clientWidth/2;
  scale=scaleForSliderValue(v);
  $('timeline').style.width=timelineWidth()+'px';
  syncingHScroll=true;
  scroll.scrollLeft=Math.max(0,anchorTime*scale-targetViewportX);
  syncingHScroll=false;
  if($('zoomReadout')&&!$('zoomReadout').hidden)updateZoomReadout(scale,v);
  renderTimeline({layout:false});
}
async function newProject(){if(busy)return;try{const r=await native('newProject');if(r&&!r.cancelled){stop();projectDir=null;lastSavedAt='';localVol=null;isCloudProject=false;inActiveCloudRoot=true;projectFolderName='';projectLocationDisplay='';currentCloudSync=null;currentProjectKey='';currentLocalMedia=null;cloudConflicts=[];pendingCloudUpdate=null;loadProject(r);refreshRecentProjects();}}catch(e){fail(e);}}
function decodePeaksU16(b64){
  if(typeof b64!=='string'||!b64||typeof atob!=='function')return null;
  const bin=atob(b64),len=bin.length>>1,out=new Float32Array(len);
  for(let i=0;i<len;i++){
    const lo=bin.charCodeAt(i*2),hi=bin.charCodeAt(i*2+1);
    out[i]=(lo|(hi<<8))/65535;
  }
  return out;
}
function unpackBridgeProject(raw){
  if(!raw||!Array.isArray(raw.sources))return raw;
  let changed=false;
  const sources=raw.sources.map(s=>{
    if(!s||(!s.peaksU16&&!s.processedPeaksU16&&!s.speechProbsU8))return s;
    changed=true;
    const next={...s};
    if(next.peaksU16){
      const decoded=decodePeaksU16(next.peaksU16);
      if(decoded)next.peaks=decoded;
      delete next.peaksU16;
    }
    if(next.processedPeaksU16){
      const decoded=decodePeaksU16(next.processedPeaksU16);
      if(decoded)next.processedPeaks=decoded;
      delete next.processedPeaksU16;
    }
    if(next.speechProbsU8){
      const decoded=decodeProbsU8(next.speechProbsU8);
      if(decoded)next.speechProbs=decoded;
      delete next.speechProbsU8;
    }
    return next;
  });
  return changed?{...raw,sources}:raw;
}
function loadProject(r){
  if(!r||r.cancelled)return;
  try{
    const loaded=C.prepareEditorProject(unpackBridgeProject(r.project||r));
    closeWordContextMenu();closeSourceContextMenu();closeSegmentContextMenu();closeTrackContextMenu();closeIPadMoreMenu();cancelPendingLaneClick();cancelTouchPanMomentum();stop();
    monitorState.clear();collapsedTracks.clear();selectedTracks.clear();cutActivityCache.clear();candidateCheckEpoch++;
    clearTimingNotice();
    clearTimeout(autoSaveTimer);saveEpoch++;savedMedia=null;
    pendingHistoryEntry=null;lastSyncDetails=null;pendingSopImport=null;pendingSopAfterModelInstall=null;pendingReplaceDrafts=false;
    recordingState={active:false,paused:false,elapsed:0,level:0,peak:0,inputName:''};
    project=loaded;projectDir=r.directory||null;
    isCloudProject=Boolean(r.isCloud);
    inActiveCloudRoot=typeof r.inActiveCloudRoot==='boolean'?r.inActiveCloudRoot:Boolean(r.isCloud);
    projectFolderName=typeof r.projectFolderName==='string'?r.projectFolderName:'';
    projectLocationDisplay=typeof r.projectLocationDisplay==='string'?r.projectLocationDisplay:'';
    currentCloudSync=r.cloudSync||loaded.cloudSync||null;
    currentProjectKey=r.projectKey||'';
    currentLocalMedia=r.localMedia||null;
    cloudConflicts=Array.isArray(r.conflicts)?r.conflicts:[];
    pendingCloudUpdate=null;
    if(Array.isArray(r.missingSourceIds)){
      missingSourceIds=new Set(r.missingSourceIds);
    }else if(Array.isArray(r.missingFiles)&&r.missingFiles.length){
      const missingPaths=new Set(r.missingFiles);
      missingSourceIds=new Set(loaded.sources.filter(s=>missingPaths.has(s.path)||missingPaths.has(s.name)).map(s=>s.id));
    }else{
      missingSourceIds=new Set();
    }
    // ProjectStore.load hydrates directory manifests from cache/peaks and transcripts/,
    // or regenerates missing entries. Standalone files must seed a new cache.
    if(r.project&&projectDir&&loaded.version===3&&!r.missingProcessedCache){
      const missingTranscriptNames=new Set(Array.isArray(r.missingTranscripts)?r.missingTranscripts:[]);
      const excludeWordsIds=new Set(loaded.sources.filter(s=>missingTranscriptNames.has(s.name)||missingTranscriptNames.has(s.id)).map(s=>s.id));
      rememberSavedMedia(loaded,projectDir,{excludePeaksIds:missingSourceIds,excludeWordsIds});
    }
    lastSavedAt=loaded.updatedAt?formatClock(loaded.updatedAt):'';
    localVol=null;selectedReviewId=null;sidebarMode=project.review?'review':'transcript';
    const state=loaded.uiState||{};
    speakerFilter=state.speakerFilter||'all';
    filterLabels=Array.isArray(state.filterLabels)?new Set(state.filterLabels):new Set();
    if($('search'))$('search').value='';
    autoSaveErrorNotified=false;
    undoStack=[];redoStack=[];clearSelection();
    clipGainSnapshot=null;trackGainSnapshot=null;
    time=Number.isFinite(state.time)?state.time:0;
    activeSource=project.sources[0]?.id;copiedClip=null;
    activeTrack=Number.isInteger(state.activeTrack)?state.activeTrack:(tracksList()[0]?.id??0);
    activeLaneKey=typeof state.activeLaneKey==='string'&&visualLanes().some(l=>l.laneKey===state.activeLaneKey)?state.activeLaneKey:laneKeyForTrack(activeTrack);
    transcriptHidden=typeof state.transcriptHidden==='boolean'?state.transcriptHidden:(isIPad()&&(window.innerWidth||1024)<=960);
    document.querySelector?.('.workspace')?.classList?.toggle?.('transcript-hidden',transcriptHidden);
    if($('transcriptPanel'))$('transcriptPanel').hidden=transcriptHidden;
    if($('showTranscript'))$('showTranscript').hidden=!transcriptHidden;
    libraryHidden=typeof state.libraryHidden==='boolean'?state.libraryHidden:isIPad();
    document.querySelector?.('.workspace')?.classList?.toggle?.('library-hidden',libraryHidden);
    const libPanel=document.querySelector?.('.library');
    if(libPanel)libPanel.hidden=libraryHidden;
    if($('showLibrary'))$('showLibrary').hidden=!libraryHidden;
    cursorSnap=state.cursorSnap!==false;
    segmentMagnet=state.segmentMagnet!==false;
    rippleDelete=state.rippleDelete!==false;
    zoomPresetSeconds=Number.isFinite(state.zoomPresetSeconds)&&state.zoomPresetSeconds>0?normalizeZoomSeconds(state.zoomPresetSeconds):DEFAULT_ZOOM_PRESET_SEC;
    if($('cursorSnap'))$('cursorSnap').checked=cursorSnap;
    if($('segmentMagnet'))$('segmentMagnet').checked=segmentMagnet;
    if($('rippleDelete'))$('rippleDelete').checked=rippleDelete;
    renderZoomPresetButton();
    hideZoomReadout();
    renderedTracksSignature='';renderedLabelsSignature='';
    setDirty(false);setFitScale();render();
    renderCloudSyncStatus();
    renderCloudSyncBanner();
    renderIPadLocalAudioBanner();
    renderIPadToolbar();
    if(!project.sources.length&&!project.clips.length)refreshRecentProjects();
    if(r.missingTranscripts?.length)toast('Some transcripts could not be loaded: '+r.missingTranscripts.join(', ')+'. Check that cloud files in transcripts/ have finished syncing.');
    else if(r.missingFiles?.length)toast(isIPad()?`Save a local audio copy on this iPad (${r.missingFiles.length} missing) to enable playback.`:`Missing audio files (${r.missingFiles.length}). Click "Locate missing audio…" to relink them.`);
    else if(r.relocatedFiles?.length)toast(r.relocatedFiles.length===1?'Relocated 1 audio file automatically.':`Relocated ${r.relocatedFiles.length} audio files automatically.`);
    else if(r.missingProcessedCache)toast('Preprocessed audio cache is missing. Run Preprocess again if needed.');
  }catch(e){fail(e);}
}
function modelSize(bytes){return bytes>=1e9?(bytes/1e9).toFixed(2)+' GB':Math.round(bytes/1e6)+' MB';}
function rememberModelStatus(status){
  if(status&&status.supported===false){modelStatus=status;return;}
  if(!Array.isArray(status?.models)||!status.models.length)throw Error(L('The model list is unavailable. Reopen the app and try again.'));
  modelStatus=status;
  const selected=status.models.find(m=>m.id===status.model);
  ui($('modelManage'),'Model: '+L(selected?.label||status.model)+' ▾');
}
function modelPartialPercent(model){return !model?.installed&&model?.partialBytes>0&&model?.bytes>0?Math.min(99,Math.max(1,Math.floor(model.partialBytes/model.bytes*100))):0;}
function modelOptionText(m){const pct=modelPartialPercent(m);return escape(L(m.label))+' · '+modelSize(m.bytes)+' · '+(m.installed?L('Installed'):pct?L(`Partially downloaded (${pct}%)`):L('Not downloaded'));}
function updateModelDialogCopy(){
  const draft=modelStatus?.engine==='tinyasr'||isDraftTranscriptionPlatform();
  if($('modelDialogIntro'))ui($('modelDialogIntro'),draft
    ?'Fast offline draft models run locally on your iPad. Replace with Whisper on your Mac anytime.'
    :'All models support Chinese and English. Transcription stays on your Mac.');
  if($('modelDialogRetention'))ui($('modelDialogRetention'),draft
    ?'Downloaded draft models stay on this iPad when you update the app. Switching models keeps your other downloads.'
    :'Downloaded models and your choice stay on this Mac when you update the app. Switching models keeps your other downloads.');
  if($('modelDialogTiming'))ui($('modelDialogTiming'),draft
    ?'Draft transcripts focus on fast browsing and rough edits. Replace with Whisper on Mac before bulk filler removal.'
    :'Smaller models may miss more words. Listen before using transcript timing to cut audio.');
}
function renderModelChoice(){
  const model=modelStatus?.models.find(m=>m.id===modelChoice);if(!model)return;
  const pct=modelPartialPercent(model);
  updateModelDialogCopy();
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
  if(busy||!canTranscribe())return;
  const draftPlatform=isDraftTranscriptionPlatform();
  if(!sourceId&&C.isMultiSpeaker(project)){
    const speakerSources=tracksList().filter(t=>t.role==='speaker').map(t=>project.sources.find(s=>s.id===t.sourceId)).filter(Boolean);
    const pendingSources=speakerSources.filter(s=>!s.words?.length||(!draftPlatform&&C.isDraftTranscript(s)));
    const queue=pendingSources.length?pendingSources:(speakerSources.filter(s=>s.id===activeSource).length?[project.sources.find(s=>s.id===activeSource)]:speakerSources.slice(0,1));
    if(!queue.length)return;
    try{
      const status=await native('modelStatus');rememberModelStatus(status);
      if(status.supported===false){toast('Transcription runs on Mac. Transcribe on your Mac and transcripts sync automatically over iCloud.');return;}
      if(!status.installed){await showModels(queue[0].id,status);return;}
      for(let i=0;i<queue.length;i++){
        const cur=project.sources.find(src=>src.id===queue[i].id)||queue[i];
        activeSource=cur.id;
        const replacingDraft=!draftPlatform&&C.isDraftTranscript(cur);
        await runTranscription(cur,status.model,queue.length>1?` (${i+1}/${queue.length})`:'',{replacingDraft});
      }
    }catch(e){fail(e);}
    return;
  }
  const s=project.sources.find(s=>s.id===(sourceId||activeSource))||project.sources.find(s=>!s.words?.length||(!draftPlatform&&C.isDraftTranscript(s)))||project.sources[0];if(!s)return;
  activeSource=s.id;
  try{
    const status=await native('modelStatus');rememberModelStatus(status);
    if(status.supported===false){toast('Transcription runs on Mac. Transcribe on your Mac and transcripts sync automatically over iCloud.');return;}
    if(!status.installed){await showModels(s.id,status);return;}
    const replacingDraft=!draftPlatform&&C.isDraftTranscript(s);
    await runTranscription(s,status.model,'',{replacingDraft});
  }catch(e){fail(e);}
}
async function replaceDraftTranscriptsWithWhisper(modelOverride=null){
  if(busy||!canTranscribe()||isDraftTranscriptionPlatform())return;
  const drafts=C.draftTranscriptSources(project);
  if(!drafts.length)return;
  let chosenModel=modelOverride;
  try{
    const status=await native('modelStatus');rememberModelStatus(status);
    if(status.supported===false)return;
    if(!chosenModel&&!status.installed){
      pendingReplaceDrafts=true;
      await showModels(drafts[0].id,status);
      return;
    }
    chosenModel=chosenModel||status.model;
  }catch(e){fail(e);return;}
  let replaced=0;
  for(let i=0;i<drafts.length;i++){
    const cur=project.sources.find(src=>src.id===drafts[i].id);
    if(!cur)continue;
    activeSource=cur.id;
    const ok=await runTranscription(cur,chosenModel,drafts.length>1?` (${i+1}/${drafts.length})`:'',{replacingDraft:true,silentToast:drafts.length>1});
    if(ok)replaced++;
    else if(replaced<i)break;
  }
  if(drafts.length>1&&replaced>0){
    toast(replaced===1
      ?'Replaced 1 draft transcript with Whisper. Timeline edits and word locks were kept.'
      :`Replaced ${replaced} draft transcripts with Whisper. Timeline edits and word locks were kept.`);
  }
}
async function runTranscription(s,model=modelStatus?.model,suffix='',{replacingDraft=false,silentToast=false}={}){
  const cur=project.sources.find(src=>src.id===s.id)||s;
  work((replacingDraft?'Replacing draft transcript: ':'Transcribing ')+cur.name+suffix,true);
  try{
    const activeRanges=C.sourceActiveRanges(project,cur.id);
    const r=await native('transcribe',{
      model,
      source:{id:cur.id,name:cur.name,path:cur.path,duration:cur.duration,...(Number.isInteger(cur.channelIndex)?{channelIndex:cur.channelIndex}:{})},
      ...(activeRanges?{activeRanges}:{})
    });
    const result=r.words||[];
    if(!result.length){toast('No speech was detected in this recording.');return false;}
    const updated=applyTranscriptResultToSource(cur,r);
    const action=replacingDraft?'replace_draft_transcript':'transcribe';
    const summary=(replacingDraft?'Replaced draft transcript for ':'Transcribed ')+cur.name;
    checkpoint(action,summary,{sourceId:cur.id,model:updated.transcriptionModel,engine:updated.transcriptionEngine,quality:updated.transcriptionQuality,words:result.length});
    project={...project,sources:project.sources.map(src=>src.id===cur.id?updated:src)};
    changed(true);
    if(!silentToast){
      if(replacingDraft){
        toast('Replaced draft transcript with Whisper. Timeline edits and word locks were kept.');
      }else if(C.isDraftTranscript(updated)){
        toast('Draft transcript ready. Replace with Whisper on your Mac for full accuracy and filler words.');
      }else{
        toast('Transcript ready. Listen to the highlighted filler candidates before deleting.');
      }
    }
    return true;
  }catch(e){fail(e,true);return false;}finally{finished();}
}
function setPlaybackRate(nextRate){
  const raw=Number(nextRate);
  const clamped=Number.isFinite(raw)?Math.max(0.5,Math.min(2.0,Math.round(raw*10)/10)):1.0;
  $('rate').value=String(clamped);
  if($('rateValue'))$('rateValue').textContent=clamped.toFixed(1)+'×';
  if(playing||playPending){
    native('setRate',{rate:clamped}).catch(()=>{
      if(previewPlayback)playReview(previewPlayback.mode);
      else{stop();play();}
    });
  }
  return clamped;
}
$('import').onclick=$('emptyImport').onclick=importAudio;$('importMusic').onclick=importMusic;
$('play').onclick=play;$('back').onclick=()=>seek(time-15);$('forward').onclick=()=>seek(time+30);
$('rate').oninput=()=>setPlaybackRate($('rate').value);
$('rate').onchange=()=>setPlaybackRate($('rate').value);
$('rate').ondblclick=()=>setPlaybackRate(1.0);
if($('rateValue'))$('rateValue').textContent=(Number($('rate').value)||1).toFixed(1)+'×';
$('zoom').onpointerdown=()=>showZoomReadout(scale,$('zoom').value);
$('zoom').oninput=e=>{const v=e.target.value;zoom(v);showZoomReadout(scaleForSliderValue(v),v);};
$('zoom').onchange=e=>showZoomReadout(scaleForSliderValue(e.target.value),e.target.value);
$('zoomOut').onclick=()=>{ $('zoom').value=Math.max(0,Number($('zoom').value)-8);zoom($('zoom').value);showZoomReadout(scaleForSliderValue($('zoom').value),$('zoom').value);};
$('zoomIn').onclick=()=>{$('zoom').value=Math.min(100,Number($('zoom').value)+8);zoom($('zoom').value);showZoomReadout(scaleForSliderValue($('zoom').value),$('zoom').value);};
$('fit').onclick=fit;
if($('zoomPreset'))$('zoomPreset').onclick=()=>zoomToSeconds(zoomPresetSeconds);
if($('zoomReadout'))$('zoomReadout').onclick=saveZoomPresetFromReadout;
$('sources').onclick=e=>{const el=e.target.closest('[data-source]');if(!el)return;activeSource=el.dataset.source;if(e.target.closest('[data-add]')){const raw=e.target.closest('[data-add]').dataset.add;addSource(activeSource,raw==='music'?'music':raw==='voice'?'voice':Number(raw));}else if(e.target.closest('[data-transcribe]'))transcribe(activeSource);renderSources();};
async function openCurrentProject(){if(busy)return;try{stop();const r=await native('openProject');if(r)loadProject(r);}catch(e){fail(e);}}
function updateIPadSaveAsConfirmLabel(){
  const btn=$('ipadSaveAsConfirm');
  if(!btn)return;
  const pick=$('ipadSaveAsDestPickFolder')?.checked;
  ui(btn,pick?'Choose Folder & Save…':'Save to iCloud');
}
async function openIPadSaveAsDialog(){
  if(busy||recordingState.active)return;
  if(isNative){
    try{
      const status=await native('cloudStatus',{sources:project.sources});
      if(status?.cloudRoot)cloudRootInfo=status.cloudRoot;
      if(typeof status?.isCloud==='boolean')isCloudProject=status.isCloud;
      if(typeof status?.inActiveCloudRoot==='boolean')inActiveCloudRoot=status.inActiveCloudRoot;
      if(typeof status?.projectFolderName==='string')projectFolderName=status.projectFolderName;
      if(typeof status?.projectLocationDisplay==='string')projectLocationDisplay=status.projectLocationDisplay;
    }catch(_){}
  }
  const untitled=new Set(['','Untitled episode','未命名节目','Untitled podcast']);
  const curName=(project.name||'').trim();
  if($('ipadSaveAsName'))$('ipadSaveAsName').value=untitled.has(curName)?'':curName;
  const cloudAvailable=Boolean(cloudRootInfo?.available);
  if($('ipadSaveAsCloudRootPath')){
    $('ipadSaveAsCloudRootPath').textContent=cloudAvailable
      ?(cloudRootInfo.displayPath||L('iCloud Drive / Two Of Coins Studio'))
      :L('iCloud Drive is unavailable. Choose a folder in Files instead.');
  }
  if($('ipadSaveAsDestCloudRoot')){
    $('ipadSaveAsDestCloudRoot').disabled=!cloudAvailable;
    $('ipadSaveAsDestCloudRoot').checked=cloudAvailable;
  }
  if($('ipadSaveAsDestPickFolder')){
    $('ipadSaveAsDestPickFolder').checked=!cloudAvailable;
  }
  if($('ipadSaveAsCurrentLoc')){
    if(projectLocationDisplay){
      $('ipadSaveAsCurrentLoc').hidden=false;
      $('ipadSaveAsCurrentLoc').textContent=`${L('Current folder')}: ${projectLocationDisplay}`;
    }else{
      $('ipadSaveAsCurrentLoc').hidden=true;
      $('ipadSaveAsCurrentLoc').textContent='';
    }
  }
  updateIPadSaveAsConfirmLabel();
  I.apply($('ipadSaveAsDialog'));
  $('ipadSaveAsDialog')?.showModal?.();
}
async function confirmIPadSaveAs(){
  const rawName=($('ipadSaveAsName')?.value||'').trim();
  const destination=$('ipadSaveAsDestPickFolder')?.checked?'pickFolder':'cloudRoot';
  $('ipadSaveAsDialog')?.close?.();
  await saveCurrentProject(true,{projectName:rawName||project.name||L('Untitled episode'),destination});
}
async function saveCurrentProject(saveAs=false,saveAsOptions=null){
  if(busy)return;
  if(saveAs&&isIPad()&&!saveAsOptions){
    await openIPadSaveAsDialog();
    return;
  }
  try{
    const payload=serializableProjectPayload(project,{omitCachedPeaks:!saveAs});
    saveEpoch++;savedMedia=null;
    const req={project:payload,uiState:currentUiState(),historyEntry:pendingHistoryEntry,syncDetails:lastSyncDetails,saveAs};
    if(saveAsOptions&&typeof saveAsOptions==='object'){
      if(saveAsOptions.projectName)req.projectName=saveAsOptions.projectName;
      if(saveAsOptions.destination)req.destination=saveAsOptions.destination;
    }
    const r=await native('saveProject',req);
    if(r&&!r.cancelled){
      if(r.directory)projectDir=r.directory;
      if(typeof r.isCloud==='boolean')isCloudProject=r.isCloud;
      if(typeof r.inActiveCloudRoot==='boolean')inActiveCloudRoot=r.inActiveCloudRoot;
      if(typeof r.projectFolderName==='string')projectFolderName=r.projectFolderName;
      if(typeof r.projectLocationDisplay==='string')projectLocationDisplay=r.projectLocationDisplay;
      if(r.cloudRoot)cloudRootInfo=r.cloudRoot;
      if(r.projectKey)currentProjectKey=r.projectKey;
      if(r.localMedia)currentLocalMedia=r.localMedia;
      let nextProject=project;
      if(r.name)nextProject={...nextProject,name:r.name};
      if(r.cloudSync){
        currentCloudSync=r.cloudSync;
        nextProject={...nextProject,cloudSync:r.cloudSync};
      }
      if(r.remappedProcessedPaths&&typeof r.remappedProcessedPaths==='object'){
        const remap=r.remappedProcessedPaths;
        nextProject={
          ...nextProject,
          sources:nextProject.sources.map(s=>remap[s.id]?{...s,processedPath:remap[s.id]}:s)
        };
        if(nextProject.audioProcessing?.perSource){
          const nextPerSource={...nextProject.audioProcessing.perSource};
          for(const [sid,newPath] of Object.entries(remap)){
            if(nextPerSource[sid])nextPerSource[sid]={...nextPerSource[sid],processedPath:newPath};
          }
          nextProject={...nextProject,audioProcessing:{...nextProject.audioProcessing,perSource:nextPerSource}};
        }
      }
      project=nextProject;
      if(projectDir)rememberSavedMedia(project,projectDir);
      autoSaveErrorNotified=false;
      lastSavedAt=formatClock(r.savedAt)||lastSavedAt;
      pendingHistoryEntry=null;lastSyncDetails=null;pendingSopImport=null;pendingSopAfterModelInstall=null;pendingReplaceDrafts=false;
      recordingState={active:false,paused:false,elapsed:0,level:0,peak:0,inputName:''};
      setDirty(false);
      renderIPadToolbar();
      renderCloudSyncStatus();
      if($('cloudSyncDialog')?.open)renderCloudSyncDialogContent();
      refreshRecentProjects();
      if(saveAs&&r.projectLocationDisplay){
        toast(`Saved project to ${r.projectLocationDisplay}.`);
      }else{
        toast('Project saved. Keep the original recordings in their current locations.');
      }
    }
  }catch(e){fail(e);}
}
async function relinkMissingAudio(){
  if(busy||!project.sources.length)return;
  const useLocalVault=Boolean(appCapabilities.localAudioVault);
  if(useLocalVault)work('Copying source audio to iPad');
  try{
    const action=useLocalVault?'copySourcesToLocalVault':'relinkSources';
    const r=await native(action,{sources:project.sources,directory:projectDir});
    if(!r||r.cancelled)return;
    const resolved=r.resolved||{};
    const relinkedCount=Number(r.relinkedCount)||Object.keys(resolved).length;
    if(r.localMedia)currentLocalMedia=r.localMedia;
    if(relinkedCount>0){
      project={
        ...project,
        sources:project.sources.map(s=>{
          const patch=resolved[s.id];
          if(!patch)return s;
          const next={...s,path:patch.path};
          if(patch.canonicalPath)next.canonicalPath=patch.canonicalPath;
          if(patch.canonicalRelativePath)next.canonicalRelativePath=patch.canonicalRelativePath;
          if(patch.localCopyCached!==undefined)next.localCopyCached=patch.localCopyCached;
          if(patch.relativePath)next.relativePath=patch.relativePath;
          if(patch.fileSize!=null)next.fileSize=patch.fileSize;
          if(patch.modifiedAt)next.modifiedAt=patch.modifiedAt;
          if(Array.isArray(patch.peaks)&&patch.peaks.length)next.peaks=patch.peaks;
          return next;
        })
      };
      missingSourceIds=new Set(Array.isArray(r.remainingMissingIds)?r.remainingMissingIds:[]);
      cutActivityCache.clear();
      if(!useLocalVault)setDirty(true);
      render();
      renderIPadLocalAudioBanner();
      renderCloudSyncStatus();
      if($('cloudSyncDialog')?.open)renderCloudSyncDialogContent();
      if(!useLocalVault)scheduleAutoSave(true);
      if(useLocalVault){
        if(missingSourceIds.size===0){
          toast(relinkedCount===1?'Saved 1 local audio copy on this iPad.':`Saved ${relinkedCount} local audio copies on this iPad.`);
        }else{
          toast(`Saved ${relinkedCount} local audio copies; ${missingSourceIds.size} still needed.`);
        }
      }else if(missingSourceIds.size===0){
        toast(relinkedCount===1?'Relinked 1 audio file.':`Relinked ${relinkedCount} audio files.`);
      }else{
        toast(`Relinked ${relinkedCount} audio files; ${missingSourceIds.size} still missing.`);
      }
    }else{
      toast('No matching audio files were found in the selected location.');
    }
  }catch(e){fail(e);}finally{if(useLocalVault)finished();}
}
if($('relinkAudioBtn'))$('relinkAudioBtn').onclick=relinkMissingAudio;
$('recentProjectsList').onclick=async e=>{
  const btn=e.target.closest('[data-recent-path]');if(!btn||busy)return;
  try{stop();const r=await native('openProjectAtPath',{path:btn.dataset.recentPath});if(r)loadProject(r);}catch(e){fail(e);}
};
let hideExportAckPrompt=false;
let pendingExportPayload=null;
async function runExportAudio(payload){
  stop();work('Exporting your episode');
  try{const r=await native('exportAudio',payload);if(r?.path)toast('Export complete: '+r.path);}
  catch(e){fail(e);}finally{finished();}
}
function openExportDialog(){if(!busy&&project.clips.length){renderControls();$('exportDialog').showModal();}}
$('exportCancel').onclick=()=>$('exportDialog').close();$('exportConfirm').onclick=async()=>{if(project.review?.cuts.some(c=>c.status==='pending')){toast('Approve or restore pending cuts before exporting.');return;}const exportClips=C.renderableClips(project,{forExport:true});if(!exportClips.length){toast('No unmuted tracks are selected for export.');return;}const payload={sources:sourcePayloads(),clips:exportClips,tracks:C.renderableTracks(project,{forExport:true}),format:document.querySelector('[name="format"]:checked').value,name:project.name};$('exportDialog').close();if(!hideExportAckPrompt&&$('exportAckDialog')){pendingExportPayload=payload;if($('exportAckDontShow'))$('exportAckDontShow').checked=false;$('exportAckDialog').showModal();return;}await runExportAudio(payload);};
if($('exportAckDialog')){$('exportAckDialog').addEventListener?.('cancel',e=>e.preventDefault());$('exportAckDialog').oncancel=e=>{e?.preventDefault?.();return false;};}
if($('exportAckConfirm'))$('exportAckConfirm').onclick=async()=>{const dontShow=Boolean($('exportAckDontShow')?.checked);if(dontShow){hideExportAckPrompt=true;if(isNative){try{await native('setExportAckHidden',{hidden:true});}catch(_){}}}const payload=pendingExportPayload;pendingExportPayload=null;$('exportAckDialog').close();if(payload)await runExportAudio(payload);};
$('exportSubtitles').onclick=async()=>{
  if(busy||!words.length)return;
  if(project.review?.cuts.some(c=>c.status==='pending')){toast('Approve or restore pending cuts before exporting.');return;}
  const format=$('subtitleFormat').value||'txt';
  work('Exporting subtitles');
  try{
    const text=C.exportSubtitles(chronologicalIndex().list,format,C.isMultiSpeaker(project)?tracksList():null);
    const result=await native('exportSubtitles',{name:project.name,format,text});
    if(result?.path)toast('Export complete: '+result.path);
  }catch(e){fail(e);}finally{finished();}
};
$('transcribe').onclick=()=>transcribe();
if($('replaceDraftTranscriptBtn'))$('replaceDraftTranscriptBtn').onclick=()=>replaceDraftTranscriptsWithWhisper();
$('modelManage').onclick=()=>showModels();
$('modelChoice').onchange=()=>{modelChoice=$('modelChoice').value;renderModelChoice();};
$('modelDialog').onclose=()=>{pendingTranscribe=null;pendingSopAfterModelInstall=null;pendingReplaceDrafts=false;};
$('modelCancel').onclick=()=>{pendingTranscribe=null;pendingSopAfterModelInstall=null;pendingReplaceDrafts=false;$('modelDialog').close();};
$('toast').onclick=()=>{clearTimeout(toastTimer);$('toast').hidden=true;};
$('modelInstall').onclick=async()=>{
  if(busy)return;
  const model=modelStatus?.models.find(m=>m.id===modelChoice);if(!model)return;
  const sourceId=pendingTranscribe;const sopResume=pendingSopAfterModelInstall;const replaceResume=pendingReplaceDrafts;
  pendingTranscribe=null;pendingSopAfterModelInstall=null;pendingReplaceDrafts=false;modelError='';$('modelError').hidden=true;$('modelDialog').close();
  work(model.installed?'Selecting transcription model':'Downloading '+model.label,true);
  try{
    if(!model.installed)await native('installModel',{model:model.id});
    rememberModelStatus(await native('selectModel',{model:model.id}));finished();
    if(sopResume){
      await runInitialSopTranscribeAndMute({modelOverride:model.id,summaryParts:sopResume.summaryParts||[]});
      return;
    }
    if(replaceResume){
      await replaceDraftTranscriptsWithWhisper(model.id);
      return;
    }
    const source=project.sources.find(s=>s.id===sourceId);
    if(source){
      const replacingDraft=!isDraftTranscriptionPlatform()&&C.isDraftTranscript(source);
      await runTranscription(source,model.id,'',{replacingDraft});
    }else toast(model.label+' selected. Your other downloaded models are kept.');
  }catch(e){
    if(!isCancelled(e)){modelError=e.message;if(isNative)native('modelStatus').then(rememberModelStatus).catch(()=>{});}
    fail(e,true);
  }finally{finished();}
};
if($('sopModeAuto'))$('sopModeAuto').onchange=updateSopSetupModeUI;
if($('sopModeManual'))$('sopModeManual').onchange=updateSopSetupModeUI;
if($('sopSetupCancel'))$('sopSetupCancel').onclick=()=>{pendingSopImport=null;$('sopSetupDialog')?.close?.();};
if($('sopSetupDialog'))$('sopSetupDialog').onclose=()=>{pendingSopImport=null;};
if($('sopSetupConfirm'))$('sopSetupConfirm').onclick=async()=>{
  if(busy||!pendingSopImport)return;
  const {sources,plan}=pendingSopImport;
  const manual=Boolean($('sopModeManual')?.checked);
  pendingSopImport=null;
  $('sopSetupDialog')?.close?.();
  if(manual){
    work('Importing audio');
    try{await applyManualImportSources(sources);}catch(e){fail(e);}finally{finished();}
    return;
  }
  await runInitialImportSop(sources,plan);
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
 if(clips.length===project.clips.length&&clips.every((c,i)=>c===project.clips[i]||JSON.stringify(c)===JSON.stringify(project.clips[i])))return false;
 try{C.validate({...project,clips});}catch(e){fail(e);return false;}
 checkpoint(action,summary);project={...project,clips};setDirty();time=Math.min(time,timelineIndex(project.clips).duration);clearSelection();indexTimeline();
 if(Array.isArray(id)||id instanceof Set)setSelectedClips(id);else setSingleSelectedClip(id);
 renderTranscript({edit:true});renderTimeline();scheduleAutoSave(false);return true;
}
function copySegment(){if(busy)return;const c=clipById(selectedClip);if(!c)return;copiedClip={...c};renderControls();toast('Segment copied. Place the playhead, choose a track, then paste.');}
function pasteSegment(){if(busy||!copiedClip||arrangementBlocked())return;try{const clips=C.pasteClip(project.clips,copiedClip,time,activeTrack,syncEditOptions()),added=clips.find(c=>!project.clips.some(old=>old.id===c.id));commitClips(clips,added?.id);}catch(e){fail(e);}}
function updateActiveTrackClasses(){
  const selectedSegmentLanes=new Set();
  for(const u of selectedUnits())selectedSegmentLanes.add(u.laneKey);
  const labelRows=[...document.querySelectorAll('[data-track-label]'),...document.querySelectorAll('[data-group-label]')];
  for(const row of labelRows){
    const lk=row.dataset.laneKey||(row.dataset.groupLabel?'group:'+row.dataset.groupLabel:row.dataset.trackLabel);
    row.classList?.toggle?.('active-track',lk===activeLaneKey);
    row.classList?.toggle?.('selected-track',selectedSegmentLanes.has(lk));
    row.classList?.toggle?.('track-selected',selectedTracks.has(lk));
  }
  for(const lane of document.querySelectorAll('.lane')){
    const lk=lane.dataset.laneKey||(lane.dataset.collapsedGroup?'group:'+lane.dataset.collapsedGroup:lane.dataset.track);
    lane.classList?.toggle?.('active-track',lk===activeLaneKey);
    lane.classList?.toggle?.('selected-track',selectedSegmentLanes.has(lk));
  }
}
function setActiveLane(laneKey,{scrollIntoView=false}={}){
  const lanes=visualLanes();
  const target=lanes.find(l=>l.laneKey===String(laneKey)||l.id===laneKey);
  if(!target)return;
  const nextTrack=target.kind==='collapsed-group'?target.group.trackIds[0]:target.id;
  const changedLane=activeLaneKey!==target.laneKey||activeTrack!==nextTrack;
  activeLaneKey=target.laneKey;
  activeTrack=nextTrack;
  if(changedLane){
    if(selectedClips.size<=1&&selectedClip){
      const unit=selectedUnits([selectedClip])[0];
      if(unit&&unit.laneKey!==activeLaneKey)setSingleSelectedClip(null);
    }
    renderTimeline();
  }else{
    updateActiveTrackClasses();
    renderControls();
  }
  if(scrollIntoView){
    const laneSel=target.kind==='collapsed-group'?`.lane[data-collapsed-group="${target.groupId}"]`:`.lane[data-track="${target.id}"]`;
    const rowSel=target.kind==='collapsed-group'?`[data-collapsed-group="${target.groupId}"]`:`[data-track-label="${target.id}"]`;
    document.querySelector?.(laneSel)?.scrollIntoView?.({block:'nearest'});
    document.querySelector?.(rowSel)?.scrollIntoView?.({block:'nearest'});
  }
}
function setActiveTrack(trackId,{scrollIntoView=false}={}){
  setActiveLane(typeof trackId==='number'?laneKeyForTrack(trackId):String(trackId),{scrollIntoView});
}
function collapseSelectedTracks(rawKeys=null){
  if(busy||arrangementBlocked())return false;
  const keys=Array.isArray(rawKeys)?rawKeys:[...selectedTracks];
  if(keys.length<2){toast('Select at least two tracks to collapse.');return false;}
  try{
    const res=C.collapseTrackGroup(project,keys);
    checkpoint('collapse_tracks',`Collapsed ${res.group.trackIds.length} tracks into "${res.group.name}"`,{groupId:res.groupId,trackIds:res.group.trackIds,name:res.group.name});
    project=res.project;
    selectedTracks.clear();
    if(localVol&&res.group.trackIds.includes(localVol.trackId))localVol=null;
    monitorState.clear();
    activeLaneKey='group:'+res.groupId;
    activeTrack=res.group.trackIds[0];
    renderedTracksSignature='';
    renderedLabelsSignature='';
    changed(false);
    toast(`Collapsed ${res.group.trackIds.length} tracks into "${res.group.name}". Right-click the track to expand.`);
    return true;
  }catch(e){fail(e);return false;}
}
function expandCollapsedTrackGroup(groupId){
  if(busy||arrangementBlocked())return false;
  const group=collapsedGroupOf(groupId);
  if(!group)return false;
  try{
    const res=C.expandTrackGroup(project,groupId);
    checkpoint('expand_tracks',`Expanded "${group.name}" into ${res.trackIds.length} tracks`,{groupId,trackIds:res.trackIds,name:group.name});
    project=res.project;
    selectedTracks.clear();
    collapsedTracks.delete('group:'+groupId);
    if(localVol?.groupId===groupId)localVol=null;
    monitorState.delete('group:'+groupId);
    activeTrack=res.trackIds[0]??(tracksList().find(t=>t.role!=='reference')?.id??0);
    activeLaneKey=laneKeyForTrack(activeTrack);
    renderedTracksSignature='';
    renderedLabelsSignature='';
    changed(false);
    toast(`Expanded "${group.name}" back to ${res.trackIds.length} separate tracks. All edits preserved.`);
    return true;
  }catch(e){fail(e);return false;}
}
if($('collapseSelectedTracksBtn'))$('collapseSelectedTracksBtn').onclick=()=>collapseSelectedTracks();
$('speakerFilter').onchange=e=>{speakerFilter=e.target.value;clearSelection();renderTranscript();};
$('trackLabels').onclick=e=>{
  if(busy)return;
  const collapseSelBtn=e.target.closest?.('[data-collapse-selected-tracks]');
  if(collapseSelBtn){collapseSelectedTracks();return;}
  const expandGrpBtn=e.target.closest?.('[data-expand-group]');
  if(expandGrpBtn){expandCollapsedTrackGroup(expandGrpBtn.dataset.expandGroup);return;}
  const collapseBtn=e.target.closest?.('[data-collapse-track]');
  if(collapseBtn){
    const raw=collapseBtn.dataset.collapseTrack;
    const key=String(raw).startsWith('group:')?String(raw):Number(raw);
    if(collapsedTracks.has(key))collapsedTracks.delete(key);
    else collapsedTracks.add(key);
    renderedTracksSignature='';
    renderedLabelsSignature='';
    renderTimeline();
    return;
  }
  const monSoloBtn=e.target.closest?.('[data-monitor-solo]');
  if(monSoloBtn){
    const raw=monSoloBtn.dataset.monitorSolo;
    const key=String(raw).startsWith('group:')?String(raw):Number(raw);
    const wasSolo=monitorOf(key).solo;
    monitorState.clear();
    if(!wasSolo)monitorState.set(key,{solo:true,muted:false,gain:1});
    renderTrackLabels(tracksList().filter(t=>t.role!=='reference'),C.isMultiSpeaker(project));
    refreshLivePlaybackForMonitor();
    return;
  }
  const deleteBtn=e.target.closest?.('[data-delete-track]');
  if(deleteBtn){openDeleteTrackDialog(Number(deleteBtn.dataset.deleteTrack));return;}
  const grpLocalBtn=e.target.closest?.('[data-group-local-vol]');
  if(grpLocalBtn){toggleLocalVolumeGroup(grpLocalBtn.dataset.groupLocalVol);return;}
  const grpMuteBtn=e.target.closest?.('[data-group-mute]');
  if(grpMuteBtn){
    const gid=grpMuteBtn.dataset.groupMute;
    const grp=collapsedGroupOf(gid);if(!grp)return;
    checkpoint('mute','Toggled mute on '+grp.name);
    project=C.setCollapsedGroupMuted(project,gid,!grp.muted);
    setDirty();render();scheduleAutoSave(false);
    return;
  }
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
    const row=e.target.closest?.('[data-lane-key],[data-track-label],[data-collapsed-group]');
    if(row){
      const lk=row.dataset.laneKey||(row.dataset.collapsedGroup?'group:'+row.dataset.collapsedGroup:row.dataset.trackLabel);
      if(e.shiftKey){
        const lanes=visualLanes();
        if(!selectedTracks.size&&lanes.some(l=>l.laneKey===activeLaneKey))selectedTracks.add(activeLaneKey);
        if(selectedTracks.has(lk)&&selectedTracks.size>1)selectedTracks.delete(lk);
        else selectedTracks.add(lk);
        setActiveLane(lk);
        renderedLabelsSignature='';
        renderTrackLabels(tracksList().filter(t=>t.role!=='reference'),C.isMultiSpeaker(project));
        updateSelection();
      }else{
        const hadTrackSel=selectedTracks.size>0;
        selectedTracks.clear();
        setActiveLane(lk);
        if(hadTrackSel){
          renderedLabelsSignature='';
          renderTrackLabels(tracksList().filter(t=>t.role!=='reference'),C.isMultiSpeaker(project));
          updateSelection();
        }
      }
    }
  }
};
$('trackLabels').oncontextmenu=e=>{
  if(busy)return;
  const grpRow=e.target.closest?.('[data-collapsed-group]');
  if(grpRow){
    openTrackContextMenu(e,{kind:'group',groupId:grpRow.dataset.collapsedGroup,laneKey:'group:'+grpRow.dataset.collapsedGroup});
    return;
  }
  const row=e.target.closest?.('[data-track-label]');
  if(row){
    const lk=row.dataset.laneKey||row.dataset.trackLabel;
    if(selectedTracks.size>=2&&selectedTracks.has(lk)){
      openTrackContextMenu(e,{kind:'multi',laneKeys:[...selectedTracks]});
    }
  }
};
let trackGainSnapshot=null;
function parseTrackGainTarget(target){
  const gSlider=target?.closest?.('[data-group-gain]')||(target?.dataset?.groupGain!=null?target:null);
  if(gSlider&&gSlider.dataset?.groupGain!=null){
    const raw=Number(gSlider.value);
    return {groupId:gSlider.dataset.groupGain,gain:Number.isFinite(raw)?Math.max(0,Math.min(4,raw/100)):null,source:'slider'};
  }
  const gInput=target?.closest?.('[data-group-gain-input]')||(target?.dataset?.groupGainInput!=null?target:null);
  if(gInput&&gInput.dataset?.groupGainInput!=null){
    const text=String(gInput.value??'').trim();
    if(text==='')return {groupId:gInput.dataset.groupGainInput,gain:null,source:'input'};
    const raw=Number(text);
    return {groupId:gInput.dataset.groupGainInput,gain:Number.isFinite(raw)?Math.max(0,Math.min(4,raw/100)):null,source:'input'};
  }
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
  const {gain,source}=parsed;
  if(!trackGainSnapshot)trackGainSnapshot=snapshot();
  if(parsed.groupId){
    project=C.setCollapsedGroupGain(project,parsed.groupId,gain);
    const row=document.querySelector?.(`[data-collapsed-group="${parsed.groupId}"]`);
    const pctStr=String(Math.round(gain*100));
    if(row){
      const slider=row.querySelector?.(`[data-group-gain="${parsed.groupId}"]`);
      const pctInput=row.querySelector?.(`[data-group-gain-input="${parsed.groupId}"]`);
      if(slider&&source!=='slider')slider.value=String(Math.min(300,Math.round(gain*100)));
      if(pctInput&&source!=='input')pctInput.value=pctStr;
    }
    renderTimeline();
    return;
  }
  const {id}=parsed;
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
  if(parsed.groupId){
    const gid=parsed.groupId;
    const existing=collapsedGroupOf(gid)?.gain??1;
    const gain=parsed.gain!==null?parsed.gain:existing;
    if(trackGainSnapshot){
      undoStack.push(trackGainSnapshot);if(undoStack.length>60)undoStack.shift();redoStack=[];
      trackGainSnapshot=null;
    }else{checkpoint('track_volume','Adjusted collapsed track volume');}
    pendingHistoryEntry={action:'track_volume',summary:'Set collapsed track volume to '+Math.round(gain*100)+'%',timestamp:new Date().toISOString()};
    project=C.setCollapsedGroupGain(project,gid,gain);
    setDirty();render();scheduleAutoSave(false);refreshLivePlaybackForMonitor();
    return;
  }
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
  const gSlider=e.target.closest?.('[data-group-gain]');
  if(gSlider&&!busy){
    const gid=gSlider.dataset.groupGain;
    checkpoint('track_volume','Reset collapsed track volume to 100%');
    project=C.setCollapsedGroupGain(project,gid,1);
    changed(false);
    return;
  }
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
  const isGroup=Boolean(localVol.groupId);
  const grp=isGroup?collapsedGroupOf(localVol.groupId):null;
  const tMeta=!isGroup?trackOf(localVol.trackId):null;
  if(isGroup&&!grp){localVol=null;bar.hidden=true;overlay.hidden=true;return;}
  const lm=laneMetrics(isGroup?('group:'+localVol.groupId):localVol.trackId);
  bar.hidden=false;
  $('localVolTrackName').textContent=isGroup?grp.name:(C.isMultiSpeaker(project)?(tMeta?.name||''):L(tMeta?.name||'Voice'));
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
function toggleLocalVolumeGroup(groupId,region=null){
  if(busy||arrangementBlocked())return;
  if(!region&&localVol&&localVol.groupId===groupId){
    localVol=null;renderedLabelsSignature='';render();return;
  }
  const grp=collapsedGroupOf(groupId);if(!grp)return;
  let start,end,gain=1.0,ramp=C.DEFAULT_VOLUME_RAMP,regionId=null;
  if(region){
    start=region.start;end=region.end;gain=region.gain;ramp=region.ramp??C.DEFAULT_VOLUME_RAMP;regionId=region.id;
  }else{
    const total=Math.max(1,timelineIndex(project.clips).duration);
    start=Math.max(0,Math.min(Math.max(0,total-4),time-2));
    end=Math.min(total,Math.max(start+0.5,start+4));
  }
  localVol={groupId,trackId:null,regionId,start,end,gain,ramp};
  activeLaneKey='group:'+groupId;
  activeTrack=grp.trackIds[0];
  renderedLabelsSignature='';
  render();
}
function toggleLocalVolume(trackId,region=null){
  if(busy||arrangementBlocked())return;
  if(!region&&localVol&&localVol.trackId===trackId&&!localVol.groupId){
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
      const total=Math.max(1,timelineIndex(project.clips).duration);
      start=Math.max(0,Math.min(Math.max(0,total-4),time-2));
      end=Math.min(total,Math.max(start+0.5,start+4));
    }
  }
  localVol={groupId:null,trackId,regionId,start,end,gain,ramp};
  activeTrack=trackId;
  activeLaneKey=laneKeyForTrack(trackId);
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
    const next=localVol.groupId
      ?C.upsertCollapsedGroupVolumeRegion(project,localVol.groupId,{id:regId,start:s,end:e,gain:g,ramp})
      :C.upsertTrackVolumeRegion(project,localVol.trackId,{id:regId,start:s,end:e,gain:g,ramp});
    checkpoint('local_volume',localVol.groupId?'Adjusted local volume on collapsed track':'Adjusted local volume on track '+localVol.trackId,{trackId:localVol.trackId,groupId:localVol.groupId||null,start:s,end:e,gain:g,ramp});
    project=next;localVol.regionId=regId;localVol.start=s;localVol.end=e;localVol.gain=g;localVol.ramp=ramp;
    changed(false);
    toast('Local volume window applied.');
  }catch(err){fail(err);}
};
$('localVolDelete').onclick=()=>{
  if(!localVol||!localVol.regionId||busy||arrangementBlocked())return;
  const next=localVol.groupId
    ?C.removeCollapsedGroupVolumeRegion(project,localVol.groupId,localVol.regionId)
    :C.removeTrackVolumeRegion(project,localVol.trackId,localVol.regionId);
  checkpoint('remove_local_volume',localVol.groupId?'Removed local volume window on collapsed track':'Removed local volume window on track '+localVol.trackId,{trackId:localVol.trackId,groupId:localVol.groupId||null,regionId:localVol.regionId});
  project=next;localVol=null;renderedLabelsSignature='';changed(false);
  toast('Local volume window removed.');
};
$('localVolClose').onclick=()=>{localVol=null;renderedLabelsSignature='';render();};
function openSilenceDialog(){if(busy||arrangementBlocked())return;if(C.isSyncedTrack(project,activeTrack)){toast('Sync lock is active. Silence cannot be inserted onto synced tracks.');return;}$('silenceDialog').showModal();}
$('silenceCancel').onclick=()=>$('silenceDialog').close();
$('silenceConfirm').onclick=()=>{if(busy||arrangementBlocked())return;const duration=Number($('silenceDuration').value);if(!Number.isFinite(duration)||duration<.01||duration>3600){toast('Choose a silence duration between 0.01 and 3600 seconds.');return;}try{const clips=C.insertSilence(project.clips,activeTrack,time,duration,syncEditOptions()),added=clips.find(c=>!project.clips.some(old=>old.id===c.id));$('silenceDialog').close();commitClips(clips,added?.id);}catch(e){fail(e);}};
function previewSelectedClipGain(gain){
  const c=clipById(selectedClip);
  if(!c||c.kind==='silence'||busy||arrangementBlocked())return;
  if(!clipGainSnapshot)clipGainSnapshot=snapshot();
  const clamped=Math.max(0,Math.min(4,gain));
  const edited=C.normalizeClip({...c,gain:clamped});
  project={...project,clips:project.clips.map(x=>x.id===c.id?edited:x)};
  if($('clipGainDb'))$('clipGainDb').textContent=gainDbLabel(clamped);
  renderTimeline();
}
function commitSelectedClipGain(gain){
  const c=clipById(selectedClip);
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
  project={...project,clips:project.clips.map(x=>x.id===c.id?edited:x)};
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
$('applyEffects').onclick=()=>{if(busy||arrangementBlocked())return;const c=clipById(selectedClip);if(!c||c.kind==='silence')return;const fadeIn=Number($('fadeIn').value),fadeOut=Number($('fadeOut').value),gain=Number($('clipGain').value)/100;if(![fadeIn,fadeOut,gain].every(Number.isFinite)||fadeIn<0||fadeOut<0||gain<0||gain>4){toast('Use nonnegative fade durations and a volume from 0 to 400%.');return;}clipGainSnapshot=null;const edited=C.normalizeClip({...c,fadeIn,fadeOut,gain});commitClips(project.clips.map(x=>x.id===c.id?edited:x));};
for(const key of ['fadeIn','fadeOut']){$(key).onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();$('applyEffects').onclick();}};}
$('applyPosition').onclick=()=>{if(busy||arrangementBlocked())return;const c=clipById(selectedClip),v=Number($('clipStart').value);if(c&&Number.isFinite(v)&&v>=0){try{commitClips(C.moveClip(project.clips,c.id,v,activeTrack,syncEditOptions()));}catch(e){fail(e);}}};
// Multi-speaker setup & synchronization workflow
function buildAlignedResults(speakers){
  return {
    method:'aligned',
    alignments:speakers.map(sp=>({
      sourceId:sp.source.id,
      name:sp.name,
      syncOffset:0,
      confidence:1,
      ...(Number.isInteger(sp.source.channelIndex)?{channelIndex:sp.source.channelIndex}:{})
    }))
  };
}
function renderMultiSpeakerDialog(){
  const hasRef=!!msDraft.reference;
  const zoomRadio=document.querySelector('input[name="syncMethod"][value="zoom"]');
  if(zoomRadio)zoomRadio.disabled=!hasRef;
  if(!hasRef&&msDraft.method==='zoom')msDraft.method='clap';
  if(msDraft.method==='aligned'){
    msDraft.trimPreRoll=false;
    msDraft.results=msDraft.speakers.length>=2?buildAlignedResults(msDraft.speakers):null;
  }
  for(const radio of document.querySelectorAll('input[name="syncMethod"]'))radio.checked=radio.value===msDraft.method;
  $('msClapOptions').hidden=msDraft.method!=='clap';
  if($('msAnalyze'))$('msAnalyze').hidden=msDraft.method==='aligned';
  if($('msTrimPreRollRow'))$('msTrimPreRollRow').hidden=msDraft.method==='aligned';
  $('msClapWindow').value=String(msDraft.clapWindow||600);
  $('msClearReference').hidden=!hasRef;
  $('msReferenceInfo').textContent=hasRef?`${msDraft.reference.name} · ${fmt(msDraft.reference.duration)}`:L('No Zoom combined reference selected.');
  $('msSpeakerRows').innerHTML=msDraft.speakers.length?msDraft.speakers.map((sp,i)=>{
    const chTag=Number.isInteger(sp.source.channelIndex)?` · ${sourceChannelLabel(sp.source)}`:'';
    const canSplit=Number(sp.source.channels)>=2&&!Number.isInteger(sp.source.channelIndex);
    return `<div class="ms-row" data-ms-idx="${i}"><span class="track-color-dot" style="background:${C.DEFAULT_COLORS[i%C.DEFAULT_COLORS.length]}"></span><input type="text" data-ms-name="${i}" value="${escape(sp.name)}" aria-label="${escape(L('Speaker name'))}"><span class="ms-file-meta" title="${escape(sp.source.name)}">${escape(sp.source.name)} · ${fmt(sp.source.duration)}${escape(chTag)}</span><span class="ms-row-actions">${canSplit?`<button type="button" class="ms-split-btn" data-ms-split="${i}">${escape(L('Split L/R'))}</button>`:''}<button type="button" data-ms-remove="${i}">${escape(L('Remove'))}</button></span></div>`;
  }).join(''):`<div class="subtle">${escape(L('Add two or more separate speaker files, or split one stereo recording (Left/Right).'))}</div>`;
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
  if(res.method==='aligned'){
    const sameDur=C.areSourcesSameDuration(msDraft.speakers.map(sp=>sp.source));
    $('msResults').innerHTML=res.alignments.map((a,i)=>{
      const sp=msDraft.speakers[i];
      const chBadge=Number.isInteger(sp?.source?.channelIndex)?` · ${sourceChannelLabel(sp.source)}`:'';
      const note=sameDur?L('Natively aligned'):L('Start at 0.000 s');
      return `<div class="ms-result-row"><b>${escape(sp?.name||a.name)}</b><div class="ms-result-controls"><span class="ms-badge-ok">${escape(note)}</span><span class="subtle">${escape(chBadge)}</span></div><span class="ms-result-offset">+0.000 s</span></div>`;
    }).join('');
  }else if(res.method==='clap'){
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
    const existingMethod=['zoom','aligned','clap'].includes(project.sync?.method)?project.sync.method:'clap';
    msDraft={
      speakers,
      reference:refTrack?srcMap.get(refTrack.sourceId)||null:null,
      music:musicList,
      method:existingMethod,
      clapWindow:600,
      results:existingMethod==='aligned'
        ?buildAlignedResults(speakers)
        :{
          method:existingMethod,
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
  if(msDraft.method==='aligned'){
    msDraft.results=buildAlignedResults(msDraft.speakers);
    ui($('msSyncStatus'),'Already aligned — no sync needed.');
    renderMultiSpeakerResults();
    return msDraft.results;
  }
  if(msDraft.method==='zoom'&&!msDraft.reference){toast('Choose a Zoom combined audio file for correlation sync.');return null;}
  ui($('msSyncStatus'),'Analyzing alignment…');
  $('msAnalyze').disabled=true;$('msApply').disabled=true;
  try{
    const payload={
      method:msDraft.method,
      searchWindowSeconds:Number($('msClapWindow').value)||600,
      tracks:msDraft.speakers.map(sp=>({id:sp.source.id,name:sp.name,path:sp.source.path,...(Number.isInteger(sp.source.channelIndex)?{channelIndex:sp.source.channelIndex}:{})})),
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
$('multiSpeakerSetup').onclick=$('emptyMultiSpeaker').onclick=openMultiSpeakerDialog;
$('msCancel').onclick=()=>$('multiSpeakerDialog').close();
if($('msSplitStereo'))$('msSplitStereo').onclick=async()=>{
  try{
    const r=await native('importSplitStereo');
    const sources=Array.isArray(r)?r:r.sources||[];
    if(!sources.length)return;
    for(const s of sources){
      if(!msDraft.speakers.some(x=>x.source.id===s.id)){
        msDraft.speakers.push({name:s.name.replace(/\.[^.]+$/,'')||s.name,source:s});
      }
    }
    msDraft.method='aligned';
    msDraft.trimPreRoll=false;
    msDraft.results=msDraft.speakers.length>=2?buildAlignedResults(msDraft.speakers):null;
    ui($('msSyncStatus'),'Stereo file split into Left & Right speakers (already aligned).');
    renderMultiSpeakerDialog();
  }catch(e){fail(e);}
};
$('msAddSpeakers').onclick=async()=>{
  try{
    const r=await native('importAudio');
    const sources=Array.isArray(r)?r:r.sources||[];
    if(!sources.length)return;
    for(const s of sources){
      if(!msDraft.speakers.some(x=>x.source.id===s.id)){
        msDraft.speakers.push({name:s.name.replace(/\.[^.]+$/,'')||s.name,source:s});
      }
    }
    if(!msDraft.reference&&msDraft.speakers.length>=2&&C.areSourcesSameDuration(msDraft.speakers.map(x=>x.source))){
      msDraft.method='aligned';
      msDraft.trimPreRoll=false;
      msDraft.results=buildAlignedResults(msDraft.speakers);
      ui($('msSyncStatus'),'Same duration detected — set to Already aligned (skip sync).');
    }else{
      msDraft.results=msDraft.method==='aligned'&&msDraft.speakers.length>=2?buildAlignedResults(msDraft.speakers):null;
      ui($('msSyncStatus'),'');
    }
    renderMultiSpeakerDialog();
  }catch(e){fail(e);}
};
$('msChooseReference').onclick=async()=>{
  try{
    const r=await native('importAudio');
    const sources=Array.isArray(r)?r:r.sources||[];
    if(sources.length){msDraft.reference=sources[0];msDraft.method='zoom';msDraft.results=null;ui($('msSyncStatus'),'');renderMultiSpeakerDialog();}
  }catch(e){fail(e);}
};
$('msClearReference').onclick=()=>{msDraft.reference=null;if(msDraft.method==='zoom')msDraft.method='clap';msDraft.results=null;ui($('msSyncStatus'),'');renderMultiSpeakerDialog();};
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
  radio.onchange=e=>{
    msDraft.method=e.target.value;
    if(msDraft.method==='aligned'){
      msDraft.trimPreRoll=false;
      msDraft.results=msDraft.speakers.length>=2?buildAlignedResults(msDraft.speakers):null;
      ui($('msSyncStatus'),msDraft.speakers.length>=2?'Already aligned — no sync needed.':'');
    }else{
      msDraft.results=null;
      ui($('msSyncStatus'),'');
    }
    renderMultiSpeakerDialog();
  };
}
$('msSpeakerRows').oninput=e=>{
  const idx=e.target.dataset?.msName;
  if(idx!=null&&msDraft.speakers[Number(idx)]){
    msDraft.speakers[Number(idx)].name=e.target.value;
    if(msDraft.method==='aligned'&&msDraft.results?.alignments?.[Number(idx)]){
      msDraft.results.alignments[Number(idx)].name=e.target.value;
      renderMultiSpeakerResults();
    }
  }
};
$('msSpeakerRows').onclick=async e=>{
  const splitBtn=e.target.closest('[data-ms-split]');
  if(splitBtn){
    const idx=Number(splitBtn.dataset.msSplit);
    const sp=msDraft.speakers[idx];
    if(!sp)return;
    try{
      const r=await native('splitStereoSource',{path:sp.source.path,name:sp.name||sp.source.name});
      const sources=Array.isArray(r)?r:r.sources||[];
      if(sources.length<2)return;
      const replacements=sources.map(s=>({name:s.name.replace(/\.[^.]+$/,'')||s.name,source:s}));
      msDraft.speakers.splice(idx,1,...replacements);
      msDraft.method='aligned';
      msDraft.trimPreRoll=false;
      msDraft.results=buildAlignedResults(msDraft.speakers);
      ui($('msSyncStatus'),'Stereo file split into Left & Right speakers (already aligned).');
      renderMultiSpeakerDialog();
    }catch(err){fail(err);}
    return;
  }
  const btn=e.target.closest('[data-ms-remove]');if(!btn)return;
  msDraft.speakers.splice(Number(btn.dataset.msRemove),1);
  msDraft.results=msDraft.method==='aligned'&&msDraft.speakers.length>=2?buildAlignedResults(msDraft.speakers):null;
  renderMultiSpeakerDialog();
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
  let res=msDraft.method==='aligned'?buildAlignedResults(msDraft.speakers):msDraft.results;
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
    const trimPreRoll=msDraft.method==='aligned'?false:$('msTrimPreRoll').checked;
    const next=C.createMultiSpeakerProject({
      name:project.name,
      sources:allSources,
      alignments,
      method:msDraft.method,
      referenceSourceId:msDraft.reference?.id||null,
      musicSources:(msDraft.music||[]).map(m=>m.id),
      trimPreRoll
    });
    lastSyncDetails=res;
    checkpoint('sync','Applied '+msDraft.method+' multi-speaker sync',{method:msDraft.method,speakers:msDraft.speakers.length,trimPreRoll});
    project=next;activeSource=allSources[0]?.id;activeTrack=0;activeLaneKey='0';selectedTracks.clear();speakerFilter='all';renderedTracksSignature='';renderedLabelsSignature='';
    $('multiSpeakerDialog').close();
    setFitScale();changed(true);
    toast(msDraft.method==='aligned'?'Multi-speaker tracks locked (already aligned).':'Multi-speaker tracks synced and locked.');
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
    activeLaneKey=laneKeyForTrack(activeTrack);
    selectedTracks.clear();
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
  const target=mode==='start'?0:mode==='end'?timelineIndex(project.clips).duration:time;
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
      activeLaneKey=laneKeyForTrack(added.trackId);
      if(addTrackDraft.source)activeSource=addTrackDraft.source.id;
      renderedTracksSignature='';renderedLabelsSignature='';
      $('addTrackDialog').close();
      setDirty();time=Math.min(time,timelineIndex(project.clips).duration);clearSelection();selectedClip=added.clipId;render();scheduleAutoSave(true);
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
      const syncTrackEntry=(s,name)=>({id:s.id,name,path:s.path,...(Number.isInteger(s.channelIndex)?{channelIndex:s.channelIndex}:{})});
      let syncTracks;
      if(canFastSingleSync){
        syncTracks=[syncTrackEntry(newSrc,trackName)];
      }else if(C.isSyncLocked(project)){
        const spkInputs=existingSpeakers.map(t=>({t,s:project.sources.find(x=>x.id===t.sourceId)})).filter(x=>x.s);
        syncTracks=[...spkInputs.map(x=>syncTrackEntry(x.s,x.t.name)),syncTrackEntry(newSrc,trackName)];
      }else{
        const voiceClips=project.clips.filter(c=>existingSpeakers.some(t=>t.id===c.track));
        const uniqueSrcIds=[...new Set(voiceClips.map(c=>c.sourceId).filter(Boolean))];
        const existingInputs=uniqueSrcIds.map(sid=>project.sources.find(s=>s.id===sid)).filter(Boolean).map(s=>syncTrackEntry(s,s.name.replace(/\.[^.]+$/,'')||s.name));
        syncTracks=[...existingInputs,syncTrackEntry(newSrc,trackName)];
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
    activeLaneKey=laneKeyForTrack(added.trackId);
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
  if($('ppLevelOverTime'))$('ppLevelOverTime').checked=ap.levelOverTime!==false;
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
$('ppCancel').onclick=()=>$('preprocessDialog').close();
$('ppBypass').onclick=()=>{
  if(busy||!project.audioProcessing?.perSource)return;
  checkpoint('toggle_preprocess','Toggled preprocessed audio');
  project={...project,audioProcessing:{...project.audioProcessing,enabled:!project.audioProcessing.enabled}};
  $('preprocessDialog').close();
  changed(true);
  toast(project.audioProcessing.enabled?'Preprocessed audio enabled.':'Using original audio.');
};
$('ppRun').onclick=async()=>{
  if(busy||arrangementBlocked()||!project.sources.length)return;
  const denoise=$('ppDenoise').checked,denoiseStrength=Number($('ppDenoiseStrength').value)||0.65;
  const equalizeLoudness=$('ppEqualize').checked,levelOverTime=$('ppLevelOverTime')?Boolean($('ppLevelOverTime').checked):equalizeLoudness,targetLufs=Number($('ppTargetLufs').value)||-18;
  $('preprocessDialog').close();
  work('Preprocessing audio');
  try{
    await ensureProjectDirForSources();
    const tracks=tracksList();
    const speakerSources=C.isMultiSpeaker(project)?tracks.filter(t=>t.role==='speaker').map(t=>project.sources.find(s=>s.id===t.sourceId)).filter(Boolean):project.sources;
    const targetSources=speakerSources.length?speakerSources:project.sources;
    const res=await native('preprocessAudio',{
      projectName:project.name,
      sources:targetSources.map(s=>{
        const activeRanges=C.sourceActiveRanges(project,s.id);
        return {id:s.id,name:s.name,path:s.path,role:'speaker',...(Number.isInteger(s.channelIndex)?{channelIndex:s.channelIndex}:{}),...(activeRanges?{activeRanges}:{})};
      }),
      denoise,denoiseStrength,highPassHz:80,equalizeLoudness,levelOverTime,targetLufs
    });
    const perSource={...(project.audioProcessing?.perSource||{})};
    const nextSources=project.sources.map(s=>{
      const hit=(res.results||[]).find(r=>r.sourceId===s.id);
      if(!hit)return s;
      perSource[s.id]={processedPath:hit.processedPath,measuredLufs:hit.measuredLufs,appliedGainDb:hit.appliedGainDb,noiseFloorDb:hit.noiseFloorDb,peakReductionDb:hit.peakReductionDb,...(Array.isArray(hit.channelGainsDb)?{channelGainsDb:hit.channelGainsDb}:{}),...(Array.isArray(hit.levelerRangeDb)?{levelerRangeDb:hit.levelerRangeDb}:{})};
      return {...s,processedPath:hit.processedPath,processedPeaks:hit.processedPeaks};
    });
    checkpoint('preprocess','Preprocessed audio (denoise & equalize)',{denoise,denoiseStrength,equalizeLoudness,levelOverTime,targetLufs});
    project={...project,sources:nextSources,audioProcessing:{enabled:true,denoise,denoiseStrength,highPassHz:80,equalizeLoudness,levelOverTime,targetLufs,perSource}};
    changed(true);
    toast('Audio cleaned and equalized across speakers.');
  }catch(e){fail(e,true);}finally{finished();}
};
// Native Edit menu dispatches the same clipboard events as keyboard shortcuts.
const editingText=()=>document.activeElement?.matches('input:not([type="range"]):not([type="checkbox"]):not([type="radio"]),textarea,[contenteditable="true"]');
window.studioWantsClipClipboard=command=>{flushPendingLaneClick();return !editingText()&&(command==='paste'?!!copiedClip:!!selectedClip&&!window.getSelection()?.toString());};
document.addEventListener('copy',e=>{flushPendingLaneClick();if(!editingText()&&selectedClip&&!window.getSelection()?.toString()){e.preventDefault();copySegment();}});
document.addEventListener('paste',e=>{if(!editingText()&&copiedClip){e.preventDefault();pasteSegment();}});
let drag=null;
function cancelPendingLaneClick(){
  if(!pendingLaneClick)return;
  clearTimeout(pendingLaneClick.timer);
  pendingLaneClick=null;
}
function flushPendingLaneClick(){
  if(!pendingLaneClick)return;
  const action=pendingLaneClick.run;
  clearTimeout(pendingLaneClick.timer);
  pendingLaneClick=null;
  action();
}
function scheduleLaneClick(run){
  cancelPendingLaneClick();
  const entry={run,timer:null};
  entry.timer=setTimeout(()=>{
    if(pendingLaneClick===entry){
      pendingLaneClick=null;
      run();
    }
  },180);
  pendingLaneClick=entry;
}
function rawTimelineTime(clientX){
  const rect=$('timeline')?.getBoundingClientRect?.();
  const left=Number.isFinite(rect?.left)?rect.left:0;
  return (clientX-left)/Math.max(scale,0.0001);
}
function visibleTimelineTimeRange(){
  const sc=$('timelineScroll'),scRect=sc?.getBoundingClientRect?.();
  const tlRect=$('timeline')?.getBoundingClientRect?.();
  if(scRect&&tlRect&&Number.isFinite(scRect.left)&&Number.isFinite(scRect.right)&&scRect.right>scRect.left&&Number.isFinite(tlRect.left)){
    return {
      hasBounds:true,
      scRect,
      minTime:Math.max(0,(scRect.left-tlRect.left)/Math.max(scale,0.0001)),
      maxTime:Math.max(0,(scRect.right-tlRect.left)/Math.max(scale,0.0001))
    };
  }
  return {hasBounds:false,scRect:scRect||null,minTime:0,maxTime:Infinity};
}
function timelineTime(clientX){return Math.max(0,(clientX-$('timeline').getBoundingClientRect().left)/scale);}
function timelineTop(){const rect=$('timeline').getBoundingClientRect?.();return Number.isFinite(rect?.top)?rect.top:0;}
function laneDescriptorForEl(lane){
  if(!lane)return null;
  if(lane.dataset?.collapsedGroup)return {kind:'collapsed-group',groupId:lane.dataset.collapsedGroup,laneKey:'group:'+lane.dataset.collapsedGroup};
  if(lane.dataset?.track!=null){
    const tid=Number(lane.dataset.track);
    if(Number.isInteger(tid))return {kind:'track',track:tid,laneKey:String(tid)};
  }
  return null;
}
function laneAt(clientY){
  for(const lane of document.querySelectorAll('.lane')){
    const rect=lane.getBoundingClientRect();
    if(clientY>=rect.top&&clientY<=rect.bottom)return laneDescriptorForEl(lane);
  }
  return null;
}
function trackAt(clientY){
  const desc=laneAt(clientY);
  return desc?.kind==='track'?desc.track:null;
}
function lanesInClientYRange(y1,y2){
  const lo=Math.min(y1,y2),hi=Math.max(y1,y2),out=[];
  for(const lane of document.querySelectorAll('.lane')){
    const rect=lane.getBoundingClientRect?.();
    if(rect&&Number.isFinite(rect.top)&&Number.isFinite(rect.bottom)&&rect.bottom>=lo&&rect.top<=hi){
      const desc=laneDescriptorForEl(lane);
      if(desc)out.push(desc);
    }
  }
  return out;
}
function tracksInClientYRange(y1,y2){
  return lanesInClientYRange(y1,y2).filter(d=>d.kind==='track').map(d=>d.track);
}
function segmentsInSelectionBox(startTime,endTime,lanesOrTrackIds){
  const t0=Math.max(0,Math.min(startTime,endTime)),t1=Math.max(0,Math.max(startTime,endTime));
  const spatial=timelineIndex(project.clips),eps=1e-6,ids=[];
  for(const item of lanesOrTrackIds||[]){
    if(item&&typeof item==='object'&&item.kind==='collapsed-group'){
      for(const seg of collapsedSegmentsInWindow(collapsedSegmentsFor(item.groupId,project.clips),t0-eps,t1+eps)){
        const overlaps=(t1-t0)>eps?(seg.end>t0+eps&&seg.start<t1-eps):(seg.start<=t0+eps&&seg.end>=t0-eps);
        if(overlaps)ids.push(seg.id);
      }
      continue;
    }
    const tid=typeof item==='object'?item.track:item;
    if(!Number.isInteger(tid))continue;
    const cand=inWindow(spatial,tid,t0,t1);
    for(const c of cand){
      const overlaps=(t1-t0)>eps
        ?(c.start+c.duration>t0+eps&&c.start<t1-eps)
        :(c.start<=t0+eps&&c.start+c.duration>=t0-eps);
      if(overlaps)ids.push(c.id);
    }
  }
  return ids;
}
function prepareMixedCollapsedSlidePlan(proj,ids){
  const units=selectedUnits(ids);
  if(!units.length)return null;
  const byGroup=new Map(),normalIds=[],groupIds=new Set();
  for(const u of units){
    if(u.kind==='collapsed'){
      groupIds.add(u.groupId);
      if(!byGroup.has(u.groupId))byGroup.set(u.groupId,[]);
      byGroup.get(u.groupId).push(u.segment);
    }else normalIds.push(u.id);
  }
  let slicedProject=proj;
  for(const [gid,segs] of byGroup){
    const boundaries=[];
    for(const s of segs)boundaries.push(s.start,s.end);
    slicedProject=C.splitCollapsedGroupClipsAt(slicedProject,gid,boundaries).project;
  }
  const underlyingSet=new Set(normalIds);
  for(const [gid,segs] of byGroup){
    const grp=C.collapsedGroupById(slicedProject,gid);
    if(!grp)continue;
    const mSet=new Set(grp.trackIds);
    for(const c of slicedProject.clips){
      if(!mSet.has(c.track))continue;
      const mid=c.start+c.duration/2;
      if(segs.some(s=>mid>=s.start-0.000001&&mid<=s.end+0.000001))underlyingSet.add(c.id);
    }
  }
  const underlyingIds=[...underlyingSet];
  if(!underlyingIds.length)return null;
  const plan=C.prepareGroupSlideDrag(slicedProject,underlyingIds);
  if(!plan)return null;
  return {slicedProject,plan,groupIds,byGroup,normalIds,units};
}
function isOnPlayhead(e){
  if(e.target?.closest?.('#playhead'))return true;
  if(e.target?.closest?.('[data-edge],[data-clip-move-bar],[data-group-move-bar],[data-lvol-edge],[data-vol-region],[data-word-time]'))return false;
  return false;
}
function renderInsertionMarker(){const marker=$('insertionMarker'),point=drag?.kind==='move'&&drag.moved&&drag.valid?drag.point:null;marker.hidden=!point;if(point){const lm=laneMetrics(point.track);marker.style.left=point.start*scale+'px';marker.style.top=lm.top+'px';marker.style.height=lm.height+'px';const label=marker.querySelector?.('span');if(label)label.textContent=point.free?fmt(point.start,true):L('Insert here');}}
function renderSnapGuide(){
  const guide=$('snapGuide');if(!guide)return;
  const t=drag?.moved&&Number.isFinite(drag?.snapBoundary)?drag.snapBoundary:null;
  if(guide.hidden!==(t===null))guide.hidden=t===null;
  if(t!==null)moveMarker(guide,t);
}
function renderMarqueeBox(){
  const boxEl=$('marqueeBox');if(!boxEl)return;
  const box=drag?.kind==='select'&&drag.moved?drag.box:null;
  if(boxEl.hidden!==!box)boxEl.hidden=!box;
  if(!box)return;
  const editor=document.querySelector?.('.editor');
  const edRect=editor?.getBoundingClientRect?.();
  const tlRect=$('timeline')?.getBoundingClientRect?.();
  const rawStart=Number.isFinite(box.rawStart)?box.rawStart:box.start;
  const rawEnd=Number.isFinite(box.rawEnd)?box.rawEnd:box.end;
  if(edRect&&Number.isFinite(edRect.left)&&Number.isFinite(edRect.top)&&tlRect&&Number.isFinite(tlRect.left)&&Number.isFinite(tlRect.top)){
    const edW=Number.isFinite(edRect.width)?edRect.width:(Number.isFinite(edRect.right)?edRect.right-edRect.left:Infinity);
    const edH=Number.isFinite(edRect.height)?edRect.height:(Number.isFinite(edRect.bottom)?edRect.bottom-edRect.top:Infinity);
    const scRect=$('timelineScroll')?.getBoundingClientRect?.();
    const minLeft=(!box.startedLeft&&scRect&&Number.isFinite(scRect.left)&&Number.isFinite(scRect.right)&&scRect.right>scRect.left)
      ?Math.max(0,scRect.left-edRect.left):0;
    const x1=tlRect.left+rawStart*scale-edRect.left;
    const x2=tlRect.left+rawEnd*scale-edRect.left;
    const left=Math.max(minLeft,Math.min(x1,x2));
    const right=Math.min(edW,Math.max(x1,x2));
    const top=Math.max(0,(Number.isFinite(box.clientTop)?box.clientTop:(tlRect.top+box.top))-edRect.top);
    const bottom=Math.min(edH,(Number.isFinite(box.clientBottom)?box.clientBottom:(tlRect.top+box.bottom))-edRect.top);
    boxEl.style.left=left+'px';
    boxEl.style.width=Math.max(2,right-left)+'px';
    boxEl.style.top=top+'px';
    boxEl.style.height=Math.max(2,bottom-top)+'px';
  }else{
    const top=Math.max(0,box.top);
    boxEl.style.left=(box.start*scale)+'px';
    boxEl.style.width=Math.max(2,(box.end-box.start)*scale)+'px';
    boxEl.style.top=top+'px';
    boxEl.style.height=Math.max(2,box.bottom-top)+'px';
  }
}
function cancelDrag(){cancelTouchPanMomentum();cancelTouchLongPress();setTouchHoldArmedUI(false);if(!drag)return;drag=null;$('playhead')?.classList?.remove?.('scrubbing');renderSnapGuide();renderMarqueeBox();renderTimeline();}
$('timeline').addEventListener?.('selectstart',e=>{if(!e.target?.closest?.('input,textarea'))e.preventDefault?.();});
$('timeline').onpointerdown=e=>{
 if(busy||e.button!==0||pinchState)return;
 cancelTouchPanMomentum();
 if(!e.target?.closest?.('input,textarea,select')){
   e.preventDefault?.();
   window.getSelection?.()?.removeAllRanges?.();
 }
 const lvolEdge=e.target.closest?.('[data-lvol-edge]');
 if(lvolEdge&&localVol){
   cancelPendingLaneClick();
   const x=timelineTime(e.clientX);
   drag={kind:'lvol-edge',edge:lvolEdge.dataset.lvolEdge,x:e.clientX,y:e.clientY,pointer:e.pointerId,pointerTime:x};
   $('timeline').setPointerCapture(e.pointerId);return;
 }
 const volBand=e.target.closest?.('[data-vol-region]');
 if(volBand){
   cancelPendingLaneClick();
   const rid=volBand.dataset.volRegion;
   if(volBand.dataset.volGroup){
     const gid=volBand.dataset.volGroup;
     const reg=collapsedGroupOf(gid)?.volumeRegions?.find(r=>r.id===rid);
     if(reg){toggleLocalVolumeGroup(gid,reg);return;}
   }else{
     const tid=Number(volBand.dataset.volTrack);
     const reg=trackOf(tid)?.volumeRegions?.find(r=>r.id===rid);
     if(reg){toggleLocalVolume(tid,reg);return;}
   }
 }
 const groupMoveBar=e.target.closest?.('[data-group-move-bar]');
 if(groupMoveBar&&!project.review){
   cancelPendingLaneClick();
   const ids=selectedClipIds();
   if(ids.length>1){
     const x=timelineTime(e.clientX);
     if(ids.some(isCollapsedSegId)){
       drag={kind:'collapsed-slide',ids,groupIds:new Set(selectedCollapsedSegments(ids).map(s=>s.groupId)),pointerTime:x,x:e.clientX,y:e.clientY,moved:false,pointer:e.pointerId,valid:true,fromHeader:false};
     }else{
       const tracks=new Set(selectedClipList().map(c=>c.track));
       drag={kind:'slide-group',ids,tracks,track:Number(groupMoveBar.dataset.track),pointerTime:x,x:e.clientX,y:e.clientY,moved:false,pointer:e.pointerId,valid:true,fromHeader:false};
     }
     $('timeline').setPointerCapture(e.pointerId);
   }
   return;
 }
 const moveBar=e.target.closest?.('[data-clip-move-bar]');
 if(moveBar&&!project.review){
   cancelPendingLaneClick();
   const clipId=moveBar.dataset.clipMoveBar;
   const cSeg=collapsedSegmentById(clipId);
   if(cSeg){
     const x=timelineTime(e.clientX);
     const ids=selectedClipIds();
     const dragIds=(ids.length>1&&isClipSelected(cSeg.id))?ids:[cSeg.id];
     if(dragIds.length===1)setSingleSelectedClip(cSeg.id);
     drag={kind:'collapsed-slide',ids:dragIds,groupIds:new Set(selectedCollapsedSegments(dragIds).map(s=>s.groupId)),pointerTime:x,x:e.clientX,y:e.clientY,moved:false,pointer:e.pointerId,valid:true,fromHeader:false};
     $('timeline').setPointerCapture(e.pointerId);
     return;
   }
   const c=clipById(clipId);
   if(c){
     const x=timelineTime(e.clientX);
     const ids=selectedClipIds();
     if(ids.length>1&&isClipSelected(c.id)){
       if(ids.some(isCollapsedSegId)){
         drag={kind:'collapsed-slide',ids,groupIds:new Set(selectedCollapsedSegments(ids).map(s=>s.groupId)),pointerTime:x,x:e.clientX,y:e.clientY,moved:false,pointer:e.pointerId,valid:true,fromHeader:false};
       }else{
         const tracks=new Set(selectedClipList().map(x=>x.track));
         drag={kind:'slide-group',ids,tracks,track:c.track,pointerTime:x,x:e.clientX,y:e.clientY,moved:false,pointer:e.pointerId,valid:true,fromHeader:false};
       }
     }else{
       setSingleSelectedClip(c.id);
       drag={kind:'slide',id:c.id,initial:{...c},pointerTime:x,x:e.clientX,y:e.clientY,moved:false,pointer:e.pointerId,valid:true};
     }
     $('timeline').setPointerCapture(e.pointerId);
   }
   return;
 }
 if(isOnPlayhead(e)){
   cancelPendingLaneClick();
   drag={kind:'scrub',x:e.clientX,y:e.clientY,pointer:e.pointerId,moved:false};
   $('playhead')?.classList?.add?.('scrubbing');
   $('timeline').setPointerCapture(e.pointerId);
   return;
 }
 const lane=e.target.closest?.('.lane'),clipEl=e.target.closest?.('[data-clip]'),onRuler=Boolean(e.target.closest?.('.ruler'));
 const x=timelineTime(e.clientX),word=e.target.closest?.('[data-word-time]');
 const clickedLaneDesc=laneDescriptorForEl(lane)||laneAt(e.clientY);
 if(word){
   const isFollowup=Boolean(pendingLaneClick)||(e.detail>=2);
   cancelPendingLaneClick();
   if(isFollowup)return;
   const w=wordByKey.get(word.dataset.wordKey);
   const shiftKey=Boolean(e.shiftKey);
   const startTop=timelineTop();
   const clickedTrack=clickedLaneDesc?.kind==='track'?clickedLaneDesc.track:(clickedLaneDesc?.kind==='collapsed-group'?(collapsedGroupOf(clickedLaneDesc.groupId)?.trackIds[0]??activeTrack):activeTrack);
   const wordClipId=clipEl?.dataset?.clip||(w?.clipId||null);
   if(isIPad()&&e.pointerType==='touch'&&ipadTouchMode==='pan'){
     const sc=$('timelineScroll'),tc=document.querySelector?.('.tracks-container');
     const cObj=wordClipId&&!isCollapsedSegId(wordClipId)?clipById(wordClipId):null;
     const clickedGroupId=cObj?groupIdOf(cObj):null;
     drag={kind:'touch-pan',start:x,startTimelineY:e.clientY-startTop,startScrollLeft:sc?sc.scrollLeft:0,startScrollTop:tc?tc.scrollTop:0,laneDesc:clickedLaneDesc,track:clickedTrack,clipId:wordClipId,clickedGroupId,wordKey:word.dataset.wordKey,wasAlreadySelected:Boolean(wordClipId&&isClipSelected(wordClipId)),hadMultiSelection:selectedClipIds().length>1,shiftKey,baseSelection:shiftKey?selectedClipIds():[],x:e.clientX,y:e.clientY,lastX:e.clientX,lastY:e.clientY,lastMoveTime:0,vx:0,pointer:e.pointerId,moved:false,holdArmed:false,isDoubleClickFollowup:isFollowup,detail:e.detail||0};
     scheduleTouchHoldSelect(e);
     $('timeline').setPointerCapture?.(e.pointerId);
     return;
   }
   if(w)scheduleLaneClick(()=>selectWord(w,shiftKey,true));
   drag={kind:'select',start:x,startTimelineY:e.clientY-startTop,laneDesc:clickedLaneDesc,track:clickedTrack,clipId:wordClipId,hadMultiSelection:selectedClipIds().length>1,wordKey:word.dataset.wordKey,x:e.clientX,y:e.clientY,pointer:e.pointerId,moved:false,isDoubleClickFollowup:isFollowup,detail:e.detail||0};
   $('timeline').setPointerCapture?.(e.pointerId);
   return;
 }
 if(onRuler){
   cancelPendingLaneClick();
   drag={kind:'scrub',x:e.clientX,y:e.clientY,pointer:e.pointerId,moved:false};
   $('timeline').setPointerCapture(e.pointerId);
   return;
 }
 const inTimeline=Boolean(lane||e.target===$('timeline')||e.target?.closest?.('#timeline'));
 if(!inTimeline)return;
 if(clickedLaneDesc?.kind==='collapsed-group'){
   const gid=clickedLaneDesc.groupId;
   if(localVol&&localVol.groupId===gid&&!e.target.closest?.('[data-edge]')&&!e.target.closest?.('.clip-header')){
     cancelPendingLaneClick();
     drag={kind:'lvol-range',start:x,x:e.clientX,y:e.clientY,pointer:e.pointerId};
     $('timeline').setPointerCapture(e.pointerId);return;
   }
   const isFollowup=Boolean(pendingLaneClick)||(e.detail>=2);
   cancelPendingLaneClick();
   const seg=clipEl?collapsedSegmentById(clipEl.dataset.clip):collapsedSegmentAtPoint(gid,x,project.clips);
   const edgeHandle=e.target.closest?.('[data-edge]');
   const onHeader=Boolean(e.target.closest?.('.clip-header'));
   const currentIds=selectedClipIds();
   const hadMultiSelection=currentIds.length>1;
   const wasAlreadySelected=Boolean(seg&&isClipSelected(seg.id));
   if(!project.review&&seg&&edgeHandle){
     drag={kind:'collapsed-edge',groupId:gid,segment:{...seg},edge:edgeHandle.dataset.edge,id:seg.id,laneDesc:clickedLaneDesc,clipId:seg.id,wasAlreadySelected,hadMultiSelection,shiftKey:Boolean(e.shiftKey),baseSelection:e.shiftKey?currentIds:[],pointerTime:x,x:e.clientX,y:e.clientY,moved:false,pointer:e.pointerId,valid:true,isDoubleClickFollowup:isFollowup,detail:e.detail||0};
     $('timeline').setPointerCapture(e.pointerId);return;
   }
   if(!project.review&&seg&&onHeader&&!e.shiftKey){
     const dragIds=(hadMultiSelection&&wasAlreadySelected)?currentIds:[seg.id];
     drag={kind:'collapsed-slide',ids:dragIds,groupIds:new Set([gid,...selectedCollapsedSegments(dragIds).map(s=>s.groupId)]),laneDesc:clickedLaneDesc,clipId:seg.id,hadMultiSelection,wasAlreadySelected,pointerTime:x,x:e.clientX,y:e.clientY,moved:false,pointer:e.pointerId,valid:true,fromHeader:true,isDoubleClickFollowup:isFollowup,detail:e.detail||0};
     $('timeline').setPointerCapture(e.pointerId);return;
   }
   const startTop=timelineTop();
   if(isIPad()&&e.pointerType==='touch'&&!edgeHandle&&ipadTouchMode==='pan'){
     const sc=$('timelineScroll'),tc=document.querySelector?.('.tracks-container');
     drag={kind:'touch-pan',start:x,startTimelineY:e.clientY-startTop,startScrollLeft:sc?sc.scrollLeft:0,startScrollTop:tc?tc.scrollTop:0,laneDesc:clickedLaneDesc,track:collapsedGroupOf(gid)?.trackIds[0]??activeTrack,clipId:seg?.id||null,clickedGroupId:null,wasAlreadySelected,hadMultiSelection,shiftKey:Boolean(e.shiftKey),baseSelection:e.shiftKey?currentIds:[],x:e.clientX,y:e.clientY,lastX:e.clientX,lastY:e.clientY,lastMoveTime:0,vx:0,pointer:e.pointerId,moved:false,holdArmed:false,isDoubleClickFollowup:isFollowup,detail:e.detail||0};
     scheduleTouchHoldSelect(e);
     $('timeline').setPointerCapture(e.pointerId);return;
   }
   drag={kind:'select',start:x,startTimelineY:e.clientY-startTop,laneDesc:clickedLaneDesc,track:collapsedGroupOf(gid)?.trackIds[0]??activeTrack,clipId:seg?.id||null,clickedGroupId:null,wasAlreadySelected,hadMultiSelection,shiftKey:Boolean(e.shiftKey),baseSelection:e.shiftKey?currentIds:[],x:e.clientX,y:e.clientY,pointer:e.pointerId,moved:false,isDoubleClickFollowup:isFollowup,detail:e.detail||0};
   if(isIPad()&&e.pointerType==='touch')scheduleTouchLongPress(e,seg?.id||null,520);
   $('timeline').setPointerCapture(e.pointerId);return;
 }
 const clickedTrack=clickedLaneDesc?.kind==='track'?clickedLaneDesc.track:null;
 if(clickedTrack!=null&&localVol&&!localVol.groupId&&localVol.trackId===clickedTrack&&!e.target.closest?.('[data-edge]')&&!e.target.closest?.('.clip-header')){
   cancelPendingLaneClick();
   drag={kind:'lvol-range',start:x,x:e.clientX,y:e.clientY,pointer:e.pointerId};
   $('timeline').setPointerCapture(e.pointerId);return;
 }
 const isFollowup=Boolean(pendingLaneClick)||(e.detail>=2);
 cancelPendingLaneClick();
 const c=clipEl?clipById(clipEl.dataset.clip):(clickedTrack!=null?clipAtTimelinePoint(clickedTrack,x):null);
 const edgeHandle=e.target.closest?.('[data-edge]');
 const onHeader=Boolean(e.target.closest?.('.clip-header'));
 const currentIds=selectedClipIds();
 const hadMultiSelection=currentIds.length>1;
 const clickedGroupId=c?groupIdOf(c):null;
 const wasAlreadySelected=Boolean(c&&isClipSelected(c.id));
 if(!project.review&&c&&hadMultiSelection&&wasAlreadySelected&&onHeader&&!edgeHandle&&!e.shiftKey){
   if(currentIds.some(isCollapsedSegId)){
     drag={kind:'collapsed-slide',ids:currentIds,groupIds:new Set(selectedCollapsedSegments(currentIds).map(s=>s.groupId)),laneDesc:clickedLaneDesc,track:clickedTrack,clipId:c.id,hadMultiSelection:true,wasAlreadySelected:true,pointerTime:x,x:e.clientX,y:e.clientY,moved:false,pointer:e.pointerId,valid:true,fromHeader:true,isDoubleClickFollowup:isFollowup,detail:e.detail||0};
   }else{
     const tracks=new Set(selectedClipList().map(x=>x.track));
     drag={kind:'slide-group',ids:currentIds,tracks,track:clickedTrack,clipId:c.id,hadMultiSelection:true,wasAlreadySelected:true,pointerTime:x,x:e.clientX,y:e.clientY,moved:false,pointer:e.pointerId,valid:true,fromHeader:true,isDoubleClickFollowup:isFollowup,detail:e.detail||0};
   }
   $('timeline').setPointerCapture(e.pointerId);
   return;
 }
 if(!project.review&&c&&clickedGroupId&&onHeader&&!edgeHandle&&!e.shiftKey){
   const gIds=groupMemberIds(clickedGroupId);
   const tracks=new Set(gIds.map(id=>clipById(id)?.track).filter(t=>t!=null));
   drag={kind:'slide-group',ids:gIds,tracks,track:clickedTrack,clipId:c.id,clickedGroupId,hadMultiSelection,wasAlreadySelected:false,pointerTime:x,x:e.clientX,y:e.clientY,moved:false,pointer:e.pointerId,valid:true,fromHeader:true,isDoubleClickFollowup:isFollowup,detail:e.detail||0};
   $('timeline').setPointerCapture(e.pointerId);
   return;
 }
 const canMove=!project.review&&c&&!clickedGroupId&&!C.isSyncedTrack(project,c.track)&&onHeader;
 if(isIPad()&&e.pointerType==='touch'&&!edgeHandle&&!canMove&&ipadTouchMode==='pan'){
   const sc=$('timelineScroll'),tc=document.querySelector?.('.tracks-container'),startTop=timelineTop();
   drag={kind:'touch-pan',start:x,startTimelineY:e.clientY-startTop,startScrollLeft:sc?sc.scrollLeft:0,startScrollTop:tc?tc.scrollTop:0,track:clickedTrack,clipId:c?.id||null,clickedGroupId,wasAlreadySelected,hadMultiSelection,shiftKey:Boolean(e.shiftKey),baseSelection:e.shiftKey?currentIds:[],x:e.clientX,y:e.clientY,lastX:e.clientX,lastY:e.clientY,lastMoveTime:0,vx:0,pointer:e.pointerId,moved:false,holdArmed:false,isDoubleClickFollowup:isFollowup,detail:e.detail||0};
   scheduleTouchHoldSelect(e);
   $('timeline').setPointerCapture(e.pointerId);
   return;
 }
 if(!project.review&&c&&(edgeHandle||canMove)){
   drag={kind:edgeHandle?'edge':'move',edge:edgeHandle?.dataset.edge,id:c.id,laneDesc:clickedLaneDesc,track:clickedTrack,clipId:c.id,clickedGroupId,wasAlreadySelected,hadMultiSelection,shiftKey:Boolean(e.shiftKey),baseSelection:e.shiftKey?currentIds:[],initial:{...c},pointerTime:x,x:e.clientX,y:e.clientY,moved:false,pointer:e.pointerId,valid:true,isDoubleClickFollowup:isFollowup,detail:e.detail||0};
 }else{
   const startTop=timelineTop();
   drag={kind:'select',start:x,startTimelineY:e.clientY-startTop,laneDesc:clickedLaneDesc,track:clickedTrack,clipId:c?.id||null,clickedGroupId,wasAlreadySelected,hadMultiSelection,shiftKey:Boolean(e.shiftKey),baseSelection:e.shiftKey?currentIds:[],x:e.clientX,y:e.clientY,pointer:e.pointerId,moved:false,isDoubleClickFollowup:isFollowup,detail:e.detail||0};
   if(isIPad()&&e.pointerType==='touch')scheduleTouchLongPress(e,c?.id||null,520);
 }
 $('timeline').setPointerCapture(e.pointerId);
};
function handleTimelineDblClick(e){
 if(busy)return;
 if(e.target?.closest?.('[data-edge],[data-clip-move-bar],[data-group-move-bar],[data-vol-region],[data-lvol-edge],input,select,textarea'))return;
 cancelPendingLaneClick();
 const button=e.target?.closest?.('[data-word-key]'),w=wordByKey.get(button?.dataset?.wordKey);
 const targetTime=Number.isFinite(e.clientX)?timelineTime(e.clientX):(w?w.start:time);
 seek(targetTime);
}
$('timeline').ondblclick=handleTimelineDblClick;
if($('timelineScroll')){
 $('timelineScroll').ondblclick=e=>{
   if(e.target?.closest?.('#timeline'))return;
   handleTimelineDblClick(e);
 };
}
$('timeline').onclick=e=>{
 if(!busy&&e.detail===0){
   const w=wordByKey.get(e.target.closest('[data-word-key]')?.dataset.wordKey);
   if(w)selectWord(w,e.shiftKey,true);
 }
};
function handleTimelinePointerMove(e){if(!drag||(e.pointerId!=null&&drag.pointer!=null&&e.pointerId!==drag.pointer))return;const dx=e.clientX-drag.x,dy=e.clientY-drag.y,dist=Math.hypot(dx,dy);const moveThreshold=drag.kind==='touch-pan'?TOUCH_PAN_SLOP_PX:(drag.holdArmed?5:3);if(!drag.moved){drag.lastX=e.clientX;drag.lastY=e.clientY;}if(dist>moveThreshold)cancelTouchLongPress();if(!drag.moved&&dist>moveThreshold){drag.moved=true;cancelPendingLaneClick();hideTouchHoldIndicator();if(drag.kind!=='select'&&drag.kind!=='lvol-edge'&&drag.kind!=='lvol-range'&&drag.kind!=='scrub'&&drag.kind!=='touch-pan')stop();if(drag.kind==='scrub')$('playhead')?.classList?.add?.('scrubbing');if(drag.kind==='move'||drag.kind==='edge'){activeTrack=drag.track;activeLaneKey=laneKeyForTrack(drag.track);selected.clear();range=null;setSingleSelectedClip(drag.id);}else if(drag.kind==='collapsed-edge'){activeLaneKey='group:'+drag.groupId;activeTrack=collapsedGroupOf(drag.groupId)?.trackIds[0]??activeTrack;selected.clear();range=null;setSingleSelectedClip(drag.id);}else if((drag.kind==='slide-group'||drag.kind==='collapsed-slide')&&drag.wasAlreadySelected===false){if(drag.laneDesc){activeLaneKey=drag.laneDesc.laneKey;if(drag.laneDesc.kind==='track')activeTrack=drag.laneDesc.track;else activeTrack=collapsedGroupOf(drag.laneDesc.groupId)?.trackIds[0]??activeTrack;}else if(drag.track!=null){activeTrack=drag.track;activeLaneKey=laneKeyForTrack(drag.track);}selected.clear();range=null;anchor=null;setSelectedClips(drag.ids);}}if(!drag.moved)return;
 if(drag.kind==='touch-pan'){
  const now=Date.now();
  if(drag.lastMoveTime>0){
    const dt=Math.max(1,now-drag.lastMoveTime);
    if(dt<120){
      const instVx=(e.clientX-(drag.prevMoveX??e.clientX))/dt;
      drag.vx=drag.vx?drag.vx*0.55+instVx*0.45:instVx;
    }else drag.vx=0;
  }
  drag.prevMoveX=e.clientX;drag.lastMoveTime=now;
  setTimelineScrollLeft(drag.startScrollLeft-dx);
  const tc=document.querySelector?.('.tracks-container');
  if(tc)tc.scrollTop=Math.max(0,drag.startScrollTop-dy);
  return;
 }
 const sc=$('timelineScroll'),rect=sc.getBoundingClientRect(),edgeZone=isIPad()?44:25;
 const hasScBounds=Boolean(rect&&Number.isFinite(rect.left)&&Number.isFinite(rect.right)&&rect.right>rect.left);
 if(drag.kind==='select'&&drag.fromEmptySpace&&hasScBounds&&e.clientX>=rect.left&&e.clientX<=rect.right){
  drag.enteredTimelineX=true;
 }
 const allowEdgeAutoScroll=drag.kind!=='select'||!drag.fromEmptySpace||drag.enteredTimelineX;
 if(allowEdgeAutoScroll&&hasScBounds){
  if(e.clientX<rect.left+edgeZone){
    sc.scrollLeft=Math.max(0,sc.scrollLeft-14);
    syncHorizontalScrollbar();
    if(drag.startedLeft&&Number.isFinite(drag.initialScrollLeft)&&sc.scrollLeft<drag.initialScrollLeft)drag.minSelectTime=0;
  }else if(e.clientX>rect.right-edgeZone){
    sc.scrollLeft+=14;
    syncHorizontalScrollbar();
    if(drag.startedRight&&Number.isFinite(drag.initialScrollLeft)&&sc.scrollLeft>drag.initialScrollLeft)drag.maxSelectTime=Infinity;
  }
 }
 const x=timelineTime(e.clientX);
 if(drag.kind==='scrub'){
  let targetTime=x;
  drag.snapBoundary=null;
  if(cursorSnap){
   if(drag.base!==project){drag.base=project;drag.snap=C.prepareScrub(project);}
   const snap=drag.snap(x,SNAP_THRESHOLD_PX/Math.max(scale,0.001));
   targetTime=snap.time;
   drag.snapBoundary=snap.snapped?snap.boundary:null;
  }
  seek(targetTime);
  renderSnapGuide();
 }else if(drag.kind==='lvol-edge'&&localVol){
  if(drag.edge==='start')localVol.start=Math.max(0,Math.min(localVol.end-0.05,x));
  else localVol.end=Math.max(localVol.start+0.05,x);
  updateLocalVolumeUI();renderTimeline();
 }else if(drag.kind==='lvol-range'&&localVol){
  const a=Math.max(0,Math.min(drag.start,x)),b=Math.max(a+0.05,Math.max(drag.start,x));
  localVol.start=a;localVol.end=b;updateLocalVolumeUI();renderTimeline();
 }else if(drag.kind==='collapsed-slide'){
  const rawDelta=x-drag.pointerTime;
  let delta=rawDelta;
  drag.snapBoundary=null;
  if(drag.base!==project){
    drag.base=project;
    drag.mixedPlan=prepareMixedCollapsedSlidePlan(project,drag.ids);
  }
  if(!drag.mixedPlan)return;
  if(segmentMagnet){
    const threshold=SNAP_THRESHOLD_PX/Math.max(scale,0.001);
    const snap=drag.mixedPlan.plan.snap(rawDelta,threshold);
    delta=snap.delta;
    drag.snapBoundary=snap.snapped?snap.boundary:null;
  }
  const changes=drag.mixedPlan.plan.preview(delta);
  drag.appliedDelta=changes.size?delta:0;
  drag.preview=changes.size?drag.mixedPlan.slicedProject.clips.map(c=>changes.get(c.id)||c):null;
  renderTimeline({layout:false});
 }else if(drag.kind==='collapsed-edge'){
  const seg=drag.segment,initialBoundary=drag.edge==='left'?seg.start:seg.end;
  const rawTarget=Math.max(0,initialBoundary+(x-drag.pointerTime));
  let target=rawTarget;
  drag.snapBoundary=null;
  if(drag.base!==project){
    drag.base=project;drag.lastTarget=null;
    drag.collapsedEdgePlan=C.prepareCollapsedGroupEdgeDrag(project,drag.groupId,seg,drag.edge);
  }
  if(!drag.collapsedEdgePlan||project.review)return;
  if(segmentMagnet){
    const snap=drag.collapsedEdgePlan.snap(rawTarget,SNAP_THRESHOLD_PX/Math.max(scale,0.001));
    target=snap.time;
    drag.snapBoundary=snap.snapped?snap.boundary:null;
  }
  if(drag.lastTarget===target&&sc.scrollLeft===lastScroll){renderSnapGuide();return;}
  drag.lastTarget=target;
  drag.preview=drag.collapsedEdgePlan.previewClips(target);
  drag.resizedTarget=target;
  renderTimeline({layout:false});
 }else if(drag.kind==='slide-group'){
  const rawDelta=x-drag.pointerTime;
  let delta=rawDelta;
  drag.snapBoundary=null;
  if(drag.base!==project){
    drag.base=project;
    drag.groupPlan=C.prepareGroupSlideDrag(project,drag.ids);
    if(drag.groupPlan)drag.tracks=drag.groupPlan.tracks;
  }
  if(!drag.groupPlan)return;
  if(segmentMagnet){
   const threshold=SNAP_THRESHOLD_PX/Math.max(scale,0.001);
   const snap=drag.groupPlan.snap(rawDelta,threshold);
   delta=snap.delta;
   drag.snapBoundary=snap.snapped?snap.boundary:null;
  }
  drag.changes=drag.groupPlan.preview(delta);
  renderTimeline({layout:false});
 }else if(drag.kind==='slide'){
  const rawTarget=Math.max(0,drag.initial.start+x-drag.pointerTime);
  let target=rawTarget;
  drag.snapBoundary=null;
  if(drag.base!==project){
    drag.base=project;
    drag.slidePlan=C.prepareSlideDrag(project,drag.id);
  }
  if(segmentMagnet){
   const threshold=SNAP_THRESHOLD_PX/Math.max(scale,0.001);
   const snap=drag.slidePlan?drag.slidePlan.snap(rawTarget,threshold):C.snapSegmentStart(project,drag.id,rawTarget,threshold);
   target=snap.start;
   drag.snapBoundary=snap.snapped?snap.boundary:null;
  }
  if(drag.slidePlan){
    drag.changes=drag.slidePlan.preview(target);
    renderTimeline({layout:false});
  }else{
    try{drag.preview=C.slideClip(project,drag.id,target);drag.valid=true;}catch(_){drag.preview=null;drag.valid=false;}
    renderTimeline();
  }
 }else if(drag.kind==='move'){
  const track=trackAt(e.clientY);drag.valid=track!==null&&!C.isSyncedTrack(project,track);
  drag.snapBoundary=null;
  if(drag.valid){
   const opts={...syncEditOptions(),positionAfterRemoval:true};
   const rawTarget=Math.max(0,drag.initial.start+x-drag.pointerTime);
   let target=rawTarget;
   if(segmentMagnet&&C.isFreeTrack(project,track)){
    const snap=C.snapSegmentStart(project,drag.id,rawTarget,SNAP_THRESHOLD_PX/Math.max(scale,0.001));
    target=snap.start;
    drag.snapBoundary=snap.snapped?snap.boundary:null;
   }
   drag.point=C.insertionPoint(project.clips,drag.id,target,track,opts);drag.preview=C.moveClip(project.clips,drag.id,target,track,opts);
  }
  else drag.preview=null;
  renderTimeline();
 }else if(drag.kind==='edge'){
  const c=drag.initial,initialBoundary=drag.edge==='left'?c.start:c.start+c.duration;
  const rawTarget=Math.max(0,initialBoundary+(x-drag.pointerTime));
  let target=rawTarget;
  drag.snapBoundary=null;
  if(drag.base!==project){
    drag.base=project;drag.lastTarget=null;
    drag.edgePlan=C.prepareEdgeDrag(project,drag.id,drag.edge);
  }
  if(!drag.edgePlan||project.review)return;
  if(segmentMagnet){
   const snap=drag.edgePlan.snap(rawTarget,SNAP_THRESHOLD_PX/Math.max(scale,0.001));
   target=snap.time;
   drag.snapBoundary=snap.snapped?snap.boundary:null;
  }
  if(drag.lastTarget===target&&sc.scrollLeft===lastScroll){renderSnapGuide();return;}
  drag.lastTarget=target;
  drag.changes=drag.edgePlan.preview(target);
  renderTimeline({layout:false});
 }else{
  const tTop=timelineTop();
  const tc=document.querySelector?.('.tracks-container');
  const startClientY=Number.isFinite(drag.startClientY)
    ?(drag.startClientY-((tc?tc.scrollTop:0)-(drag.startTracksScrollTop||0)))
    :(drag.startTimelineY+tTop);
  const curClientY=Number.isFinite(e.clientY)?e.clientY:startClientY;
  const rawStart=drag.start;
  const rawCur=drag.fromEmptySpace?rawTimelineTime(e.clientX):x;
  const loRaw=Math.min(rawStart,rawCur),hiRaw=Math.max(rawStart,rawCur);
  const minBound=Number.isFinite(drag.minSelectTime)?drag.minSelectTime:0;
  const maxBound=Number.isFinite(drag.maxSelectTime)?drag.maxSelectTime:Infinity;
  const effStart=Math.max(0,minBound,loRaw),effEnd=Math.min(maxBound,hiRaw);
  const hasHorizontalOverlap=effEnd>effStart+1e-6||(effEnd>=effStart-1e-6&&hiRaw>=minBound&&loRaw<=maxBound&&!drag.fromEmptySpace);
  let hitLanes=lanesInClientYRange(startClientY,curClientY);
  if(!hitLanes.length&&drag.laneDesc)hitLanes=[drag.laneDesc];
  const rawHitIds=(hasHorizontalOverlap&&hitLanes.length)
    ?segmentsInSelectionBox(effStart,Math.max(effStart,effEnd),hitLanes):[];
  const hitIds=expandIdsWithGroups(drag.shiftKey?[...(drag.baseSelection||[]),...rawHitIds]:rawHitIds);
  if(hitLanes.length&&!hitLanes.some(l=>l.laneKey===activeLaneKey)){
    activeLaneKey=hitLanes[0].laneKey;
    activeTrack=hitLanes[0].kind==='track'?hitLanes[0].track:(collapsedGroupOf(hitLanes[0].groupId)?.trackIds[0]??activeTrack);
  }
  selected.clear();range=null;anchor=null;
  const selectionChanged=setSelectedClips(hitIds);
  drag.box={
    start:Math.max(0,loRaw),
    end:Math.max(0,hiRaw),
    rawStart:loRaw,
    rawEnd:hiRaw,
    top:Math.min(startClientY-tTop,curClientY-tTop),
    bottom:Math.max(startClientY-tTop,curClientY-tTop),
    clientTop:Math.min(startClientY,curClientY),
    clientBottom:Math.max(startClientY,curClientY),
    fromEmptySpace:Boolean(drag.fromEmptySpace),
    startedLeft:Boolean(drag.startedLeft)
  };
  if(selectionChanged)renderTimeline({layout:false});
  else {updateActiveTrackClasses();renderMarqueeBox();}
 }
}
function handleTimelinePointerUp(e){
  if(e&&e.pointerId!=null&&drag&&drag.pointer!=null&&e.pointerId!==drag.pointer)return;
  cancelTouchLongPress();
  setTouchHoldArmedUI(false);
  if(touchLongPressFired){touchLongPressFired=false;drag=null;return;}
  if(!drag)return;
  const ended=drag;drag=null;
  $('playhead')?.classList?.remove?.('scrubbing');renderSnapGuide();renderMarqueeBox();
  if(ended.kind==='scrub')return;
  if(ended.kind==='touch-pan'){
    if(ended.moved){
      if(Math.abs(ended.vx||0)>0.12&&(Date.now()-(ended.lastMoveTime||0))<85)startTouchPanMomentum(ended.vx);
      return;
    }
    if(!ended.isDoubleClickFollowup&&(ended.detail||0)<2){
      if(ended.wordKey){
        const w=wordByKey.get(ended.wordKey);
        if(w)scheduleLaneClick(()=>selectWord(w,ended.shiftKey,true));
        return;
      }
      scheduleLaneClick(()=>{
        clearSelection();
        if(ended.laneDesc){
          activeLaneKey=ended.laneDesc.laneKey;
          activeTrack=ended.laneDesc.kind==='track'?ended.laneDesc.track:(collapsedGroupOf(ended.laneDesc.groupId)?.trackIds[0]??activeTrack);
        }else if(ended.track!=null){
          activeTrack=ended.track;activeLaneKey=laneKeyForTrack(ended.track);
        }
        if(ended.clipId){
          if(ended.hadMultiSelection&&ended.wasAlreadySelected){}
          else if(ended.clickedGroupId)setSelectedClips(groupMemberIds(ended.clickedGroupId));
          else setSingleSelectedClip(ended.clipId);
        }
        renderTimeline({layout:false});
      });
    }
    return;
  }
  if(ended.kind==='collapsed-slide'){
    if(ended.moved&&ended.preview&&ended.base===project){
      const movedDelta=ended.appliedDelta||0;
      const oldUnits=ended.mixedPlan?.units||[];
      const count=oldUnits.length||ended.ids.length;
      if(commitClips(ended.preview,[],'move_segments',count===1?'Moved collapsed segment in time':`Moved ${count} segments in time`)){
        const nextSel=[];
        for(const u of oldUnits){
          if(u.kind==='clip')nextSel.push(u.id);
          else{
            const targetStart=u.start+movedDelta,targetEnd=u.end+movedDelta;
            const hit=collapsedSegmentsFor(u.groupId,project.clips).find(s=>Math.abs(s.start-targetStart)<=0.01&&Math.abs(s.end-targetEnd)<=0.01);
            if(hit)nextSel.push(hit.id);
          }
        }
        setSelectedClips(nextSel);
        renderTimeline({layout:false});
        return;
      }
      renderTimeline({layout:false});return;
    }
    if(!ended.moved&&ended.fromHeader&&!ended.isDoubleClickFollowup&&(ended.detail||0)<2){
      scheduleLaneClick(()=>{
        clearSelection();
        if(ended.laneDesc){
          activeLaneKey=ended.laneDesc.laneKey;
          activeTrack=ended.laneDesc.kind==='track'?ended.laneDesc.track:(collapsedGroupOf(ended.laneDesc.groupId)?.trackIds[0]??activeTrack);
        }
        if(ended.wasAlreadySelected===false)setSelectedClips(ended.ids);
        renderTimeline({layout:false});
      });
    }
    return;
  }
  if(ended.kind==='collapsed-edge'){
    if(ended.moved&&ended.preview&&ended.base===project){
      const seg=ended.segment,t=ended.resizedTarget;
      const newStart=ended.edge==='left'?t:seg.start,newEnd=ended.edge==='right'?t:seg.end;
      if(commitClips(ended.preview,[],'resize_segment','Adjusted segment boundary')){
        const hit=collapsedSegmentsFor(ended.groupId,project.clips).find(s=>Math.abs(s.start-newStart)<=0.02&&Math.abs(s.end-newEnd)<=0.02);
        if(hit)setSingleSelectedClip(hit.id);
        renderTimeline({layout:false});
        return;
      }
      renderTimeline({layout:false});return;
    }
    return;
  }
  if(ended.kind==='select'&&ended.holdArmed&&!ended.moved){
    return;
  }
  if(ended.kind==='slide-group'){
    if(ended.moved&&ended.changes){
      if(ended.base===project&&ended.changes.size){
        const clips=project.clips.map(c=>ended.changes.get(c.id)||c);
        if(commitClips(clips,ended.ids,'move_segments',`Moved ${ended.ids.length} segments in time`))return;
      }
      renderTimeline({layout:false});return;
    }
    if(!ended.moved&&ended.fromHeader&&!ended.isDoubleClickFollowup&&(ended.detail||0)<2){
      scheduleLaneClick(()=>{
        clearSelection();
        if(ended.track!=null){activeTrack=ended.track;activeLaneKey=laneKeyForTrack(ended.track);}
        if(ended.wasAlreadySelected===false)setSelectedClips(ended.ids);
        renderTimeline({layout:false});
      });
    }
    return;
  }
  const slide=ended.kind==='slide';
  if(ended.moved&&(slide||ended.kind==='edge')&&ended.changes){
    if(ended.base===project&&ended.changes.size){
      const clips=project.clips.map(c=>ended.changes.get(c.id)||c);
      if(commitClips(clips,ended.id,slide?'move_segment':'resize_segment',
        slide?'Moved segment in time':'Adjusted segment boundary'))return;
    }
    renderTimeline();return;
  }
  if(ended.moved&&ended.valid&&ended.preview){
    if(slide)commitClips(ended.preview,ended.id,'move_segment','Moved segment in time');
    else{
      const moved=ended.preview.find(c=>c.id===ended.id);
      if(moved){activeTrack=moved.track;activeLaneKey=laneKeyForTrack(moved.track);}
      commitClips(ended.preview,ended.id);
    }
    return;
  }
  if(!ended.moved&&['select','move','edge'].includes(ended.kind)){
    if(ended.wordKey)return;
    if(ended.isDoubleClickFollowup||ended.detail>=2)return;
    scheduleLaneClick(()=>{
      const applyLaneFocus=()=>{
        if(ended.laneDesc){
          activeLaneKey=ended.laneDesc.laneKey;
          activeTrack=ended.laneDesc.kind==='track'?ended.laneDesc.track:(collapsedGroupOf(ended.laneDesc.groupId)?.trackIds[0]??activeTrack);
        }else if(ended.track!=null){
          activeTrack=ended.track;activeLaneKey=laneKeyForTrack(ended.track);
        }
      };
      if(ended.shiftKey&&ended.clipId){
        const unitIds=ended.clickedGroupId?groupMemberIds(ended.clickedGroupId):[ended.clipId];
        const cur=new Set(selectedClipIds());
        const allIn=unitIds.every(id=>cur.has(id));
        if(allIn)unitIds.forEach(id=>cur.delete(id));
        else unitIds.forEach(id=>cur.add(id));
        selected.clear();range=null;anchor=null;
        applyLaneFocus();
        setSelectedClips([...cur]);
        renderTimeline({layout:false});
        return;
      }
      clearSelection();
      applyLaneFocus();
      if(ended.clipId){
        if(ended.hadMultiSelection&&ended.wasAlreadySelected){
          // Clicking an already-selected member of a multi-selection clears selection.
        }else if(ended.clickedGroupId){
          setSelectedClips(groupMemberIds(ended.clickedGroupId));
        }else{
          setSingleSelectedClip(ended.clipId);
        }
      }
      renderTimeline({layout:false});
    });
    return;
  }
  if(ended.moved)renderTimeline({layout:false});
}
$('timeline').onpointermove=handleTimelinePointerMove;
$('timeline').onpointerup=handleTimelinePointerUp;
$('timeline').onpointercancel=cancelDrag;$('timeline').onlostpointercapture=cancelDrag;
const EDITOR_MARQUEE_BLOCK_SEL='#timeline,#timelineHScroll,#spaciousTopMenu,#cloudSyncBanner,#ipadLocalAudioBanner,#empty,.selection-bar,#clipEffects,#localVolumeBar,.transport,.track-label-row:not(.header-spacer),button,input,select,textarea,a,label';
function startEmptySpaceMarquee(e,captureEl){
  if(busy||e.button!==0||pinchState||drag)return false;
  if(!project.sources.length&&!project.clips.length)return false;
  if(e.target?.closest?.(EDITOR_MARQUEE_BLOCK_SEL))return false;
  const tc=document.querySelector?.('.tracks-container');
  if(tc&&e.target===tc&&tc.scrollHeight>tc.clientHeight){
    const tcRect=tc.getBoundingClientRect?.();
    if(tcRect&&Number.isFinite(tcRect.left)&&Number.isFinite(tc.clientWidth)&&e.clientX>tcRect.left+tc.clientWidth)return false;
  }
  cancelTouchPanMomentum();
  cancelPendingLaneClick();
  e.preventDefault?.();
  window.getSelection?.()?.removeAllRanges?.();
  const rawX=rawTimelineTime(e.clientX);
  const vis=visibleTimelineTimeRange();
  const startedLeft=Boolean(vis.hasBounds&&e.clientX<vis.scRect.left);
  const startedRight=Boolean(vis.hasBounds&&e.clientX>vis.scRect.right);
  const startTop=timelineTop();
  const currentIds=selectedClipIds();
  const sc=$('timelineScroll');
  drag={
    kind:'select',
    captureEl,
    fromEmptySpace:true,
    start:rawX,
    minSelectTime:startedLeft?vis.minTime:0,
    maxSelectTime:startedRight?vis.maxTime:Infinity,
    startedLeft,
    startedRight,
    enteredTimelineX:!startedLeft&&!startedRight,
    initialScrollLeft:sc?sc.scrollLeft:0,
    startClientY:e.clientY,
    startTracksScrollTop:tc?tc.scrollTop:0,
    startTimelineY:e.clientY-startTop,
    laneDesc:null,
    track:null,
    clipId:null,
    clickedGroupId:null,
    wasAlreadySelected:false,
    hadMultiSelection:currentIds.length>1,
    shiftKey:Boolean(e.shiftKey),
    baseSelection:e.shiftKey?currentIds:[],
    x:e.clientX,
    y:e.clientY,
    pointer:e.pointerId,
    moved:false,
    isDoubleClickFollowup:false,
    detail:e.detail||0
  };
  captureEl?.setPointerCapture?.(e.pointerId);
  return true;
}
{
  const editorEl=document.querySelector?.('.editor');
  if(editorEl){
    editorEl.addEventListener?.('selectstart',e=>{if(!e.target?.closest?.('input,textarea'))e.preventDefault?.();});
    editorEl.addEventListener?.('pointerdown',e=>{startEmptySpaceMarquee(e,editorEl);});
    editorEl.addEventListener?.('pointermove',e=>{if(drag?.captureEl===editorEl)handleTimelinePointerMove(e);});
    editorEl.addEventListener?.('pointerup',e=>{if(drag?.captureEl===editorEl)handleTimelinePointerUp(e);});
    editorEl.addEventListener?.('pointercancel',()=>{if(drag?.captureEl===editorEl)cancelDrag();});
    editorEl.addEventListener?.('lostpointercapture',()=>{if(drag?.captureEl===editorEl)cancelDrag();});
  }
}
// Both native scrollbars and slider input share one paint. Keep the last
// slider value and calculate the anchor against the last rendered scale.
let pendingZoom=null;
function queueTimeline(){
  if(renderQueued)return;
  renderQueued=true;
  const paint=()=>{
    renderQueued=false;
    if(pendingZoom!==null){
      const value=pendingZoom;pendingZoom=null;
      applyZoom(value);
    }else{
      const sc=$('timelineScroll');
      if(sc.scrollLeft!==lastScroll||!sc.insertAdjacentHTML)renderTimeline({layout:false,scrollOnly:true});
    }
  };
  if(typeof requestAnimationFrame==='function')requestAnimationFrame(paint);
  else paint();
}
function zoom(value){pendingZoom=value;queueTimeline();}
let hScrollDrag=null;
function setTimelineScrollLeft(nextLeft){
  const m=horizontalScrollMetrics();
  if(!m.sc)return;
  const target=Math.max(0,Math.min(m.maxScroll,Number.isFinite(nextLeft)?nextLeft:0));
  const moved=Math.abs(m.sc.scrollLeft-target)>0.1;
  syncingHScroll=true;
  m.sc.scrollLeft=target;
  syncHorizontalScrollbar(m.contentWidth,target);
  syncingHScroll=false;
  closeWordContextMenu();
  closeSourceContextMenu();
  closeSegmentContextMenu();
  closeTrackContextMenu();
  if(moved||syncedLeft!==lastScroll||!m.sc.insertAdjacentHTML)queueTimeline();
}
function endHScrollDrag(){
  if(!hScrollDrag)return;
  hScrollDrag=null;
  $('timelineHScrollThumb')?.classList?.remove?.('dragging');
}
function onTimelineScroll(){
  if(syncingHScroll)return;
  const sc=$('timelineScroll');
  const cur=sc.scrollLeft;
  const moved=cur!==syncedLeft;
  syncHorizontalScrollbar(timelineWidth(sc.clientWidth),cur);
  closeWordContextMenu();
  closeSourceContextMenu();
  closeSegmentContextMenu();
  closeTrackContextMenu();
  if(moved||syncedLeft!==lastScroll||!sc.insertAdjacentHTML)queueTimeline();
}
$('timelineScroll').onscroll=()=>onTimelineScroll();
if($('timelineHScroll')){
  const bar=$('timelineHScroll'),thumb=$('timelineHScrollThumb');
  bar.onpointerdown=e=>{
    if(e.button!==0)return;
    e.preventDefault?.();
    const m=horizontalScrollMetrics();
    if(!m.scrollable)return;
    const curLeft=Math.max(0,Math.min(m.maxScroll,m.sc.scrollLeft));
    const curThumbX=m.maxThumbX>0?(curLeft/m.maxScroll)*m.maxThumbX:0;
    const onThumb=Boolean(e.target===thumb||e.target?.closest?.('#timelineHScrollThumb'));
    if(onThumb){
      hScrollDrag={pointerId:e.pointerId,startClientX:e.clientX,startThumbX:curThumbX,maxThumbX:m.maxThumbX,maxScroll:m.maxScroll};
    }else{
      const rect=bar.getBoundingClientRect?.()||{left:0};
      const clickInTrack=(e.clientX-rect.left-1)-m.pad;
      const targetThumbX=Math.max(0,Math.min(m.maxThumbX,clickInTrack-m.thumbW/2));
      hScrollDrag={pointerId:e.pointerId,startClientX:e.clientX,startThumbX:targetThumbX,maxThumbX:m.maxThumbX,maxScroll:m.maxScroll};
      setTimelineScrollLeft(m.maxThumbX>0?(targetThumbX/m.maxThumbX)*m.maxScroll:0);
    }
    thumb?.classList?.add?.('dragging');
    bar.setPointerCapture?.(e.pointerId);
  };
  bar.onpointermove=e=>{
    if(!hScrollDrag)return;
    const dx=e.clientX-hScrollDrag.startClientX;
    const nextThumbX=Math.max(0,Math.min(hScrollDrag.maxThumbX,hScrollDrag.startThumbX+dx));
    const nextScroll=hScrollDrag.maxThumbX>0?(nextThumbX/hScrollDrag.maxThumbX)*hScrollDrag.maxScroll:0;
    setTimelineScrollLeft(nextScroll);
  };
  bar.onpointerup=endHScrollDrag;
  bar.onpointercancel=endHScrollDrag;
  bar.onlostpointercapture=endHScrollDrag;
  bar.addEventListener?.('wheel',e=>{
    const delta=Math.abs(e.deltaX)>Math.abs(e.deltaY)?e.deltaX:e.deltaY;
    if(!delta)return;
    e.preventDefault?.();
    setTimelineScrollLeft($('timelineScroll').scrollLeft+delta);
  },{passive:false});
  if(thumb){
    thumb.onkeydown=e=>{
      const m=horizontalScrollMetrics();
      if(!m.scrollable)return;
      const step=Math.max(40,Math.round(m.viewport*0.12));
      const page=Math.max(120,Math.round(m.viewport*0.8));
      if(e.key==='ArrowLeft'){e.preventDefault();setTimelineScrollLeft(m.sc.scrollLeft-step);}
      else if(e.key==='ArrowRight'){e.preventDefault();setTimelineScrollLeft(m.sc.scrollLeft+step);}
      else if(e.key==='PageUp'){e.preventDefault();setTimelineScrollLeft(m.sc.scrollLeft-page);}
      else if(e.key==='PageDown'){e.preventDefault();setTimelineScrollLeft(m.sc.scrollLeft+page);}
      else if(e.key==='Home'){e.preventDefault();setTimelineScrollLeft(0);}
      else if(e.key==='End'){e.preventDefault();setTimelineScrollLeft(m.maxScroll);}
    };
  }
  if(typeof ResizeObserver==='function'){
    new ResizeObserver(()=>{syncHorizontalScrollbar();}).observe(bar);
  }
}
function seekAndReveal(t){
  seek(t);
  const sc=$('timelineScroll');
  const before=sc.scrollLeft;
  if(time*scale<sc.scrollLeft||time*scale>sc.scrollLeft+sc.clientWidth){
    sc.scrollLeft=Math.max(0,time*scale-70);
    syncHorizontalScrollbar();
  }
  if(sc.scrollLeft!==before)renderTimeline();
}
function closeSourceContextMenu(){
  sourceMenuId=null;
  const menu=$('sourceContextMenu');
  if(menu){menu.hidden=true;menu.innerHTML='';}
}
function deleteLibrarySource(sourceId){
  if(busy)return;
  const src=project.sources.find(s=>s.id===sourceId);
  if(!src)return;
  try{
    const next=C.deleteSource(project,sourceId);
    checkpoint('delete_source','Removed '+src.name+' from library',{sourceId:src.id,name:src.name});
    project=next;
    if(activeSource===sourceId)activeSource=project.sources[0]?.id||null;
    changed(true);
    toast(`Removed "${src.name}" from resource library. ⌘Z to undo.`);
  }catch(e){fail(e);}
}
function openSourceContextMenu(e,sourceId){
  if(busy)return;
  const src=project.sources.find(s=>s.id===sourceId);
  if(!src){closeSourceContextMenu();return;}
  closeWordContextMenu();
  closeSegmentContextMenu();
  closeTrackContextMenu();
  e.preventDefault?.();
  const inUse=C.isSourceInUse(project,sourceId);
  const reviewing=!!project.review;
  const disabled=inUse||reviewing;
  const statusTitle=inUse?L('In use in tracks'):L('Unused in tracks');
  const statusDetail=reviewing
    ?L('Finish review before deleting a resource.')
    :inUse
      ?L('Used in tracks — remove from tracks first')
      :L('Removes from library (original file stays on disk)');
  const menu=$('sourceContextMenu');
  if(!menu)return;
  sourceMenuId=sourceId;
  menu.innerHTML=`<div class="word-menu-status ${inUse?'status-normal':'status-candidate'}"><strong>${escape(src.name)}</strong><small>${escape(statusTitle)}</small></div><button type="button" role="menuitem" class="danger-action" data-source-action="delete"${disabled?' disabled':''}><span>${escape(L('Delete from library'))}</span><small>${escape(statusDetail)}</small></button>`;
  menu.hidden=false;
  const vw=window.innerWidth||1200,vh=window.innerHeight||800;
  const mw=menu.offsetWidth||240,mh=menu.offsetHeight||120;
  menu.style.left=Math.max(8,Math.min(e.clientX||0,vw-mw-8))+'px';
  menu.style.top=Math.max(8,Math.min(e.clientY||0,vh-mh-8))+'px';
}
if($('sourceContextMenu')){
  $('sourceContextMenu').onclick=e=>{
    const item=e.target.closest?.('[data-source-action]');
    if(!item||item.disabled)return;
    const id=sourceMenuId;
    closeSourceContextMenu();
    if(item.dataset.sourceAction==='delete'&&id)deleteLibrarySource(id);
  };
  $('sourceContextMenu').oncontextmenu=e=>e.preventDefault?.();
}
$('sources').oncontextmenu=e=>{
  const item=e.target.closest?.('[data-source]');
  if(item)openSourceContextMenu(e,item.dataset.source);
};
$('sources').onscroll=closeSourceContextMenu;
function closeTrackContextMenu(){
  trackMenuTarget=null;
  const menu=$('trackContextMenu');
  if(menu){menu.hidden=true;menu.innerHTML='';}
}
function openTrackContextMenu(e,target){
  if(busy||!target)return;
  const menu=$('trackContextMenu');
  if(!menu)return;
  closeWordContextMenu();
  closeSourceContextMenu();
  closeSegmentContextMenu();
  cancelPendingLaneClick();
  e.preventDefault?.();
  const reviewing=!!project.review;
  const items=[];
  if(target.kind==='group'){
    const group=collapsedGroupOf(target.groupId);
    if(!group){closeTrackContextMenu();return;}
    const names=group.trackIds.map(id=>trackOf(id)?.name).filter(Boolean).join(', ');
    items.push(`<div class="word-menu-status status-normal"><strong>${escape(group.name)}</strong><small>${escape(L(`Collapsed track (${group.trackIds.length} tracks)`))}</small></div>`);
    items.push(`<button type="button" role="menuitem" class="expand-action" data-track-action="expand"${reviewing?' disabled':''}><span>⤢ ${escape(L('Expand to separate tracks'))}</span><small>${escape(reviewing?L('Finish review before expanding a collapsed track.'):(names?L(`Restore ${names} (preserves all edits)`):L('Restore original separate tracks while preserving edits')))}</small></button>`);
    if(selectedTracks.size>=2&&selectedTracks.has('group:'+group.id)){
      items.push('<hr>');
      items.push(`<button type="button" role="menuitem" data-track-action="collapse"${reviewing?' disabled':''}><span>⇶ ${escape(L('Collapse selected tracks'))}</span><small>${escape(reviewing?L('Finish review before collapsing tracks.'):L('Combine selected tracks into one unified audio and transcript track (reversible)'))}</small></button>`);
    }
  }else if(target.kind==='multi'&&Array.isArray(target.laneKeys)&&target.laneKeys.length>=2){
    items.push(`<div class="word-menu-status status-normal"><strong>${escape(L(`${target.laneKeys.length} tracks selected`))}</strong><small>${escape(L('Shift+click track cards to adjust selection'))}</small></div>`);
    items.push(`<button type="button" role="menuitem" class="expand-action" data-track-action="collapse"${reviewing?' disabled':''}><span>⇶ ${escape(L('Collapse selected tracks'))}</span><small>${escape(reviewing?L('Finish review before collapsing tracks.'):L('Combine selected tracks into one unified audio and transcript track (reversible)'))}</small></button>`);
  }else{
    closeTrackContextMenu();return;
  }
  trackMenuTarget=target;
  menu.innerHTML=items.join('');
  menu.hidden=false;
  const vw=window.innerWidth||1200,vh=window.innerHeight||800;
  const mw=menu.offsetWidth||250,mh=menu.offsetHeight||140;
  menu.style.left=Math.max(8,Math.min(e.clientX||0,vw-mw-8))+'px';
  menu.style.top=Math.max(8,Math.min(e.clientY||0,vh-mh-8))+'px';
}
if($('trackContextMenu')){
  $('trackContextMenu').onclick=e=>{
    const item=e.target.closest?.('[data-track-action]');
    if(!item||item.disabled)return;
    const action=item.dataset.trackAction,target=trackMenuTarget;
    closeTrackContextMenu();
    if(action==='expand'&&target?.groupId)expandCollapsedTrackGroup(target.groupId);
    else if(action==='collapse')collapseSelectedTracks(target?.laneKeys||null);
  };
  $('trackContextMenu').oncontextmenu=e=>e.preventDefault?.();
}
function closeSegmentContextMenu(){
  segmentMenuClipId=null;
  segmentMenuClipIds=[];
  const menu=$('segmentContextMenu');
  if(menu){menu.hidden=true;menu.innerHTML='';}
}
function selectedMutedClipIds(){
  const sel=selectedUnits().filter(u=>u.muted).map(u=>u.id);
  if(sel.length)return sel;
  if(selected.size){
    const ids=[];
    for(const key of selected){
      const w=wordByKey.get(key);
      if(!w)continue;
      const c=clipById(w.clipId);
      if(c?.muted&&!ids.includes(c.id))ids.push(c.id);
    }
    if(ids.length)return ids;
  }
  return [];
}
function selectedMutedClipId(){return selectedMutedClipIds()[0]||null;}
function setSegmentsMuted(clipIds,muted){
  if(busy||arrangementBlocked())return;
  const units=selectedUnits(clipIds);
  const toChange=units.filter(u=>Boolean(u.muted)!==Boolean(muted));
  if(!toChange.length)return;
  try{
    const wasPlaying=playing||playPending;
    const resumeTime=time;
    const normalToChange=toChange.filter(u=>u.kind==='clip').map(u=>u.clip);
    const collapsedByGroup=new Map();
    for(const u of toChange){
      if(u.kind==='collapsed'){
        if(!collapsedByGroup.has(u.groupId))collapsedByGroup.set(u.groupId,[]);
        collapsedByGroup.get(u.groupId).push(u.segment);
      }
    }
    let next=project;
    if(collapsedByGroup.size===0&&normalToChange.length===1&&C.isSyncedTrack(project,normalToChange[0].track)){
      next=C.editLockedSegment(project,normalToChange[0].id,muted?'mute':'unmute');
    }else{
      for(const [gid,segs] of collapsedByGroup)next=C.setCollapsedGroupSegmentsMuted(next,gid,segs,muted).project;
      if(normalToChange.length)next=C.setClipsMuted(next,normalToChange.map(c=>c.id),muted);
    }
    const count=toChange.length;
    checkpoint(
      muted?(count===1?'mute_segment':'mute_segments'):(count===1?'unmute_segment':'unmute_segments'),
      count===1?(muted?'Muted segment':'Unmuted segment'):(muted?`Muted ${count} segments`:`Unmuted ${count} segments`),
      {count,muted:Boolean(muted)}
    );
    project=next;
    setDirty();
    const keepIds=[];
    for(const u of units){
      if(u.kind==='clip')keepIds.push(u.id);
      else{
        const hit=collapsedSegmentsFor(u.groupId,project.clips).find(s=>Math.abs(s.start-u.start)<=0.005&&Math.abs(s.end-u.end)<=0.005);
        if(hit)keepIds.push(hit.id);
      }
    }
    setSelectedClips(keepIds);
    indexTimeline();
    renderTranscript({edit:true});
    renderTimeline({layout:false});
    scheduleAutoSave(false);
    toast(count===1
      ?(muted?'Segment muted (excluded from playback & export).':'Segment unmuted.')
      :(muted?`${count} segments muted (excluded from playback & export).`:`${count} segments unmuted.`));
    if(wasPlaying){
      const playable=C.renderableClips(project,{forExport:false,monitor:monitorState});
      if(playable.length)startPlayback(playable,Math.min(resumeTime,C.duration({clips:playable})));
    }
  }catch(e){fail(e);}
}
function setSegmentMuted(clipId,muted){setSegmentsMuted([clipId],muted);}
function setSegmentsStarred(clipIds,starred){
  if(busy||arrangementBlocked())return;
  const units=selectedUnits(clipIds);
  const toChange=units.filter(u=>Boolean(u.starred)!==Boolean(starred));
  if(!toChange.length)return;
  try{
    const normalToChange=toChange.filter(u=>u.kind==='clip').map(u=>u.clip);
    const collapsedByGroup=new Map();
    for(const u of toChange){
      if(u.kind==='collapsed'){
        if(!collapsedByGroup.has(u.groupId))collapsedByGroup.set(u.groupId,[]);
        collapsedByGroup.get(u.groupId).push(u.segment);
      }
    }
    let next=project;
    if(collapsedByGroup.size===0&&normalToChange.length===1&&C.isSyncedTrack(project,normalToChange[0].track)){
      next=C.editLockedSegment(project,normalToChange[0].id,starred?'star':'unstar');
    }else{
      for(const [gid,segs] of collapsedByGroup)next=C.setCollapsedGroupSegmentsStarred(next,gid,segs,starred).project;
      if(normalToChange.length)next=C.setClipsStarred(next,normalToChange.map(c=>c.id),starred);
    }
    const count=toChange.length;
    checkpoint(
      starred?(count===1?'star_segment':'star_segments'):(count===1?'unstar_segment':'unstar_segments'),
      count===1?(starred?'Starred segment':'Un-starred segment'):(starred?`Starred ${count} segments`:`Un-starred ${count} segments`),
      {count,starred:Boolean(starred)}
    );
    project=next;
    setDirty();
    const keepIds=[];
    for(const u of units){
      if(u.kind==='clip')keepIds.push(u.id);
      else{
        const hit=collapsedSegmentsFor(u.groupId,project.clips).find(s=>Math.abs(s.start-u.start)<=0.005&&Math.abs(s.end-u.end)<=0.005);
        if(hit)keepIds.push(hit.id);
      }
    }
    setSelectedClips(keepIds);
    renderTimeline({layout:false});
    scheduleAutoSave(false);
    toast(count===1
      ?(starred?'Segment starred.':'Segment un-starred.')
      :(starred?`${count} segments starred.`:`${count} segments un-starred.`));
  }catch(e){fail(e);}
}
function setSegmentStarred(clipId,starred){setSegmentsStarred([clipId],starred);}
function applyMergeSelection(clipIds=selectedClipIds()){
  if(busy||arrangementBlocked())return false;
  const info=inspectActiveMergeSelection(clipIds);
  if(!info.canMerge){
    if(info.reason==='different_sources')toast('Only segments from the same recording can be merged.');
    else if(info.reason==='source_discontinuity')toast('Cannot merge segments with cut or reordered audio between them.');
    else toast('Select two or more contiguous segments on one track to merge.');
    return false;
  }
  try{
    if(info.kind==='collapsed'){
      const res=C.mergeCollapsedGroupSegments(project,info.groupId,info.segments);
      checkpoint('merge_segments',`Merged ${res.count} contiguous segments`,{groupId:info.groupId,count:res.count});
      project=res.project;
      setDirty();
      indexTimeline();
      const mergedSeg=collapsedSegmentsFor(info.groupId,project.clips).find(s=>Math.abs(s.start-res.mergedStart)<=0.01&&Math.abs(s.end-res.mergedEnd)<=0.01);
      setSelectedClips(mergedSeg?[mergedSeg.id]:[]);
      renderTranscript({edit:true});
      renderTimeline({layout:false});
      scheduleAutoSave(false);
      toast(`Merged ${res.count} segments into one segment. ⌘Z to undo.`);
      return true;
    }
    const res=C.mergeClips(project,info.clipIds);
    checkpoint('merge_segments',`Merged ${res.count} contiguous segments`,{mergedClipId:res.mergedClipId,count:res.count});
    project=res.project;
    setDirty();
    indexTimeline();
    setSingleSelectedClip(res.mergedClipId);
    renderTranscript({edit:true});
    renderTimeline({layout:false});
    scheduleAutoSave(false);
    toast(`Merged ${res.count} segments into one segment. ⌘Z to undo.`);
    return true;
  }catch(e){fail(e);return false;}
}
function applyGroupSelectionAction(clipIds=selectedClipIds(),mode='toggle'){
  if(busy||arrangementBlocked())return false;
  const ids=(Array.isArray(clipIds)?clipIds:selectedClipIds()).filter(id=>Boolean(clipById(id)));
  if(!ids.length)return false;
  try{
    let res;
    if(mode==='ungroup'){
      res=C.ungroupClips(project,ids);
      res.action='ungroup';
    }else if(mode==='group'){
      const info=C.inspectGroupSelection(project,ids);
      res=C.groupClips(project,ids);
      res.action=info.action;
    }else{
      res=C.toggleGroupClips(project,ids);
    }
    if(!res.changed)return false;
    const count=res.clipIds.length;
    const isUngroup=res.action==='ungroup';
    const actionName=isUngroup?'ungroup_segments':(res.action==='expand'?'expand_group':'group_segments');
    const summary=isUngroup
      ?`Ungrouped ${count} segments`
      :(res.action==='expand'?`Expanded group to ${count} segments`:`Grouped ${count} segments`);
    checkpoint(actionName,summary,{clipIds:res.clipIds,count,groupId:res.groupId||null});
    project=res.project;
    setDirty();
    const keepIds=isUngroup?ids.filter(id=>clipById(id)):res.clipIds;
    setSelectedClips(keepIds);
    indexTimeline();
    renderTimeline({layout:false});
    scheduleAutoSave(false);
    if(isUngroup)toast(`Ungrouped ${count} segments.`);
    else if(res.action==='expand')toast(`Expanded group to ${count} segments.`);
    else if(res.action==='merge')toast(`Merged ${count} segments into one group.`);
    else toast(`Grouped ${count} segments.`);
    return true;
  }catch(e){fail(e);return false;}
}
function renderMultiSegmentContextMenu(clipIds){
  const units=selectedUnits(clipIds);
  const menu=$('segmentContextMenu');
  if(units.length<=1||!menu){closeSegmentContextMenu();return false;}
  const reviewing=!!project.review;
  const allNormal=units.every(u=>u.kind==='clip');
  const collapsedGroupIds=[...new Set(units.filter(u=>u.kind==='collapsed').map(u=>u.groupId))];
  const trackCount=new Set(units.map(u=>u.laneKey)).size;
  const mutedCount=units.filter(u=>u.muted).length;
  const unmutedCount=units.length-mutedCount;
  const starredCount=units.filter(u=>u.starred).length;
  const unstarredCount=units.length-starredCount;
  const groupInfo=allNormal?C.inspectGroupSelection(project,units.map(u=>u.id)):{action:'none'};
  const mergeInfo=inspectActiveMergeSelection(units.map(u=>u.id));
  const title=trackCount===1?L(`${units.length} segments · 1 track`):L(`${units.length} segments · ${trackCount} tracks`);
  const detailParts=[];
  if(groupInfo.action==='ungroup')detailParts.push(L('Grouped'));
  if(mutedCount)detailParts.push(L(`${mutedCount} muted`));
  const items=[];
  items.push(`<div class="word-menu-status ${starredCount===units.length?'status-candidate':'status-normal'}"><strong>${escape(title)}</strong>${detailParts.length?`<small>${escape(detailParts.join(' · '))}</small>`:''}</div>`);
  if(mergeInfo.canMerge){
    items.push(`<button type="button" role="menuitem" data-segment-action="merge"${reviewing?' disabled':''}><span>⋈ ${escape(L('Merge'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Combine contiguous segments into a single segment'))}</small></button>`);
  }else if(mergeInfo.timelineContiguous){
    const reasonSub=mergeInfo.reason==='different_sources'
      ?L('Only segments from the same recording can be merged.')
      :L('Cannot merge segments with cut or reordered audio between them.');
    items.push(`<button type="button" role="menuitem" data-segment-action="merge" disabled><span>⋈ ${escape(L('Merge'))}</span><small>${escape(reasonSub)}</small></button>`);
  }
  if(groupInfo.action==='ungroup'){
    items.push(`<button type="button" role="menuitem" data-segment-action="ungroup"${reviewing?' disabled':''}><span>⧓ ${escape(L('Ungroup'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Unlink grouped segments (G)'))}</small></button>`);
  }else if(groupInfo.action==='expand'){
    items.push(`<button type="button" role="menuitem" data-segment-action="group"${reviewing?' disabled':''}><span>⊞ ${escape(L('Expand group'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Add selected segments to group (G)'))}</small></button>`);
    items.push(`<button type="button" role="menuitem" data-segment-action="ungroup"${reviewing?' disabled':''}><span>⧓ ${escape(L('Ungroup'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Unlink grouped segments'))}</small></button>`);
  }else if(groupInfo.action==='merge'){
    items.push(`<button type="button" role="menuitem" data-segment-action="group"${reviewing?' disabled':''}><span>⊞ ${escape(L('Merge groups'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Combine selected segments into one group (G)'))}</small></button>`);
    items.push(`<button type="button" role="menuitem" data-segment-action="ungroup"${reviewing?' disabled':''}><span>⧓ ${escape(L('Ungroup'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Unlink grouped segments'))}</small></button>`);
  }else if(groupInfo.action==='group'){
    items.push(`<button type="button" role="menuitem" data-segment-action="group"${reviewing?' disabled':''}><span>⊞ ${escape(L('Group segments'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Link selected segments to move and mute together (G)'))}</small></button>`);
  }
  if(mergeInfo.canMerge||mergeInfo.timelineContiguous||groupInfo.action!=='none')items.push('<hr>');
  if(unmutedCount>0){
    items.push(`<button type="button" role="menuitem" data-segment-action="mute"${reviewing?' disabled':''}><span>🔇 ${escape(L('Mute all'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Exclude all selected segments from playback & export (M)'))}</small></button>`);
  }
  if(mutedCount>0){
    items.push(`<button type="button" role="menuitem" data-segment-action="unmute"${reviewing?' disabled':''}><span>🔊 ${escape(L('Unmute all'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Restore all selected segments in playback & export (R)'))}</small></button>`);
  }
  items.push('<hr>');
  if(unstarredCount>0){
    items.push(`<button type="button" role="menuitem" class="star-action" data-segment-action="star"${reviewing?' disabled':''}><span>★ ${escape(L('Star all'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Highlight all selected segments in red'))}</small></button>`);
  }
  if(starredCount>0){
    items.push(`<button type="button" role="menuitem" data-segment-action="unstar"${reviewing?' disabled':''}><span>☆ ${escape(L('Un-star all'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Remove red highlight from all selected segments'))}</small></button>`);
  }
  items.push('<hr>');
  items.push(`<button type="button" role="menuitem" class="danger-action" data-segment-action="delete"${reviewing?' disabled':''}><span>${escape(L('Delete all'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Remove all selected segments from timeline (Z)'))}</small></button>`);
  items.push(`<button type="button" role="menuitem" class="danger-action" data-segment-action="delete-in-place"${reviewing?' disabled':''}><span>${escape(L('Delete all in place'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Remove all selected segments and leave empty space'))}</small></button>`);
  if(collapsedGroupIds.length===1){
    items.push('<hr>');
    items.push(`<button type="button" role="menuitem" class="expand-action" data-segment-action="expand-track" data-expand-group-id="${escape(collapsedGroupIds[0])}"${reviewing?' disabled':''}><span>⤢ ${escape(L('Expand to separate tracks'))}</span><small>${escape(reviewing?L('Finish review before expanding a collapsed track.'):L('Restore original separate tracks while preserving edits'))}</small></button>`);
  }
  segmentMenuClipId=units[0].id;
  segmentMenuClipIds=units.map(u=>u.id);
  menu.innerHTML=items.join('');
  menu.hidden=false;
  return true;
}
function renderSegmentContextMenu(clipId){
  const menu=$('segmentContextMenu');
  if(!menu){closeSegmentContextMenu();return false;}
  const seg=collapsedSegmentById(clipId);
  if(seg){
    const group=collapsedGroupOf(seg.groupId);
    if(!group){closeSegmentContextMenu();return false;}
    const reviewing=!!project.review;
    const statusParts=[fmt(seg.duration,true),L(`${group.trackIds.length} channels`)];
    if(seg.muted)statusParts.push(L('Muted (excluded from playback & export)'));
    if(seg.starred)statusParts.push(L('Starred'));
    const statusClass=seg.starred?'status-candidate':'status-normal';
    const items=[];
    items.push(`<div class="word-menu-status ${statusClass}"><strong>${escape(group.name)}</strong><small>${escape(statusParts.join(' · '))}</small></div>`);
    if(seg.muted){
      items.push(`<button type="button" role="menuitem" data-segment-action="unmute"${reviewing?' disabled':''}><span>🔊 ${escape(L('Unmute'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Restore segment in playback & export (R)'))}</small></button>`);
    }else{
      items.push(`<button type="button" role="menuitem" data-segment-action="mute"${reviewing?' disabled':''}><span>🔇 ${escape(L('Mute'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Exclude from playback & export'))}</small></button>`);
    }
    items.push('<hr>');
    if(seg.starred){
      items.push(`<button type="button" role="menuitem" data-segment-action="unstar"${reviewing?' disabled':''}><span>☆ ${escape(L('Un-star'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Remove red highlight'))}</small></button>`);
    }else{
      items.push(`<button type="button" role="menuitem" class="star-action" data-segment-action="star"${reviewing?' disabled':''}><span>★ ${escape(L('Star'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Highlight segment in red'))}</small></button>`);
    }
    items.push('<hr>');
    items.push(`<button type="button" role="menuitem" class="danger-action" data-segment-action="delete"${reviewing?' disabled':''}><span>${escape(L('Delete'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Remove across all underlying channels (Z)'))}</small></button>`);
    items.push(`<button type="button" role="menuitem" class="danger-action" data-segment-action="delete-in-place"${reviewing?' disabled':''}><span>${escape(L('Delete in place'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Remove across all underlying channels and leave empty space'))}</small></button>`);
    items.push('<hr>');
    items.push(`<button type="button" role="menuitem" class="expand-action" data-segment-action="expand-track" data-expand-group-id="${escape(group.id)}"${reviewing?' disabled':''}><span>⤢ ${escape(L('Expand to separate tracks'))}</span><small>${escape(reviewing?L('Finish review before expanding a collapsed track.'):L('Restore original separate tracks while preserving edits'))}</small></button>`);
    segmentMenuClipId=seg.id;
    segmentMenuClipIds=[seg.id];
    menu.innerHTML=items.join('');
    menu.hidden=false;
    return true;
  }
  const c=clipById(clipId);
  if(!c){closeSegmentContextMenu();return false;}
  const source=project.sources.find(s=>s.id===c.sourceId);
  const name=source?.name||L('Silence');
  const reviewing=!!project.review;
  const synced=C.isSyncedTrack(project,c.track);
  const statusParts=[fmt(c.duration,true)];
  if(c.muted)statusParts.push(L('Muted (excluded from playback & export)'));
  if(c.starred)statusParts.push(L('Starred'));
  const statusClass=c.starred?'status-candidate':'status-normal';
  const pasteDisabled=!copiedClip||reviewing||synced;
  const pasteSub=reviewing
    ?L('Finish review to edit segments')
    :!copiedClip
      ?L('Copy a segment first')
      :synced
        ?L('Sync-locked track — paste on an unlocked track')
        :L('Paste at playhead · ⌘V');
  const items=[];
  items.push(`<div class="word-menu-status ${statusClass}"><strong>${escape(name)}</strong><small>${escape(statusParts.join(' · '))}</small></div>`);
  if(c.muted){
    items.push(`<button type="button" role="menuitem" data-segment-action="unmute"${reviewing?' disabled':''}><span>🔊 ${escape(L('Unmute'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Restore segment in playback & export (R)'))}</small></button>`);
  }else{
    items.push(`<button type="button" role="menuitem" data-segment-action="mute"${reviewing?' disabled':''}><span>🔇 ${escape(L('Mute'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Exclude from playback & export'))}</small></button>`);
  }
  items.push('<hr>');
  items.push(`<button type="button" role="menuitem" data-segment-action="copy"><span>${escape(L('Copy'))}</span><small>${escape(L('Copy segment · ⌘C'))}</small></button>`);
  items.push(`<button type="button" role="menuitem" data-segment-action="paste"${pasteDisabled?' disabled':''}><span>${escape(L('Paste'))}</span><small>${escape(pasteSub)}</small></button>`);
  items.push('<hr>');
  if(c.starred){
    items.push(`<button type="button" role="menuitem" data-segment-action="unstar"${reviewing?' disabled':''}><span>☆ ${escape(L('Un-star'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Remove red highlight'))}</small></button>`);
  }else{
    items.push(`<button type="button" role="menuitem" class="star-action" data-segment-action="star"${reviewing?' disabled':''}><span>★ ${escape(L('Star'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Highlight segment in red'))}</small></button>`);
  }
  const willRipple=rippleDelete&&!synced&&!C.isFreeTrack(project,c.track);
  items.push('<hr>');
  items.push(`<button type="button" role="menuitem" class="danger-action" data-segment-action="delete"${reviewing?' disabled':''}><span>${escape(L('Delete'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L(willRipple?'Remove segment and close gap (Z)':'Remove segment in place (Z)'))}</small></button>`);
  items.push(`<button type="button" role="menuitem" class="danger-action" data-segment-action="delete-in-place"${reviewing?' disabled':''}><span>${escape(L('Delete in place'))}</span><small>${escape(reviewing?L('Finish review to edit segments'):L('Remove segment and leave empty space'))}</small></button>`);
  segmentMenuClipId=clipId;
  segmentMenuClipIds=[clipId];
  menu.innerHTML=items.join('');
  menu.hidden=false;
  return true;
}
function openSegmentContextMenu(e,clipId){
  if(busy)return;
  const cSeg=collapsedSegmentById(clipId);
  const c=!cSeg?clipById(clipId):null;
  if(!c&&!cSeg){closeSegmentContextMenu();return;}
  closeWordContextMenu();
  closeSourceContextMenu();
  closeTrackContextMenu();
  cancelPendingLaneClick();
  e.preventDefault?.();
  const targetId=cSeg?cSeg.id:c.id;
  const targetLaneKey=cSeg?('group:'+cSeg.groupId):laneKeyForTrack(c.track);
  const targetTrack=cSeg?(collapsedGroupOf(cSeg.groupId)?.trackIds[0]??activeTrack):c.track;
  const currentIds=selectedClipIds();
  const inMulti=currentIds.length>1&&isClipSelected(targetId);
  const clickedGroupId=c?groupIdOf(c):null;
  if(inMulti){
    if(activeLaneKey!==targetLaneKey||activeTrack!==targetTrack){activeLaneKey=targetLaneKey;activeTrack=targetTrack;updateActiveTrackClasses();}
    if(!renderMultiSegmentContextMenu(currentIds))return;
  }else if(clickedGroupId){
    const members=groupMemberIds(clickedGroupId);
    selected.clear();range=null;anchor=null;
    setSelectedClips(members);
    activeLaneKey=targetLaneKey;
    activeTrack=targetTrack;
    renderTimeline({layout:false});
    if(!renderMultiSegmentContextMenu(members))return;
  }else{
    if(selectedClip!==targetId||selectedClips.size>1||selected.size||range){
      selected.clear();range=null;anchor=null;
      setSingleSelectedClip(targetId);
      activeLaneKey=targetLaneKey;
      activeTrack=targetTrack;
      renderTimeline({layout:false});
    }else if(activeLaneKey!==targetLaneKey||activeTrack!==targetTrack){
      activeLaneKey=targetLaneKey;
      activeTrack=targetTrack;
      updateActiveTrackClasses();
    }
    if(!renderSegmentContextMenu(targetId))return;
  }
  const menu=$('segmentContextMenu');
  const vw=window.innerWidth||1200,vh=window.innerHeight||800;
  const mw=menu.offsetWidth||240,mh=menu.offsetHeight||220;
  menu.style.left=Math.max(8,Math.min(e.clientX||0,vw-mw-8))+'px';
  menu.style.top=Math.max(8,Math.min(e.clientY||0,vh-mh-8))+'px';
}
if($('multiMergeBtn'))$('multiMergeBtn').onclick=()=>applyMergeSelection(selectedClipIds());
if($('multiGroupBtn'))$('multiGroupBtn').onclick=()=>applyGroupSelectionAction(selectedClipIds(),'toggle');
if($('multiMuteBtn'))$('multiMuteBtn').onclick=()=>setSegmentsMuted(selectedClipIds(),true);
if($('multiUnmuteBtn'))$('multiUnmuteBtn').onclick=()=>setSegmentsMuted(selectedClipIds(),false);
if($('segmentContextMenu')){
  $('segmentContextMenu').onclick=e=>{
    const item=e.target.closest?.('[data-segment-action]');
    if(!item||item.disabled)return;
    const action=item.dataset.segmentAction,clipId=segmentMenuClipId,clipIds=segmentMenuClipIds.slice();
    const expandGid=item.dataset.expandGroupId;
    closeSegmentContextMenu();
    if(action==='expand-track'&&expandGid){expandCollapsedTrackGroup(expandGid);return;}
    const targets=clipIds.length?clipIds:(clipId?[clipId]:[]);
    if(!targets.length)return;
    if(action==='merge')applyMergeSelection(targets);
    else if(action==='group')applyGroupSelectionAction(targets,'group');
    else if(action==='ungroup')applyGroupSelectionAction(targets,'ungroup');
    else if(action==='mute')setSegmentsMuted(targets,true);
    else if(action==='unmute')setSegmentsMuted(targets,false);
    else if(action==='copy'){setSingleSelectedClip(targets[0]);copySegment();}
    else if(action==='paste')pasteSegment();
    else if(action==='star')setSegmentsStarred(targets,true);
    else if(action==='unstar')setSegmentsStarred(targets,false);
    else if(action==='delete')deleteSelectedSegments(targets);
    else if(action==='delete-in-place')deleteSelectedSegments(targets,{ripple:false});
  };
  $('segmentContextMenu').oncontextmenu=e=>e.preventDefault?.();
}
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
  closeSegmentContextMenu();
  closeTrackContextMenu();
  if(clickedWord&&!selected.has(clickedWord.key)){
    selected=new Set([clickedWord.key]);anchor=clickedWord.key;setSelectedClips([]);range=null;
    activeTrack=clickedWord.track;
    activeLaneKey=laneKeyForTrack(clickedWord.track);
    updateActiveTrackClasses();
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
  const groupBar=e.target.closest?.('[data-group-move-bar]');
  if(groupBar&&selectedClipIds().length>1){openSegmentContextMenu(e,selectedClipIds()[0]);return;}
  const w=wordByKey.get(e.target.closest?.('[data-word-key]')?.dataset.wordKey);
  if(w){openWordContextMenu(e,w);return;}
  const clipEl=e.target.closest?.('[data-clip]');
  if(clipEl){openSegmentContextMenu(e,clipEl.dataset.clip);return;}
  const lane=e.target.closest?.('.lane');
  if(lane){
    if(lane.dataset.collapsedGroup){
      const gid=lane.dataset.collapsedGroup;
      const hitSeg=collapsedSegmentAtPoint(gid,timelineTime(e.clientX),project.clips);
      if(hitSeg)openSegmentContextMenu(e,hitSeg.id);
      else openTrackContextMenu(e,{kind:'group',groupId:gid,laneKey:'group:'+gid});
      return;
    }
    const hit=clipAtTimelinePoint(Number(lane.dataset.track),timelineTime(e.clientX));
    if(hit)openSegmentContextMenu(e,hit.id);
  }
};
$('transcript').oncontextmenu=e=>{
  const w=wordByKey.get(e.target.closest('[data-key]')?.dataset.key);
  openWordContextMenu(e,w||null);
};
$('transcript').onscroll=()=>{closeWordContextMenu();renderSentenceWindow();};
document.addEventListener('pointerdown',e=>{
  if(!$('wordContextMenu').hidden&&!e.target?.closest?.('#wordContextMenu'))closeWordContextMenu();
  if($('sourceContextMenu')&&!$('sourceContextMenu').hidden&&!e.target?.closest?.('#sourceContextMenu'))closeSourceContextMenu();
  if($('segmentContextMenu')&&!$('segmentContextMenu').hidden&&!e.target?.closest?.('#segmentContextMenu'))closeSegmentContextMenu();
  if($('trackContextMenu')&&!$('trackContextMenu').hidden&&!e.target?.closest?.('#trackContextMenu'))closeTrackContextMenu();
  if($('ipadMoreMenu')&&!$('ipadMoreMenu').hidden&&!e.target?.closest?.('#ipadMoreMenu')&&!e.target?.closest?.('#ipadMoreBtn'))closeIPadMoreMenu();
  if($('zoomReadout')&&!$('zoomReadout').hidden&&!e.target?.closest?.('.zoom'))hideZoomReadout();
});
let textDragging=false;
$('transcript').onmousedown=e=>{if(previewPlayback)stop();if(e?.button==null||e.button===0&&!e.ctrlKey){textDragging=false;selectingText=true;}};
document.addEventListener('mouseup',()=>{selectingText=false;});
$('transcript').onmouseup=e=>{
 selectingText=false;
 if((e?.button!=null&&e.button!==0)||e?.ctrlKey)return;
 const sel=window.getSelection();if(!sel||sel.isCollapsed||!sel.rangeCount)return;
 const domRange=sel.getRangeAt(0),keys=[...$('transcript').querySelectorAll('.word')].filter(el=>domRange.intersectsNode(el)).map(el=>el.dataset.key);
 if(keys.length){textDragging=true;selected=new Set(keys);setSelectedClips([]);range=null;renderTimeline();sel.removeAllRanges();}
};
$('transcript').onclick=e=>{
 if(textDragging){textDragging=false;return;}const timeButton=e.target.closest('[data-time]');if(timeButton){seekAndReveal(Number(timeButton.dataset.time));return;}
 const sentenceButton=e.target.closest('.sentence-select');if(sentenceButton){selected=new Set([...sentenceButton.closest('.sentence').querySelectorAll('.word')].map(el=>el.dataset.key));setSelectedClips([]);range=null;renderTimeline();return;}
 const w=wordByKey.get(e.target.closest('[data-key]')?.dataset.key);
 if(w)selectWord(w,e.shiftKey,false);
};
function selectWord(w,extend,fromLane){
 setSelectedClips([]);range=null;
 activeTrack=w.track;
 activeLaneKey=laneKeyForTrack(w.track);
 updateActiveTrackClasses();
 if(extend&&wordByKey.has(anchor)){
   const ordered=chronologicalIndex().list;
   const a=ordered.indexOf(wordByKey.get(anchor)),b=ordered.indexOf(w);
   selected=new Set(ordered.slice(Math.min(a,b),Math.max(a,b)+1).filter(x=>x.track===w.track).map(x=>x.key));
 }else{selected=new Set([w.key]);anchor=w.key;}
 if(!fromLane)seekAndReveal(w.start);
 renderTimeline({layout:false});
 if(fromLane)revealTranscriptWord(w);
}
document.addEventListener('keydown',e=>{
 if(e.target.matches('input:not([type="range"]):not([type="checkbox"]):not([type="radio"]),textarea,select')||e.target.isContentEditable||e.isComposing||document.querySelector('dialog[open]'))return;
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
 if((e.metaKey||e.ctrlKey)&&key==='z'){e.preventDefault();cancelPendingLaneClick();history(!e.shiftKey);}
 else if(e.code==='Space'){e.preventDefault();play();}
 else if(e.key==='Backspace'||e.key==='Delete'){e.preventDefault();flushPendingLaneClick();deleteSelection();}
 else if(!e.metaKey&&!e.ctrlKey&&!e.altKey&&key==='x'){e.preventDefault();flushPendingLaneClick();split();}
 else if(!e.metaKey&&!e.ctrlKey&&!e.altKey&&!e.shiftKey&&key==='z'){flushPendingLaneClick();if(selectedClipIds().length){e.preventDefault();deleteSelectedSegment();}}
 else if(!e.metaKey&&!e.ctrlKey&&!e.altKey&&!e.shiftKey&&key==='m'){
   flushPendingLaneClick();
   const sel=selectedUnits();
   if(sel.length){
     e.preventDefault();
     const shouldMute=sel.some(c=>!c.muted);
     setSegmentsMuted(sel.map(c=>c.id),shouldMute);
   }
 }
 else if(!e.metaKey&&!e.ctrlKey&&!e.altKey&&!e.shiftKey&&key==='r'){
   flushPendingLaneClick();
   const mutedIds=selectedMutedClipIds();
   if(mutedIds.length){e.preventDefault();setSegmentsMuted(mutedIds,false);}
 }
 else if(!e.metaKey&&!e.ctrlKey&&!e.altKey&&!e.shiftKey&&key==='g'){
   flushPendingLaneClick();
   const ids=selectedClipIds().filter(id=>Boolean(clipById(id)));
   if(ids.length>=2&&!project.review){
     const info=C.inspectGroupSelection(project,ids);
     if(info.action!=='none'){e.preventDefault();applyGroupSelectionAction(ids,'toggle');}
   }
 }
 else if(!e.metaKey&&!e.ctrlKey&&!e.altKey&&!e.shiftKey&&(key==='q'||key==='e')){
   e.preventDefault();
   const cur=Number($('rate').value)||1;
   setPlaybackRate(cur+(key==='e'?0.1:-0.1));
 }
 else if(!e.metaKey&&!e.ctrlKey&&!e.altKey&&!e.shiftKey&&key==='t'){
   e.preventDefault();
   setTranscriptHidden(!transcriptHidden);
 }
 else if(!e.metaKey&&!e.ctrlKey&&!e.altKey&&!e.shiftKey&&key==='l'){
   e.preventDefault();
   setLibraryHidden(!libraryHidden);
 }
 else if(!e.metaKey&&!e.ctrlKey&&!e.altKey&&(key==='a'||key==='d')){
   e.preventDefault();
   const dir=key==='a'?-1:1;
   const baseStep=Math.max(0.05,Math.min(5,16/Math.max(scale,0.001)));
   const step=e.shiftKey?Math.min(30,baseStep*5):baseStep;
   seekAndReveal(time+dir*step);
 }
 else if(!e.metaKey&&!e.ctrlKey&&!e.altKey&&(key==='w'||key==='s')){
   e.preventDefault();
   const laneKeys=visualLanes().map(l=>l.laneKey);
   if(laneKeys.length){
     const idx=laneKeys.indexOf(activeLaneKey);
     const nextIdx=idx<0?0:Math.max(0,Math.min(laneKeys.length-1,idx+(key==='w'?-1:1)));
     setActiveLane(laneKeys[nextIdx],{scrollIntoView:true});
   }
 }
 else if(e.key==='Escape'){hideZoomReadout();if(!$('cutTimingNotice').hidden)clearTimingNotice();if(!$('wordContextMenu').hidden||($('sourceContextMenu')&&!$('sourceContextMenu').hidden)||($('segmentContextMenu')&&!$('segmentContextMenu').hidden)||($('trackContextMenu')&&!$('trackContextMenu').hidden)){e.preventDefault();closeWordContextMenu();closeSourceContextMenu();closeSegmentContextMenu();closeTrackContextMenu();return;}cancelPendingLaneClick();stop();cancelDrag();selectedTracks.clear();clearSelection();renderedLabelsSignature='';renderTimeline();renderTranscript();}
});
window.addEventListener('resize',()=>{closeWordContextMenu();closeSourceContextMenu();closeSegmentContextMenu();closeTrackContextMenu();if($('zoomReadout')&&!$('zoomReadout').hidden)updateZoomReadout();renderTimeline();drawReviewWave();});
if(typeof ResizeObserver==='function'){
  const editorNode=document.querySelector?.('.editor');
  if(editorNode){
    let lastObservedH=editorNode.clientHeight||0;
    new ResizeObserver(()=>{
      const h=editorNode.clientHeight||0;
      if(Math.abs(h-lastObservedH)>=2){lastObservedH=h;renderTimeline();}
    }).observe(editorNode);
  }
}
window.addEventListener('blur',()=>{selectingText=false;endHScrollDrag();closeWordContextMenu();closeSourceContextMenu();closeSegmentContextMenu();closeTrackContextMenu();hideZoomReadout();});
closeWordContextMenu();
closeSourceContextMenu();
closeSegmentContextMenu();
closeTrackContextMenu();
render();

if(isNative)native('modelStatus').then(rememberModelStatus).catch(()=>{});
refreshRecentProjects();

function cancelTouchPanMomentum(){
  if(touchPanMomentumRaf!=null){
    if(typeof cancelAnimationFrame==='function')cancelAnimationFrame(touchPanMomentumRaf);
    touchPanMomentumRaf=null;
  }
}
function startTouchPanMomentum(initialVx){
  cancelTouchPanMomentum();
  if(typeof requestAnimationFrame!=='function')return;
  let vx=Math.max(-6,Math.min(6,Number(initialVx)||0));
  if(Math.abs(vx)<0.12)return;
  let lastTs=null;
  const step=ts=>{
    touchPanMomentumRaf=null;
    if(!Number.isFinite(ts))return;
    const sc=$('timelineScroll');
    if(!sc||drag||pinchState)return;
    if(lastTs==null){lastTs=ts;touchPanMomentumRaf=requestAnimationFrame(step);return;}
    const dt=Math.min(48,Math.max(1,ts-lastTs));
    lastTs=ts;
    const prev=sc.scrollLeft;
    setTimelineScrollLeft(prev-vx*dt);
    vx*=Math.pow(0.93,dt/16);
    if(Math.abs(vx)>=0.04&&Math.abs(sc.scrollLeft-prev)>0.1){
      touchPanMomentumRaf=requestAnimationFrame(step);
    }
  };
  touchPanMomentumRaf=requestAnimationFrame(step);
}
function setTouchHoldArmedUI(on){
  $('ipadTouchModeBtn')?.classList?.toggle?.('hold-armed',Boolean(on));
}
function showTouchHoldIndicator(xPx,yPx){
  const el=$('touchHoldIndicator');
  if(!el)return;
  const clampedY=Math.max(32,yPx);
  el.style.left=Math.max(0,xPx)+'px';
  el.style.top=clampedY+'px';
  el.classList?.toggle?.('below',clampedY<84);
  if($('touchHoldPill'))$('touchHoldPill').textContent=L('⬚ Select');
  el.hidden=false;
}
function hideTouchHoldIndicator(){
  const el=$('touchHoldIndicator');
  if(el)el.hidden=true;
}
function cancelTouchLongPress(){
  if(touchHoldSelectTimer){clearTimeout(touchHoldSelectTimer);touchHoldSelectTimer=null;}
  if(touchLongPressTimer){clearTimeout(touchLongPressTimer);touchLongPressTimer=null;}
  hideTouchHoldIndicator();
}
function scheduleTouchLongPress(e,clipId,delayMs=450,wordKey=null){
  if(touchLongPressTimer){clearTimeout(touchLongPressTimer);touchLongPressTimer=null;}
  touchLongPressFired=false;
  if(!isIPad()||(!clipId&&!wordKey))return;
  const cx=e.clientX||0,cy=e.clientY||0;
  touchLongPressTimer=setTimeout(()=>{
    touchLongPressTimer=null;
    if(drag&&drag.moved)return;
    touchLongPressFired=true;
    drag=null;
    hideTouchHoldIndicator();
    setTouchHoldArmedUI(false);
    cancelPendingLaneClick();
    triggerHaptic('medium');
    if(wordKey&&wordByKey.has(wordKey)){
      openWordContextMenu({clientX:cx,clientY:cy,preventDefault(){}},wordByKey.get(wordKey));
    }else if(clipId){
      openSegmentContextMenu({clientX:cx,clientY:cy,preventDefault(){}},clipId);
    }
  },delayMs);
}
function scheduleTouchHoldSelect(e){
  cancelTouchLongPress();
  touchLongPressFired=false;
  if(!isIPad())return;
  const pointerId=e.pointerId;
  touchHoldSelectTimer=setTimeout(()=>{
    touchHoldSelectTimer=null;
    if(!drag||drag.kind!=='touch-pan'||drag.moved||drag.pointer!==pointerId)return;
    cancelPendingLaneClick();
    drag.kind='select';
    drag.holdArmed=true;
    if(Number.isFinite(drag.lastX))drag.x=drag.lastX;
    if(Number.isFinite(drag.lastY))drag.y=drag.lastY;
    drag.start=timelineTime(drag.x);
    drag.startTimelineY=drag.y-timelineTop();
    triggerHaptic('medium');
    setTouchHoldArmedUI(true);
    showTouchHoldIndicator(drag.start*scale,drag.startTimelineY);
    if(drag.laneDesc){
      activeLaneKey=drag.laneDesc.laneKey;
      activeTrack=drag.laneDesc.kind==='track'?drag.laneDesc.track:(collapsedGroupOf(drag.laneDesc.groupId)?.trackIds[0]??activeTrack);
    }else if(drag.track!=null){
      activeTrack=drag.track;activeLaneKey=laneKeyForTrack(drag.track);
    }
    if(drag.clipId&&!(drag.hadMultiSelection&&drag.wasAlreadySelected)){
      selected.clear();range=null;anchor=null;
      const initialIds=drag.clickedGroupId?groupMemberIds(drag.clickedGroupId):[drag.clipId];
      setSelectedClips(drag.shiftKey?[...(drag.baseSelection||[]),...initialIds]:initialIds);
      renderTimeline({layout:false});
    }
    const remainingForMenu=Math.max(200,TOUCH_CONTEXT_MENU_MS-TOUCH_HOLD_SELECT_MS);
    if(drag.clipId||drag.wordKey){
      scheduleTouchLongPress({clientX:drag.x,clientY:drag.y},drag.clipId,remainingForMenu,drag.wordKey);
    }
  },TOUCH_HOLD_SELECT_MS);
}
function formatBytes(bytes){
  const n=Number(bytes)||0;
  if(n>=1e9)return (n/1e9).toFixed(2)+' GB';
  if(n>=1e6)return (n/1e6).toFixed(1)+' MB';
  if(n>=1e3)return Math.round(n/1e3)+' KB';
  return n+' B';
}
function clipAtPlayheadForMute(){
  const sel=selectedUnits();
  if(sel.length)return sel;
  const activeGid=activeCollapsedGroupId();
  if(activeGid){
    const hit=collapsedSegmentAtPoint(activeGid,time,project.clips);
    if(hit)return [{id:hit.id,muted:hit.muted,starred:hit.starred}];
  }
  const direct=clipAtTimelinePoint(activeTrack,time);
  if(direct)return [direct];
  for(const l of visualLanes()){
    if(l.kind==='collapsed-group'){
      const hit=collapsedSegmentAtPoint(l.group.id,time,project.clips);
      if(hit)return [{id:hit.id,muted:hit.muted,starred:hit.starred}];
    }else{
      const hit=clipAtTimelinePoint(l.id,time);
      if(hit)return [hit];
    }
  }
  return [];
}
function toggleSmartMute(){
  if(busy||arrangementBlocked())return;
  const targets=clipAtPlayheadForMute();
  if(!targets.length){toast('Select a segment or place the playhead on one to mute or unmute.');return;}
  const shouldMute=targets.some(c=>!c.muted);
  triggerHaptic('light');
  setSegmentsMuted(targets.map(c=>c.id),shouldMute);
}
function toggleSmartStar(){
  if(busy||arrangementBlocked())return;
  const targets=clipAtPlayheadForMute();
  if(!targets.length){toast('Select a segment to star or un-star.');return;}
  const shouldStar=targets.some(c=>!c.starred);
  triggerHaptic('light');
  setSegmentsStarred(targets.map(c=>c.id),shouldStar);
}
function closeIPadMoreMenu(){
  const menu=$('ipadMoreMenu');
  if(menu){menu.hidden=true;menu.innerHTML='';}
}
function openIPadMoreMenu(){
  const menu=$('ipadMoreMenu');
  if(!menu)return;
  if(!menu.hidden){closeIPadMoreMenu();return;}
  closeWordContextMenu();closeSourceContextMenu();closeSegmentContextMenu();closeTrackContextMenu();
  const reviewing=!!project.review;
  const selIds=selectedClipIds();
  const hasMulti=selIds.length>=2;
  const allNormal=hasMulti&&selIds.every(id=>!isCollapsedSegId(id));
  const groupInfo=allNormal?C.inspectGroupSelection(project,selIds):null;
  const mergeInfo=hasMulti?inspectActiveMergeSelection(selIds):null;
  const items=[
    {action:'copy',label:L('Copy segment'),disabled:!selectedClip||isCollapsedSegId(selectedClip)},
    {action:'paste',label:L('Paste segment'),disabled:!copiedClip||reviewing},
    ...(mergeInfo&&mergeInfo.canMerge?[{action:'merge',label:L('Merge'),disabled:reviewing}]:[]),
    ...(hasMulti&&groupInfo&&groupInfo.action!=='none'?[{action:'group',label:groupInfo.action==='ungroup'?L('Ungroup'):L('Group segments'),disabled:reviewing}]:[]),
    {action:'silence',label:L('Insert silence'),disabled:reviewing||recordingState.active||C.isSyncedTrack(project,activeTrack)},
    {sep:true},
    ...(canRecord()?[{action:'record',label:L('Record audio'),disabled:reviewing||recordingState.active}]:[]),
    ...(canRoomMicPair()?[{action:'roomMic',label:L('Stereo & iPhone Room Mic…'),disabled:reviewing}]:[]),
    {action:'import',label:L('Import audio'),disabled:reviewing||recordingState.active},
    {action:'multispeaker',label:L('Multi-speaker sync'),disabled:reviewing},
    {action:'music',label:L('Import music'),disabled:reviewing},
    {action:'addTrack',label:L('Add track'),disabled:reviewing},
    {sep:true},
    {action:'copyLocalAudio',label:L('Copy source audio to iPad…'),disabled:!project.sources.length},
    {action:'save',label:L('Save Project'),disabled:recordingState.active},
    {action:'saveAs',label:L('Save Project As…'),disabled:recordingState.active},
    {action:'cloudSync',label:L('iCloud Sync & Local Audio')},
    {action:'preprocess',label:L('Audio Preprocessing…'),disabled:reviewing||!project.sources.length},
    {sep:true},
    {action:'exportAudio',label:L('Export Audio…'),disabled:!project.clips.length},
    {action:'exportSubtitles',label:L('Export transcript'),disabled:!audibleWordCount},
    {sep:true},
    {action:'language',label:displayLanguage==='zh'?'Language: English':'语言：切换为中文'},
    {action:'cheatsheet',label:L('Show Cheatsheet')}
  ];
  menu.innerHTML=items.map(it=>it.sep?'<hr>':`<button type="button" role="menuitem" data-ipad-more="${escape(it.action)}"${it.disabled?' disabled':''}><span>${escape(it.label)}</span></button>`).join('');
  menu.hidden=false;
  const btn=$('ipadMoreBtn');
  const rect=btn?.getBoundingClientRect?.()||{right:window.innerWidth-12,bottom:56};
  const mw=menu.offsetWidth||250;
  menu.style.left=Math.max(8,Math.min((rect.right||window.innerWidth-12)-mw,window.innerWidth-mw-8))+'px';
  menu.style.top=Math.max(54,(rect.bottom||56)+6)+'px';
}
function renderIPadToolbar(){
  const bar=$('ipadToolbar');
  if(!bar)return;
  bar.hidden=!isIPad();
  if(!isIPad())return;
  if($('ipadProjectTitle'))$('ipadProjectTitle').textContent=project.name||L('Untitled episode');
  if($('ipadSaveAsBtn'))$('ipadSaveAsBtn').disabled=busy||recordingState.active;
  if($('ipadUndoBtn'))$('ipadUndoBtn').disabled=busy||!undoStack.length;
  if($('ipadRedoBtn'))$('ipadRedoBtn').disabled=busy||!redoStack.length;
  const reviewing=!!project.review;
  const recActive=recordingState.active;
  if($('ipadRecordBtn')){
    $('ipadRecordBtn').hidden=!canRecord();
    $('ipadRecordBtn').disabled=busy||reviewing;
    $('ipadRecordBtn').classList?.toggle?.('recording',recActive);
    if($('ipadRecordLabel')){
      if(recActive)$('ipadRecordLabel').textContent=`${L('Stop')} · ${fmt(recordingState.elapsed)}`;
      else ui($('ipadRecordLabel'),roomMicState.connected?'Record 4ch':'Record');
    }
  }
  if($('ipadRoomMicBtn')){
    $('ipadRoomMicBtn').hidden=!canRoomMicPair();
    $('ipadRoomMicBtn').disabled=busy||reviewing;
    $('ipadRoomMicBtn').classList?.toggle?.('paired',Boolean(roomMicState.connected));
    $('ipadRoomMicBtn').classList?.toggle?.('searching',Boolean(roomMicState.searching&&!roomMicState.connected));
    if($('ipadRoomMicLabel')){
      if(roomMicState.connected){
        const peer=roomMicState.companions?.find(p=>p.connected);
        $('ipadRoomMicLabel').textContent=peer?`${peer.name} (4ch)`:L('iPhone (4ch)');
      }else if(roomMicState.searching){
        ui($('ipadRoomMicLabel'),'Searching…');
      }else{
        ui($('ipadRoomMicLabel'),recordingCaptureMode==='stereo'?'Stereo · iPhone':'Mono · iPhone');
      }
    }
  }
  const targets=clipAtPlayheadForMute();
  const hasTargets=targets.length>0;
  const allMuted=hasTargets&&targets.every(c=>c.muted);
  if($('ipadSplitBtn'))$('ipadSplitBtn').disabled=busy||reviewing||recActive||!project.clips.length;
  if($('ipadMuteBtn')){
    $('ipadMuteBtn').disabled=busy||reviewing||recActive||!hasTargets;
    $('ipadMuteBtn').classList?.toggle?.('muted-active',allMuted);
    $('ipadMuteBtn').innerHTML=(allMuted?'🔊 ':'🔇 ')+`<span>${escape(L(allMuted?'Unmute':'Mute'))}</span>`;
  }
  if($('ipadStarBtn'))$('ipadStarBtn').disabled=busy||reviewing||recActive||!hasTargets;
  const hasDeletable=selected.size>0||selectedClipIds().length>0||!!range;
  if($('ipadDeleteBtn'))$('ipadDeleteBtn').disabled=busy||recActive||!hasDeletable;
  if($('ipadTouchModeBtn')){
    $('ipadTouchModeBtn').classList?.toggle?.('select-mode',ipadTouchMode==='select');
    if($('ipadTouchModeLabel'))ui($('ipadTouchModeLabel'),ipadTouchMode==='select'?'⬚ Select':'✋ Pan');
  }
  if($('ipadLibraryToggle'))$('ipadLibraryToggle').classList?.toggle?.('active',!libraryHidden);
  if($('ipadTranscriptToggle'))$('ipadTranscriptToggle').classList?.toggle?.('active',!transcriptHidden);
}
function renderCloudSyncStatus(){
  const synced=Boolean(isCloudProject);
  const outsideActiveRoot=Boolean(synced&&projectDir&&inActiveCloudRoot===false&&cloudRootInfo?.available);
  const rev=currentCloudSync?.revision;
  const dev=currentCloudSync?.lastEditedByDevice;
  const label=synced?(rev?`iCloud · r${rev}`:'iCloud Synced'):'Local';
  if($('ipadSyncPill')){
    $('ipadSyncPill').classList?.toggle?.('synced',synced&&!outsideActiveRoot&&!cloudConflicts.length&&!pendingCloudUpdate);
    $('ipadSyncPill').classList?.toggle?.('warning',Boolean(outsideActiveRoot||cloudConflicts.length||pendingCloudUpdate));
    if($('ipadSyncPillText')){
      if(cloudConflicts.length)ui($('ipadSyncPillText'),'Conflict');
      else if(pendingCloudUpdate)ui($('ipadSyncPillText'),'Update ready');
      else if(outsideActiveRoot)ui($('ipadSyncPillText'),'Other iCloud');
      else $('ipadSyncPillText').textContent=synced?(rev?`${L('iCloud')} · r${rev}`:L('iCloud')):L('Local');
    }
  }
  if($('cloudSyncOpenBtn')){
    $('cloudSyncOpenBtn').classList?.toggle?.('synced',synced);
    if($('cloudFootStatus')){
      $('cloudFootStatus').textContent=synced?(dev?`${L('iCloud Synced')} · ${dev}`:L('iCloud Synced')):L('iCloud Sync');
    }
  }
  renderSpaciousTopMenu();
}
function renderCloudSyncBanner(){
  const banner=$('cloudSyncBanner');
  if(!banner)return;
  if(cloudConflicts.length){
    banner.hidden=false;
    banner.classList?.add?.('conflict');
    if($('cloudSyncBannerText'))ui($('cloudSyncBannerText'),'iCloud sync conflict detected between Mac and iPad. Review to keep your edits.');
    if($('cloudSyncReloadBtn'))$('cloudSyncReloadBtn').hidden=true;
    if($('cloudSyncResolveBtn'))$('cloudSyncResolveBtn').hidden=false;
    return;
  }
  if(pendingCloudUpdate){
    banner.hidden=false;
    banner.classList?.remove?.('conflict');
    const dev=pendingCloudUpdate.device||L('Another device');
    if($('cloudSyncBannerText'))$('cloudSyncBannerText').textContent=L(`Newer edits synced from ${dev}.`);
    if($('cloudSyncReloadBtn'))$('cloudSyncReloadBtn').hidden=false;
    if($('cloudSyncResolveBtn'))$('cloudSyncResolveBtn').hidden=true;
    return;
  }
  banner.hidden=true;
}
function renderIPadLocalAudioBanner(){
  const banner=$('ipadLocalAudioBanner');
  if(!banner)return;
  const show=isIPad()&&project.sources.length>0&&missingSourceIds.size>0;
  banner.hidden=!show;
  if(!show)return;
  const total=project.sources.length,ready=Math.max(0,total-missingSourceIds.size);
  if($('ipadLocalAudioText')){
    $('ipadLocalAudioText').textContent=L(`Save local source audio copies on this iPad (${ready}/${total} ready) — edits sync over iCloud.`);
  }
}
function handleRemoteCloudSyncUpdate(info){
  if(!info)return;
  pendingCloudUpdate=info;
  renderCloudSyncStatus();
  if(!dirty&&!playing&&!playPending&&!busy&&projectDir){
    reloadFromCloud(true,info.device);
  }else{
    renderCloudSyncBanner();
  }
}
async function reloadFromCloud(silent=false,fromDevice=''){
  if(busy||!projectDir)return;
  const savedTime=time,savedScroll=$('timelineScroll')?.scrollLeft||0;
  try{
    const r=await native('reloadProjectFromDisk');
    if(r&&!r.cancelled){
      pendingCloudUpdate=null;
      loadProject(r);
      time=Math.min(savedTime,timelineIndex(project.clips).duration);
      if($('timelineScroll')){$('timelineScroll').scrollLeft=savedScroll;syncHorizontalScrollbar();}
      updatePlayback();
      renderCloudSyncBanner();
      toast(fromDevice?`Synced latest edits from ${fromDevice}.`:'Loaded latest edits from iCloud.');
    }
  }catch(e){if(!silent)fail(e);}
}
function renderCloudSyncDialogContent(){
  const synced=Boolean(isCloudProject);
  const outsideActiveRoot=Boolean(synced&&projectDir&&inActiveCloudRoot===false&&cloudRootInfo?.available);
  if($('cloudSyncBadge')){
    const badgeKey=outsideActiveRoot?'Different iCloud folder':(synced?'Synced via iCloud':'Local only');
    $('cloudSyncBadge').textContent=L(badgeKey);
    $('cloudSyncBadge').classList?.toggle?.('synced',synced&&!outsideActiveRoot);
    $('cloudSyncBadge').classList?.toggle?.('warning',outsideActiveRoot);
  }
  if($('cloudSyncInfo')){
    const lines=[];
    if(synced){
      const rev=currentCloudSync?.revision;
      const dev=currentCloudSync?.lastEditedByDevice;
      const at=currentCloudSync?.lastEditedAt?formatClock(currentCloudSync.lastEditedAt):'';
      lines.push(rev&&dev?L(`Revision ${rev} · Last edited on ${dev}${at?' at '+at:''}`):L('Edits auto-sync over iCloud.'));
    }else{
      lines.push(L('This project is stored locally on this device.'));
    }
    if(projectLocationDisplay){
      lines.push(`${L('Current folder')}: ${projectLocationDisplay}`);
    }else if(projectDir){
      lines.push(`${L('Current folder')}: ${projectDir}`);
    }
    if(outsideActiveRoot){
      lines.push(L('This project is saved outside your currently linked iCloud folder. Sync it to copy it into your active iCloud folder, or use Save Project As… to pick a location.'));
    }
    if(cloudRootInfo?.displayPath){
      lines.push(`${L('Active iCloud folder')}: ${cloudRootInfo.displayPath}`);
    }else if(cloudRootInfo&&!cloudRootInfo.available){
      lines.push(L('iCloud Drive is unavailable. Sign in to iCloud or link an iCloud Drive folder.'));
    }
    $('cloudSyncInfo').innerHTML=lines.map(l=>`<div>${escape(l)}</div>`).join('');
  }
  if($('cloudEnableSyncBtn')){
    const hasContent=Boolean(project.sources.length||project.clips.length);
    const canSyncToActive=(!synced||outsideActiveRoot)&&hasContent;
    $('cloudEnableSyncBtn').hidden=!canSyncToActive;
    ui($('cloudEnableSyncBtn'),outsideActiveRoot?'Sync to active iCloud folder':'Sync Project to iCloud');
  }
  if($('cloudSaveAsBtn')){
    $('cloudSaveAsBtn').hidden=!isIPad();
    $('cloudSaveAsBtn').disabled=busy||recordingState.active;
  }
  if($('cloudCheckUpdatesBtn'))$('cloudCheckUpdatesBtn').hidden=!synced;
  if($('cloudRevealFolderBtn'))$('cloudRevealFolderBtn').hidden=isIPad();
  if($('cloudResetFolderBtn'))$('cloudResetFolderBtn').hidden=cloudRootInfo?.mode!=='custom_bookmark';
  if($('cloudMacTransferSection'))$('cloudMacTransferSection').hidden=isIPad()||!appCapabilities.exportSourceCopies;
  if($('cloudExportSourcesBtn'))$('cloudExportSourcesBtn').disabled=!project.sources.length;
  if($('cloudIPadMediaSection')){
    $('cloudIPadMediaSection').hidden=!isIPad();
    if(isIPad()){
      const list=$('cloudIPadMediaList');
      const items=currentLocalMedia?.sources||project.sources.map(s=>({
        id:s.id,name:s.name,fileName:s.name,expectedBytes:s.fileSize||0,localBytes:0,cached:!missingSourceIds.has(s.id)
      }));
      const cachedCount=items.filter(x=>x.cached).length;
      const totalBytes=Number(currentLocalMedia?.totalLocalBytes)||0;
      if($('cloudIPadMediaSummary')){
        $('cloudIPadMediaSummary').textContent=`${cachedCount}/${items.length} ${L('ready')}${totalBytes?' · '+formatBytes(totalBytes):''}`;
      }
      if(list){
        list.innerHTML=items.length?items.map(s=>`<div class="cloud-media-row"><div><b>${escape(s.name)}</b><small>${escape(s.fileName)}${s.expectedBytes||s.localBytes?' · '+formatBytes(s.localBytes||s.expectedBytes):''}</small></div><span class="cloud-media-pill${s.cached?' cached':''}">${escape(L(s.cached?'✓ Cached on iPad':'⚠ Needs copy'))}</span></div>`).join(''):`<div class="subtle">${escape(L('No source audio in this project yet.'))}</div>`;
      }
      if($('cloudCopyAudioBtn'))$('cloudCopyAudioBtn').disabled=!project.sources.length;
      if($('cloudClearAudioBtn'))$('cloudClearAudioBtn').disabled=cachedCount===0;
    }
  }
  if($('cloudConflictSection')){
    $('cloudConflictSection').hidden=!cloudConflicts.length;
    if(cloudConflicts.length&&$('cloudConflictList')){
      $('cloudConflictList').innerHTML=cloudConflicts.map(c=>`<div><b>${escape(c.device||L('Another device'))}</b> · ${escape(c.revision?'r'+c.revision:'')} ${escape(formatClock(c.modifiedAt)||c.modifiedAt||'')}</div>`).join('');
    }
  }
}
async function openCloudSyncDialog(){
  if(busy)return;
  if(isNative){
    try{
      const status=await native('cloudStatus',{sources:project.sources});
      if(status?.cloudRoot)cloudRootInfo=status.cloudRoot;
      if(typeof status?.isCloud==='boolean')isCloudProject=status.isCloud;
      if(typeof status?.inActiveCloudRoot==='boolean')inActiveCloudRoot=status.inActiveCloudRoot;
      if(typeof status?.projectFolderName==='string')projectFolderName=status.projectFolderName;
      if(typeof status?.projectLocationDisplay==='string')projectLocationDisplay=status.projectLocationDisplay;
      if(status?.localMedia)currentLocalMedia=status.localMedia;
      if(Array.isArray(status?.conflicts))cloudConflicts=status.conflicts;
    }catch(_){}
  }
  renderCloudSyncStatus();
  renderCloudSyncBanner();
  renderCloudSyncDialogContent();
  I.apply($('cloudSyncDialog'));
  $('cloudSyncDialog')?.showModal?.();
}
async function syncCurrentProjectToCloud(){
  if(busy)return;
  if(!project.sources.length&&!project.clips.length){toast('Add some audio to the project first.');return;}
  work('Syncing project to iCloud');
  try{
    const payload=serializableProjectPayload(project,{omitCachedPeaks:false});
    const r=await native('syncProjectToCloud',{project:payload,uiState:currentUiState(),historyEntry:pendingHistoryEntry});
    if(r&&!r.cancelled){
      if(r.directory)projectDir=r.directory;
      isCloudProject=true;
      inActiveCloudRoot=typeof r.inActiveCloudRoot==='boolean'?r.inActiveCloudRoot:true;
      if(typeof r.projectFolderName==='string')projectFolderName=r.projectFolderName;
      if(typeof r.projectLocationDisplay==='string')projectLocationDisplay=r.projectLocationDisplay;
      if(r.cloudSync){currentCloudSync=r.cloudSync;project={...project,cloudSync:r.cloudSync};}
      if(r.projectKey)currentProjectKey=r.projectKey;
      if(r.localMedia)currentLocalMedia=r.localMedia;
      if(r.cloudRoot)cloudRootInfo=r.cloudRoot;
      if(r.remappedProcessedPaths&&typeof r.remappedProcessedPaths==='object'){
        const remap=r.remappedProcessedPaths;
        project={...project,sources:project.sources.map(s=>remap[s.id]?{...s,processedPath:remap[s.id]}:s)};
      }
      if(projectDir)rememberSavedMedia(project,projectDir);
      pendingHistoryEntry=null;setDirty(false);
      renderCloudSyncStatus();
      if($('cloudSyncDialog')?.open)renderCloudSyncDialogContent();
      refreshRecentProjects();
      toast('Project is now synced via iCloud. Raw audio stays local on each device.');
    }
  }catch(e){fail(e,true);}finally{finished();}
}
async function exportSourceCopiesForIPad(){
  if(busy)return;
  if(!project.sources.length){toast('Add some audio to the project first.');return;}
  work('Exporting source audio copies for iPad');
  try{
    const r=await native('exportSourceCopies',{sources:project.sources,projectName:project.name});
    if(r&&!r.cancelled){
      toast(`Exported ${r.copiedCount||0} audio file${r.copiedCount===1?'':'s'} (${formatBytes(r.totalBytes)}) for iPad transfer.`);
    }
  }catch(e){fail(e);}finally{finished();}
}
async function removeLocalAudioCopiesOnIPad(){
  if(busy||!isIPad())return;
  if(!confirm(L('Remove local source audio copies from this iPad? Your iCloud edits and Mac recordings stay safe.')))return;
  stop();
  try{
    const r=await native('removeLocalAudioCopies',{projectKey:currentProjectKey,sources:project.sources});
    if(r?.localMedia)currentLocalMedia=r.localMedia;
    missingSourceIds=new Set(project.sources.map(s=>s.id));
    render();
    renderIPadLocalAudioBanner();
    if($('cloudSyncDialog')?.open)renderCloudSyncDialogContent();
    toast(`Removed local audio copies (${formatBytes(r?.freedBytes||0)} freed).`);
  }catch(e){fail(e);}
}
async function resolveCloudConflictChoice(choice){
  if(busy||!cloudConflicts.length)return;
  work('Resolving iCloud conflict');
  try{
    const r=await native('resolveCloudConflict',{choice,url:cloudConflicts[0]?.url});
    cloudConflicts=[];
    if(r&&r.project){loadProject(r);}
    renderCloudSyncBanner();
    renderCloudSyncStatus();
    if($('cloudSyncDialog')?.open)renderCloudSyncDialogContent();
    toast('iCloud sync conflict resolved.');
  }catch(e){fail(e);}finally{finished();}
}
function renderIPadProjectsList(){
  const list=$('ipadProjectsList'),sub=$('ipadProjectsSubtitle');
  if(!list)return;
  if(sub){
    sub.textContent=cloudRootInfo?.displayPath?`${L('iCloud folder')}: ${cloudRootInfo.displayPath}`:L('Projects synced via iCloud appear here automatically.');
  }
  const items=recentProjects||[];
  if(!items.length){
    list.innerHTML=`<div class="subtle" style="padding:18px;text-align:center">${escape(L('No synced or local projects found yet. Sync a project on your Mac or tap New Project.'))}</div>`;
    return;
  }
  list.innerHTML=items.map(p=>{
    const isCurrent=projectDir&&p.directory===projectDir;
    const cloudBadge=p.isCloud?`<span class="recent-cloud-badge">☁ ${escape(L('iCloud'))}</span>`:'';
    const mediaBadge=Number(p.localMediaTotal)>0?`<span class="recent-media-badge${p.localMediaCached===p.localMediaTotal?' ready':''}">${Number(p.localMediaCached)||0}/${Number(p.localMediaTotal)} ${escape(L('audio'))}</span>`:'';
    const meta=[p.mode==='multispeaker'?L('Multi-speaker'):L('Single'),p.lastEditedByDevice||'',formatClock(p.updatedAt)||(p.updatedAt||'').slice(0,10)].filter(Boolean).join(' · ');
    return `<button type="button" class="ipad-project-row${isCurrent?' current':''}" data-ipad-project-path="${escape(p.path)}"><div><b>${escape(p.name)}</b>${cloudBadge}${mediaBadge}<small>${escape(meta)}</small></div><span>›</span></button>`;
  }).join('');
}
function openIPadProjectsDialog(){
  if(busy)return;
  refreshRecentProjects();
  renderIPadProjectsList();
  I.apply($('ipadProjectsDialog'));
  $('ipadProjectsDialog')?.showModal?.();
}
function applyPlatformMode(info){
  if(!info)return;
  if(info.platform)appPlatform=info.platform;
  if(info.deviceName)appDeviceName=info.deviceName;
  if(info.capabilities&&typeof info.capabilities==='object')appCapabilities={...appCapabilities,...info.capabilities};
  else if(appPlatform==='iPadOS')appCapabilities={...appCapabilities,transcription:true,transcriptionMode:'draft',speechDetection:true,recording:true,localAudioVault:true,exportSourceCopies:false};
  if(info.cloudRoot)cloudRootInfo=info.cloudRoot;
  if(info.roomMic)handleRoomMicStatusEvent(info.roomMic);
  const ipad=isIPad();
  document.documentElement?.classList?.toggle?.('platform-ipad',ipad);
  document.body?.classList?.toggle?.('platform-ipad',ipad);
  if($('localAudioFootText'))ui($('localAudioFootText'),ipad?'Audio stays on this iPad':'Audio stays on this Mac');
  if($('transcribeRow'))$('transcribeRow').hidden=!canTranscribe();
  if(isDraftTranscriptionPlatform()&&!modelStatus&&$('modelManage'))ui($('modelManage'),'Model: Auto (ZH + EN) ▾');
  syncSilenceModeUI();
  renderRecordingBar();
  updateModelDialogCopy();
  if(ipad&&!project.sources.length&&!project.clips.length){
    if(!libraryHidden){
      libraryHidden=true;
      document.querySelector?.('.workspace')?.classList?.toggle?.('library-hidden',true);
      const lib=document.querySelector?.('.library');
      if(lib)lib.hidden=true;
      if($('showLibrary'))$('showLibrary').hidden=false;
    }
    if((window.innerWidth||1024)<=960&&!transcriptHidden){
      transcriptHidden=true;
      document.querySelector?.('.workspace')?.classList?.toggle?.('transcript-hidden',true);
      if($('transcriptPanel'))$('transcriptPanel').hidden=true;
      if($('showTranscript'))$('showTranscript').hidden=false;
    }
  }
  renderIPadToolbar();
  renderCloudSyncStatus();
  renderIPadLocalAudioBanner();
  renderSources();
  renderTranscript();
}

// Wire macOS spacious/full-screen floating top studio menu bar
if($('topMenuOpenBtn'))$('topMenuOpenBtn').onclick=()=>openCurrentProject();
if($('topMenuSaveBtn'))$('topMenuSaveBtn').onclick=()=>saveCurrentProject(false);
if($('topMenuSaveAsBtn'))$('topMenuSaveAsBtn').onclick=()=>saveCurrentProject(true);
if($('topMenuNewBtn'))$('topMenuNewBtn').onclick=()=>newProject();
if($('topMenuUndoBtn'))$('topMenuUndoBtn').onclick=()=>history(true);
if($('topMenuRedoBtn'))$('topMenuRedoBtn').onclick=()=>history(false);
if($('topMenuPreprocessBtn'))$('topMenuPreprocessBtn').onclick=()=>openPreprocessDialog();
if($('topMenuCloudBtn'))$('topMenuCloudBtn').onclick=()=>openCloudSyncDialog();
if($('topMenuExportBtn'))$('topMenuExportBtn').onclick=()=>openExportDialog();
if($('topMenuCheatsheetBtn'))$('topMenuCheatsheetBtn').onclick=()=>openCheatsheetDialog();
if($('topMenuLangBtn'))$('topMenuLangBtn').onclick=()=>toggleLanguage();

// Wire iPad toolbar, touch actions, long-press, pinch-zoom, and iCloud Sync dialogs
if($('ipadProjectsBtn'))$('ipadProjectsBtn').onclick=openIPadProjectsDialog;
if($('ipadSaveAsBtn'))$('ipadSaveAsBtn').onclick=()=>saveCurrentProject(true);
if($('ipadSyncPill'))$('ipadSyncPill').onclick=openCloudSyncDialog;
if($('ipadSaveAsDestCloudRoot'))$('ipadSaveAsDestCloudRoot').onchange=updateIPadSaveAsConfirmLabel;
if($('ipadSaveAsDestPickFolder'))$('ipadSaveAsDestPickFolder').onchange=updateIPadSaveAsConfirmLabel;
if($('ipadSaveAsCancel'))$('ipadSaveAsCancel').onclick=()=>$('ipadSaveAsDialog')?.close?.();
if($('ipadSaveAsConfirm'))$('ipadSaveAsConfirm').onclick=confirmIPadSaveAs;
if($('ipadSaveAsName'))$('ipadSaveAsName').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();confirmIPadSaveAs();}};
if($('cloudSyncOpenBtn'))$('cloudSyncOpenBtn').onclick=openCloudSyncDialog;
if($('ipadUndoBtn'))$('ipadUndoBtn').onclick=()=>{triggerHaptic('light');history(true);};
if($('ipadRedoBtn'))$('ipadRedoBtn').onclick=()=>{triggerHaptic('light');history(false);};
if($('ipadRecordBtn'))$('ipadRecordBtn').onclick=()=>{if(recordingState.active)stopIPadRecording();else startIPadRecording();};
if($('ipadRoomMicBtn'))$('ipadRoomMicBtn').onclick=openRoomMicDialog;
if($('roomMicClose'))$('roomMicClose').onclick=()=>$('roomMicDialog')?.close?.();
if($('roomMicModeStereo'))$('roomMicModeStereo').onchange=()=>{if($('roomMicModeStereo').checked){recordingCaptureMode='stereo';renderRoomMicDialogContent();renderIPadToolbar();}};
if($('roomMicModeMono'))$('roomMicModeMono').onchange=()=>{if($('roomMicModeMono').checked){recordingCaptureMode='mono';renderRoomMicDialogContent();renderIPadToolbar();}};
if($('roomMicPairBtn'))$('roomMicPairBtn').onclick=async()=>{try{const r=await native('startRoomMicPairing');if(r)handleRoomMicStatusEvent(r);toast('Searching for iPhone running Two Of Coins Studio on local Wi-Fi…');}catch(e){fail(e);}};
if($('roomMicDisconnectBtn'))$('roomMicDisconnectBtn').onclick=async()=>{try{const r=await native('stopRoomMicPairing',{disconnect:true});if(r)handleRoomMicStatusEvent(r);toast('Disconnected iPhone Room Mic.');}catch(e){fail(e);}};
if($('roomMicRecordNowBtn'))$('roomMicRecordNowBtn').onclick=()=>{$('roomMicDialog')?.close?.();startIPadRecording();};
if($('recordAudioBtn'))$('recordAudioBtn').onclick=startIPadRecording;
if($('emptyRecord'))$('emptyRecord').onclick=startIPadRecording;
if($('recordingPauseBtn'))$('recordingPauseBtn').onclick=togglePauseIPadRecording;
if($('recordingCancelBtn'))$('recordingCancelBtn').onclick=cancelIPadRecording;
if($('recordingStopBtn'))$('recordingStopBtn').onclick=stopIPadRecording;
if($('ipadSplitBtn'))$('ipadSplitBtn').onclick=()=>{triggerHaptic('light');split();};
if($('ipadMuteBtn'))$('ipadMuteBtn').onclick=toggleSmartMute;
if($('ipadStarBtn'))$('ipadStarBtn').onclick=toggleSmartStar;
if($('ipadDeleteBtn'))$('ipadDeleteBtn').onclick=()=>{triggerHaptic('medium');deleteSelection();};
if($('ipadTouchModeBtn'))$('ipadTouchModeBtn').onclick=()=>{ipadTouchMode=ipadTouchMode==='pan'?'select':'pan';triggerHaptic('light');renderIPadToolbar();};
if($('ipadLibraryToggle'))$('ipadLibraryToggle').onclick=()=>{setLibraryHidden(!libraryHidden);renderIPadToolbar();};
if($('ipadTranscriptToggle'))$('ipadTranscriptToggle').onclick=()=>{setTranscriptHidden(!transcriptHidden);renderIPadToolbar();};
if($('ipadMoreBtn'))$('ipadMoreBtn').onclick=openIPadMoreMenu;
if($('ipadMoreMenu')){
  $('ipadMoreMenu').onclick=e=>{
    const item=e.target.closest?.('[data-ipad-more]');
    if(!item||item.disabled)return;
    const act=item.dataset.ipadMore;
    closeIPadMoreMenu();
    if(act==='copy')copySegment();
    else if(act==='paste')pasteSegment();
    else if(act==='merge')applyMergeSelection(selectedClipIds());
    else if(act==='group')applyGroupSelectionAction(selectedClipIds(),'toggle');
    else if(act==='silence')openSilenceDialog();
    else if(act==='record')startIPadRecording();
    else if(act==='roomMic')openRoomMicDialog();
    else if(act==='import')importAudio();
    else if(act==='multispeaker')openMultiSpeakerDialog();
    else if(act==='music')importMusic();
    else if(act==='addTrack')openAddTrackDialog();
    else if(act==='copyLocalAudio')relinkMissingAudio();
    else if(act==='save')saveCurrentProject(false);
    else if(act==='saveAs')saveCurrentProject(true);
    else if(act==='cloudSync')openCloudSyncDialog();
    else if(act==='preprocess')openPreprocessDialog();
    else if(act==='exportAudio')openExportDialog();
    else if(act==='exportSubtitles')$('exportSubtitles')?.click?.();
    else if(act==='language')toggleLanguage();
    else if(act==='cheatsheet')openCheatsheetDialog();
  };
}
if($('singleMuteBtn'))$('singleMuteBtn').onclick=toggleSmartMute;
if($('singleStarBtn'))$('singleStarBtn').onclick=toggleSmartStar;
if($('singleCopyBtn'))$('singleCopyBtn').onclick=()=>{triggerHaptic('light');copySegment();};
if($('singleDeleteBtn'))$('singleDeleteBtn').onclick=()=>{triggerHaptic('medium');deleteSelectedSegment();};
if($('cloudSyncReloadBtn'))$('cloudSyncReloadBtn').onclick=()=>reloadFromCloud(false,pendingCloudUpdate?.device||'');
if($('cloudSyncResolveBtn'))$('cloudSyncResolveBtn').onclick=openCloudSyncDialog;
if($('cloudSyncDismissBtn'))$('cloudSyncDismissBtn').onclick=()=>{pendingCloudUpdate=null;renderCloudSyncBanner();renderCloudSyncStatus();};
if($('ipadCopyAudioBtn'))$('ipadCopyAudioBtn').onclick=relinkMissingAudio;
if($('ipadAudioDetailsBtn'))$('ipadAudioDetailsBtn').onclick=openCloudSyncDialog;
function applyCloudRootChangeResult(r,toastMsg){
  if(!r?.cloudRoot)return;
  cloudRootInfo=r.cloudRoot;
  if(typeof r.isCloud==='boolean')isCloudProject=r.isCloud;
  if(typeof r.inActiveCloudRoot==='boolean')inActiveCloudRoot=r.inActiveCloudRoot;
  if(typeof r.projectFolderName==='string')projectFolderName=r.projectFolderName;
  if(typeof r.projectLocationDisplay==='string')projectLocationDisplay=r.projectLocationDisplay;
  renderCloudSyncStatus();
  if($('cloudSyncDialog')?.open)renderCloudSyncDialogContent();
  refreshRecentProjects();
  if($('ipadProjectsDialog')?.open)renderIPadProjectsList();
  if(projectDir&&inActiveCloudRoot===false){
    toast('Linked iCloud sync folder. Use "Sync to active iCloud folder" or "Save As…" to move the open project there.');
  }else{
    toast(toastMsg);
  }
}
if($('cloudSyncClose'))$('cloudSyncClose').onclick=()=>$('cloudSyncDialog')?.close?.();
if($('cloudEnableSyncBtn'))$('cloudEnableSyncBtn').onclick=syncCurrentProjectToCloud;
if($('cloudSaveAsBtn'))$('cloudSaveAsBtn').onclick=()=>{$('cloudSyncDialog')?.close?.();saveCurrentProject(true);};
if($('cloudCheckUpdatesBtn'))$('cloudCheckUpdatesBtn').onclick=async()=>{try{const s=await native('checkCloudUpdates',{sources:project.sources});if(s?.cloudRoot)cloudRootInfo=s.cloudRoot;if(typeof s?.isCloud==='boolean')isCloudProject=s.isCloud;if(typeof s?.inActiveCloudRoot==='boolean')inActiveCloudRoot=s.inActiveCloudRoot;if(typeof s?.projectLocationDisplay==='string')projectLocationDisplay=s.projectLocationDisplay;if(Array.isArray(s?.conflicts))cloudConflicts=s.conflicts;renderCloudSyncStatus();renderCloudSyncDialogContent();toast('Checked iCloud for updates.');}catch(e){fail(e);}};
if($('cloudRevealFolderBtn'))$('cloudRevealFolderBtn').onclick=()=>native('revealCloudFolder').catch(fail);
if($('cloudLinkFolderBtn'))$('cloudLinkFolderBtn').onclick=async()=>{try{const r=await native('linkCloudFolder');applyCloudRootChangeResult(r,'Linked iCloud sync folder.');}catch(e){fail(e);}};
if($('cloudResetFolderBtn'))$('cloudResetFolderBtn').onclick=async()=>{try{const r=await native('unlinkCloudFolder');applyCloudRootChangeResult(r,'Switched back to default iCloud folder.');}catch(e){fail(e);}};
if($('cloudExportSourcesBtn'))$('cloudExportSourcesBtn').onclick=exportSourceCopiesForIPad;
if($('cloudCopyAudioBtn'))$('cloudCopyAudioBtn').onclick=relinkMissingAudio;
if($('cloudClearAudioBtn'))$('cloudClearAudioBtn').onclick=removeLocalAudioCopiesOnIPad;
if($('cloudKeepCurrentBtn'))$('cloudKeepCurrentBtn').onclick=()=>resolveCloudConflictChoice('keepCurrent');
if($('cloudUseOtherBtn'))$('cloudUseOtherBtn').onclick=()=>resolveCloudConflictChoice('useConflict');
if($('cloudKeepBothBtn'))$('cloudKeepBothBtn').onclick=()=>resolveCloudConflictChoice('keepBoth');
if($('ipadProjectsClose'))$('ipadProjectsClose').onclick=()=>$('ipadProjectsDialog')?.close?.();
if($('ipadProjNewBtn'))$('ipadProjNewBtn').onclick=()=>{$('ipadProjectsDialog')?.close?.();newProject();};
if($('ipadProjSaveAsBtn'))$('ipadProjSaveAsBtn').onclick=()=>{$('ipadProjectsDialog')?.close?.();saveCurrentProject(true);};
if($('ipadProjOpenFilesBtn'))$('ipadProjOpenFilesBtn').onclick=()=>{$('ipadProjectsDialog')?.close?.();openCurrentProject();};
if($('ipadProjRefreshBtn'))$('ipadProjRefreshBtn').onclick=()=>refreshRecentProjects();
if($('ipadProjLinkCloudBtn'))$('ipadProjLinkCloudBtn').onclick=async()=>{try{const r=await native('linkCloudFolder');applyCloudRootChangeResult(r,'Linked iCloud sync folder.');}catch(e){fail(e);}};
if($('ipadProjectsList')){
  $('ipadProjectsList').onclick=async e=>{
    const btn=e.target.closest?.('[data-ipad-project-path]');
    if(!btn||busy)return;
    $('ipadProjectsDialog')?.close?.();
    try{stop();const r=await native('openProjectAtPath',{path:btn.dataset.ipadProjectPath});if(r)loadProject(r);}catch(err){fail(err);}
  };
}
// Touch long-press context menu on transcript words & sources for iPad
$('transcript').addEventListener?.('pointerdown',e=>{
  if(!isIPad()||e.pointerType!=='touch')return;
  const wordEl=e.target.closest?.('[data-key]');
  const w=wordByKey.get(wordEl?.dataset?.key);
  if(!w)return;
  const sx=e.clientX||0,sy=e.clientY||0;
  cancelTouchLongPress();
  touchLongPressTimer=setTimeout(()=>{
    touchLongPressTimer=null;
    triggerHaptic('medium');
    openWordContextMenu({clientX:sx,clientY:sy,preventDefault(){}},w);
  },450);
});
$('transcript').addEventListener?.('pointermove',cancelTouchLongPress);
$('transcript').addEventListener?.('pointerup',cancelTouchLongPress);
$('transcript').addEventListener?.('pointercancel',cancelTouchLongPress);
// Two-finger pinch-to-zoom on timeline for iPad
$('timelineScroll').addEventListener?.('touchstart',e=>{
  if(!isIPad()||!e.touches||e.touches.length!==2)return;
  cancelTouchPanMomentum();
  cancelTouchLongPress();
  cancelDrag();
  const [a,b]=e.touches;
  const dist=Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY);
  const midX=(a.clientX+b.clientX)/2;
  const sc=$('timelineScroll');
  const rect=sc.getBoundingClientRect();
  const anchorOffset=midX-rect.left;
  const anchorTime=(sc.scrollLeft+anchorOffset)/Math.max(scale,0.001);
  pinchState={dist:Math.max(10,dist),startScale:scale,anchorTime,anchorOffset};
},{passive:true});
$('timelineScroll').addEventListener?.('touchmove',e=>{
  if(!pinchState||!e.touches||e.touches.length!==2)return;
  e.preventDefault?.();
  const [a,b]=e.touches;
  const dist=Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY);
  const nextScale=Math.min(2048,Math.max(0.002,pinchState.startScale*(dist/pinchState.dist)));
  scale=nextScale;
  $('zoom').value=sliderValueForScale(scale);
  $('timeline').style.width=timelineWidth()+'px';
  setTimelineScrollLeft(Math.max(0,pinchState.anchorTime*scale-pinchState.anchorOffset));
  renderTimeline({layout:false});
},{passive:false});
$('timelineScroll').addEventListener?.('touchend',e=>{
  if(!e.touches||e.touches.length<2)pinchState=null;
},{passive:true});

function applyLanguage(language,initial=false){
 closeWordContextMenu();closeSourceContextMenu();closeSegmentContextMenu();closeTrackContextMenu();closeIPadMoreMenu();displayLanguage=I.setLanguage(language);renderTimingNotice();
 if(initial&&!dirty&&!project.sources.length&&!project.clips.length&&!undoStack.length&&project.name==='Untitled episode')project={...project,name:L('Untitled episode')};
 I.apply(document);
 if(modelStatus&&modelStatus.supported!==false){rememberModelStatus(modelStatus);renderModelChoice();$('modelChoice').innerHTML=modelStatus.models.map(m=>'<option value="'+escape(m.id)+'">'+modelOptionText(m)+'</option>').join('');$('modelChoice').value=modelChoice||modelStatus.model;}
 if($('localAudioFootText'))ui($('localAudioFootText'),isIPad()?'Audio stays on this iPad':'Audio stays on this Mac');
 renderedLabelsSignature='';
 render();
 renderIPadToolbar();
 renderSpaciousTopMenu();
 renderCloudSyncStatus();
 renderCloudSyncBanner();
 renderIPadLocalAudioBanner();
 renderRecordingBar();
 renderDraftTranscriptBanner();
 syncSilenceModeUI();
 updateModelDialogCopy();
 if($('sopSetupDialog')?.open&&pendingSopImport){
   if($('sopSetupSummary'))$('sopSetupSummary').textContent=sopSummaryText(pendingSopImport.sources,pendingSopImport.plan);
   if($('sopStepsList'))$('sopStepsList').innerHTML=sopStepDescriptions(pendingSopImport.plan).map(step=>`<li class="${step.skipped?'skipped':''}"><strong>${escape(step.title)}</strong><small>${escape(step.detail)}</small></li>`).join('');
   updateSopSetupModeUI();
 }
}
async function toggleLanguage(){
 if(languageChanging)return;languageChanging=true;
 try{const next=displayLanguage==='zh'?'en':'zh';if(isNative)await native('setLanguage',{language:next});applyLanguage(next);}
 catch(e){fail(e);}finally{languageChanging=false;}
}
if(isNative)native('appInfo').then(info=>{if(info&&typeof info.hideExportAckPrompt==='boolean')hideExportAckPrompt=info.hideExportAckPrompt;applyPlatformMode(info);applyLanguage(info?.language||'en',true);}).catch(()=>applyLanguage('en',true));else applyLanguage('en',true);
