import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

function fixture({auto=true}={}) {
  const events=[];
  const video=Object.assign(new EventTarget(),{
    isConnected:true,currentTime:9,paused:false,playbackRate:3,src:'blob:original'
  });
  let end=60;
  const buffer=Object.assign(new EventTarget(),{
    appendWindowStart:0,timestampOffset:.125,
    buffered:{length:1,start:()=>0,end:()=>end},
    changeType(mime){events.push(['type',mime]);},
    remove(from,to){events.push(['remove',from,to]);if(to===Infinity)end=from;},
    appendBuffer(bytes){events.push(['append',...bytes]);}
  });
  const sink={getBuffer:()=>buffer,append(){}};
  const fragments={executeRequest(){},abortRequests(){},removeExecutedRequestsOverlappingTimeRange(){}};
  const schedule={
    stop(){events.push('stop');},start(){events.push('start');},
    setSeekTarget(t){events.push(['target',t]);},getBufferTarget:()=>40
  };
  const proc={
    getType:()=>'video',getBuffer:()=>sink,getScheduleController:()=>schedule,
    getFragmentModel:()=>fragments,getMediaSource:()=>({readyState:'open'}),
    getCurrentRepresentationInfo:()=>({quality:1,codec:'original'}),
    getRepresentationController:()=>({getCurrentRepresentation:()=>({segments:[{presentationStartTime:15}]})}),
    switchInitData(q,clear){events.push(['init',q,clear]);}
  };
  const dash={
    getActiveStream:()=>({getProcessors:()=>[{getType:()=>'audio'},proc]}),
    getAutoSwitchQualityFor:()=>auto,
    setAutoSwitchQualityFor(kind,value){assert.equal(kind,'video');auto=value;}
  };
  const window={player:{mediaElement:()=>video,__core:()=>({getCorePlayer:()=>dash})}};
  const file=readFileSync(new URL('../browser/dash.js',import.meta.url),'utf8');
  vm.runInNewContext(file,{window,Uint8Array,setInterval:()=>1,clearInterval,clearTimeout,setTimeout:()=>1});
  const call=window[Symbol.for('org.csbxd.modeld.dash.1')];
  const start=()=>call('start',{mime:'video/mp4',time:9,cut:8,end:20,header:'AA==',parts:['AQ==','Ag==']});
  return {video,events,call,start,auto:()=>auto,fragments,sink,buffer};
}

test('a DASH quality change leaves the same native clock running and restores the chosen ABR mode',async()=>{
  for(const auto of [true,false]) {
    const f=fixture({auto}),execute=f.fragments.executeRequest,append=f.sink.append;
    await f.start();
    assert.equal(f.auto(),false);
    assert.equal((await f.call('range')).target,40);
    assert.deepEqual(f.events.filter(Array.isArray).slice(0,4),[['type','video/mp4'],['append',0],['append',1],['append',2]]);
    await f.start();
    f.video.dispatchEvent(new Event('waiting'));
    assert.equal(f.auto(),false);
    assert.equal(f.video.playbackRate,3);
    assert.equal(f.video.paused,false);
    assert.equal(f.video.src,'blob:original');
    await f.call('restore');
    assert.equal(f.video.currentTime,9);
    assert.equal(f.buffer.timestampOffset,.125);
    assert.equal(f.auto(),auto);
    assert.equal(f.sink.append,append);
    assert.equal(f.fragments.executeRequest,execute);
    assert.deepEqual(f.events.slice(-3),[['target',15.001],['init',1,false],'start']);
    await assert.rejects(f.call('append',{part:'Ag=='}),/已关闭/);
  }
});
test('DASH refuses stale selections and leaves a replacement player untouched',async()=>{
  const f=fixture();
  f.video.currentTime=35;
  await assert.rejects(f.start(),/位置已变化/);
  assert.equal(f.events.length,0);
  f.video.currentTime=9;
  await f.start();
  f.events.length=0;
  f.video.isConnected=false;
  await assert.rejects(f.call('append',{part:'AQ=='}),/已切换/);
  await f.call('restore');
  assert.deepEqual(f.events,[]);
});

test('an incompatible scheduler rolls back before mutating the native buffer',async()=>{
  const f=fixture(),execute=f.fragments.executeRequest;
  Object.freeze(f.sink);
  await assert.rejects(f.start(),/不支持切换/);
  assert.equal(f.auto(),true);
  assert.equal(f.fragments.executeRequest,execute);
  assert.equal(f.call.active(),false);
  assert.deepEqual(f.events,['stop','start']);
});
