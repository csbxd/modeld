// Run against a private modeld instance with two-second segments. Serve the
// files from create-seek-fixtures.sh over a range-capable HTTP fixture origin.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

const [api, tokenPath, origin, directory] = process.argv.slice(2);
if (!directory) throw Error('Usage: seek-timeline.mjs API TOKEN_FILE SOURCE_ORIGIN RESULT_DIRECTORY');
mkdirSync(directory, {recursive:true, mode:0o700});
const headers = {Authorization:'Bearer ' + readFileSync(tokenPath, 'utf8').trim(), 'Content-Type':'application/json'};
const source = name => ({urls:[origin.replace(/\/$/, '') + '/seek-' + name]});
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const report = {audio:[], tails:[], cadence:[]};
async function control(path, method, body, expected) {
  const res = await fetch(api + path, {method, headers, body:body && JSON.stringify(body), signal:AbortSignal.timeout(60000)});
  const value = res.status === 204 ? null : await res.json();
  assert.equal(res.status, expected, value?.error?.message);
  return value;
}
async function get(path) {
  assert(path.startsWith('/api/v2/sessions/'));
  const res = await fetch(api + path, {signal:AbortSignal.timeout(120000)});
  assert.equal(res.status, 200, 'Unable to read fixture initialization or fragment');
  return {headers:res.headers, bytes:Buffer.from(await res.arrayBuffer())};
}
function probe(file) {
  return JSON.parse(execFileSync('ffprobe', [
    '-v','error','-show_data_hash','sha256','-show_entries',
    'stream=index,codec_name,width,height,time_base,sample_rate:packet=stream_index,pts,dts,duration,flags,data_hash',
    '-of','json',file
  ], {encoding:'utf8',maxBuffer:8 << 20}));
}
// Each call opens an independent session. Pausing suppresses speculative work
// so that a single-fragment test always hits the seek path in the renderer.
async function render(video, target, indexes, label, audio = null) {
  const request = {model:'rife-4.26-heavy-fp32', target_fps:target, video_codec:'h264', qp:18,
    video:source(video + '.mp4'), ...(audio ? {audio:source(audio)} : {})};
  const session = await control('/api/v2/browser/sessions', 'POST', request, 201);
  const base = '/api/v2/sessions/' + session.id;
  try {
    await control(base + '/lease', 'PUT', {paused:true}, 200);
    const {media, init, segment_template:template} = session.manifest;
    assert.equal(media.segment_seconds, 2, 'Use two-second segments for these boundary fixtures');
    assert.equal(media.output_fps, target);
    assert.equal(media.width, 320);
    assert.equal(media.height, 180);
    const fractional = video === 'both' || video === 'video' || video.endsWith('-60000');
    assert.deepEqual(media.output_rate, fractional ? {numerator:120000, denominator:1001} : undefined);
    const {numerator:num, denominator:den} = media.output_rate ?? {numerator:target, denominator:1};
    const header = await get(init);
    const parts = [];
    const ranges = indexes ?? Array.from({length:media.segment_count}, (_,i) => i);
    for (const index of ranges) {
      const piece = await get(template.replace('{index}', String(index)));
      const path = join(directory, label + '-' + index + '.mp4');
      writeFileSync(path, Buffer.concat([header.bytes, piece.bytes]), {mode:0o600});
      const {packets, streams:[v,a]} = probe(path);
      assert.equal(v.codec_name, 'h264');
      const pictures = packets.filter(p => p.stream_index === v.index);
      const samples = packets.filter(p => p.stream_index === a?.index);
      const [n,d] = v.time_base.split('/').map(Number);
      const start = Math.ceil(index * 2 * num / den);
      assert(pictures[0].flags.includes('K'));
      assert.equal(pictures.length, Number(piece.headers.get('x-modeld-frames')));
      assert(piece.headers.has('x-modeld-interpolated'));
      for (const [i,picture] of pictures.entries()) {
        assert.equal(picture.pts,picture.dts);
        assert(Math.abs(picture.pts * n / d - (start+i) * den / num) < 1e-6);
      }
      if (a) {
        assert.equal(a.codec_name, 'aac');
        assert.equal(a.time_base, '1/48000');
      }
      parts.push({pictures, samples, inferred:Number(piece.headers.get('x-modeld-interpolated'))});
    }
    return parts;
  } finally {
    await control(base, 'DELETE', undefined, 204);
  }
}
report.version = (await control('/healthz', 'GET', undefined, 200)).version;
for (const [video,audio] of [['both',null],['video','audio.m4a']]) {
  const [before, middle, after] = await render(video, 120, [156,157,158], video + '-sequential', audio);
  const [cold] = await render(video, 120, [157], video + '-seek', audio);
  const packets = [...before.samples, ...middle.samples, ...after.samples];
  assert.equal(before.samples.at(-1).pts, 15072256);
  assert.equal(middle.samples[0].pts, 15073280);
  assert.equal(middle.samples.length, 93);
  for (const [i,packet] of packets.entries()) {
    assert.equal(packet.pts, packet.dts);
    assert.equal(packet.duration, 1024);
    assert.match(packet.data_hash, /^SHA256:/);
    if (i) assert.equal(packet.pts, packets[i-1].pts + 1024);
  }
  assert.deepEqual(cold.samples, middle.samples, 'AAC packets changed after cold seek');
  assert.equal(cold.pictures[0].pts, middle.pictures[0].pts);
  assert.equal(cold.pictures.length, middle.pictures.length);
  report.audio.push({input:audio ? 'separate' : 'embedded', segment:157, packets:cold.samples.length,
    previous_last_pts:before.samples.at(-1).pts, first_pts:cold.samples[0].pts,
    sequential_and_seek_match:true, packet_digest:sha256(JSON.stringify(cold.samples))});
}
assert.equal(report.audio[0].packet_digest,report.audio[1].packet_digest);
for (const fps of [30,60]) {
  const name = 'tail-' + fps;
  const [,tail] = await render(name, 2*fps, [9,10], name + '-sequential');
  const [cold] = await render(name, 2*fps, [10], name + '-seek');
  for (const part of [tail,cold]) {
    assert.equal(part.pictures.length,2);
    assert.equal(part.inferred,0);
  }
  assert.deepEqual(cold.pictures.map(p => p.pts), tail.pictures.map(p => p.pts));
  report.tails.push({source_fps:fps, segment:10, frames:2, interpolated:0, sequential_and_seek_match:true});
}
for (const key of [60,60000]) {
  const name = 'ms-' + key;
  const segments = await render(name, 120, null, name);
  const inferred = segments.reduce((n,p) => n+p.inferred,0);
  // 901 inputs contain exactly 900 consecutive pairs, irrespective of how
  // container duration rounding represents the final hold on the last frame.
  assert.equal(inferred,900);
  report.cadence.push({input:name, source_frames:901, output_frames:segments.reduce((n,p) => n+p.pictures.length,0), interpolated:inferred});
}
report.passed = true;
writeFileSync(join(directory,'report.json'), JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report,null,2));
