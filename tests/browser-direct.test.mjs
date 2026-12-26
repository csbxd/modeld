import assert from 'node:assert/strict';
import fs from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';

const code = fs.readFileSync(new URL('../browser/direct.js', import.meta.url), 'utf8');
const u32 = (...nums) => {
  const data = Buffer.alloc(4 * nums.length);
  nums.forEach((n, i) => data.writeUInt32BE(n >>> 0, i * 4));
  return data;
};
function atom(type, ...fields) {
  const payload = Buffer.concat(fields);
  return Buffer.concat([u32(payload.length + 8), Buffer.from(type), payload]);
}

// Ten one-second samples, two samples per chunk followed by unrelated audio.
// The sentinel bytes make it easy to spot metadata and non-video leaks.
function file({tail, wide, encrypted, signed, delay = 0, fixed, allSync, step = 1000} = {}) {
  const title = Buffer.from('Private movie title'), audio = Buffer.from('Private audio packet');
  const ftyp = atom('ftyp', Buffer.from('isom'), u32(1));
  const frames = Array.from({length:10}, (_, i) => Buffer.alloc(310 + (fixed ? 0 : i), i+1));
  const positions = [];
  const parts = [];
  for (let i = 0; i < frames.length; i += 2) {
    positions.push(parts.reduce((n,b) => n + b.length, 0));
    parts.push(frames[i], frames[i+1], audio);
  }
  const mdat = wide ? Buffer.concat([u32(1),Buffer.from('mdat'),u32(0,16+Buffer.concat(parts).length), ...parts])
    : atom('mdat', ...parts);
  function moov(base) {
    const mvhd = atom('mvhd', u32(0,0,0,1000,10*step+delay));
    const mdhd = atom('mdhd', u32(0,0,0,1000,10*step));
    const hdlr = type => atom('hdlr', u32(0,0), Buffer.from(type));
    const dref = atom('dref', u32(0,1), atom('url ',u32(1)));
    const fields = Buffer.alloc(78);
    fields.writeUInt16BE(1,6);
    fields.writeUInt16BE(640,24);
    fields.writeUInt16BE(360,26);
    title.copy(fields,42);
    const entry = atom(encrypted ? 'encv' : 'avc1', fields, atom('avcC',u32(0x0142c015)),
      atom('colr', Buffer.from('nclx'), Buffer.alloc(7)), atom('uuid',title));
    const stsd = atom('stsd', u32(0,1), entry);
    const stts = atom('stts', u32(0,2, 4,step, 6,step));
    const stss = allSync ? Buffer.alloc(0) : atom('stss', u32(0,5,1,3,5,7,9));
    const stsz = atom('stsz', fixed ? u32(0,310,10) : u32(0,0,10,...frames.map(f => f.length)));
    const stsc = atom('stsc', u32(0,2, 1,2,1, 3,2,1));
    const offsets = positions.map(p => p+base);
    const chunks = wide ? atom('co64',u32(0,5,...offsets.flatMap(x=>[0,x]))) : atom('stco',u32(0,5,...offsets));
    const ctts = atom('ctts', signed ? u32(0x01000000,1,10,-100) : u32(0,1,10,0));
    const stbl = atom('stbl', stsd, stts, ctts, stss, stsc, stsz, chunks);
    const minf = atom('minf', atom('dinf',dref), stbl);
    const edit = delay ? atom('edts', atom('elst', u32(0,2,delay,-1,65536, 10*step,0,65536))) : Buffer.alloc(0);
    return atom('moov', mvhd, atom('trak',atom('mdia', hdlr('soun'))),
      atom('trak',edit,atom('mdia',mdhd,hdlr('vide'),minf)),atom('udta',title));
  }
  const base = ftyp.length + (tail ? 0 : moov(0).length) + (wide ? 16 : 8);
  const movie = moov(base);
  return {input:Buffer.concat(tail ? [ftyp,mdat,movie] : [ftyp,movie,mdat]), base, frames, title, audio};
}

function harness({fixture = file(), headers = true, serve, host = 'player.example.com'} = {}) {
  const video = {isConnected:true, currentSrc:'https://media.example.org/current.mp4', duration:180};
  const requests = [], controller = new AbortController();
  async function fetch(url, opts) {
    const re = /^bytes=(\d+)-(\d+)$/.exec(opts.headers.Range);
    assert(re);
    const start = Number(re[1]), end = Math.min(Number(re[2]),fixture.input.length - 1);
    requests.push({url,start,end,opts});
    const data = fixture.input.subarray(start,end+1);
    const fields = {'Content-Length':String(data.length)};
    if (headers) fields['Content-Range'] = 'bytes '+start+'-'+end+'/'+fixture.input.length;
    const response = serve?.({start,end,data,fields,opts,requests});
    return response || new Response(data,{status:206,headers:fields});
  }
  const ctx = vm.createContext({URL,AbortController,AbortSignal,fetch,location:{hostname:host}});
  vm.runInContext(code, ctx);
  return {fixture,video,requests,controller,open:()=>ctx.modeldDirectSource(video,controller.signal)};
}

test('faststart and tail moov clips contain only selected video samples, preserving color and time', async () => {
  for (const options of [{}, {wide:true,tail:true}, {tail:true,allSync:true,fixed:true}]) {
    const t = harness({fixture:file(options)});
    const source = await t.open();
    const {base, frames, audio, title} = t.fixture;
    const before = t.requests.length;
    for (const p of [0,4.002,8.002,5.4,2.125]) {
      const {data,start,end,offset} = await source.read(p);
      const expected = Math.floor(p / (options.allSync ? 1 : 2)) * (options.allSync ? 1 : 2);
      assert.equal(offset,start);
      assert.equal(start,expected);
      assert.equal(end,Math.min(10, start+4));
      const out = Buffer.from(data);
      assert(out.includes(Buffer.from('nclx')));
      assert(!out.includes(audio));
      assert(!out.includes(title));
      assert(!out.includes(Buffer.from('soun')));
      const physicalEnd = Math.min(end+1, frames.length);
      assert.deepEqual(out.subarray(out.indexOf('mdat') + 4),Buffer.concat(frames.slice(start,physicalEnd)));
      assert.equal(out.readUInt32BE(out.indexOf('trun')+8),physicalEnd-start);
      assert.equal(out.readUInt32BE(out.indexOf('trun')+12),out.indexOf('mdat')-out.indexOf('moof')+8);
    }
    assert.equal(await source.read(10.002),null);
    assert.equal(t.requests.length, before+5);
    assert.equal(t.requests[before].start,base);
    for (const {url, opts, start, end} of t.requests) {
      assert.equal(url,t.video.currentSrc);
      assert.equal(opts.credentials,'omit');
      assert.equal(opts.referrerPolicy,'no-referrer');
      assert.equal(opts.redirect,'error');
      assert.equal(opts.mode,'cors');
      assert.deepEqual(Object.keys(opts.headers),['Range']);
      assert(end - start < 16 * 1024 * 1024);
    }
    source.destroy();
  }
});

test('signed composition offsets and an initial empty edit map to the page timeline', async () => {
  const t=harness({fixture:file({delay:600, signed:true}), headers:false});
  const source = await t.open();
  assert.equal(await source.read(0),null);
  const first=await source.read(0.5);
  assert.equal(first.start,0.5);
  assert.equal(first.end,4.5);
  const next=await source.read(first.end+0.002);
  assert.equal(next.start,4.5);
  assert.equal(next.offset,4.5);
  assert.equal(next.end,8.5);
  source.destroy();
});

test('only a nonterminal window supplies the next keyframe at end, outside the logical duration', async () => {
  const t=harness({fixture:file({wide:true,tail:true,delay:600,signed:true})});
  const source=await t.open();
  for (let position = 0.502; position < 10.5;) {
    const {data,start,end,offset}=await source.read(position);
    const out=Buffer.from(data), trun=out.indexOf('trun');
    const count=out.readUInt32BE(trun+8), ticks=(end-start)*1000;
    assert.equal(out.readUInt32BE(out.indexOf('mvhd')+20),ticks);
    assert.equal(out.readUInt32BE(out.indexOf('tkhd')+24),ticks);
    assert.equal(out.readUInt32BE(out.indexOf('mdhd')+20),ticks);
    const lookahead = end < 10.5;
    assert.equal(count,end-start+Number(lookahead));
    let dts=0;
    for (let i=0;i<count;i++) {
      const rec=trun+16+i*16;
      const pts=dts+out.readUInt32BE(rec+12);
      if (lookahead && i === count-1) {
        assert.equal(offset + pts/1000,end);
        assert.equal(out.readUInt32BE(rec+8),0x02000000);
      } else assert(offset + pts/1000 < end);
      assert.equal(out.readUInt32BE(rec),1000);
      dts+=out.readUInt32BE(rec);
    }
    position=end+0.002;
  }
  source.destroy();
});

test('a distant lookahead sample cannot enlarge the fetch beyond 16 MiB or lose a playable window', async () => {
  const fixture=file(), {input,frames}=fixture, gap=16*1024*1024;
  const mdatSize=input.indexOf('mdat')-4;
  input.writeUInt32BE(input.readUInt32BE(mdatSize)+gap,mdatSize);
  for (let i=2;i<5;i++) {
    const at=input.indexOf('stco')+12+4*i;
    input.writeUInt32BE(input.readUInt32BE(at)+gap,at);
  }
  const t=harness({fixture,serve:({start,end,fields})=>{
    fields['Content-Range']='bytes '+start+'-'+end+'/'+(input.length+gap);
  }});
  const source=await t.open();
  const {data,start,end}=await source.read(0);
  assert.equal(start,0);
  assert.equal(end,4);
  const out=Buffer.from(data);
  assert.deepEqual(out.subarray(out.indexOf('mdat')+4),Buffer.concat(frames.slice(0,4)));
  assert(t.requests.every(x=>x.end<input.length));
  source.destroy();
});

test('the reader never starts requests for private hosts, explicit credentials, live or protected video', async () => {
  for (const currentSrc of ['http://127.0.0.1/a','https://localhost./video','https://[::1]/a',
    'https://camera.local/a','https://box.home.arpa/a','https://192.168.1.9/a',
    'https://user:pass@example.com/a','https://media.example.org/movie?access_token=private',
    'https://media.example.org/movie?X-Amz-Signature=private','file:///private','blob:https://example.org/b']) {
    const t=harness();
    t.video.currentSrc=currentSrc;
    await assert.rejects(t.open(),/匿名分段/);
    assert.equal(t.requests.length,0);
  }
  for (const props of [{mediaKeys:{}},{srcObject:{}},{duration:Infinity},{isConnected:false}]) {
    const t=harness();
    Object.assign(t.video,props);
    await assert.rejects(t.open(),/匿名分段/);
    assert.equal(t.requests.length,0);
  }
  const t=harness({host:'intranet'});
  await assert.rejects(t.open(),/匿名分段/);
  assert.equal(t.requests.length,0);
});

test('ignored Range, malformed bounds and truncated or excessive bodies fail closed', async () => {
  for (const serve of [({data})=>new Response(data),
    ({data})=>new Response(data,{status:206, headers:{'Content-Range':'bytes 0-42/43'}}),
    ({data})=>new Response(data.subarray(1),{status:206}),
    ({data})=>new Response(Buffer.concat([data,Buffer.alloc(1)]),{status:206}),
    ({data})=>new Response(data,{status:206,headers:{'Content-Encoding':'gzip'}}),
    ({data})=>new Response(data,{status:206,headers:{'Content-Length':String(2**28)}})]) {
    const t=harness({serve});
    await assert.rejects(t.open(),/匿名分段/);
    assert.equal(t.requests.length,1);
  }
});

test('a changed ETag or source cannot contaminate a later window', async () => {
  let changed=false;
  const t=harness({serve:({data,fields})=>new Response(data,{status:206,headers:{...fields,ETag:changed?'new':'old'}})});
  const source=await t.open();
  changed=true;
  await assert.rejects(source.read(0),/匿名分段/);
  const count=t.requests.length;
  t.video.currentSrc+='?other';
  await assert.rejects(source.read(0),/匿名分段/);
  assert.equal(t.requests.length,count);
  source.destroy();
});

test('tables, chunk offsets, encryption and keyframe intervals are validated before fetching payloads', async () => {
  await assert.rejects(harness({fixture:file({encrypted:true})}).open(), /MP4/);
  for (const [type, delta, value] of [['stsz',12,0xffffffff],['stts',12,0xffffffff],
    ['stsc',20,2],['stco',12,0],['stss',12,0],['moov',-4,0x7fffffff]]) {
    const fixture=file();
    fixture.input.writeUInt32BE(value,fixture.input.indexOf(type)+delta);
    await assert.rejects(harness({fixture}).open(),/MP4/);
  }
  const t=harness({fixture:file({step:9000})});
  const source=await t.open();
  const count=t.requests.length;
  await assert.rejects(source.read(0),/关键帧间隔/);
  assert.equal(t.requests.length,count);
  source.destroy();
});

test('a full 16 second GOP stays within the bridge limit even with a fractional edit', async () => {
  const source=await harness({fixture:file({step:8000,delay:2})}).open();
  const clip=await source.read(16.004);
  assert.equal(clip.start,16.002);
  assert(Math.abs(clip.end-32.002)<0.000001);
  assert(clip.end-clip.start<=16);
  assert.equal((await source.read(clip.end+0.002)).start,32.002);
  source.destroy();
});

test('an oversized first GOP is rejected using the sample table alone', async () => {
  const fixture=file({fixed:true}), block=9*1024*1024;
  const {input,base}=fixture;
  input.writeUInt32BE(10*block+8,input.indexOf('mdat')-4);
  input.writeUInt32BE(block,input.indexOf('stsz')+8);
  for(let i=0;i<5;i++) input.writeUInt32BE(base+2*i*block,input.indexOf('stco')+12+4*i);
  const t=harness({fixture, serve:({start,end,fields})=>{
    fields['Content-Range']='bytes '+start+'-'+end+'/'+(base+10*block);
  }});
  const source=await t.open();
  await assert.rejects(source.read(0),/关键帧间隔/);
  assert.equal(t.requests.length,1);
  source.destroy();
});

test('external cancellation and explicit destroy interrupt in-flight reads and prevent new requests', async () => {
  for (const external of [true,false]) {
    let hold=false;
    const t=harness({serve:({opts})=>{
      if (hold) return new Promise((_, reject) => opts.signal.addEventListener('abort',()=>reject(opts.signal.reason)));
    }});
    const source=await t.open();
    hold=true;
    const pending=source.read(2);
    if (external) t.controller.abort();
    else source.destroy();
    await assert.rejects(pending,{name:'AbortError'});
    const before=t.requests.length;
    await assert.rejects(source.read(2),{name:'AbortError'});
    assert.equal(t.requests.length,before);
    source.destroy();
  }
});
