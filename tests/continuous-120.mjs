// Measure sustained service and network throughput independently. Supply a
// 1080p60 CFR clip and a separate nonnegative AAC-LC track on a private HTTP
// origin. Only timing data and digests are saved. The player is not simulated.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';

const [endpoint, tokenFile, origin, reportFile] = process.argv.slice(2);
if (!reportFile) throw Error('Usage: continuous-120.mjs API TOKEN_FILE SOURCE_ORIGIN REPORT.json');
const headers = {Authorization:'Bearer ' + readFileSync(tokenFile,'utf8').trim(), 'Content-Type':'application/json'};
const source = name => ({urls:[origin.replace(/\/$/,'') + '/' + name]});
async function control(path, method = 'GET', body) {
  const result = await fetch(endpoint + path,{method,headers,body:body && JSON.stringify(body),signal:AbortSignal.timeout(60000)});
  if (result.status === 204) return;
  const value = await result.json();
  assert(result.ok, value?.error?.message);
  return value;
}
async function media(path) {
  assert(path.startsWith('/api/v2/sessions/'));
  const result = await fetch(endpoint + path, {signal:AbortSignal.timeout(90000)});
  assert.equal(result.status,200);
  const bytes = Buffer.from(await result.arrayBuffer());
  assert(bytes.length > 0);
  return {headers:result.headers,bytes};
}
const version = (await control('/healthz')).version;
const before = performance.now();
const session = await control('/api/v2/browser/sessions','POST',{
  model:'rife-4.26-heavy-fp32',video:source('long60.mp4'),audio:source('longaudio.m4a'),
  target_fps:120,video_codec:'av1',target_bitrate_mbps:12,max_bitrate_mbps:18
});
const base = '/api/v2/sessions/' + session.id;
try {
  const {manifest} = session;
  const m = manifest.media;
  assert.equal(m.width,1920);
  assert.equal(m.height,1080);
  assert.equal(m.source_fps,60);
  assert.equal(m.output_fps,120);
  assert.equal(m.segment_seconds,2);
  assert.equal(m.segment_count,150);
  const sha = createHash('sha256').update((await media(manifest.init)).bytes);
  const start = performance.now();
  let frameTotal = 0, inferredTotal = 0, byteTotal = 0;
  const arrivals = [], renders = [];
  for (let index = 0; index < m.segment_count; index++) {
    const part = await media(manifest.segment_template.replace('{index}',String(index)));
    arrivals.push((performance.now() - start)/1000);
    const count = Number(part.headers.get('x-modeld-frames'));
    const inferred = Number(part.headers.get('x-modeld-interpolated'));
    const render = Number(part.headers.get('x-modeld-render-seconds'));
    assert.equal(count,240);
    assert.equal(inferred,index === m.segment_count-1 ? 119 : 120);
    assert(render > 0);
    renders.push(render);
    inferredTotal += inferred;
    frameTotal += count;
    byteTotal += part.bytes.length;
    sha.update(part.bytes);
    if ((index+1)%15 === 0)
      console.log(index+1, 'segments,', frameTotal, 'frames,', (frameTotal/arrivals.at(-1)).toFixed(2),'received/s');
  }
  const status = (await control(base)).progress;
  assert.equal(status.output_frames,36000);
  assert.equal(status.interpolated_frames,17999);
  assert.equal(frameTotal,status.output_frames);
  assert.equal(inferredTotal,status.interpolated_frames);
  const ordered = [...renders].sort((a,b) => a-b);
  const percentile = q => ordered[Math.ceil(ordered.length*q)-1];
  const report = {
    version,source:'testsrc2 1920x1080p60, 20 seconds repeated 15 times, separate AAC',
    codec:session.mime_type,seconds:300,open_and_init_seconds:(start-before)/1000,
    segments:m.segment_count,output_frames:frameTotal,interpolated:inferredTotal,
    bytes:byteTotal,sha256:sha.digest('hex'),render_fps:frameTotal/status.render_seconds,
    received_fps:frameTotal/arrivals.at(-1),render_seconds_p50:percentile(0.5),
    render_seconds_p95:percentile(0.95),render_seconds_max:ordered.at(-1),
    segments_over_two_seconds:renders.filter(seconds => seconds > 2).length,
    render_seconds:renders,arrival_seconds:arrivals
  };
  writeFileSync(reportFile,JSON.stringify(report,null,2)+'\n');
  const {render_seconds,arrival_seconds,...summary} = report;
  console.log(JSON.stringify(summary));
} finally {
  await control(base, 'DELETE');
}
