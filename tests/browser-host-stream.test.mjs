import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {Native} from '../tools/browser/native.mjs';

test('native transport reuses the media connection and preserves arbitrary chunk boundaries', {timeout:10000}, async () => {
  const root = mkdtempSync(join(tmpdir(),'modeld-stream-'));
  const id = 'a'.repeat(32), base = '/api/v2/sessions/' + id;
  const manifest = {
    schema:2, init:base + '/media/init', segment_template:base + '/media/segments/{index}',
    media:{width:1920,height:1080,source_fps:60,output_fps:120,duration_seconds:16,segment_seconds:2,segment_count:8,tracks:[]}
  };
  const sizes = [0,1,2,3,393215,393216,393217,1048579];
  const parts = sizes.map((size,index) => Buffer.from(Array.from({length:size},(_,i) => (i * 31 + index) & 255)));
  const connections = new Set();
  const token = join(root,'token'), config = join(root,'client.json');
  let requestedRate, closes = 0;
  const server = createServer(async (q,r) => {
    if (q.url === '/api/v2/browser/capabilities') {
      r.end(JSON.stringify({output_fps_options:[60,120]}));
    } else if (q.method === 'POST') {
      let data = '';
      for await (const part of q) data += part;
      requestedRate = JSON.parse(data).target_fps;
      r.writeHead(201).end(JSON.stringify({id,lease_seconds:120,manifest,mime_type:'video/mp4; codecs="avc1.640033"'}));
    } else if (q.method === 'DELETE') {
      if (++closes === 1) r.writeHead(204).end();
      else r.writeHead(503).end(JSON.stringify({error:{code:'offline',message:'test outage',retryable:true}}));
    } else if (q.url.startsWith(base+'/media/')) {
      assert.equal(q.headers.authorization, undefined);
      connections.add(q.socket);
      const payload = q.url.endsWith('/init') ? Buffer.from('init') : parts[Number(q.url.split('/').pop())];
      r.writeHead(200,{'Content-Type':'video/mp4','Content-Length':payload.length}).end(payload);
    } else r.writeHead(404).end();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  writeFileSync(token,'test-credential-native-transport-only',{mode:0o600});
  writeFileSync(config,JSON.stringify({endpoint:'http://127.0.0.1:'+server.address().port,token_file:token}),{mode:0o600});
  const host = new Native(process.env.MODELD_BROWSER_HOST || './build-browser/modeld-browser-host', config);
  try {
    const session = await host.call('open',{video:['https://test.bilivideo.com/example.m4s'],target_fps:120});
    assert.equal(session.id,id);
    assert.equal(requestedRate,120);
    assert.deepEqual(await host.call('init',{session:id}),Buffer.from('init'));
    for (const [index,part] of parts.entries())
      assert.deepEqual(await host.call('segment',{session:id,index}),part);
    assert.equal(connections.size,1);
    await host.call('close',{session:id});
    await assert.rejects(host.call('segment',{session:id,index:0}),/closed/);
    await host.call('open',{video:['https://test.bilivideo.com/example.m4s'],target_fps:120});
    await assert.rejects(host.call('close',{session:id}),/test outage/);
    await assert.rejects(host.call('init',{session:id}),/closed/);
  } finally {
    const exited = once(host.child,'exit');
    host.close();
    await exited;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(root,{recursive:true,force:true});
  }
  assert.equal(closes,2);
});

test('video windows use bounded binary requests and never pass a page address or browser credentials',async()=>{
  const root = mkdtempSync(join(tmpdir(),'modeld-window-'));
  const token = join(root,'token'), config = join(root,'client.json');
  const id = 'b'.repeat(32), base = '/api/v2/sessions/' + id;
  const manifest = {
    schema:2, init:base + '/media/init', segment_template:base + '/media/segments/{index}',
    media:{width:640,height:360,source_fps:30,output_fps:60,duration_seconds:4,segment_seconds:2,segment_count:2,tracks:[]}
  };
  const payload = Buffer.alloc(1200001,123);
  payload.write('ftyp',4);
  let posts = 0;
  const server = createServer(async(q,r)=>{
    if (q.method === 'DELETE') {r.writeHead(204).end();return;}
    assert.equal(q.method,'POST');
    assert.equal(q.url,'/api/v2/browser/fragments');
    assert.equal(q.headers['content-type'],'application/octet-stream');
    assert.equal(q.headers.cookie,undefined);
    assert.equal(q.headers.referer,undefined);
    const meta = JSON.parse(q.headers['x-modeld-fragment']);
    assert.deepEqual(meta,{duration_seconds:4,video_codec:'h264',qp:17,target_fps:60});
    const bytes = [];
    for await (const part of q) bytes.push(part);
    assert.deepEqual(Buffer.concat(bytes),payload);
    ++posts;
    r.writeHead(201).end(JSON.stringify({id,lease_seconds:120,manifest,mime_type:'video/mp4; codecs="avc1.64002A"'}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  writeFileSync(token,'test-in-memory-fragment-only-token-32',{mode:0o600});
  writeFileSync(config,JSON.stringify({endpoint:'http://127.0.0.1:'+server.address().port,token_file:token}),{mode:0o600});
  const host = new Native(process.env.MODELD_BROWSER_HOST || './build-browser/modeld-browser-host',config);
  try {
    assert.equal((await host.call('fragment_support')).max_bytes,16<<20);
    for (const data of ['','bad','*'.repeat(60),'='.repeat(64)])
      await assert.rejects(host.call('fragment',{data,duration_seconds:4}),/fragment/);
    const created = await host.call('fragment',{data:payload.toString('base64'),duration_seconds:4,video_codec:'h264',
      qp:17,target_fps:60,video:['https://example.invalid/ignore'],audio:['https://example.invalid/ignore']});
    assert.equal(created.id,id);
    await host.call('close',{session:id});
    assert.equal(posts,1);
  } finally {
    const exited = once(host.child,'exit');host.close();await exited;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(root,{recursive:true,force:true});
  }
});
