const assert=require('node:assert/strict');const C=require('../Resources/web/core.js');
const test=require('node:test');
const clip={id:'c',sourceId:'s',sourceStart:10,duration:10,start:5,track:0};
test('ripple cut preserves source offsets and closes selected time only',()=>{const a=C.deleteRanges([clip],[{start:7,end:9,track:0}]);assert.deepEqual(a.map(x=>[x.sourceStart,x.start,x.duration]),[[10,5,2],[14,7,6]]);});
test('overlapping bulk ranges merge; other track stays fixed',()=>{const a=C.deleteRanges([clip,{...clip,id:'music',track:1}],[{start:6,end:9,track:0},{start:8,end:11,track:0}]);assert.deepEqual(a.filter(x=>x.track===0).map(x=>[x.sourceStart,x.start,x.duration]),[[10,5,1],[16,6,4]]);assert.deepEqual(a.find(x=>x.track===1),{...clip,id:'music',track:1});});
test('non-ripple removal keeps later placement',()=>{assert.equal(C.deleteRanges([clip],[{start:7,end:9,track:0}],false)[1].start,9);});
test('split conserves every sample and offsets',()=>{assert.deepEqual(C.split([clip],'c',8).map(x=>[x.sourceStart,x.start,x.duration]),[[10,5,3],[13,8,7]]);});
test('transcript maps edits and duplicated source occurrences',()=>{const p={sources:[{id:'s',words:[{id:'w',text:'hello',start:10.2,end:10.8}]}],clips:[clip,{...clip,id:'dup',start:30}]};assert.deepEqual(C.projectWords(p).map(w=>[w.start,w.end]),[[5.199999999999999,5.800000000000001],[30.200000000000003,30.799999999999997]]);});
const words=['um','umbrella','然后','我们','you','know','.'].map((text,i)=>({text,start:i,end:i+.5,clipId:'c',track:0,key:String(i)}));
test('search respects English boundaries and Chinese phrases',()=>{assert.equal(C.findMatches(words,'um').length,1);assert.equal(C.findMatches(words,'然后我们').length,1);assert.equal(C.findMatches(words,'you know').length,1);});
test('bulk deletion maps matching words to actual timing',()=>{const matches=C.findMatches(words,'you know');assert.deepEqual(matches.map(m=>[m.start,m.end,m.track]),[[4,5.5,0]]);});
test('sentence grouping respects punctuation and edit boundaries',()=>{assert.equal(C.sentences([{...words[0],text:'Hello.'},words[1],{...words[2],clipId:'b'}]).length,3);});
test('deletion covers entire clip and shifts later clips without negative time',()=>{assert.equal(C.deleteRanges([clip],[{start:0,end:20,track:0}]).length,0);const a=C.deleteRanges([{...clip,start:25}],[{start:0,end:20,track:0}]);assert.equal(a[0].start,5);});
test('randomized non-ripple interval cuts preserve retained source mapping',()=>{for(let i=0;i<200;i++){const start=5+Math.random()*9,end=start+Math.random()*(15-start);const a=C.deleteRanges([clip],[{start,end,track:0}],false);assert.ok(Math.abs(a.reduce((n,c)=>n+c.duration,0)-(10-end+start))<1e-8);for(const c of a)assert.ok(Math.abs(c.sourceStart-c.start-5)<1e-8);}});
test('multiword search survives interleaved overlapping tracks',()=>{const ww=[{text:'you',start:0,end:.4,clipId:'a',track:0},{text:'music',start:.1,end:.3,clipId:'b',track:1},{text:'know',start:.5,end:.9,clipId:'a',track:0}];assert.equal(C.findMatches(ww,'you know').length,1);});
test('overlapping speech keeps each phrase and sentence in its own clip',()=>{
  const ww=[
    {text:'you',start:0,end:.3,clipId:'a',track:0},
    {text:'you',start:.1,end:.4,clipId:'b',track:1},
    {text:'know',start:.45,end:.8,clipId:'b',track:1},
    {text:'know',start:.5,end:.9,clipId:'a',track:0}
  ];
  const matches=C.findMatches(ww,'you know');
  assert.deepEqual(matches.map(m=>[m.start,m.end,m.track]),[[0,.9,0],[.1,.8,1]]);
  assert.ok(matches.every(m=>m.words.every(w=>w.clipId===m.words[0].clipId)));
  assert.deepEqual(C.sentences(ww).map(s=>s.words.map(w=>w.text).join(' ')),['you know','you know']);
});
test('deleting one overlapping clip preserves the other clip audio',()=>{
  const a={id:'a',sourceId:'a-source',sourceStart:0,start:0,duration:10,track:0};
  const b={id:'b',sourceId:'b-source',sourceStart:20,start:5,duration:10,track:0};
  assert.deepEqual(C.deleteRanges([a,b],[{start:0,end:10,track:0,clipId:'a'}]),[{...b,start:0}]);
  assert.deepEqual(C.deleteRanges([a,b],[{start:0,end:10,track:0,clipId:'a'}],false),[b]);
});
test('text deletion trims its own clip and ripples overlapping audio without trimming it',()=>{
  const a={id:'a',sourceId:'a-source',sourceStart:0,start:0,duration:10,track:0};
  const b={id:'b',sourceId:'b-source',sourceStart:20,start:5,duration:10,track:0};
  const result=C.deleteRanges([a,b],[{start:6,end:8,track:0,clipId:'a'}]);
  assert.deepEqual(result.filter(c=>c.sourceId==='a-source').map(c=>[c.sourceStart,c.start,c.duration]),[[0,0,6],[8,6,2]]);
  assert.deepEqual(result.find(c=>c.id==='b'),b);
  const unscoped=C.deleteRanges([a,b],[{start:6,end:8,track:0}]);
  assert.deepEqual(unscoped.filter(c=>c.sourceId==='b-source').map(c=>[c.sourceStart,c.start,c.duration]),[[20,5,1],[23,6,7]]);
});
test('two-hour transcript supports common-word search and all filler labels without quadratic stalls',()=>{
  const count=30000;
  const ww=Array.from({length:count},(_,i)=>({key:String(i),clipId:'long',track:0,
    text:i%20===0?'um':i%10===0?'like':i%7===0?'然后':'word',start:i*.24,end:i*.24+.2}));
  const started=performance.now();
  const common=C.findMatches(ww,'word');
  const fillers=C.labels.flatMap(label=>C.findMatches(ww,label));
  const elapsed=performance.now()-started;
  assert.equal(common.length,ww.filter(w=>w.text==='word').length);
  assert.equal(fillers.length,ww.filter(w=>w.text!=='word').length);
  assert.deepEqual(common[0].words,[ww[1]]);
  assert.equal(common.at(-1).end,ww.filter(w=>w.text==='word').at(-1).end);
  // Generous wall-time budget for a local desktop run; the previous quadratic
  // implementation takes several seconds for this ordinary podcast length.
  assert.ok(elapsed<2000,`Search and filler labeling took ${elapsed.toFixed(0)} ms for ${count} timed units`);
});
test('a large bulk deletion computes the interval complement without quadratic splitting',()=>{
  const clips=[{id:'episode',sourceId:'s',sourceStart:0,start:0,duration:7200,track:0}];
  const ranges=Array.from({length:20000},(_,i)=>({start:i*.3+.05,end:i*.3+.15,track:0,clipId:'episode'}));
  const start=performance.now(),result=C.deleteRanges(clips,ranges,true);
  assert.equal(result.length,20001);
  assert.ok(Math.abs(result.reduce((n,c)=>n+c.duration,0)-5200)<1e-7);
  assert.ok(Math.abs(C.duration({clips:result})-5200)<1e-7);
  assert.ok(performance.now()-start<2000,'Large bulk cut should remain interactive');
});

const row=(id,start,duration=2,track=0)=>({id,sourceId:'s',sourceStart:0,start,duration,track});
const placement=clips=>clips.slice().sort((a,b)=>a.track-b.track||a.start-b.start).map(c=>[c.id,c.start,c.duration,c.track]);
test('moving a segment forward closes its old slot and inserts between neighbors',()=>{
  const clips=[row('a',0),row('b',2),row('c',4),row('d',6)],snapshot=structuredClone(clips);
  const point=C.insertionPoint(clips,'a',6,0),result=C.moveClip(clips,'a',6,0);
  assert.deepEqual(point,{start:4,track:0,index:2,beforeId:'d',afterId:'c'});
  assert.deepEqual(placement(result),[['b',0,2,0],['c',2,2,0],['a',4,2,0],['d',6,2,0]]);
  assert.deepEqual(clips,snapshot,'A drag preview or committed move cannot mutate its input');
});
test('moving a segment backward and dropping on its current slot are deterministic',()=>{
  const clips=[row('a',0),row('b',2),row('c',4)];
  assert.deepEqual(placement(C.moveClip(clips,'c',0,0)),[['c',0,2,0],['a',2,2,0],['b',4,2,0]]);
  assert.deepEqual(placement(C.moveClip(clips,'b',3,0)),placement(clips));
  assert.equal(C.insertionPoint(clips,null,3,0).start,4,'Equal-distance drop favors the following boundary');
  assert.equal(C.insertionPoint(clips,null,2.9,0).start,2);
});
test('cross-track insertion closes source and shifts only destination neighbors',()=>{
  const clips=[row('a',0,3),row('b',3),row('music-a',0,5,1),row('music-b',5,4,1)];
  assert.deepEqual(placement(C.moveClip(clips,'a',5,1)),[['b',0,2,0],['music-a',0,5,1],['a',5,3,1],['music-b',8,4,1]]);
  assert.deepEqual(placement(C.moveClip([row('a',10,3)],'a',100,1)),[['a',0,3,1]]);
});
test('moving keeps intentional gaps outside the removed segment',()=>{
  const clips=[row('a',0),row('b',5),row('c',10)];
  assert.deepEqual(placement(C.moveClip(clips,'b',12,0)),[['a',0,2,0],['c',8,2,0],['b',10,2,0]]);
  const point=C.insertionPoint(clips,null,3,0);
  assert.equal(point.start,2,'A drop near the preceding edge attaches to that edge');
  assert.equal(C.insertionPoint(clips,null,4.8,0).start,5);
});
test('moving old overlapping segments preserves surviving audio and adds no new overlap',()=>{
  const clips=[row('a',0,10),row('b',8,10),row('c',19,2)];
  assert.deepEqual(placement(C.moveClip(clips,'a',21,0)),[['b',0,10,0],['c',11,2,0],['a',13,10,0]]);
  assert.equal(C.insertionPoint(clips,null,9,0).start,18,'Overlapped interior edges cannot be insertion targets');
  const inserted=C.pasteClip(clips,row('copy',0,3),9,0),copy=inserted.at(-1);
  assert.equal(copy.start,18);assert.equal(inserted.find(c=>c.id==='c').start,22);
});
test('copy paste assigns a fresh identity, keeps source and envelope, and inserts without altering copied data',()=>{
  const copied={...row('a',0,4),sourceStart:12,fadeIn:1,fadeOut:2,gain:.6},snapshot=structuredClone(copied);
  const clips=[copied,row('b',4)],result=C.pasteClip(clips,copied,4,0),pasted=result.at(-1);
  assert.notEqual(pasted.id,copied.id);
  assert.deepEqual({...pasted,id:copied.id,start:0},copied);
  assert.equal(result.find(c=>c.id==='b').start,8);
  assert.deepEqual(copied,snapshot);
});
test('explicit silence shifts following audio and remains editable without source media',()=>{
  const clips=[row('a',0),row('b',2)],result=C.insertSilence(clips,0,2,1.5),silence=result.at(-1);
  assert.equal(silence.kind,'silence');assert.equal(silence.sourceStart,0);assert.equal(silence.start,2);
  assert.equal(result.find(c=>c.id==='b').start,3.5);
  const project={version:1,sources:[{id:'s',path:'/audio.wav',duration:20}],clips:result};
  assert.equal(C.validate(project),project);
  const pieces=C.split([silence],silence.id,2.5);
  assert.deepEqual(pieces.map(c=>[c.sourceStart,c.start,c.duration]),[[0,2,.5],[0,2.5,1]]);
  assert.ok(pieces.every(c=>c.kind==='silence'));
  assert.deepEqual(C.projectWords({...project,clips:pieces}),[]);
  assert.deepEqual(C.insertSilence(clips,0,2,-1),clips);
});
test('fades normalize safely and linear gain matches both edges',()=>{
  assert.deepEqual(C.normalizeClip(row('a',0,10)),{...row('a',0,10),fadeIn:0,fadeOut:0,gain:1});
  const faded={...row('a',0,10),fadeIn:4,fadeOut:2,gain:.8};
  assert.equal(C.clipGain(faded,0),0);assert.equal(C.clipGain(faded,2),.4);
  assert.equal(C.clipGain(faded,5),.8);assert.equal(C.clipGain(faded,9),.4);assert.equal(C.clipGain(faded,10),0);
  assert.equal(C.clipGain(faded,-1),0);assert.equal(C.clipGain(faded,11),0);
  const normalized=C.normalizeClip({...faded,fadeIn:8,fadeOut:8});
  assert.deepEqual([normalized.fadeIn,normalized.fadeOut],[5,5]);
  assert.deepEqual([C.normalizeClip({...faded,gain:2}).gain,C.normalizeClip({...faded,gain:5}).gain,C.normalizeClip({...faded,gain:-1}).gain],[2,4,0]);
});
test('split keeps each original outer fade once and clamps it to the retained piece',()=>{
  const faded={...row('a',0,10),fadeIn:4,fadeOut:4,gain:.5};
  const pieces=C.split([faded],'a',2);
  assert.deepEqual(pieces.map(c=>[c.start,c.duration,c.fadeIn,c.fadeOut,c.gain]),[[0,2,2,0,.5],[2,8,0,4,.5]]);
  assert.notEqual(pieces[0].id,pieces[1].id);
  assert.deepEqual([faded.fadeIn,faded.fadeOut],[4,4]);
});
test('delete and trim do not duplicate fades at new edit boundaries',()=>{
  const faded={...row('a',5,10),sourceStart:20,fadeIn:3,fadeOut:3,gain:.7};
  const pieces=C.deleteRanges([faded],[{start:9,end:11,track:0}],false);
  assert.deepEqual(pieces.map(c=>[c.sourceStart,c.start,c.duration,c.fadeIn,c.fadeOut]),[[20,5,4,3,0],[26,11,4,0,3]]);
  const leftTrim=C.trimClip([faded],'a',13,15)[0];
  assert.deepEqual([leftTrim.sourceStart,leftTrim.start,leftTrim.duration,leftTrim.fadeIn,leftTrim.fadeOut],[28,13,2,0,2]);
  const bothTrim=C.trimClip([faded],'a',6,14)[0];
  assert.deepEqual([bothTrim.fadeIn,bothTrim.fadeOut,bothTrim.gain],[0,0,.7]);
  assert.deepEqual(C.trimClip([faded],'a',15,15),[faded]);
});
test('project validation rejects malformed fades, gain, and duplicate clip identities',()=>{
  const project=c=>({version:1,sources:[{id:'s',path:'/audio.wav',duration:20}],clips:[c]});
  for(const patch of [{gain:NaN},{gain:4.1},{fadeIn:-1},{fadeOut:Infinity},{fadeIn:3},{fadeIn:1.5,fadeOut:1.5}])assert.throws(()=>C.validate(project({...row('a',0),...patch})));
  assert.doesNotThrow(()=>C.validate(project({...row('a',0),fadeIn:1,fadeOut:1,gain:2.5})));
  const duplicated=project(row('a',0));duplicated.clips.push(row('a',2));assert.throws(()=>C.validate(duplicated));
});
test('many insertion moves preserve duration, source offsets, and non-overlapping order',()=>{
  let seed=74321;const random=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296);
  let clips=[],ends=[0,0];
  for(let i=0;i<50;i++){const track=i%2,duration=.2+random()*8;clips.push({...row('clip-'+i,ends[track],duration,track),sourceStart:random()*20});ends[track]+=duration+random()*2;}
  const originals=new Map(clips.map(c=>[c.id,{duration:c.duration,sourceStart:c.sourceStart}]));
  for(let i=0;i<200;i++){
    const moving=clips[Math.floor(random()*clips.length)],time=random()*C.duration({clips});clips=C.moveClip(clips,moving.id,time,Math.floor(random()*2));
    assert.equal(new Set(clips.map(c=>c.id)).size,50);
    for(const c of clips){assert.equal(c.duration,originals.get(c.id).duration);assert.equal(c.sourceStart,originals.get(c.id).sourceStart);assert.ok(c.start>=-1e-8);}
    for(const track of [0,1]){const ordered=clips.filter(c=>c.track===track).sort((a,b)=>a.start-b.start);for(let j=1;j<ordered.length;j++)assert.ok(ordered[j].start>=ordered[j-1].start+ordered[j-1].duration-1e-8);}
  }
});

test('no-op moves preserve original first and middle array positions',()=>{
  const clips=[row('a',0),row('b',2),row('c',4)];
  for(const [id,time] of [['a',0],['a',1],['b',2],['b',3]])assert.deepEqual(C.moveClip(clips,id,time,0),clips);
  assert.deepEqual(C.moveClip(clips,'a',6,0).map(c=>c.id),['a','b','c'],'Actual moves also preserve storage order');
});
test('unchanged placement preserves legacy overlaps and intentional leading gaps',()=>{
  const clips=[row('a',5,10),row('b',8,10),row('c',19,2)];
  for(const c of clips)assert.deepEqual(C.moveClip(clips,c.id,c.start,c.track),clips);
  const crossed=C.moveClip(clips,'a',5,1);
  assert.equal(crossed.find(c=>c.id==='a').track,1,'Same time on another track is still a move');
});

test('drag uses desired leading position without collapsing the destination a second time',()=>{
  const clips=[row('a',0,3),row('b',3,3),row('c',6,3)],options={positionAfterRemoval:true};
  assert.deepEqual(C.moveClip(clips,'a',3,0),clips,'Numeric destinations retain original-time semantics');
  assert.deepEqual(C.insertionPoint(clips,'a',3,0,options),{start:3,track:0,index:1,beforeId:'c',afterId:'b'});
  assert.deepEqual(placement(C.moveClip(clips,'a',3,0,options)),[['b',0,3,0],['a',3,3,0],['c',6,3,0]]);
  assert.deepEqual(placement(C.moveClip(clips,'c',3,0,options)),[['a',0,3,0],['c',3,3,0],['b',6,3,0]]);
  assert.deepEqual(C.moveClip(clips,'b',3,0,options),clips,'A zero-distance drag stays unchanged');
});
test('drag insertion handles unequal segment lengths in either direction',()=>{
  const clips=[row('long',0,5),row('short',5,2),row('longer',7,7),row('tail',14,1)],options={positionAfterRemoval:true};
  const forward=C.moveClip(clips,'long',2,0,options);
  assert.deepEqual(placement(forward),[['short',0,2,0],['long',2,5,0],['longer',7,7,0],['tail',14,1,0]]);
  assert.deepEqual(placement(C.moveClip(clips,'longer',5,0,options)),[['long',0,5,0],['longer',5,7,0],['short',12,2,0],['tail',14,1,0]]);
  assert.equal(C.insertionPoint(clips,'long',8.5,0,options).start,9,'Long drags snap to the nearest remaining boundary');
  assert.deepEqual(placement(C.moveClip(clips,'long',8.5,0,options)),[['short',0,2,0],['longer',2,7,0],['long',9,5,0],['tail',14,1,0]]);
});
test('drag coordinate option leaves cross-track insertion unchanged',()=>{
  const clips=[row('voice',0,3),row('voice-tail',3,2),row('music',0,4,1),row('music-tail',4,5,1)];
  assert.deepEqual(C.moveClip(clips,'voice',4,1,{positionAfterRemoval:true}),C.moveClip(clips,'voice',4,1));
  assert.deepEqual(C.insertionPoint(clips,'voice',4,1,{positionAfterRemoval:true}),C.insertionPoint(clips,'voice',4,1));
});

test('word index includes a longer overlapping word with an earlier start and skips expired words',()=>{
  const list=[{start:0,end:12},{start:2,end:3},{start:6,end:7},{start:9,end:10}];
  assert.deepEqual([...C.wordsIn(C.wordIndex(list),6,6.5)],[list[0],list[2]]);
  assert.deepEqual([...C.wordsIn(C.wordIndex(list),7,7)],[list[0]]);
});

test('filler coverage respects punctuation, partial tokens, duplicates and clip occurrences',()=>{
  assert.deepEqual(C.labels,['um','uh','erm','hmm','呃','嗯','额','啊','you know','I mean','like','就是','然后','那个','那种','其实','可能','比较','就是说','对吧']);
  const ww=['一个','就是然后，','那个。','重点','就是说'].map((text,i)=>({clipId:'a',track:0,start:i,end:i+1,text}));
  assert.equal(C.findMatches(ww,'一个').length,1);
  const search=label=>C.findMatches(ww,label);
  assert.equal(C.mergeMatchProposals(search('就是'))[0].partial,true);
  const proposals=C.mergeMatchProposals(['然后','就是','那个','就是说'].flatMap(search));
  assert.deepEqual(proposals.map(p=>p.ranges),[[{start:1,end:3,track:0,clipId:'a'}],[{start:4,end:5,track:0,clipId:'a'}]]);
  assert.deepEqual(proposals.map(p=>p.partial),[false,false]);
  const copied=ww.map(w=>({...w,clipId:'b',track:1}));
  assert.equal(C.mergeMatchProposals(C.findMatches([...ww,...copied],'那个')).length,2);
  assert.equal(C.mergeMatchProposals(search('就是'))[1].partial,true,'leave the extra spoken character intact');
  const ff=search('那个')[0];
  assert.equal(C.mergeMatchProposals([ff,ff]).length,1);
});

test('SRT and WebVTT follow edited timeline placements, ripple cuts, moves and inserted silence',()=>{
  const p={sources:[{id:'s',words:[
    {text:'Hello,',start:.125,end:.4},{text:'world!',start:.5,end:.9996},
    {text:'你',start:2,end:2.25},{text:'好。',start:2.25,end:2.5}
  ]}],clips:[{id:'one',sourceId:'s',start:0,sourceStart:0,track:0,duration:2},{id:'two',sourceId:'s',start:2,sourceStart:2,track:0,duration:1}]};
  const exportText=format=>C.exportSubtitles(C.projectWords(p),format);
  assert.equal(exportText('srt'),'1\n00:00:00,125 --> 00:00:01,000\nHello, world!\n\n2\n00:00:02,000 --> 00:00:02,500\n你好。\n\n');
  p.clips=C.moveClip(p.clips,'two',0,0);
  assert.equal(exportText('vtt'),'WEBVTT\n\n00:00:00.000 --> 00:00:00.500\n你好。\n\n00:00:01.125 --> 00:00:02.000\nHello, world!\n\n');
  p.clips=C.deleteRanges(p.clips,[{clipId:'two',start:0,end:1,track:0}]);
  p.clips=C.insertSilence(p.clips,0,0,3599.875);
  assert.equal(exportText('srt'),'1\n01:00:00,000 --> 01:00:00,875\nHello, world!\n\n');
  assert.equal(exportText('txt'),'Hello, world!\n');
  assert.throws(()=>exportText('ass'),/subtitle format/);
});

test('subtitle cues split at pauses, punctuation, script budgets and five seconds',()=>{
  const cues=ww=>C.exportSubtitles(ww,'srt').trim().split('\n\n').map(c=>c.split('\n')[2]);
  const tokens=(texts,step=.1)=>texts.map((text,i)=>({text,start:i*step,end:(i+1)*step}));
  assert.deepEqual(cues(tokens(['Yes','!','中文','？','Ok'])),['Yes!','中文？','Ok']);
  assert.deepEqual(cues(tokens(Array(23).fill('嗯'))),['嗯'.repeat(22),'嗯']);
  assert.deepEqual(cues(tokens(Array(9).fill('word'))),[Array(8).fill('word').join(' '),'word']);
  assert.deepEqual(cues(tokens(Array(6).fill('a'),1)),['a a a a a','a']);
  assert.deepEqual(cues([{text:'one',start:0,end:.3},{text:'two',start:.95,end:1},{text:'three',start:1.651,end:2}]),['one two','three']);
  assert.equal(C.exportSubtitles([],'vtt'),'WEBVTT\n\n');
});

test('subtitles rejoin contiguous fragments of a split word without suppressing pasted repeats',()=>{
  const p={sources:[{id:'s',words:[{text:'Go.',start:0,end:1}]}],clips:[{id:'a',track:0,start:0,duration:1,sourceId:'s',sourceStart:0}]};
  const repeat=p.clips[0];
  p.clips=C.split(p.clips,'a',.25);
  p.clips=C.pasteClip(p.clips,repeat,1,0);
  assert.equal(C.exportSubtitles(C.projectWords(p),'srt'),'1\n00:00:00,000 --> 00:00:01,000\nGo.\n\n2\n00:00:01,000 --> 00:00:02,000\nGo.\n\n');
});

test('locked words survive clip splits and ripple cuts, protect single and multi-word matches, and validate cleanly',()=>{
  const base={version:1,name:'t',sources:[{id:'s',path:'/tmp/a.wav',duration:10,words:[
    {id:'0',text:'um',start:.5,end:1},{id:'1',text:'uh',start:2,end:2.4},
    {id:'2',text:'you',start:3,end:3.3},{id:'3',text:'know',start:3.3,end:3.7},
    {id:'4',text:'uh',start:5,end:5.4}
  ]}],clips:[{id:'c1',sourceId:'s',sourceStart:0,start:0,duration:10,track:0}]};
  const projected=C.projectWords(base);
  const res=C.setWordsLocked(base,[projected[1],projected[2]],true);
  assert.equal(res.changed,2);
  assert.equal(base.sources[0].words[1].locked,undefined,'original project is not mutated');
  assert.equal(res.project.sources[0].words[1].locked,true);
  assert.equal(res.project.sources[0].words[2].locked,true);
  assert.equal(C.setWordsLocked(res.project,[projected[1]],true).changed,0);
  assert.doesNotThrow(()=>C.validate(res.project));

  const bad=structuredClone(res.project);bad.sources[0].words[1].locked='yes';
  assert.throws(()=>C.validate(bad),/Invalid transcript timestamps/);

  // Ripple-delete the earlier 'um' so the trailing clip gets a brand-new clip ID.
  const cutProject={...res.project,clips:C.deleteRanges(res.project.clips,[{clipId:'c1',track:0,start:.5,end:1}],true)};
  const afterWords=C.projectWords(cutProject);
  const uhMatches=C.findMatches(afterWords,'uh');
  assert.equal(uhMatches.length,2);
  assert.equal(C.isMatchLocked(uhMatches[0]),true);
  assert.equal(C.isMatchLocked(uhMatches[1]),false);
  assert.equal(C.filterUnlockedMatches(uhMatches).length,1);
  // Locking just 'you' protects the entire multi-word filler 'you know'.
  const ykMatches=C.findMatches(afterWords,'you know');
  assert.equal(ykMatches.length,1);
  assert.equal(C.isMatchLocked(ykMatches[0]),true);
  assert.equal(C.filterUnlockedMatches(ykMatches).length,0);

  // Unlocking removes the property cleanly.
  const unlocked=C.setWordsLocked(cutProject,[afterWords[0]],false);
  assert.equal(unlocked.changed,1);
  assert.equal(Object.hasOwn(unlocked.project.sources[0].words[1],'locked'),false);
});

test('transcript caching is opt-in and never hides changes to mutable validation inputs',()=>{
  const words=[{text:'hello',start:0,end:1}];
  const p={version:3,sources:[{id:'s',path:'test.wav',duration:1,words}],clips:[]};
  C.validate(p);
  words[0].end=-1;
  assert.throws(()=>C.validate(p),/Invalid transcript/);
  words[0].end=1;
  C.prepareTranscript(words);
  assert.ok(Object.isFrozen(words)&&Object.isFrozen(words[0]));
  assert.equal(C.validate(p),p);
  const next=C.setWordsLocked(p,[{sourceId:'s',_index:0}],true).project;
  assert.equal(next.sources[0].words[0].locked,true);
  assert.equal(words[0].locked,undefined);
  next.sources[0].words[0].locked='bad';
  assert.throws(()=>C.validate(next),/Invalid transcript/);
});
