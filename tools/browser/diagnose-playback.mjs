// Compare a fully buffered modeld fMP4 recording with a playing Bilibili tab.
// Only attach to a dedicated test profile. Never persist source URLs or page logs.
import {execFileSync} from 'node:child_process';
import {readFileSync, statSync} from 'node:fs';
import {resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {parseArgs} from 'node:util';
import {Cdp} from './cdp.mjs';

const usage = 'node tools/browser/diagnose-playback.mjs PROFILE (--file RECORDING.mp4 [--rate 2] [--timing METRICS.json | --direct] | --bvid BV...) [--seconds 6]';

function probeFile(path) {
  const file = statSync(path);
  if (!file.isFile() || file.size > 96 * 1024 * 1024) throw Error('Use a regular MP4 recording of at most 96 MiB.');
  const {streams} = JSON.parse(execFileSync('ffprobe', [
    '-v', 'error', '-f', 'mov', '-protocol_whitelist', 'file',
    '-show_entries', 'stream=codec_type,codec_name,profile,level,pix_fmt,width,height,r_frame_rate,bit_rate,duration',
    '-of', 'json', resolve(path)
  ], {encoding: 'utf8'}));
  const videos = streams.filter(stream => stream.codec_type === 'video');
  const audios = streams.filter(stream => stream.codec_type === 'audio');
  const [video] = videos, [audio] = audios;
  if (videos.length !== 1 || video.pix_fmt !== 'yuv420p' || !((video.codec_name === 'av1' && video.profile === 'Main') ||
      (video.codec_name === 'h264' && video.profile === 'High')) || !(video.level >= 0))
    throw Error('Expected H.264 High or AV1 Main modeld output.');
  if (audios.length > 1 || (audio && (audio.codec_name !== 'aac' || audio.profile !== 'LC')))
    throw Error('Expected a single AAC-LC track or no audio.');
  const codec = video.codec_name === 'av1'
    ? 'av01.0.' + String(video.level).padStart(2, '0') + 'M.08'
    : 'avc1.6400' + video.level.toString(16).padStart(2, '0').toUpperCase();
  const [num, den] = video.r_frame_rate.split('/').map(Number);
  if (!Number.isFinite(num/den) || !(num/den > 0)) throw Error('Unknown recording frame rate.');
  return {video, codecs: codec + (audio ? ',mp4a.40.2' : ''), fps: num/den};
}

// A timing file contains only segment sizes and render durations. Validate byte
// boundaries against the actual recording before replaying a production trace.
export function replayPlan(data, {bytes, render_seconds, arrival_seconds}) {
  // Measured arrivals include transport. Hold out-of-order segments until all
  // earlier bytes have arrived, as a player appending in timeline order would.
  let seconds = render_seconds;
  if (arrival_seconds !== undefined) {
    if (!Array.isArray(arrival_seconds) || !arrival_seconds.every(v => Number.isFinite(v) && v >= 0))
      throw Error('Invalid arrival time.');
    let previous = 0;
    seconds = arrival_seconds.map(t => {
      const delay = Math.max(0, t - previous);
      previous = Math.max(previous, t);
      return delay;
    });
  }
  if (!Array.isArray(bytes) || !Array.isArray(seconds) || bytes.length !== seconds.length ||
      bytes.length < 3 || !bytes.every(v => Number.isSafeInteger(v) && v > 8) ||
      !seconds.every(v => Number.isFinite(v) && v >= 0 && v <= 120))
    throw Error('Invalid segment sizes or durations.');
  let offset = data.length - bytes.reduce((a,b) => a+b, 0);
  if (offset < 8) throw Error('Missing initialization segment.');
  return bytes.map((size,i) => {
    if (!['moof','sidx','styp'].includes(data.toString('ascii',offset+4,offset+8)))
      throw Error('Segment sizes do not match the recording.');
    offset += size;
    return {end:offset, seconds:seconds[i]};
  });
}

// Run in a new blank tab. The default fully prebuffers the recording. With
// --timing, modeld 2.1.x starts with two segments and consumes one at a time.
async function startRecording(codecs, rate, plan, direct) {
  document.body.style = 'margin:0; background:black';
  const v = document.createElement('video');
  v.style = 'width:100vw;height:100vh;object-fit:contain';
  v.muted = true;
  document.body.append(v);
  v.defaultPlaybackRate = rate;
  if (direct) {
    v.src = URL.createObjectURL(new Blob(window.fixture, {type:'video/mp4'}));
    delete window.fixture;
    v.playbackRate = rate;
    await v.play();
    return;
  }
  const source = new MediaSource();
  const opened = new Promise(resolve => source.addEventListener('sourceopen', resolve, {once:true}));
  v.src = URL.createObjectURL(source);
  await opened;
  const buffer = source.addSourceBuffer('video/mp4; codecs="' + codecs + '"');
  const data = await new Blob(window.fixture).arrayBuffer();
  delete window.fixture;
  function append(begin, end) {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        buffer.removeEventListener('error', fail);
        buffer.removeEventListener('updateend', done);
      };
      const fail = () => {cleanup(); reject(Error('Invalid fMP4 recording'));};
      const done = () => {cleanup(); resolve();};
      buffer.addEventListener('error', fail);
      buffer.addEventListener('updateend', done);
      buffer.appendBuffer(new Uint8Array(data, begin, end-begin));
    });
  }
  await append(0, plan ? plan[1].end : data.byteLength);
  // Without a recorded duration Chrome can treat fMP4 as low-latency live
  // content, even when the whole recording has already been prebuffered.
  const duration = Number.isFinite(source.duration) ? source.duration : null;
  if (!plan) source.endOfStream();
  v.playbackRate = rate;
  await v.play();
  if (plan) {
    window.replay = {appended:2, failed:false};
    const replay = async () => {
      let target = performance.now();
      for (let i=2; i<plan.length; i++) {
        target += plan[i].seconds * 1000;
        await new Promise(resolve => setTimeout(resolve, Math.max(0, target-performance.now())));
        await append(plan[i-1].end, plan[i].end);
        window.replay.appended++;
      }
      source.endOfStream();
    };
    replay().catch(() => {window.replay.failed = true;});
  }
  return duration;
}

// Match the selected DASH file in the page. Return only numeric track metadata,
// never signed addresses, titles or page state.
export function tabStream(page = window) {
  const info = {type:'native'};
  try {
    if (page.document?.querySelector('[data-modeld-output]')?.shadowRoot?.querySelector('video') ||
        page[Symbol.for('org.csbxd.modeld.dash.1')]?.active?.() ||
        page[Symbol.for('org.csbxd.modeld.page.v2_2_2')]?.active?.() ||
        page[Symbol.for('org.csbxd.modeld.page.v2_2')]?.active?.()) {
      const selected = page.document.querySelector('[data-modeld-fps][aria-checked="true"]');
      const fps = Number(selected?.dataset.modeldFps);
      return {type:'modeld', targetFps:[60,120].includes(fps) ? fps : null};
    }
    if (page[Symbol.for('org.csbxd.modeld.page')]?.active?.()) return {type:'modeld', targetFps:60};
    const core = page.player.__core();
    const file = value => {
      try { return new URL(value).pathname.split('/').pop(); } catch { return ''; }
    };
    const selected = file(core.getCurrentPlayURLFor('video'));
    if (!selected) return info;
    const track = core.getCorePlayer().getSource().video.find(item =>
      [item.baseUrl,...(item.backupUrl ?? [])].some(url => file(url) === selected));
    if (!track) return info;
    const [n,d=1] = String(track.frameRate).split('/').map(Number);
    if (n/d > 0 && n/d <= 1000) info.fps = +(n/d).toFixed(4);
    if (Number.isSafeInteger(track.bandwidth)) info.bandwidthBps = track.bandwidth;
    if (Number.isSafeInteger(track.id)) info.qualityId = track.id;
  } catch {}
  return info;
}

async function sample(seconds) {
  const v = document.querySelector('[data-modeld-output]')?.shadowRoot?.querySelector('video') ||
    window.player?.mediaElement?.() || document.querySelector('.bpx-player-video-wrap video, video, bwp-video');
  if (!v || v.paused || v.ended || !v.videoWidth || document.hidden) throw Error('Play the video in a visible tab first.');
  const start = performance.now(), rate = v.playbackRate, initial = v.getVideoPlaybackQuality();
  const position = v.currentTime, src = v.currentSrc;
  const ahead = () => {
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= v.currentTime + 0.02 && v.buffered.end(i) > v.currentTime)
        return v.buffered.end(i) - v.currentTime;
    }
    return 0;
  };
  const events = {waiting:0, stalled:0, seeking:0, pause:0, ratechange:0, emptied:0, error:0};
  const buffers = [ahead()], waits = [], tasks = [], ticks = [], processing = [], intervals = [];
  const viewport = [innerWidth, innerHeight], pixelRatio = devicePixelRatio;
  let visible = true, focused = document.hasFocus(), resized = false;
  let waitStart, waitingMs = 0, minReadyState = v.readyState;
  const tick = () => {
    buffers.push(ahead());
    if (document.hidden) visible = false;
    if (!document.hasFocus()) focused = false;
    if (innerWidth !== viewport[0] || innerHeight !== viewport[1] || pixelRatio !== devicePixelRatio) resized = true;
    minReadyState = Math.min(minReadyState, v.readyState);
  };
  const event = ({type}) => {
    if (type !== 'playing') events[type]++;
    if (type === 'waiting') {
      waitStart ??= performance.now();
      waits.push({at:+((waitStart - start)/1000).toFixed(3), ahead:+ahead().toFixed(3)});
    }
    if (type === 'playing' && waitStart !== undefined) {
      waitingMs += performance.now() - waitStart;
      waitStart = undefined;
    }
    tick();
  };
  const names = [...Object.keys(events), 'playing'];
  for (const name of names) v.addEventListener(name, event);
  const timer = setInterval(tick, 100);
  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) if (entry.startTime >= start) tasks.push(entry.duration);
  });
  observer.observe({entryTypes:['longtask']});
  let raf, rvfc, first, last;
  function draw(time) {
    ticks.push(time);
    raf = requestAnimationFrame(draw);
  }
  function presented(_, metadata) {
    first ??= metadata;
    if (last) intervals.push(metadata.presentationTime - last.presentationTime);
    if (Number.isFinite(metadata.processingDuration)) processing.push(metadata.processingDuration * 1000);
    last = metadata;
    rvfc = v.requestVideoFrameCallback(presented);
  }
  raf = requestAnimationFrame(draw);
  rvfc = v.requestVideoFrameCallback(presented);
  await new Promise(resolve => setTimeout(resolve, seconds * 1000));
  const elapsed = (performance.now() - start) / 1000;
  tick();
  cancelAnimationFrame(raf);
  v.cancelVideoFrameCallback(rvfc);
  observer.disconnect();
  clearInterval(timer);
  for (const name of names) v.removeEventListener(name, event);
  if (waitStart !== undefined) waitingMs += performance.now() - waitStart;
  const final = v.getVideoPlaybackQuality();
  const total = final.totalVideoFrames - initial.totalVideoFrames;
  const dropped = final.droppedVideoFrames - initial.droppedVideoFrames;
  const round = x => Number.isFinite(x) ? +x.toFixed(3) : null;
  const distribution = values => {
    if (!values.length) return null;
    values.sort((a,b) => a - b);
    return {p50:round(values[Math.ceil(values.length * 0.5)-1]),
      p95:round(values[Math.ceil(values.length * 0.95)-1]), max:round(values.at(-1))};
  };
  const invalid = !visible || resized || !v.isConnected || v.currentSrc !== src || v.ended || events.emptied ||
    events.error || events.seeking || events.pause || events.ratechange || total < 0 || dropped < 0;
  return {
    valid:!invalid, width:v.videoWidth, height:v.videoHeight, rate, wallSeconds:round(elapsed),
    mediaSeconds:round(v.currentTime - position), effectiveRate:round((v.currentTime - position) / elapsed),
    total, dropped, droppedPercent:total > 0 ? round(dropped * 100 / total) : null,
    compositorFps:first && last ? round((last.presentedFrames-first.presentedFrames) * 1000 /
      (last.presentationTime-first.presentationTime)) : null,
    animationFps:round((ticks.length-1) * 1000 / (ticks.at(-1) - ticks[0])),
    mediaAheadSeconds:{start:round(buffers[0]), min:round(Math.min(...buffers)), end:round(buffers.at(-1))},
    minReadyState, events, waitingMs:round(waitingMs), waits,
    callbackPresentationIntervalMs:distribution(intervals), processingMs:distribution(processing),
    longTasks:{count:tasks.length, totalMs:round(tasks.reduce((a,b)=>a+b, 0))},
    viewport, pixelRatio, visible, focused, resized, logicalCpus:navigator.hardwareConcurrency
  };
}

async function capabilities({video, codecs, fps}, rate, direct) {
  if (!navigator.mediaCapabilities || !(Number(video.bit_rate) > 0)) return null;
  const contentType = 'video/mp4; codecs="' + codecs.split(',')[0] + '"';
  const {width, height} = video;
  const info = await navigator.mediaCapabilities.decodingInfo({
    type:direct ? 'file' : 'media-source', video:{contentType, width, height, bitrate:Math.round(video.bit_rate * rate), framerate:fps * rate}
  }).catch(() => null);
  if (!info) return null;
  const {supported, smooth, powerEfficient} = info;
  return {fps:fps * rate, supported, smooth, powerEfficient};
}

// Keep only reason codes from media events. The raw events can contain URLs.
export function collectUnderflows(players, {playerId, events}) {
  for (const {value} of events) {
    let entry;
    try { entry = JSON.parse(value); } catch { continue; }
    if (entry?.event !== 'kBufferingStateChanged') continue;
    for (const track of ['audio', 'video']) {
      const status = entry[track + '_buffering_state'];
      if (status?.state !== 'BUFFERING_HAVE_NOTHING') continue;
      const reason = ['DECODER_UNDERFLOW','DEMUXER_UNDERFLOW'].includes(status.reason) ? status.reason : 'unknown';
      if (!players.has(playerId)) players.set(playerId, {});
      const underflows = players.get(playerId).underflows ??= {};
      const key = track + '.' + reason;
      underflows[key] = (underflows[key] ?? 0) + 1;
    }
  }
}

export function collectProperties(players, {playerId, properties}) {
  if (!players.has(playerId)) players.set(playerId, {});
  const info = players.get(playerId);
  for (const {name, value} of properties) {
    if (['kVideoDecoderName','kIsPlatformVideoDecoder','kResolution','kFrameRate'].includes(name))
      info[name] = value;
    if (name === 'kVideoTracks') {
      try { info.codecs = JSON.parse(value).map(track => track.codec); } catch {}
    }
  }
}

// Process time is for the whole isolated browser, not only the decoder. Ignore
// newly spawned and retired processes instead of counting their entire lifetime.
export function cpuCores(before, after, seconds) {
  const started = new Map(before.map(p => [p.id, p.cpuTime]));
  const cpu = {renderer:0, gpu:0, other:0};
  for (const {id, type, cpuTime} of after) {
    if (!started.has(id)) continue;
    const group = type === 'renderer' ? 'renderer' : type === 'GPU' ? 'gpu' : 'other';
    cpu[group] += Math.max(0, cpuTime - started.get(id)) / seconds;
  }
  cpu.total = cpu.renderer + cpu.gpu + cpu.other;
  return Object.fromEntries(Object.entries(cpu).map(([key, n]) => [key, +n.toFixed(3)]));
}

async function main() {
  if (process.argv.length === 3 && ['--help', '-h'].includes(process.argv[2])) {
    console.log(usage);
    return;
  }
  const {values, positionals} = parseArgs({options:{
    file:{type:'string'}, timing:{type:'string'}, direct:{type:'boolean'}, bvid:{type:'string'}, seconds:{type:'string'}, rate:{type:'string'}
  }, allowPositionals:true});
  const seconds = Number(values.seconds ?? 6), rate = Number(values.rate ?? 2);
  if (positionals.length !== 1 || !!values.file === !!values.bvid ||
      (values.bvid && (!/^BV[a-zA-Z0-9]{10}$/.test(values.bvid) || values.rate !== undefined || values.timing !== undefined || values.direct)) ||
      (values.direct && values.timing !== undefined) ||
      !Number.isInteger(seconds) || seconds < 1 || seconds > 25 || !(rate >= 0.25 && rate <= 4))
    throw Error(usage);
  const recording = values.file ? probeFile(values.file) : null;
  const cdp = await Cdp.profile(positionals[0]);
  let targetId, plan = null, clock;
  try {
    if (recording) {
      ({targetId} = await cdp.send('Target.createTarget', {url:'about:blank'}));
    } else {
      const {targetInfos} = await cdp.send('Target.getTargets');
      const targets = targetInfos.filter(t => t.type === 'page' &&
        /^https:\/\/(www|m)\.bilibili\.com\/video\//.test(t.url) &&
        new URL(t.url).pathname.split('/')[2] === values.bvid);
      if (targets.length !== 1) throw Error('Open exactly one test page for this BVID.');
      targetId = targets[0].targetId;
    }
    const session = await cdp.attach(targetId);
    const evaluate = expression => cdp.evaluate(session, expression);
    const invoke = (fn, ...args) => evaluate('(' + fn + ')(...' + JSON.stringify(args) + ')');
    const players = new Map();
    let measuring = false;
    cdp.listeners.add(({sessionId, method, params}) => {
      if (sessionId !== session) return;
      if (method === 'Media.playerPropertiesChanged') collectProperties(players, params);
      if (measuring && method === 'Media.playerEventsAdded') collectUnderflows(players, params);
    });
    await cdp.send('Media.enable', {}, session);
    const {gpu} = await cdp.send('SystemInfo.getInfo');
    const {product} = await cdp.send('Browser.getVersion');
    if (recording) {
      const data = readFileSync(values.file);
      if (values.timing) {
        const timing = JSON.parse(readFileSync(values.timing));
        plan = replayPlan(data, timing);
        clock = timing.arrival_seconds !== undefined ? 'arrival_seconds' : 'render_seconds';
      }
      await evaluate('window.fixture=[];undefined');
      for (let i=0; i<data.length; i+=1048576) {
        const chunk = data.subarray(i,i+1048576).toString('base64');
        await evaluate('window.fixture.push(Uint8Array.fromBase64("' + chunk + '"))');
      }
      const duration = await invoke(startRecording, recording.codecs, rate, plan, Boolean(values.direct));
      if (!values.direct) recording.initialMseDuration = duration;
      await sleep(750);
    }
    const processes = async () => (await cdp.send('SystemInfo.getProcessInfo')).processInfo;
    const stream = () => invoke(tabStream);
    const selected = recording ? null : await stream();
    const before = recording && await processes();
    const started = performance.now();
    measuring = true;
    const result = await invoke(sample, seconds);
    measuring = false;
    if (recording) result.cpuCores = cpuCores(before, await processes(), (performance.now()-started)/1000);
    const replay = plan ? {clock, ...await evaluate('window.replay')} : null;
    if (replay?.failed || (recording && result.rate !== rate)) result.valid = false;
    if (!recording && JSON.stringify(selected) !== JSON.stringify(await stream())) result.valid = false;
    const prediction = recording ? await invoke(capabilities, recording, rate, Boolean(values.direct)) : null;
    const report = {
      browser:product, selected, gpuVideoDecode:gpu.featureStatus.video_decode,
      hardwareProfiles:(gpu.videoDecoding ?? []).map(item => item.profile),
      mode:values.direct ? 'direct-mp4' : plan ? 'timed-mse' : recording ? 'prebuffered-mse' : 'playing-tab', recording, replay, prediction,
      players:[...players.values()].filter(p => p.kVideoDecoderName), result
    };
    console.log(JSON.stringify(report,null,2));
    if (!result.valid) process.exitCode = 2;
  } finally {
    if (recording && targetId) await cdp.send('Target.closeTarget', {targetId}).catch(()=>{});
    cdp.close();
  }
}

if (import.meta.main) main().catch(error => {console.error(error.message); process.exitCode = 1;});
