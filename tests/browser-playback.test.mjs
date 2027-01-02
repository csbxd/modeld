import assert from 'node:assert/strict';
import fs from 'node:fs';
import {setImmediate} from 'node:timers/promises';
import {test} from 'node:test';
import vm from 'node:vm';

function playback({dash = false, bufferSeconds = 12, backSeconds = 60, mediaDuration = 6, metadata = {}} = {}) {
  const requests = [], intervals = new Map();
  const state = {removals: [], changes: [], ranges: [], ends: 0, reopens: 0, opens: 0, restores: 0, takeovers: 0, targets: [], revoked: [], calls: []};
  const video = Object.assign(new EventTarget(), {
    currentTime: 0, paused: true, isConnected: true, playbackRate: 1, parentElement: dash ? {} : null,
    buffered: {
      get length() {return state.ranges.length;},
      start: index => state.ranges[index][0],
      end: index => state.ranges[index][1]
    },
    async play() {video.paused = false;}
  });
  class MediaSource extends EventTarget {
    static isTypeSupported() {return true;}
    constructor() {super(); this.readyState = 'closed'; state.opening = this;}
    addSourceBuffer() {
      const buffer = Object.assign(new EventTarget(), {
        updating: false, buffered: video.buffered,
        changeType(type) {
          if (state.rejectType) throw Error('Unsupported switch');
          state.changes.push(type);
        },
        remove(start, end) {
          state.removals.push([start, end]);
          state.ranges = state.ranges.flatMap(([a,b]) => {
            const left = [a, Math.min(b, Math.round(start))], right = [Math.max(a, Math.round(end)), b];
            return [left,right].filter(([from,to]) => to > from);
          });
          state.source.readyState = 'open';
          queueMicrotask(() => buffer.dispatchEvent(new Event('updateend')));
        },
        appendBuffer(data) {
          if (data[0] === state.quotaIndex + 1) throw new DOMException('Media buffer is full', 'QuotaExceededError');
          state.source.readyState = 'open';
          buffer.updating = true;
          queueMicrotask(() => {
            if (data[0]) {
              const boundary = i => metadata.output_rate
                ? Math.ceil(i * 2 * metadata.output_rate.numerator / metadata.output_rate.denominator)
                  * metadata.output_rate.denominator / metadata.output_rate.numerator
                : i * 2;
              const ranges = [...state.ranges, [boundary(data[0] - 1), Math.min(mediaDuration, boundary(data[0]))]];
              state.ranges = [];
              for (const range of ranges.sort((a, b) => a[0] - b[0])) {
                const last = state.ranges.at(-1);
                if (last && last[1] >= range[0]) last[1] = Math.max(last[1], range[1]);
                else state.ranges.push(range);
              }
            }
            state.onAppend?.(data[0]);
            buffer.updating = false;
            buffer.dispatchEvent(new Event('updateend'));
          });
        }
      });
      state.buffer = buffer;
      Object.defineProperty(buffer, 'timestampOffset', {
        get: () => 0,
        set() {state.source.readyState = 'open'; state.reopens++;}
      });
      return buffer;
    }
    endOfStream() {
      assert.equal(state.buffer.updating, false);
      assert.equal(this.readyState, 'open');
      this.readyState = 'ended';
      state.ends++;
    }
  }
  const document = Object.assign(new EventTarget(), {
    querySelector: selector => selector.includes('video') ? video : null
  });
  const preferences = {bufferSeconds, backSeconds};
  const reply = value => ({ok: true, value});
  const chrome = {runtime: {
    id: 'test-extension',
    onMessage: {addListener(fn) {state.message = fn;}},
    async sendMessage(message) {
      state.calls.push(message);
      switch (message.type) {
        case 'preferences.get': return reply({targetFps: state.defaultFps ?? 60});
        case 'config.get': return reply({preferences, service: {configured: true}});
        case 'session.open':
          state.opens++;
          state.targets.push(message.targetFps);
          if (message.replace && state.full) return {ok:false, code:'session_limit', error:'All slots occupied'};
          await state.holdOpen;
          return reply({preferences: {...preferences, videoCodec:state.codec},
            source: {identity: state.identity, nativeClock: dash}, created: {
            id:'session' + state.opens,
            mime_type: state.mime?.(message.targetFps) ?? 'video/mp4',
            manifest: {media: {...metadata, ...state.extra?.(message.targetFps),
              output_fps: state.actualFps ?? message.targetFps, duration_seconds: mediaDuration,
              segment_seconds: 2, segment_count: Math.ceil(mediaDuration / 2)}}
          }});
        case 'session.commit':
          await state.holdCommit;
          return state.rejectCommit ? {ok:false, error:'Rejected'} : reply(null);
        case 'session.stop': await state.holdClose; return reply(null);
        case 'session.pause': return state.failLease ? {ok: false, error: 'Temporary lease failure'} : reply(null);
        case 'page.probe': return reply({identity:state.identity});
        case 'page.dash': {
          const args = message.value;
          if (args.op === 'start') {
            video.readyState = 4;
            state.ranges = [[args.cut,args.end]];
          }
          if (args.op === 'range')
            return reply({end:Math.max(video.currentTime,state.ranges[0][1]),target:12});
          if (args.op === 'append') state.ranges[0][1] = 2 * Buffer.from(args.part,'base64')[0];
          if (args.op === 'restore') state.restores++;
          return reply(true);
        }
        case 'page.restore': state.restores++; return reply(null);
        case 'page.takeover':
          state.takeovers++;
          await state.holdSwitch;
          state.ranges = [];
          state.source = state.opening;
          video.src = message.value.url;
          video.readyState = 4;
          queueMicrotask(() => {state.source.readyState = 'open'; state.source.dispatchEvent(new Event('sourceopen'));});
          return reply({position: video.currentTime, paused: video.paused});
        case 'media.init': return reply({base64: 'AA=='});
        case 'media.segment':
          requests.push(message.index);
          if (message.session === 'session2') await state.pendingSegment;
          if (message.session === 'session1' && message.index === 4 && state.holdOld) {
            await state.holdOld;
            return {ok:false, error:'Media connection closed'};
          }
          await state.holdMedia;
          state.onSegment?.(message.index);
          if (state.failSegment === message.index) return {ok: false, error: 'Segment failed'};
          return reply({base64: Buffer.from([message.index + 1]).toString('base64')});
        default: return reply(null);
      }
    }
  }};
  const window = new EventTarget();
  const context = {
    chrome, document, MediaSource, Uint8Array, atob, Event, queueMicrotask,
    location: {pathname: '/video/test', search: ''}, URLSearchParams,
    URL: {createObjectURL: () => 'blob:test' + state.opens, revokeObjectURL(url) {state.revoked.push(url);}},
    window,
    setTimeout, clearTimeout, Date: {now: () => state.clock ?? Date.now()},
    modeldQualityMenu(select, restore) {
      state.select = select;
      state.restoreNative = restore;
      return {update(value) { Object.assign(state, value); }, mount() {}};
    },
    setInterval: (callback, ms) => {intervals.set(ms, callback); return ms;},
    clearInterval: ms => intervals.delete(ms)
  };
  vm.runInNewContext(fs.readFileSync(new URL('../browser/content.js', import.meta.url), 'utf8'), context);
  const flush = async () => {for (let n = 0; n < 12; n++) await setImmediate();};
  return {state, video, requests, intervals, window, flush, location: context.location};
}

test('the final appended segment ends the stream and backward seeks can reopen it', async () => {
  const p = playback();
  p.state.select(60);
  await p.flush();
  assert.deepEqual(p.requests, [0, 1, 2]);
  assert.equal(p.state.ends, 1);
  assert.equal(p.state.source.readyState, 'ended');
  assert.equal(p.state.phase, 'on');

  // Simulate seeking into an evicted range after the video has reached its end.
  p.state.ranges = [[4, 6]];
  p.video.dispatchEvent(new Event('modeld.before-seek'));
  assert.equal(p.state.source.readyState, 'open');
  assert.equal(p.state.reopens, 1);
  p.video.currentTime = 0;
  p.video.dispatchEvent(new Event('seeking'));
  await p.flush();
  assert.deepEqual(p.requests, [0, 1, 2, 0, 1]);
  assert.equal(p.state.source.readyState, 'ended');
  await p.intervals.get(300)();
  await p.flush();
  assert.equal(p.state.source.readyState, 'ended');
  assert.equal(p.state.ends, 2);
});

test('restoring the original player proceeds while remote cleanup waits and repeated toggles are serialized', async () => {
  const p = playback();
  p.state.select(60);
  await p.flush();
  let finishClose;
  p.state.holdClose = new Promise(resolve => {finishClose = resolve;});
  p.state.select(60);
  await p.flush();
  assert.equal(p.state.restores, 1);
  assert.equal(p.state.phase, 'closing');
  p.state.select(60);
  await p.flush();
  assert.equal(p.state.opens, 1);
  finishClose();
  await p.flush();
  assert.equal(p.state.phase, 'off');
});

test('a temporary lease update failure keeps a playable media session active', async () => {
  const p = playback();
  p.state.failLease = true;
  p.state.select(60);
  await p.flush();
  assert.equal(p.state.phase, 'on');
  assert.equal(p.state.restores, 0);
});

test('a full browser media buffer waits for room and retries without restoring the original source', async () => {
  const p = playback({bufferSeconds: 86400, backSeconds: 86400});
  p.state.quotaIndex = 2;
  p.state.select(60);
  await p.flush();
  assert.equal(p.state.phase, 'on');
  assert.equal(p.state.restores, 0);
  assert.deepEqual(p.requests, [0, 1, 2]);
  p.state.quotaIndex = undefined;
  await p.intervals.get(300)();
  await p.flush();
  assert.deepEqual(p.requests, [0, 1, 2, 2]);
  assert.equal(p.state.source.readyState, 'ended');
});

test('automatically evicted future segments are fetched again without a seek', async () => {
  const p = playback();
  p.state.select(60);
  await p.flush();
  p.state.ranges = [[0, 4]];
  p.video.currentTime = 3;
  await p.intervals.get(300)();
  await p.flush();
  assert.deepEqual(p.requests, [0, 1, 2, 2]);
  assert.equal(p.state.source.readyState, 'ended');
});

test('an evicted tail is appended again before signalling end of stream', async () => {
  const p = playback({bufferSeconds: 86400, mediaDuration: 10});
  p.state.select(60);
  await p.flush();
  await p.intervals.get(300)();
  await p.flush();
  assert.equal(p.state.ends, 1);
  p.state.ranges = [[0, 4]];
  p.video.currentTime = 2;
  await p.intervals.get(300)();
  await p.flush();
  assert.equal(p.state.source.readyState, 'open');
  assert.equal(p.state.ends, 1);
  await p.intervals.get(300)();
  await p.flush();
  assert.equal(p.state.source.readyState, 'ended');
  assert.equal(p.state.ends, 2);
});

test('the original source keeps playing throughout remote preparation, with a current handoff time', async () => {
  const p = playback({mediaDuration: 40});
  p.video.currentTime = 10.1;
  p.video.paused = false;
  p.video.playbackRate = 2;
  let ready;
  p.state.holdMedia = new Promise(resolve => {ready = resolve;});
  p.state.select(120);
  await p.flush();
  assert.deepEqual(p.requests, [5]);
  assert.equal(p.state.phase, 'opening');
  assert.equal(p.state.takeovers, 0);
  assert.equal(p.video.paused, false);
  p.video.currentTime = 12.2;
  ready();
  await p.flush();
  assert.equal(p.state.phase, 'on');
  assert.deepEqual(p.requests.slice(0, 2), [5, 6]);
  assert.equal(p.state.fps, 120);
  assert.equal(p.video.currentTime, 12.2);
  assert.equal(p.video.playbackRate, 2);
  assert.equal(p.video.paused, false);
});

test('a preparation failure and a canceled preparation never detach DASH', async () => {
  const p = playback();
  p.state.failSegment = 0;
  await p.state.select(120);
  assert.equal(p.state.phase, 'off');
  assert.match(p.state.error, /Segment failed/);
  assert.equal(p.state.takeovers, 0);
  assert.equal(p.state.restores, 0);

  let finish;
  p.state.failSegment = undefined;
  p.state.holdMedia = new Promise(resolve => {finish = resolve;});
  p.state.select(60);
  await p.flush();
  await p.state.select(60);
  finish();
  await p.flush();
  assert.equal(p.state.phase, 'off');
  assert.equal(p.state.takeovers, 0);
  assert.equal(p.state.restores, 0);
  assert.deepEqual(p.state.revoked, ['blob:test1', 'blob:test2']);
});

test('a 120 FPS request can never silently start 60 FPS output', async () => {
  const p = playback();
  p.state.actualFps = 60;
  await p.state.select(120);
  assert.equal(p.state.phase, 'off');
  assert.match(p.state.error, /帧率/);
  assert.equal(p.state.takeovers, 0);
  assert.deepEqual(p.requests, []);
});

test('selecting another interpolated quality keeps the same player until native selection', async () => {
  const p = playback();
  await p.state.select(60);
  await p.state.select(120);
  assert.equal(p.state.restores, 0);
  assert.equal(p.state.takeovers, 2);
  assert.deepEqual(p.state.targets, [60, 120]);
  assert.deepEqual(p.state.revoked, ['blob:test1']);
  let resumed = 0;
  await p.state.restoreNative(() => {
    assert.equal(p.state.restores, 1);
    assert.equal(p.state.phase, 'closing');
    resumed++;
  });
  assert.equal(resumed, 1);
  assert.deepEqual(p.state.revoked, ['blob:test1', 'blob:test2']);
});

test('cancellation waits for an in-flight takeover before restoring the original', async () => {
  const p = playback();
  let finish;
  p.state.holdSwitch = new Promise(resolve => {finish = resolve;});
  p.state.select(60);
  await p.flush();
  assert.equal(p.state.takeovers, 1);
  p.state.select(60);
  await p.flush();
  assert.equal(p.state.restores, 0);
  finish();
  await p.flush();
  assert.equal(p.state.restores, 1);
  assert.equal(p.state.phase, 'off');
});

test('SPA navigation during preparation discards the stale session and leaves the new video untouched', async () => {
  const p = playback();
  let finish;
  p.state.holdOpen = new Promise(resolve => {finish = resolve;});
  p.state.select(60);
  await p.flush();
  p.location.search = '?p=2';
  p.intervals.get(1000)();
  finish();
  await p.flush();
  assert.equal(p.state.takeovers, 0);
  assert.equal(p.state.phase, 'off');
  assert.deepEqual(p.requests, []);
});

test('diagnostics distinguish a dry buffer from dropped frames with a healthy buffer', async () => {
  const p = playback();
  p.state.clock = 0;
  await p.state.select(60);
  await p.flush();
  p.video.paused = false;
  p.video.readyState = 4;
  let quality = {totalVideoFrames: 10, droppedVideoFrames: 0};
  p.video.getVideoPlaybackQuality = () => quality;
  p.intervals.get(500)();
  p.state.clock = 2000;
  quality = {totalVideoFrames: 250, droppedVideoFrames: 20};
  p.intervals.get(500)();
  assert.equal(p.state.phase, 'on');
  assert.match(p.state.detail, /掉帧 20 \/ 240/);
  p.video.readyState = 2;
  p.state.ranges = [];
  p.intervals.get(500)();
  assert.equal(p.state.phase, 'buffering');
  assert.match(p.state.detail, /正在等待插帧分段/);
  p.video.paused = true;
  p.intervals.get(500)();
  assert.equal(p.state.phase, 'on');
  assert.equal(p.state.detail, '');
});

test('a one-segment short clip is requested once and can end normally', async () => {
  const p = playback({mediaDuration: 0.25});
  await p.state.select(120);
  await p.flush();
  assert.equal(p.state.phase, 'on');
  assert.deepEqual(p.requests, [0]);
  assert.equal(p.state.ends, 1);
  assert.equal(p.state.source.readyState, 'ended');
});

test('when the original is close to overtaking preparation, retain another ordered segment', async () => {
  const p = playback({mediaDuration: 60});
  p.video.currentTime = 8;
  p.video.paused = false;
  p.video.playbackRate = 2;
  p.state.onSegment = index => {
    if (index === 5) p.video.currentTime = 11.8;
    if (index === 6) assert.equal(p.state.takeovers, 0);
  };
  await p.state.select(60);
  await p.flush();
  assert.deepEqual(p.requests.slice(0, 3), [4, 5, 6]);
  assert.equal(p.state.phase, 'on');
  assert.equal(p.video.currentTime, 11.8);
  assert.equal(p.video.paused, false);
});

test('persistent high-rate overruns stop preparation without modifying the original player', async () => {
  const p = playback({mediaDuration: 600});
  p.video.playbackRate = 2;
  p.video.paused = false;
  p.state.onSegment = () => {p.video.currentTime += 7;};
  await p.state.select(120);
  await p.flush();
  assert.equal(p.state.phase, 'off');
  assert.match(p.state.error, /暂停片刻/);
  assert.equal(p.state.takeovers, 0);
  assert.equal(p.state.restores, 0);
  assert.equal(p.video.paused, false);
  assert.equal(p.video.playbackRate, 2);
  assert.equal(p.requests.length, 6);
});

test('a saved default frame rate applies to the very next popup or keyboard activation', async () => {
  const p = playback();
  p.state.defaultFps = 120;
  p.state.message({type: 'modeld.toggle'}, {}, () => {});
  await p.flush();
  assert.deepEqual(p.state.targets, [120]);
  p.state.message({type: 'modeld.toggle'}, {}, () => {});
  await p.flush();
  p.state.defaultFps = 60;
  p.state.message({type: 'modeld.toggle'}, {}, () => {});
  await p.flush();
  assert.deepEqual(p.state.targets, [120, 60]);
});

test('1080p preparation predicts the future range while preserving every second on the original player', async () => {
  for (const [source, target, rate, elapsed] of [[60, 120, 1, 4.76], [59.94, 120, 1, 4.76], [30, 60, 2, 2.89]]) {
    const p = playback({mediaDuration: 120, metadata: {width: 1920, height: 1080, source_fps: source}});
    p.video.paused = false;
    p.video.playbackRate = rate;
    p.video.currentTime = 10;
    p.state.onSegment = index => {
      if (index === 8) p.video.currentTime += elapsed * rate;
    };
    await p.state.select(target);
    await p.flush();
    assert.deepEqual(p.requests.slice(0, 2), [7, 8]);
    assert.equal(p.state.takeovers, 1);
    assert.equal(p.video.currentTime, 10 + elapsed * rate);
    assert.equal(p.state.phase, 'on');
  }
});

test('paused high-resolution and playing low-resolution sessions begin at the current segment', async () => {
  for (const [width, height, paused] of [[1920, 1080, true], [640, 360, false]]) {
    const p = playback({mediaDuration: 120, metadata: {width, height, source_fps: 60}});
    p.video.paused = paused;
    p.video.playbackRate = 2;
    p.video.currentTime = 10;
    await p.state.select(120);
    await p.flush();
    assert.deepEqual(p.requests.slice(0, 2), [5, 6]);
    assert.equal(p.video.currentTime, 10);
    assert.equal(p.video.paused, paused);
  }
});

test('the final two 119.88 FPS frames are requested and finish exactly once even below 20 ms', async () => {
  const metadata = {output_rate: {numerator: 120000, denominator: 1001}};
  const p = playback({mediaDuration: 20.02, metadata});
  p.video.currentTime = 16.1;
  await p.state.select(120);
  await p.flush();
  assert.deepEqual(p.requests, [8, 9, 10]);
  assert.equal(p.state.ends, 1);
  assert.equal(p.state.source.readyState, 'ended');
  p.video.currentTime = 20.01;
  const stats = {};
  p.state.message({type: 'modeld.status'}, {}, result => Object.assign(stats, result));
  assert(stats.ahead > 0 && stats.ahead < 0.02);
  // A shorter AAC range must not cause an endless loop of appends after EOS.
  p.state.ranges = [[16.016, 20.003333]];
  for (let n = 0; n < 4; n++) await p.intervals.get(300)();
  assert.deepEqual(p.requests, [8, 9, 10]);
  assert.equal(p.state.ends, 1);
});

test('a fractional seek between the nominal boundary and the first new PTS keeps the previous frame', async () => {
  const metadata = {output_rate: {numerator: 120000, denominator: 1001}};
  const p = playback({mediaDuration: 20.02, metadata});
  p.video.currentTime = 20.001;
  await p.state.select(120);
  await p.flush();
  assert.deepEqual(p.requests, [9, 10]);
  assert.equal(p.state.ends, 1);
  assert.equal(p.video.currentTime, 20.001);
});

test('a native selection operates as soon as local DASH is ready despite delayed remote cleanup', async () => {
  const p = playback();
  await p.state.select(60);
  let finish;
  p.state.holdClose = new Promise(resolve => {finish = resolve;});
  const choices = [];
  const first = p.state.restoreNative(() => choices.push(16));
  const second = p.state.restoreNative(() => choices.push(0));
  await p.flush();
  assert.equal(p.state.restores, 1);
  assert.deepEqual(choices, [0]);
  assert.equal(p.state.phase, 'closing');
  finish();
  await Promise.all([first, second]);
  assert.equal(p.state.phase, 'off');
});

test('a later native click, route change or pagehide cancels a queued 60 to 120 transition', async () => {
  for (const action of ['native', 'route', 'hide', 'unchanged']) {
    const p = playback({mediaDuration: 60});
    let resumeOpen, resumeClose, native = 0;
    p.state.holdOpen = new Promise(resolve => {resumeOpen = resolve;});
    p.state.holdClose = new Promise(resolve => {resumeClose = resolve;});
    const first = p.state.select(60);
    await p.flush();
    const next = p.state.select(120);
    await p.flush();
    assert.equal(p.state.phase, 'closing');
    if (action === 'native') p.state.restoreNative(() => native++);
    if (action === 'route') {
      p.location.pathname = '/video/next';
      p.intervals.get(1000)();
    }
    if (action === 'hide') p.window.dispatchEvent(new Event('pagehide'));
    await p.flush();
    resumeClose();
    resumeOpen();
    await Promise.all([first, next]);
    await p.flush();
    assert.equal(native, action === 'native' ? 1 : 0);
    assert.deepEqual(p.state.targets, action === 'unchanged' ? [60,120] : [60]);
    assert.equal(p.state.phase, action === 'unchanged' ? 'on' : 'off');
    assert.equal(p.state.takeovers, action === 'unchanged' ? 1 : 0);
  }
});

test('only a live sourceclose retires the session, and handoff is signaled after append', async () => {
  const p = playback();
  let commits = 0;
  p.video.addEventListener('modeld.handoff', () => {
    assert(p.state.ranges.length > 0);
    commits++;
  });
  await p.state.select(60);
  const old = p.state.source;
  await p.state.select(120);
  assert.equal(commits, 2);
  old.dispatchEvent(new Event('sourceclose'));
  await p.flush();
  assert.equal(p.state.phase, 'on');
  p.state.source.readyState = 'closed';
  p.state.source.dispatchEvent(new Event('sourceclose'));
  await p.flush();
  assert.equal(p.state.phase, 'off');
  assert.equal(p.state.restores, 1);
  assert.deepEqual(p.state.revoked, ['blob:test1', 'blob:test2']);
  assert.equal(p.intervals.has(300), false);
  assert.equal(p.intervals.has(500), false);
});

test('zero and one second lookback preserve the current GOP when MSE rounds removals forward', async () => {
  for (const backSeconds of [0,1]) for (const fractional of [false,true]) {
    const metadata = fractional ? {output_rate:{numerator:120000,denominator:1001}} : {};
    const p = playback({mediaDuration: 10, backSeconds, metadata});
    await p.state.select(120);
    await p.flush();
    await p.intervals.get(300)();
    await p.flush();
    assert.equal(p.state.ends, 1);
    p.video.currentTime = 9.5;
    let removal = null;
    p.state.buffer.remove = (start,end) => {
      const keyframe = i => fractional ? Math.ceil(i * 2 * 120000 / 1001) * 1001 / 120000 : i * 2;
      const next = Array.from({length: 6}, (_,i) => keyframe(i)).find(t => t >= end);
      removal = {start,end,next};
      p.state.ranges = [[next,10]];
      p.state.source.readyState = 'open';
      p.state.buffer.dispatchEvent(new Event('updateend'));
    };
    await p.intervals.get(300)();
    await p.flush();
    assert.equal(removal.start, 0);
    assert(removal.next < p.video.currentTime);
    assert(removal.end < removal.next);
    assert.equal(p.state.source.readyState, 'ended');
    assert.equal(p.state.ends, 2);
    assert.deepEqual(p.requests, [0,1,2,3,4]);
  }
});

test('the visible quality continues to receive segments during a slow replacement', async () => {
  const p = playback({mediaDuration:80});
  p.video.paused = false;
  await p.state.select(60);
  await p.flush();
  assert.deepEqual(p.state.ranges, [[0,8]]);
  let release;
  p.state.pendingSegment = new Promise(resolve => {release = resolve;});
  const pending = p.state.select(120);
  await p.flush();
  assert.equal(p.state.calls.find(m => m.targetFps === 120).replace, 'session1');
  assert.equal(p.state.takeovers, 1);
  assert.deepEqual(p.state.revoked, []);
  p.video.currentTime = 7.5;
  await p.intervals.get(300)();
  p.intervals.get(500)();
  await p.flush();
  assert.equal(p.state.phase, 'opening');
  assert.deepEqual(p.state.ranges, [[0,10]]);
  assert(p.state.calls.some(m => m.session === 'session1' && m.type === 'media.segment' && m.index === 4));
  p.video.paused = true;
  release();
  await pending;
  await p.flush();
  assert.equal(p.state.takeovers, 2);
  assert.equal(p.state.restores, 0);
  assert.equal(p.state.phase, 'on');
  assert.equal(p.state.fps, 120);
  assert.equal(p.video.currentTime, 7.5);
  assert.deepEqual(p.state.revoked, ['blob:test1']);
  assert(p.state.calls.some(m => m.type === 'session.commit' && m.session === 'session2'));
});

test('a failed replacement leaves the original interpolation lease playing', async () => {
  const p = playback({mediaDuration:20});
  await p.state.select(60);
  await p.flush();
  p.state.failSegment = 0;
  await p.state.select(120);
  assert.equal(p.state.takeovers, 1);
  assert.equal(p.state.restores, 0);
  assert.equal(p.state.fps, 60);
  assert.equal(p.state.phase, 'on');
  assert.match(p.state.error, /Segment failed/);
  assert.deepEqual(p.state.revoked, ['blob:test2']);
  assert(p.state.calls.some(m => m.type === 'session.abort' && m.session === 'session2'));
  assert(!p.state.calls.some(m => m.type === 'session.commit'));
  assert(p.intervals.has(300));
});

test('a canceled replacement releases both players without reattaching stale media', async () => {
  const p = playback({mediaDuration:20});
  await p.state.select(60);
  await p.flush();
  let release;
  p.state.pendingSegment = new Promise(resolve => {release = resolve;});
  const pending = p.state.select(120);
  await p.flush();
  await p.state.restoreNative(() => {});
  release();
  await pending;
  await p.flush();
  assert.equal(p.state.takeovers, 1);
  assert.equal(p.state.restores, 1);
  assert.equal(p.state.phase, 'off');
  assert.deepEqual(p.state.revoked.sort(), ['blob:test1','blob:test2']);
  assert(!p.state.calls.some(m => m.type === 'session.commit'));
});

test('a one-slot service returns to DASH while opening the next rate', async () => {
  const p = playback();
  await p.state.select(60);
  p.state.full = true;
  await p.state.select(120);
  assert.deepEqual(p.state.targets,[60,120,120]);
  assert.equal(p.state.restores, 1);
  assert.equal(p.state.takeovers, 2);
  assert.equal(p.state.fps, 120);
  assert.equal(p.state.phase, 'on');
});

test('canceling an in-flight old GET before the commit reply cannot stop the replacement', async () => {
  const p = playback({mediaDuration:80});
  p.video.paused = false;
  await p.state.select(60);
  await p.flush();
  let abortOld, finishCommit;
  p.state.holdOld = new Promise(resolve => {abortOld = resolve;});
  const pump = p.intervals.get(300)();
  await p.flush();
  p.state.holdCommit = new Promise(resolve => {finishCommit = resolve;});
  const pending = p.state.select(120);
  await p.flush();
  assert(p.state.calls.some(m => m.type === 'session.commit'));
  abortOld();
  await pump;
  await p.flush();
  assert.equal(p.state.phase,'opening');
  assert.equal(p.state.restores,0);
  finishCommit();
  await pending;
  assert.equal(p.state.phase,'on');
  assert.equal(p.state.fps,120);
  assert.equal(p.state.restores,0);
});

test('canceling a rate change from the quality list keeps the visible quality', async () => {
  for (const chosen of [60,120]) {
    const p = playback({mediaDuration:80});
    await p.state.select(60);
    await p.flush();
    let release;
    p.state.pendingSegment = new Promise(resolve => {release = resolve;});
    const opening = p.state.select(120);
    await p.flush();
    await p.state.select(chosen);
    release();
    await opening;
    await p.flush();
    assert.equal(p.state.phase,'on');
    assert.equal(p.state.fps,60);
    assert.equal(p.state.restores,0);
    assert.equal(p.state.takeovers,1);
    assert.deepEqual(p.state.targets,[60,120]);
    assert(p.state.calls.some(m => m.type === 'session.cancelReplacement' && m.session === 'session1'));
  }
});

async function livePlayback(initial = 60, extra) {
  const p = playback({mediaDuration: 40});
  Object.assign(p.state, {
    codec: 'h264', identity: 'video+audio', extra,
    mime: fps => 'video/mp4; codecs="' + (fps === 60 ? 'avc1.64002A' : 'avc1.640033') + ',mp4a.40.2"'
  });
  p.video.paused = false;
  p.video.playbackRate = 2;
  await p.state.select(initial);
  await p.flush();
  p.video.currentTime = 0.45;
  return p;
}

test('60 and 120 FPS switch in place at a future keyframe, including backward seeks and another switch', async () => {
  for (const initial of [60,120]) {
    const {state, video, flush, intervals} = await livePlayback(initial);
    const {source, buffer} = state;
    const target = 180 - initial;
    state.ranges.push([20,26]);
    await state.select(target);
    await flush();
    assert.equal(state.phase, 'on');
    assert.equal(state.fps, target);
    assert.equal(state.takeovers, 1);
    assert.equal(state.source, source);
    assert.equal(state.buffer, buffer);
    assert.equal(video.src, 'blob:test1');
    assert.equal(video.currentTime, 0.45);
    assert.equal(video.playbackRate, 2);
    assert.equal(video.paused, false);
    assert.equal(state.calls.find(c => c.session === 'session2' && c.type === 'media.segment').index, 1);
    assert.equal(state.calls.filter(c => c.type === 'session.commit').length, 1);
    assert.deepEqual(state.changes, [state.mime(target)]);
    assert.equal(state.ranges.length, 1);
    assert.equal(state.removals.length, 1);
    assert(Math.abs(state.removals[0][0] - 6) < 0.001);
    video.currentTime = 2.2;
    await intervals.get(300)();
    await flush();
    assert.equal(state.ranges[0][0], 2);
    video.currentTime = 0.5;
    video.dispatchEvent(new Event('seeking'));
    await flush();
    assert(state.calls.some(c => c.type === 'media.segment' && c.session === 'session2' && c.index === 0));
    await state.select(initial);
    await flush();
    assert.equal(state.calls.find(c => c.targetFps === initial && c.replace).replace, 'session2');
    assert.equal(state.takeovers, 1);
    assert.equal(state.fps, initial);
    assert.equal(state.source, source);
    await state.restoreNative(() => {});
    assert.equal(state.restores, 1);
    assert.deepEqual(state.revoked, ['blob:test2', 'blob:test3', 'blob:test1']);
  }
});

test('late preparation chooses the next joint keyframe at 2x without seeking', async () => {
  const {state,video,flush} = await livePlayback();
  const appended = [];
  state.onAppend = packet => appended.push(packet);
  state.onSegment = index => { if (index === 2) video.currentTime = 2.4; };
  await state.select(120);
  await flush();
  assert.deepEqual(appended.slice(0,2), [0,3]);
  assert.equal(video.currentTime, 2.4);
  assert.equal(state.takeovers, 1);
  assert.equal(state.fps, 120);
});
test('status reports the visible cadence through a scheduled quality switch, not the replacement target',async()=>{
  const p=await livePlayback(60,fps=>({source_fps:30,output_rate:{numerator:fps*1000,denominator:1001}}));
  const get=()=>{let data;p.state.message({type:'modeld.status'},{},value=>{data=value;});return data;};
  assert.equal(get().visibleFps,60);
  assert.equal(get().sourceFps,30);
  assert.equal(get().effective,true);
  await p.state.select(120);
  await p.flush();
  assert.equal(get().fps,120);
  assert.equal(get().visibleFps,60);
  assert.equal(get().outputFps,60000/1001);
  p.video.currentTime=2.1;
  await p.intervals.get(500)();
  assert.equal(get().visibleFps,120);
  assert.equal(get().outputFps,120000/1001);
  p.video.seeking=true;
  assert.equal(get().effective,false);
  assert.equal(get().visibleFps,0);
  await p.state.restoreNative(()=>{});
  assert.equal(get().visibleFps,0);
});

test('incompatible source, codec, audio layout or noncoincident NTSC boundary uses the attach path', async () => {
  for (const variant of ['identity','codec','mime','audio','paused','fractional','unsupported']) {
    const {state,video} = await livePlayback(60, variant === 'fractional'
      ? fps => ({output_rate:{numerator: fps * 1000, denominator:1001}}) : undefined);
    if (variant === 'identity') state.identity = 'changed';
    if (variant === 'codec') state.codec = 'av1';
    if (variant === 'mime') state.mime = () => 'video/mp4; codecs="av01.0.09M.08,mp4a.40.2"';
    if (variant === 'audio') state.mime = () => 'video/mp4; codecs="avc1.640033"';
    if (variant === 'paused') video.paused = true;
    if (variant === 'unsupported') state.buffer.changeType = undefined;
    if (variant === 'fractional') {
      video.currentTime = 8.5;
      state.ranges = [[0,16]];
    }
    await state.select(120);
    assert.equal(state.takeovers, 2, variant);
    assert.deepEqual(state.changes, []);
    assert.deepEqual(state.removals, []);
  }
});

test('quota, codec change, seek and commit errors roll back the original lease without a new src', async () => {
  for (const mode of ['quota','codec','seek','commit']) {
    const {state,video,flush} = await livePlayback();
    if (mode === 'quota') state.quotaIndex = 1;
    if (mode === 'codec') state.rejectType = true;
    if (mode === 'commit') state.rejectCommit = true;
    if (mode === 'seek') state.onAppend = packet => {
      if (packet === 2) video.dispatchEvent(new Event('seeking'));
    };
    await state.select(120);
    await flush();
    assert.equal(state.fps, 60, mode);
    assert.equal(state.phase, 'on');
    assert.equal(video.src, 'blob:test1');
    assert.equal(state.takeovers, 1);
    assert.equal(state.restores, 0);
    assert(state.calls.some(c => c.type === 'session.abort' && c.session === 'session2'));
    if (mode === 'quota' || mode === 'codec') {
      assert.equal(state.removals.length, 0);
      assert(state.ranges[0][1] >= 8);
    } else {
      assert(state.removals.some(([start]) => Math.abs(start - 2) < 0.001));
      assert(state.ranges[0][1] >= 6);
    }
    if (mode !== 'codec') assert.equal(state.changes.at(-1), state.mime(60));
    if (mode === 'quota') assert.match(state.error, /空间不足/);
  }
});

test('canceling after a splice append never commits a stale lease or touches restored playback', async () => {
  const {state,flush} = await livePlayback();
  state.onAppend = packet => {
    if (packet === 2) state.restoreNative(() => {});
  };
  await state.select(120);
  await flush();
  assert.equal(state.phase, 'off');
  assert.equal(state.restores, 1);
  assert.equal(state.takeovers, 1);
  assert.equal(state.removals.length, 0);
  assert(!state.calls.some(c => c.type === 'session.commit'));
});

test('a narrow 2x keyframe margin extends the staged range without changing the video source', async () => {
  const {state, video, flush} = await livePlayback();
  const appended = [];
  state.onAppend = packet => appended.push(packet);
  state.onSegment = index => {
    if (index === 2) video.currentTime = 3.6;
    if (index === 3) video.currentTime = 5.1;
  };
  await state.select(120);
  await flush();
  assert.deepEqual(appended.slice(0,2), [0,4]);
  assert.equal(state.takeovers, 1);
  assert.equal(state.fps, 120);
  assert.equal(video.currentTime, 5.1);
});

test('a late failure on the old connection cannot retire the source reused by the new rate', async () => {
  const {state, intervals, flush} = await livePlayback();
  let release;
  state.holdOld = new Promise(resolve => {release = resolve;});
  const oldRead = intervals.get(300)();
  await flush();
  await state.select(120);
  release();
  await oldRead;
  await flush();
  assert.equal(state.takeovers, 1);
  assert.equal(state.restores, 0);
  assert.equal(state.phase, 'on');
  assert.equal(state.fps, 120);
  assert(state.calls.some(c => c.type === 'media.segment' && c.session === 'session2' && c.index === 3));
});

test('Bilibili uses native waiting at 3x, fills a video gap in order and follows explicit seeks',async()=>{
  const {state,video,requests,flush,intervals}=playback({dash:true,mediaDuration:80,bufferSeconds:4});
  state.clock=0;
  video.src='blob:native';
  video.paused=false;
  await state.select(60);
  await flush();
  assert.deepEqual(requests,[0,1]);
  assert.equal(state.takeovers,0);
  video.playbackRate=3;
  video.currentTime=6.25;
  video.readyState=2;
  video.dispatchEvent(new Event('waiting'));
  assert.equal(state.phase,'buffering');
  await flush();
  assert.equal(requests[2],2);
  assert.equal(video.currentTime,6.25);
  assert.equal(video.playbackRate,3);
  assert.equal(video.paused,false);
  assert.equal(video.src,'blob:native');
  assert.equal(state.restores,0);
  video.readyState=4;
  video.dispatchEvent(new Event('playing'));
  assert.equal(state.phase,'on');
  const prior=requests.length;
  video.currentTime=36.25;
  video.dispatchEvent(new Event('seeking'));
  await flush();
  assert.equal(requests[prior],18);
  await state.select(60);
  assert.equal(state.restores,1);
  assert.equal(intervals.has(300),false);
  assert.equal(video.src,'blob:native');
});

test('playback end releases the session once, leaving native replay and a fresh open available', async () => {
  for (const dash of [true, false]) {
    const {state, video, flush} = playback({dash});
    const stops = () => state.calls.filter(c => c.type === 'session.stop').length;
    await state.select(60);
    await flush();
    video.dispatchEvent(new Event('pause'));
    await flush();
    assert.equal(stops(), 0);
    video.currentTime = 6;
    video.ended = true;
    video.dispatchEvent(new Event('ended'));
    video.dispatchEvent(new Event('ended'));
    await flush();
    assert.equal(stops(), 1);
    assert.equal(state.restores, 1);
    assert.equal(state.phase, 'off');
    await state.select(60);
    assert.equal(state.opens, 1);
    video.currentTime = 0;
    video.ended = false;
    video.dispatchEvent(new Event('play'));
    await state.select(60);
    assert.equal(state.phase, 'on');
    assert.equal(state.opens, 2);
  }
});

test('ending during an initial open or rate switch cancels the pending session', async () => {
  for (const replacing of [false, true]) {
    const {state, video, flush} = playback({dash:true, mediaDuration:80});
    if (replacing) await state.select(60);
    let resolve;
    state.holdOpen = new Promise(done => {resolve = done;});
    const pending = state.select(120);
    video.ended = true;
    video.dispatchEvent(new Event('ended'));
    resolve();
    await pending;
    await flush();
    assert.equal(state.phase, 'off');
    assert.equal(state.calls.filter(c => c.type === 'session.stop').length, 1);
    assert.equal(state.restores, Number(replacing));
    assert(!state.calls.some(c => c.type === 'session.commit'));
  }
});

test('windowed playback stops its pending run when the original video ends', async () => {
  for (const youtube of [true, false]) {
    const clock = Object.assign(new EventTarget(), {
      isConnected:true, videoWidth:1280, videoHeight:720, duration:60,
      currentSrc:'blob:native', closest:() => null
    });
    const calls = [];
    let start;
    const context = {
      location:{hostname:youtube ? 'www.youtube.com' : 'example.com',pathname:'/watch',search:'?v=test'},
      document:Object.assign(new EventTarget(), {querySelector:() => clock}),
      window:new EventTarget(), URLSearchParams, AbortController, MediaSource:EventTarget,
      URL:{createObjectURL:() => 'blob:output',revokeObjectURL() {}},
      crypto:{randomUUID:() => 'test'}, setInterval() {}, clearInterval() {},
      modeldQualityMenu(select) {
        start = () => select(60);
        return {mount() {},update() {}};
      },
      modeldUniversal(select) {
        start = () => select(clock,{signal:new AbortController().signal});
        return {mount() {}};
      },
      chrome:{runtime:{id:'test', onMessage:{addListener() {}}, async sendMessage(message) {
        calls.push(message.type);
        if (message.type === 'stream.begin') return new Promise(() => {});
        return {ok:true,value:{targetFps:60}};
      }}}
    };
    vm.runInNewContext(fs.readFileSync(new URL('../browser/stream.js',import.meta.url),'utf8'),context);
    assert.equal(await start(), true);
    clock.dispatchEvent(new Event('pause'));
    assert.equal(calls.at(-1), 'stream.begin');
    clock.ended = true;
    clock.dispatchEvent(new Event('ended'));
    assert.equal(calls.at(-1), 'stream.stop');
    assert.equal(await start(), false);
  }
});
