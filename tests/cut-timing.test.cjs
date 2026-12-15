const assert = require('node:assert/strict');
const test = require('node:test');
const T = require('../Resources/web/cut-timing.js');
const envelope = (runs, noise = .0001) => ({start:0,step:.01,rms:Array.from({length:500},(_,i)=>runs.some(([a,b])=>i/100>=a&&i/100<b)?.1:noise)});

test('quiet cuts and cuts with only a speech tail are rejected without relocating the word', () => {
  assert.equal(T.assess(envelope([[1.8,2.2]]),1,1.6).code,'quiet');
  assert.equal(T.assess(envelope([[1.55,2.2]]),1,1.6).code,'quiet');
});
test('a long quiet lead is rejected even when most of the interval contains activity', () => {
  assert.equal(T.assess(envelope([[1.2,2.2]]),1,1.8).code,'before-onset');
  assert.equal(T.assess(envelope([[1.06,2.2]]),1,1.8).ok,true);
  assert.equal(T.assess(envelope([[.5,2.2]]),1,1.8).ok,true,'continuous speech is not forced to a phrase onset');
});
test('nearby recording level calibrates the activity veto rather than waveform display pixels', () => {
  const window=envelope([[1,1.8]],.001);
  window.rms=window.rms.map(v=>v*.1);
  assert.equal(T.assess(window,1,1.8).ok,true);
  assert.equal(T.assess(window,.3,.8).ok,false);
});
test('missing, truncated and malformed PCM evidence fails closed', () => {
  for(const window of [null,{start:0,step:.1,rms:[.1]}, {start:0,step:.01,rms:[NaN]}, {start:0,step:.01,rms:[-.1]}, {start:0,step:.01,rms:[.1]}])assert.equal(T.assess(window,1,2).ok,false);
});
test('source mapping uses each clip occurrence after ripple edits and duplication', () => {
  const project={sources:[{id:'s',path:'/source.m4a'}],clips:[{id:'a',sourceId:'s',sourceStart:16,start:8,duration:5,track:0},{id:'b',sourceId:'s',sourceStart:16,start:20,duration:5,track:0}]};
  for(const [clipId,start] of [['a',9.28],['b',21.28]]){
    const range=T.sourceRange(project,{clipId,start,end:start+.61,track:0});
    assert.ok(Math.abs(range.start-17.28)<1e-8);assert.ok(Math.abs(range.end-17.89)<1e-8);
  }
  assert.equal(T.sourceRange(project,{clipId:'a',start:9,end:10,track:1}),null);
});
