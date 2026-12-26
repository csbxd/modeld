import {test} from 'node:test';
import assert from 'node:assert/strict';
import {collectProperties, collectUnderflows, cpuCores, replayPlan, tabStream} from '../tools/browser/diagnose-playback.mjs';

const initialization = Buffer.from('....ftyp....moov');
const segment = Buffer.from('....moof....mdat');
const data = Buffer.concat([initialization,segment,segment,segment]);
const timing = {bytes:[16,16,16], render_seconds:[1.4,1.6,1.5]};

test('replay aligns segment lengths with initialization bytes', () => {
  assert.deepEqual(replayPlan(data,timing), [
    {end:32,seconds:1.4}, {end:48,seconds:1.6}, {end:64,seconds:1.5}
  ]);
});

test('reject mismatched recordings, invalid segment sizes and invalid durations', () => {
  for (const invalid of [
    {bytes:[16,16,15]}, {bytes:[16,16,-1]}, {bytes:[16,16,64]}, {bytes:[16,16]},
    {render_seconds:[1.4,Infinity,1.5]}, {render_seconds:[1.4,-1,1.5]}, {render_seconds:[1.4,'1.6',1.5]}
  ]) assert.throws(() => replayPlan(data,{...timing, ...invalid}));
});

test('record decoder info across media events without leaking page or media URLs', () => {
  const players = new Map();
  const add = properties => collectProperties(players, {playerId:0,properties});
  add([{name:'kFrameUrl',value:'https://example.invalid/'},{name:'kVideoDecoderName',value:'Dav1dVideoDecoder'}]);
  add([{name:'kIsPlatformVideoDecoder',value:'false'},
    {name:'kVideoTracks',value:'[{"codec":"av1","url":"https://example.invalid/"}]'}]);
  assert.deepEqual(players.get(0),{kVideoDecoderName:'Dav1dVideoDecoder',kIsPlatformVideoDecoder:'false',codecs:['av1']});
});

test('measure only CPU deltas from processes present at both ends of the interval', () => {
  const before = [{id:1, cpuTime:1}, {id:2, cpuTime:4}, {id:3, cpuTime:15}, {id:4, cpuTime:2}];
  const after = [{id:1, type:'renderer', cpuTime:7}, {id:2, type:'GPU', cpuTime:5},
    {id:3, type:'browser', cpuTime:15.2}, {id:5, type:'renderer', cpuTime:14}];
  assert.deepEqual(cpuCores(before, after, 4),{renderer:1.5, gpu:0.25, other:0.05, total:1.8});
});

test('prefer observed arrivals and hold out-of-order responses for preceding data', () => {
  const replay = arrivals => replayPlan(data, {...timing, arrival_seconds:arrivals});
  assert.deepEqual(replay([1,4,3]).map(v => v.seconds),[1,3,0]);
  assert.deepEqual(replay([2,5,9]).map(v => v.seconds),[2,3,4]);
  assert.throws(() => replay([1,-2,3]));
  assert.throws(() => replay([1,'two',3]));
});

test('separate video decoder and demuxer underflows without logging raw events', () => {
  const players = new Map();
  const events = ['DECODER_UNDERFLOW','DEMUXER_UNDERFLOW','DECODER_UNDERFLOW','private'].map(reason => ({
    value:JSON.stringify({event:'kBufferingStateChanged', video_buffering_state:{state:'BUFFERING_HAVE_NOTHING',reason}})
  }));
  events.push({value:'invalid'}, {value:'{"event":"kLoad","url":"https://example.invalid/"}'});
  collectUnderflows(players,{playerId:1,events});
  assert.deepEqual(players.get(1).underflows, {
    'video.DECODER_UNDERFLOW':2, 'video.DEMUXER_UNDERFLOW':1, 'video.unknown':1
  });
});

test('read the actual DASH filename, not the first representation, and emit numeric metadata only', () => {
  const page = {player:{__core:() => ({
    getCurrentPlayURLFor:() => 'https://a.example.invalid/x/selected.m4s?secret',
    getCorePlayer:() => ({getSource:() => ({video:[
      {id:32, frameRate:'30.000', baseUrl:'https://example.invalid/wrong.m4s'},
      {id:116, frameRate:'60000/1001', bandwidth:5000000, backupUrl:['https://b.example.invalid/selected.m4s']}
    ]})})
  })}};
  assert.deepEqual(tabStream(page),{type:'native', fps:59.9401, qualityId:116, bandwidthBps:5000000});
  page[Symbol.for('org.csbxd.modeld.page')] = {active:() => true};
  assert.deepEqual(tabStream(page),{type:'modeld',targetFps:60});
  page[Symbol.for('org.csbxd.modeld.page.v2_2')] = {active:() => true};
  page.document = {querySelector:() => ({dataset:{modeldFps:'120'}})};
  assert.deepEqual(tabStream(page),{type:'modeld',targetFps:120});
});
