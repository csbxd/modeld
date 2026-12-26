// Exercise a real server. Serve the files produced by create-rate-fixtures.sh
// from a private, range-capable HTTP origin accessible to that server.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

const [api, tokenPath, sourceOrigin, directory, selection = '60:av1,60:h264,60000:av1,30:av1,quant:av1,30000:h264'] = process.argv.slice(2);
if (!directory) throw Error('Usage: high-fps.mjs API TOKEN_FILE SOURCE_ORIGIN RESULT_DIRECTORY [60:av1,60000:h264,...]');
mkdirSync(directory, {recursive:true, mode:0o700});
const headers = {Authorization:'Bearer ' + readFileSync(tokenPath, 'utf8').trim(), 'Content-Type':'application/json'};
const source = name => ({urls:[sourceOrigin.replace(/\/$/, '') + '/' + name]});
const fixture = (input, codec, fps) => ({
  model:'rife-4.26-heavy-fp32', target_fps:fps, video:source('test' + input + '.mp4'), audio:source('audio.m4a'),
  video_codec:codec, ...(codec === 'av1' ? {target_bitrate_mbps:12, max_bitrate_mbps:18} : {qp:18})
});
async function control(path, method = 'GET', body, expected = 200) {
  const r = await fetch(api + path, {method, headers, body:body && JSON.stringify(body), signal:AbortSignal.timeout(60000)});
  const value = r.status === 204 ? null : await r.json();
  assert.equal(r.status, expected, value?.error?.message);
  return value;
}
async function get(path) {
  assert(path.startsWith('/api/v2/sessions/'));
  const r = await fetch(api + path, {signal:AbortSignal.timeout(120000)});
  if (!r.ok) throw Error('Media download failed at HTTP ' + r.status + ' ' + (await r.json()).error?.message);
  return {bytes:Buffer.from(await r.arrayBuffer()), headers:r.headers};
}
const probe = path => JSON.parse(execFileSync('ffprobe', [
  '-v', 'error', '-show_entries', 'stream=index,codec_name,width,height,r_frame_rate,time_base,level:packet=stream_index,pts,dts,duration,flags',
  '-of', 'json', path
], {encoding:'utf8', maxBuffer:16 << 20}));
const fraction = value => value.split('/').map(Number).reduce((a,b) => a/b);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const route = '/api/v2/browser/sessions';
const health = await control('/healthz');
const caps = await control('/api/v2/browser/capabilities');
assert.deepEqual(caps.output_fps_options, [60,120]);
for (const fps of [60,90]) await control(route, 'POST', fixture(60,'av1',fps), 422);
const reports = [];
for (const spec of selection.split(',')) {
  const [key,codec] = spec.split(':'), input = key === 'quant' ? 30 : Number(key);
  assert([60,60000,30,30000].includes(input) && ['av1','h264'].includes(codec));
  const fractional = input > 1000;
  const target = 2 * input / (fractional ? 1000 : 1);
  const actual = 2 * input / (fractional ? 1001 : 1);
  const started = performance.now();
  const session = await control(route, 'POST', fixture(key,codec,target), 201);
  const base = '/api/v2/sessions/' + session.id;
  let closed = false;
  try {
    const {media,init,segment_template:template} = session.manifest;
    assert.equal(media.output_fps, target);
    assert.equal(media.width, 1920);
    assert.equal(media.height, 1080);
    assert(Math.abs(media.source_fps - actual / 2) < 0.00001);
    assert.deepEqual(media.output_rate, fractional ? {numerator:2*input, denominator:1001} : undefined);
    const level = codec === 'av1' ? (target === 120 ? 12 : 9) : (target === 120 ? 51 : 42);
    const mime = codec === 'av1' ? 'av01.0.' + String(level).padStart(2,'0') + 'M.08' : 'avc1.6400' + level.toString(16).toUpperCase();
    assert.equal(session.mime_type, 'video/mp4; codecs="' + mime + ',mp4a.40.2"');
    const report = {version:health.version, source_fps:media.source_fps, output_fps:actual, codec, mime_type:session.mime_type,
      open_seconds:(performance.now()-started)/1000, frames:[], interpolated:[], render_seconds:[], arrival_seconds:[], bytes:[]};
    const header = (await get(init)).bytes;
    const chunks = [header], frameStarts = [];
    const start = performance.now();
    let total = 0;
    const segment = i => get(template.replace('{index}', String(i)));
    for (let i=0; i<media.segment_count; i++) {
      const {bytes,headers} = await segment(i);
      const count = Number(headers.get('x-modeld-frames'));
      const inferred = Number(headers.get('x-modeld-interpolated'));
      assert(count > 0 && headers.has('x-modeld-interpolated'));
      assert.equal(total, Math.ceil(i * media.segment_seconds * actual));
      frameStarts.push(total);
      total += count;
      assert.equal(total, Math.min(target * 20, Math.ceil((i+1) * media.segment_seconds * actual)));
      chunks.push(bytes);
      report.bytes.push(bytes.length);
      report.frames.push(count);
      report.interpolated.push(inferred);
      report.render_seconds.push(Number(headers.get('x-modeld-render-seconds')));
      report.arrival_seconds.push((performance.now()-start)/1000);
    }
    assert.equal(total, target*20);
    const sum = values => values.reduce((a,b) => a+b,0);
    // There is no new frame to infer beyond the last source frame.
    assert.equal(sum(report.interpolated), total/2 - 1);
    const {progress} = await control(base);
    assert.equal(progress.output_frames, total);
    assert.equal(progress.interpolated_frames, sum(report.interpolated));
    report.render_fps = total / sum(report.render_seconds);
    report.received_fps = total / report.arrival_seconds.at(-1);
    const bytes = Buffer.concat(chunks), path = join(directory,'test'+key+'-'+codec);
    writeFileSync(path+'.mp4', bytes, {mode:0o600});
    report.sha256 = hash(bytes);
    report.fixture = key;
    if (key === 'quant') {
      const exact = reports.find(r => r.fixture === '30' && r.codec === codec);
      if (exact) assert.equal(report.sha256, exact.sha256, 'DASH quantization changed the picture');
    }
    const {streams, packets} = probe(path+'.mp4');
    const [video,audio] = streams;
    assert.equal(video.codec_name, codec);
    assert.equal(video.level, level);
    assert.equal(video.width, media.width);
    assert.equal(video.height, media.height);
    assert.equal(fraction(video.r_frame_rate), actual);
    assert.equal(audio.codec_name, 'aac');
    const v = packets.filter(p => p.stream_index === video.index);
    const a = packets.filter(p => p.stream_index === audio.index);
    assert.equal(v.length, total);
    assert(a.length > 0);
    for (const index of frameStarts) assert(v[index].flags.includes('K'));
    for (const [i,p] of v.entries()) {
      assert.equal(p.pts, p.dts);
      assert(Math.abs(p.pts * fraction(video.time_base) - i / actual) < 1e-6);
    }
    assert.equal(a[0].pts, 0);
    for (let i=1; i<a.length; i++) assert.equal(a[i].pts, a[i-1].pts + a[i-1].duration);
    report.audio_end_seconds = (a.at(-1).pts+a.at(-1).duration)*fraction(audio.time_base);
    assert(Math.abs(report.audio_end_seconds - media.duration_seconds) < 0.022);
    const seek = Math.floor(media.segment_count / 2);
    const single = join(directory, 'seek-'+key+'-'+codec+'.mp4');
    // Use a new session so that no cached fragment can satisfy the seek.
    await control(base, 'DELETE', undefined, 204);
    closed = true;
    const fresh = await control(route, 'POST', fixture(key,codec,target), 201);
    const seekBase = '/api/v2/sessions/' + fresh.id;
    try {
      await control(seekBase + '/lease', 'PUT', {paused:true});
      const init = await get(fresh.manifest.init);
      const fragment = await get(fresh.manifest.segment_template.replace('{index}', String(seek)));
      writeFileSync(single, Buffer.concat([init.bytes,fragment.bytes]), {mode:0o600});
    } finally {
      await control(seekBase, 'DELETE', undefined, 204);
    }
    const random = probe(single).packets.filter(p => p.stream_index === 0);
    assert.equal(random[0].pts, v[frameStarts[seek]].pts);
    assert(random[0].flags.includes('K'));
    assert.equal(random.length, report.frames[seek]);
    report.timestamps_verified = true;
    writeFileSync(path+'.json', JSON.stringify(report,null,2)+'\n');
    reports.push(report);
    console.log(spec, total + ' frames', report.render_fps.toFixed(2) + ' rendered/s', report.received_fps.toFixed(2) + ' received/s');
  } finally {
    if (!closed) await control(base, 'DELETE', undefined, 204);
  }
}
writeFileSync(join(directory,'report.json'), JSON.stringify(reports,null,2)+'\n');
