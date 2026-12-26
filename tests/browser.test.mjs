import assert from'node:assert/strict';
import{test}from'node:test';
import{preferences,defaults}from'../browser/settings.js';
import{spawn}from'node:child_process';
import{once}from'node:events';
import{createServer}from'node:http';
import fs from'node:fs';
import os from'node:os';
import path from'node:path';
import{Native}from'../tools/browser/native.mjs';
test('preferences validate values and are manual by default',()=>{
 assert.equal(defaults.autoEnable,false);
 assert.equal(defaults.targetFps,60);
 assert.equal(preferences({targetFps:120}).targetFps,120);
 for(const targetFps of [0,30,59.94,90,'120',121,null])assert.throws(()=>preferences({targetFps}),/FPS/);
 const prior=preferences({qp:16,av1Qp:36});
 assert.equal(prior.videoCodec,'av1');
 assert.equal(prior.qp,16);
 assert.equal(prior.av1TargetBitrateMbps,12);
 assert.equal(prior.av1MaxBitrateMbps,18);
 assert.equal('av1Qp' in prior,false);
 const av1=preferences({...prior,videoCodec:'av1',av1MaxBitrateMbps:20});
 assert.equal(av1.qp,16);
 assert.equal(av1.av1TargetBitrateMbps,12);
 assert.equal(av1.av1MaxBitrateMbps,20);
 assert.equal(preferences({av1MaxBitrateMbps:9}).av1TargetBitrateMbps,6);
 assert.equal(preferences({av1TargetBitrateMbps:10}).av1MaxBitrateMbps,18);
 assert.throws(()=>preferences({av1TargetBitrateMbps:19}),/目标码率不能超过峰值码率/);
 assert.equal(preferences({videoCodec:'h264'}).videoCodec,'h264');
 assert.equal(preferences({bufferSeconds:8,qp:16}).cacheMiB,256);
 for(const value of [{bufferSeconds:0},{cacheMiB:8192},{qp:-1},{backSeconds:-1},{videoCodec:'hevc'},
  {av1MaxBitrateMbps:0},{av1MaxBitrateMbps:21},{av1MaxBitrateMbps:1.5},{av1TargetBitrateMbps:0}])
  assert.throws(()=>preferences(value));
});
test('buffer durations accept large safe integers and survive storage serialization',()=>{
 for(const seconds of [3600,86400,365*86400,Number.MAX_SAFE_INTEGER]){
  const saved=JSON.parse(JSON.stringify(preferences({bufferSeconds:seconds,backSeconds:seconds})));
  assert.equal(preferences(saved).bufferSeconds,seconds);
  assert.equal(preferences(saved).backSeconds,seconds);
 }
 for(const name of ['bufferSeconds','backSeconds'])
  for(const seconds of [NaN,Infinity,-Infinity,1.5,Number.MAX_SAFE_INTEGER+1,'3600',null])
   assert.throws(()=>preferences({[name]:seconds}));
});
test('native host never exposes the credential and rejects foreign media hosts',async()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'modeld-host-'));
 const token=path.join(directory,'token'),config=path.join(directory,'client.json');
 fs.writeFileSync(token,'test-only-credential-should-never-appear-in-response',{mode:0o600});
 fs.writeFileSync(config,JSON.stringify({endpoint:'http://127.0.0.1:1',token_file:token}),{mode:0o600});
 const native=new Native(process.env.MODELD_BROWSER_HOST||'./build-browser/modeld-browser-host',config);
 try{
  const result=await native.call('config_get');
  assert.equal(result.configured,true);assert(!JSON.stringify(result).includes('test-only-credential'));
  await assert.rejects(native.call('open',{video:['https://foreign.example/private'],audio:null}),/Bilibili media host/);
 }finally{native.close();await new Promise(resolve=>native.child.once('exit',resolve));fs.rmSync(directory,{recursive:true,force:true});}
});
test('native host negotiates AV1 VBR and sends H.264 requests to older servers',async()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'modeld-codec-'));
 const token=path.join(directory,'token'),config=path.join(directory,'client.json');
 const requests=[];
 let vbr,rates;
 const server=createServer(async(request,response)=>{
  response.setHeader('content-type','application/json');
  if(request.method==='GET'){
   const capability={video_codec:'h264',video_codecs:['h264','av1']};
   if(vbr)capability.av1_vbr=vbr;
   if(rates)capability.output_fps_options=rates;
   response.end(JSON.stringify(capability));
   return;
  }
  let input='';
  for await(const part of request)input+=part;
  requests.push(JSON.parse(input));
  response.statusCode=422;
  response.end(JSON.stringify({error:{code:'invalid_request',message:'Test source',retryable:false}}));
 });
 server.listen(0,'127.0.0.1');
 await once(server,'listening');
 fs.writeFileSync(token,'test-only-credential-not-a-live-secret',{mode:0o600});
 fs.writeFileSync(config,JSON.stringify({endpoint:'http://127.0.0.1:'+server.address().port,token_file:token}),{mode:0o600});
 const native=new Native(process.env.MODELD_BROWSER_HOST||'./build-browser/modeld-browser-host',config);
 const video=['https://upos-test.bilivideo.com/video.m4s'];
 try{
  await assert.rejects(native.call('open',{video,video_codec:'av1',max_bitrate_mbps:20}),/未提供 AV1 VBR/);
  assert.equal(requests.length,0);
  await assert.rejects(native.call('open',{video,video_codec:'h264',qp:18}),/Test source/);
  assert.equal('video_codec' in requests[0],false);
  assert.equal(requests[0].qp,18);
  vbr={default_max_bitrate_mbps:18};
  const av1={video,video_codec:'av1',target_bitrate_mbps:10,max_bitrate_mbps:18};
  await assert.rejects(native.call('open',av1),/不支持单独设置 AV1 目标码率/);
  assert.equal(requests.length,1);
  vbr.target_bitrate_mbps_range=[1,20];
  await assert.rejects(native.call('open',av1),/Test source/);
  assert.equal(requests[1].video_codec,'av1');
  assert.equal(requests[1].target_bitrate_mbps,10);
  assert.equal(requests[1].max_bitrate_mbps,18);
  assert.equal('qp' in requests[1],false);
  for(const target_fps of [30,60.1,90,'120',true,null])
   await assert.rejects(native.call('open',{video,target_fps}),/60 或 120 FPS/);
  await assert.rejects(native.call('open',{...av1,target_fps:120}),/不支持 120 FPS/);
  assert.equal(requests.length,2);
  await assert.rejects(native.call('open',{...av1,target_fps:60}),/Test source/);
  assert.equal('target_fps' in requests[2],false);
  rates=[60,120];
  for(const config of [{video,video_codec:'h264',qp:18},av1])for(const target_fps of rates){
   await assert.rejects(native.call('open',{...config,target_fps}),/Test source/);
   assert.equal(requests.at(-1).target_fps,target_fps);
  }
 }finally{
  const exited=once(native.child,'exit');
  native.close();
  await exited;
  await new Promise(resolve=>server.close(resolve));
  fs.rmSync(directory,{recursive:true,force:true});
 }
});
test('native messaging rejects oversized and truncated input without hanging',async()=>{
 const child=spawn(process.env.MODELD_BROWSER_HOST||'./build-browser/modeld-browser-host',[],{stdio:['pipe','pipe','pipe']});
 const header=Buffer.alloc(4);header.writeUInt32LE(4*1024*1024);
 child.stdin.end(header);await new Promise(resolve=>child.once('exit',resolve));
 assert.equal(child.exitCode,0);
});
