import assert from 'node:assert/strict';
import fs from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {Cdp} from './cdp.mjs';

const [profile, output, bvid = 'BV137sU6pEcr', choices = '60,120', speed = '1', nativeQuality] = process.argv.slice(2);
if (!profile || !output)
  throw Error('Usage: verify.mjs CHROME_PROFILE REPORT_DIRECTORY [BVID] [60,120] [PLAYBACK_RATE] [NATIVE_QUALITY_ID]');
const targetRates = choices.split(',').map(Number), rate = Number(speed);
assert(targetRates.every(fps => fps === 60 || fps === 120));
assert(rate > 0 && rate <= 4);
if (nativeQuality !== undefined) assert(/^\d+$/.test(nativeQuality));
const cdp = await Cdp.profile(profile);
const target = (await cdp.send('Target.getTargets')).targetInfos.find(tab => tab.url.includes('/video/' + bvid));
assert(target, 'Open the test video in the independent extension test profile first');
const session = await cdp.attach(target.targetId);
const send = (method, options) => cdp.send(method, options, session);
const evaluate = fn => cdp.evaluate(session, '(' + fn.toString() + ')()');
const report = {video: bvid, targets: targetRates, rate, checks: [], errors: []};
await send('Runtime.enable');
cdp.listeners.add(message => {
  if (message.sessionId === session && message.method === 'Runtime.exceptionThrown')
    report.errors.push(message.params.exceptionDetails.text);
});
async function until(check, label, seconds = 60) {
  const deadline = performance.now() + seconds * 1000;
  while (performance.now() < deadline) {
    const result = await check();
    if (result) return result;
    await sleep(100);
  }
  throw Error('Timed out waiting for ' + label);
}
function snapshot() {
  const v = document.querySelector('video'), menu = document.querySelector('[data-modeld-state]');
  const output = document.querySelector('[data-modeld-output]');
  const picture = output?.shadowRoot?.querySelector('video');
  const quality = (picture || v)?.getVideoPlaybackQuality();
  return {
    state: menu?.dataset.modeldState, error: menu?.dataset.modeldError,
    fps: Number(menu?.querySelector('[data-modeld-fps][aria-checked="true"]')?.dataset.modeldFps || 0),
    options: [...document.querySelectorAll('[data-modeld-fps]')].map(el => el.dataset.modeldFps),
    externalToolbar: !!document.querySelector('#modeld-browser'),
    picture: picture && {visible:output.style.opacity === '1', width:picture.videoWidth, height:picture.videoHeight,
      muted:picture.muted, ready:picture.readyState, driftMs:Math.round((picture.currentTime - v.currentTime)*1000)},
    nativeQuality: menu?.querySelector('[data-value].bpx-state-active')?.dataset.value,
    media: v ? {time: v.currentTime, duration: v.duration, paused: v.paused, ready: v.readyState,
      width: v.videoWidth, height: v.videoHeight, rate: v.playbackRate, volume: v.volume, muted: v.muted,
      frames: quality.totalVideoFrames, dropped: quality.droppedVideoFrames, error: v.error?.message,
      buffered: Array.from({length: v.buffered.length}, (_, i) => [v.buffered.start(i), v.buffered.end(i)])} : null,
    sameVideo: v === window.__modeldProbe?.video,
    sameSource: v?.currentSrc === window.__modeldProbe?.src,
    originalDash: window.player?.__core?.()?.player === window.__modeldProbe?.dash
  };
}
const center = selector => cdp.evaluate(session, '((selector)=>{const e=document.querySelector(selector);' +
  'if(!e)return;const r=e.getBoundingClientRect();if(r.width&&r.height)return{x:r.x+r.width/2,y:r.y+r.height/2}})(' +
  JSON.stringify(selector) + ')');
async function clickMenu(selector) {
  const surface = await center('.bpx-player-video-wrap');
  await send('Input.dispatchMouseEvent', {type: 'mouseMoved', ...surface});
  await sleep(250);
  const hover = await center('.bpx-player-ctrl-quality-result');
  assert(hover, 'Quality control must be visible');
  await send('Input.dispatchMouseEvent', {type: 'mouseMoved', ...hover});
  const point = await until(() => center(selector), 'visible quality option', 5);
  const started = performance.now();
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', {type, ...point,
      ...(type === 'mouseMoved' ? {} : {button: 'left', clickCount: 1})});
  }
  return started;
}
async function screenshot(name) {
  const image = await send('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
  fs.writeFileSync(output + '/' + name + '.png', Buffer.from(image.data, 'base64'));
}
try {
  fs.mkdirSync(output, {recursive: true});
  await send('Page.bringToFront');
  await until(() => evaluate(() => document.querySelector('[data-modeld-state]')?.dataset.modeldState === 'off'
    && document.querySelector('video')?.readyState >= 2), 'site and extension ready');
  await evaluate(() => {
    const v = document.querySelector('video');
    window.__modeldProbe = {video:v, src:v.currentSrc, dash:window.player.__core().player, controller:new AbortController(), changes:[]};
    for (const type of ['waiting', 'playing', 'pause', 'seeking', 'seeked', 'emptied', 'loadedmetadata']) {
      v.addEventListener(type, () => window.__modeldProbe.changes.push({
        event: type, at: Math.round(performance.now()), time: v.currentTime
      }), {signal: window.__modeldProbe.controller.signal});
    }
    v.muted = true;
    v.volume = 0.37;
    window.scrollTo(0, 0);
    window.player.play();
  });
  await cdp.evaluate(session, 'document.querySelector("video").playbackRate=' + rate);
  await sleep(350);
  report.original = await evaluate(snapshot);
  assert.deepEqual(report.original.options, ['120', '60']);
  assert.equal(report.original.externalToolbar, false);
  assert.equal(report.original.media.paused, false);
  for (const fps of targetRates) {
    const check = {fps, before: await evaluate(snapshot)};
    report.checks.push(check);
    const started = await clickMenu('[data-modeld-fps="' + fps + '"]');
    check.active = await until(async () => {
      const state = await evaluate(snapshot);
      if (state.error) throw Error(state.error);
      return state.state === 'on' && state.fps === fps && state.media.ready >= 3 &&
        state.picture?.visible && state.picture.ready >= 3 && state;
    }, fps + ' FPS playback');
    check.switchMs = Math.round(performance.now() - started);
    assert(check.active.sameVideo && check.active.sameSource && check.active.originalDash);
    assert(check.active.picture.muted && Math.abs(check.active.picture.driftMs) < 100 * rate);
    assert.equal(check.active.picture.width, check.active.media.width);
    assert.equal(check.active.picture.height, check.active.media.height);
    assert.equal(check.active.media.rate, rate);
    assert.equal(check.active.media.muted, true);
    assert.equal(check.active.media.volume, 0.37);
    assert.equal(check.active.media.paused, false);
    assert.equal(check.active.media.width, report.original.media.width);
    assert.equal(check.active.media.height, report.original.media.height);
    assert(check.active.media.time >= check.before.media.time - 0.15);
    await screenshot('menu-' + fps);
    await sleep(5000);
    check.playing = await evaluate(snapshot);
    check.advance = check.playing.media.time - check.active.media.time;
    check.frames = check.playing.media.frames - check.active.media.frames;
    check.dropped = check.playing.media.dropped - check.active.media.dropped;
    assert(check.advance > 4 * rate, 'playback clock fell behind');
    // While staging a new cadence the original buffered GOP can run until
    // the next common keyframe. Count only the sustained rate after that.
    await sleep(2200);
    check.steady = await evaluate(snapshot);
    const stableTime = check.steady.media.time - check.playing.media.time;
    assert(stableTime > 1.8 * rate && check.steady.picture?.visible, 'interpolated picture must stay visible');
    assert(check.steady.media.frames - check.playing.media.frames >= stableTime * fps * 0.9, 'insufficient frame count');
  }
  report.switchEvents = await evaluate(() => window.__modeldProbe.changes.slice());
  assert(!report.switchEvents.some(e => ['waiting','pause','emptied','seeking','loadedmetadata'].includes(e.event)),
    'native playback was interrupted during a rate change');
  await evaluate(() => window.player.pause());
  await sleep(200);
  const position = await evaluate(() => Math.min(120, document.querySelector('video').duration * 0.55));
  await cdp.evaluate(session, 'window.player.seek(' + position + ')');
  report.seek = await until(async () => {
    const state = await evaluate(snapshot);
    return Math.abs(state.media.time - position) < 0.2 && state.media.ready >= 3 &&
      state.picture?.visible && Math.abs(state.picture.driftMs) < 65 && state;
  }, 'native seek');
  assert.equal(report.seek.media.paused, true);
  const nativeSelector = nativeQuality === undefined ? '[data-value].bpx-state-active'
    : '[data-value="' + nativeQuality + '"]';
  await clickMenu('.bpx-player-ctrl-quality-menu ' + nativeSelector);
  report.restored = await until(async () => {
    const state = await evaluate(snapshot);
    return state.state === 'off' && !state.picture && state.originalDash && state.media.ready >= 3 &&
      (nativeQuality === undefined || state.nativeQuality === nativeQuality) && state;
  }, 'original source restored');
  assert(report.restored.sameVideo);
  assert.equal(report.restored.media.paused, true);
  assert.equal(report.restored.media.rate, rate);
  assert(Math.abs(report.restored.media.time - position) < 0.2);
  report.passed = true;
} catch (error) {
  report.error = error.message;
  report.current = await evaluate(snapshot).catch(() => null);
  process.exitCode = 1;
} finally {
  report.events = await evaluate(() => {
    window.__modeldProbe?.controller.abort();
    const changes = window.__modeldProbe?.changes;
    delete window.__modeldProbe;
    return changes;
  }).catch(() => null);
  if (!report.passed) await evaluate(() => {
    document.querySelector('[data-modeld-fps][aria-checked="true"],[data-modeld-fps][aria-busy="true"]')?.click();
    window.player?.pause();
  }).catch(() => {});
  fs.writeFileSync(output + '/browser-report.json', JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
  cdp.close();
}
