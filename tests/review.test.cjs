const assert=require('node:assert/strict');
const test=require('node:test');
const C=require('../Resources/web/core.js');
const R=require('../Resources/web/review.js');
const clone=x=>JSON.parse(JSON.stringify(x));
const base=(clips=[{id:'a',sourceId:'s',sourceStart:0,start:0,duration:20,track:0}])=>({version:1,name:'Review test',sources:[{id:'s',path:'/original.m4a',duration:100,words:[{text:'一个',start:1,end:2}]}],clips});
const proposal=(start,end,clipId,track=0,label='就是')=>({label,reason:'Reviewed source selection',ranges:[{start,end,track,...(clipId?{clipId}:{})}]});
const intervals=p=>p.clips.map(c=>[c.sourceStart,c.sourceStart+c.duration,c.start,c.track]);
const equalNumbers=(a,b)=>{assert.equal(a.length,b.length);a.forEach((r,i)=>r.forEach((v,j)=>assert.ok(Math.abs(v-b[i][j])<1e-7,`${a} != ${b}`)));};

test('pending review cuts preserve media, baseline, input and transcript',()=>{
 const p=base(),before=clone(p),q=R.create(p,[proposal(3,5)]);
 assert.deepEqual(p,before);assert.deepEqual(q.sources,p.sources);assert.deepEqual(q.review.baselineClips,p.clips);
 assert.equal(q.review.cuts[0].status,'pending');assert.deepEqual(q.review.cuts[0].ranges,[{clipId:'a',sourceStart:3,sourceEnd:5}]);
 equalNumbers(intervals(q),[[0,3,0,0],[5,20,3,0]]);assert.equal(C.duration(q),18);R.validate(q);
});
test('source anchors respect nonzero source offsets and timeline gaps',()=>{
 const p=base([{id:'a',sourceId:'s',sourceStart:10,start:5,duration:10,track:0},{id:'b',sourceId:'s',sourceStart:30,start:20,duration:5,track:0}]);
 const q=R.create(p,[proposal(7,9,'a')]);
 assert.deepEqual(q.review.cuts[0].ranges,[{clipId:'a',sourceStart:12,sourceEnd:14}]);
 equalNumbers(intervals(q),[[10,12,5,0],[14,20,7,0],[30,35,18,0]]);
 assert.deepEqual(R.clear(q),p);
});
test('independent restoration keeps later source cuts and shifts their timeline',()=>{
 let q=R.create(base(),[proposal(3,5),proposal(10,11)]);const [a,b]=q.review.cuts;
 const both=clone(q);q=R.setStatus(q,a.id,'restored');
 equalNumbers(intervals(q),[[0,10,0,0],[11,20,10,0]]);assert.equal(R.cutInfo(q,b.id).editedTime,10);
 q=R.setStatus(q,b.id,'restored');assert.equal(C.duration(q),20);
 q=R.setStatus(q,a.id,'approved');equalNumbers(intervals(q),[[0,3,0,0],[5,20,3,0]]);
 assert.equal(both.review.cuts[0].status,'pending');assert.equal(both.review.cuts[1].status,'pending');
});
test('add maps a selection on an edited timeline back to original source',()=>{
 let q=R.create(base(),[proposal(3,5)]);
 q=R.add(q,[proposal(8,9,q.clips[1].id)]);
 assert.deepEqual(q.review.cuts[1].ranges,[{clipId:'a',sourceStart:10,sourceEnd:11}]);
 equalNumbers(intervals(q),[[0,3,0,0],[5,10,3,0],[11,20,8,0]]);
 q=R.setStatus(q,q.review.cuts[0].id,'restored');
 const before=clone(q);q=R.add(q,[proposal(13,14)]);
 assert.deepEqual(q.review.cuts[2].ranges,[{clipId:'a',sourceStart:14,sourceEnd:15}]);
 assert.deepEqual(before.review.cuts[1],q.review.cuts[1]);
});
test('one selection across an existing join creates one cut with two retained ranges',()=>{
 let q=R.create(base(),[proposal(3,5)]);q=R.add(q,[proposal(2,4)]);
 assert.deepEqual(q.review.cuts[1].ranges,[{clipId:'a',sourceStart:2,sourceEnd:3},{clipId:'a',sourceStart:5,sourceEnd:6}]);
 q=R.setStatus(q,q.review.cuts[1].id,'restored');equalNumbers(intervals(q),[[0,3,0,0],[5,20,3,0]]);
});
test('overlapping candidates are rejected; one proposal merges its own ranges',()=>{
 assert.throws(()=>R.create(base(),[proposal(3,6),proposal(5,7)]),/overlap/);
 const q=R.create(base(),[{label:'combined',reason:'One decision',ranges:[{start:3,end:6,track:0},{start:5,end:7,track:0}]}]);
 assert.deepEqual(q.review.cuts[0].ranges,[{clipId:'a',sourceStart:3,sourceEnd:7}]);
 const restored=R.setStatus(q,q.review.cuts[0].id,'restored');
 assert.throws(()=>R.add(restored,[proposal(4,5)]),/overlap/);
});
test('same source reused twice is scoped by baseline clip occurrence',()=>{
 const p=base([{id:'first',sourceId:'s',sourceStart:0,start:0,duration:10,track:0},{id:'repeat',sourceId:'s',sourceStart:0,start:12,duration:10,track:0}]);
 const q=R.create(p,[proposal(3,5,'first')]);
 equalNumbers(intervals(q),[[0,3,0,0],[5,10,3,0],[0,10,10,0]]);
 assert.equal(q.clips[2].reviewBaselineClipId,'repeat');assert.equal(q.clips[2].duration,10);
 assert.deepEqual(R.clear(q),p);
});
test('ripple is per track and does not trim overlapping unselected occurrences',()=>{
 const p=base([{id:'voice',sourceId:'s',sourceStart:0,start:0,duration:20,track:0},{id:'overlap',sourceId:'s',sourceStart:30,start:4,duration:10,track:0},{id:'music',sourceId:'s',sourceStart:50,start:0,duration:20,track:1}]);
 const q=R.create(p,[proposal(5,7,'voice')]);
 const overlap=q.clips.find(c=>c.reviewBaselineClipId==='overlap'),music=q.clips.find(c=>c.reviewBaselineClipId==='music');
 assert.equal(overlap.start,4);assert.equal(overlap.sourceStart,30);assert.equal(overlap.duration,10);
 assert.equal(music.start,0);assert.equal(music.duration,20);
});
test('broad selection across clip occurrences is one independently reversible cut',()=>{
 const p=base([{id:'a',sourceId:'s',sourceStart:0,start:0,duration:5,track:0},{id:'b',sourceId:'s',sourceStart:10,start:7,duration:5,track:0}]);
 const q=R.create(p,[proposal(4,9)]);
 assert.deepEqual(q.review.cuts[0].ranges,[{clipId:'a',sourceStart:4,sourceEnd:5},{clipId:'b',sourceStart:10,sourceEnd:12}]);
 equalNumbers(intervals(q),[[0,4,0,0],[12,15,6,0]]);assert.deepEqual(R.clear(q),p);
});
test('stable derived IDs survive deterministic rebuild and save/reopen',()=>{
 const q=R.create(base(),[proposal(3,5),proposal(10,11)]),stored=JSON.stringify(q),reopened=JSON.parse(stored);
 R.validate(reopened);assert.deepEqual(R.rebuild(reopened),q);
 const approved=R.setStatus(q,q.review.cuts[0].id,'approved');assert.deepEqual(approved.clips,q.clips);
 assert.equal(JSON.stringify(q),stored);
});
test('legacy projects pass and malformed ledgers or derived arrangements fail',()=>{
 assert.equal(R.validate(base()).name,'Review test');assert.throws(()=>R.validate({...base(),review:null}),/review/);
 const q=R.create(base(),[proposal(3,5)]);
 for(const mutate of [p=>p.review.version=2,p=>p.review.cuts[0].status='deleted',p=>p.review.cuts[0].ranges[0].clipId='missing',p=>p.review.cuts[0].ranges[0].sourceEnd=21,p=>p.clips[0].duration+=.1,p=>p.review.baselineClips[0].sourceId='absent']) {
  const bad=clone(q);mutate(bad);assert.throws(()=>R.validate(bad));
 }
 assert.throws(()=>R.setStatus(q,'missing','restored'),/no longer exists/);
 assert.throws(()=>R.create(q,[]),/already/);
});
test('original and edited preview vary only the selected cut and retain nearby other decisions',()=>{
 const q=R.create(base(),[proposal(5,6),proposal(7,8)]),id=q.review.cuts[0].id;
 const original=R.preview(q,id,'original',3),edited=R.preview(q,id,'edited',3);
 equalNumbers(intervals(original),[[2,7,0,0],[8,10,5,0]]);
 equalNumbers(intervals(edited),[[2,5,0,0],[6,7,3,0],[8,10,4,0]]);
 assert.equal(original.duration-edited.duration,1);
 const restored=R.setStatus(q,id,'restored');assert.deepEqual(R.preview(restored,id,'edited',3),edited);
 assert.deepEqual(R.preview(restored,id,'original',3),original);
});
test('preview includes mixed tracks and is standalone at a rebased timeline',()=>{
 const p=base([{id:'a',sourceId:'s',sourceStart:0,start:0,duration:20,track:0},{id:'music',sourceId:'s',sourceStart:30,start:0,duration:20,track:1}]);
 const q=R.create(p,[proposal(5,6,'a')]),v=R.preview(q,q.review.cuts[0].id,'edited',2);
 assert.equal(v.duration,4);assert.ok(v.clips.some(c=>c.track===1 && c.start===0 && c.sourceStart===33 && c.duration===4));
 C.validate({version:1,sources:q.sources,clips:v.clips});
});
test('fully removed recording has an empty edited audition and a valid original audition',()=>{
 const q=R.create(base(),[proposal(0,20)]),id=q.review.cuts[0].id;
 assert.deepEqual(R.preview(q,id,'edited'),{clips:[],duration:0});
 const original=R.preview(q,id,'original');assert.equal(original.duration,20);assert.equal(original.clips.length,1);
});
test('changing source bounds is finite, constrained, overlap checked and immutable',()=>{
 const q=R.create(base(),[proposal(3,5),proposal(10,11)]),id=q.review.cuts[0].id;
 const updated=R.updateBounds(q,id,2,5.5);assert.equal(C.duration(updated),15.5);
 assert.deepEqual(q.review.cuts[0].ranges,[{clipId:'a',sourceStart:3,sourceEnd:5}]);
 for(const bounds of [[NaN,5],[-1,5],[5,5],[3,21],[3,10.5]])assert.throws(()=>R.updateBounds(q,id,...bounds));
 assert.throws(()=>R.updateBounds(R.add(q,[proposal(1,4)]),q.review.cuts[0].id,0,2));
});
test('cuts preserve gain and outer fades, restore exact baseline, audition preserves fade context',()=>{
 const p=base([{id:'a',sourceId:'s',sourceStart:0,start:0,duration:20,track:0,fadeIn:2,fadeOut:3,gain:.4}]);
 const q=R.create(p,[proposal(5,6)]);
 assert.deepEqual(q.clips.map(c=>[c.fadeIn,c.fadeOut,c.gain]),[[2,0,.4],[0,3,.4]]);
 assert.deepEqual(R.clear(q),p);
 const nearStart=R.create(p,[proposal(2.5,3)]),v=R.preview(nearStart,nearStart.review.cuts[0].id,'original',1);
 assert.equal(v.clips[0].sourceStart,0);assert.equal(v.clips[0].fadeIn,2);assert.equal(v.clips[0].gain,.4);
});
test('silence uses virtual source anchors so later edits and restoration remain exact',()=>{
 const p=base([{id:'silence',kind:'silence',sourceStart:0,start:0,duration:10,track:0},{id:'a',sourceId:'s',sourceStart:0,start:12,duration:8,track:0}]);
 let q=R.create(p,[proposal(2,4,'silence')]);
 assert.deepEqual(q.clips.slice(0,2).map(c=>[c.sourceStart,c.reviewSourceStart,c.start,c.duration]),[[0,0,0,2],[0,4,2,6]]);
 q=R.add(q,[proposal(3,4,q.clips[1].id)]);assert.deepEqual(q.review.cuts[1].ranges,[{clipId:'silence',sourceStart:5,sourceEnd:6}]);
 q=R.setStatus(q,q.review.cuts[0].id,'restored');assert.equal(C.duration(q),19);
 assert.deepEqual(R.clear(q),p);C.validate(q);
});
test('empty or out-of-recording proposals do not fabricate cuts',()=>{
 const q=R.create(base(),[proposal(25,26)]);assert.equal(q.review.cuts.length,0);assert.equal(C.duration(q),20);
 const again=R.add(q,[proposal(1,2,'missing')]);assert.deepEqual(again,q);
 assert.throws(()=>R.create(base(),[proposal(-1,2)]),/Invalid/);
});


test('decimal endpoints are clamped to exact baseline bounds before persistence',()=>{
 const p=base([{id:'a',sourceId:'s',sourceStart:.1,start:.1,duration:.1,track:0}]);
 const q=R.create(p,[proposal(.1,.2)]);assert.equal(q.clips.length,0);
 assert.deepEqual(q.review.cuts[0].ranges,[{clipId:'a',sourceStart:.1,sourceEnd:.2}]);
 let r=R.create(base([{id:'a',sourceId:'s',sourceStart:.1,start:.1,duration:.4,track:0}]),[proposal(.1,.2)]);
 r=R.add(r,[proposal(r.clips[0].start,r.clips[0].start+r.clips[0].duration,r.clips[0].id)]);
 R.validate(r);assert.equal(r.clips.length,0);
});

test('hundreds of review cuts remain deterministic and fast enough for batch review',()=>{
 const p=base([{id:'a',sourceId:'s',sourceStart:0,start:0,duration:100,track:0}]);
 const proposals=Array.from({length:500},(_,i)=>proposal(i*.19+.02,i*.19+.04));
 const started=performance.now(),q=R.create(p,proposals);R.validate(q);
 assert.equal(q.review.cuts.length,500);assert.ok(Math.abs(C.duration(q)-90)<1e-8);
 assert.ok(performance.now()-started<1500,'Review creation and validation should remain interactive.');
});


test('changed approved boundaries require a fresh review; restored cuts stay restored',()=>{
 let q=R.create(base(),[proposal(3,5)]);const id=q.review.cuts[0].id;
 q=R.setStatus(q,id,'approved');
 assert.equal(R.updateBounds(q,id,3,5).review.cuts[0].status,'approved');
 assert.equal(R.updateBounds(q,id,3.1,5).review.cuts[0].status,'pending');
 q=R.setStatus(q,id,'restored');const changed=R.updateBounds(q,id,3.1,5);
 assert.equal(changed.review.cuts[0].status,'restored');assert.equal(C.duration(changed),20);
});

test('approveAll keeps restored cuts and commit keeps current audio while clear restores baseline',()=>{
 const p=base(),pending=R.create(p,[proposal(1,2),proposal(4,6),proposal(8,10)]);
 const mixed=R.setStatus(pending,pending.review.cuts[1].id,'restored'),before=clone(mixed);
 const approved=R.approveAll(mixed);
 assert.deepEqual(approved.review.cuts.map(c=>c.status),['approved','restored','approved']);
 assert.deepEqual(mixed,before);
 assert.deepEqual(approved.clips,mixed.clips);
 for(const project of [mixed,approved]){
   const applied=R.commit(project);
   assert.equal(applied.review,undefined);
   assert.ok(applied.clips.every(c=>!('reviewBaselineClipId' in c)&&!('reviewSourceStart' in c)));
   assert.deepEqual(intervals(applied),intervals(project));C.validate(applied);
   assert.deepEqual(R.clear(project),p);
   assert.equal(R.create(applied,[proposal(2,3)]).review.cuts.length,1);
 }
});

test('merged filler proposals create and extend review without duplicate source anchors',()=>{
 const p=base();
 p.sources[0].words=['就是','说','然后','内容','那个，'].map((text,i)=>({text,start:i,end:i+1}));
 const words=C.projectWords(p);
 const proposals=C.mergeMatchProposals(['就是','就是说','然后'].flatMap(label=>C.findMatches(words,label)));
 const first=R.create(p,proposals);
 assert.deepEqual(first.review.cuts.map(c=>c.ranges),[[{clipId:'a',sourceStart:0,sourceEnd:3}]]);
 const next=R.add(first,C.mergeMatchProposals(C.findMatches(C.projectWords(first),'那个')));
 assert.deepEqual(next.review.cuts[1].ranges,[{clipId:'a',sourceStart:4,sourceEnd:5}]);
 assert.deepEqual(R.clear(next),p);
});
