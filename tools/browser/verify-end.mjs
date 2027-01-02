import assert from 'node:assert/strict';
import fs from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {Cdp} from './cdp.mjs';

const [profile, output, bvid = 'BV1uE411a7UM'] = process.argv.slice(2);
if (!profile || !output) throw Error('Usage: verify-end.mjs CHROME_PROFILE REPORT_DIRECTORY [BVID]');
const cdp = await Cdp.profile(profile);
const target = (await cdp.send('Target.getTargets')).targetInfos.find(tab => tab.url.includes('/video/' + bvid));
assert(target, 'The requested Bilibili video tab must be open');
const session = await cdp.attach(target.targetId);
const evaluate = fn => cdp.evaluate(session, '(' + fn.toString() + ')()');
const report = {video: bvid, samples: []};
async function until(check, label, seconds = 90) {
  const deadline = performance.now() + seconds * 1000;
  while (performance.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(250);
  }
  throw Error('Timed out waiting for ' + label);
}
function snapshot() {
  const video = document.querySelector('video'), root = document.querySelector('[data-modeld-state]');
  return {
    state: root?.dataset.modeldState, label: root?.dataset.modeldError,
    time: video?.currentTime, duration: video?.duration, ended: video?.ended, paused: video?.paused,
    ready: video?.readyState, frames: (document.querySelector('[data-modeld-output]')?.shadowRoot?.querySelector('video')
      || video)?.getVideoPlaybackQuality().totalVideoFrames,
    buffer: video ? Array.from({length: video.buffered.length}, (_, i) => [video.buffered.start(i), video.buffered.end(i)]) : []
  };
}
function layout() {
  const menu = document.querySelector('.bpx-player-ctrl-quality-menu');
  return {
    fps: [...menu.querySelectorAll('[data-modeld-fps]')].map(li => li.dataset.modeldFps),
    inControls: !!menu.closest('.bpx-player-control-bottom-right'),
    externalToolbar: !!document.querySelector('#modeld-browser'),
    fullscreen: !!document.fullscreenElement
  };
}
function sameMenu(layout) {
  assert.deepEqual(layout.fps, ['120', '60']);
  assert.equal(layout.inControls, true);
  assert.equal(layout.externalToolbar, false);
}
try {
  await cdp.send('Page.bringToFront', {}, session);
  await until(() => evaluate(() => !!document.querySelector('[data-modeld-state]') && document.querySelector('video')?.readyState >= 2), 'page ready');
  report.original = await evaluate(snapshot);
  assert.equal(report.original.state, 'off');
  report.autoplay = await evaluate(() => window.player.getAutoplay?.());
  if (report.autoplay) await evaluate(() => window.player.setAutoplay?.(false));
  await evaluate(() => {window.player.pause(); window.player.seek(document.querySelector('video').duration - 7);});
  await sleep(300);
  await evaluate(() => document.querySelector('[data-modeld-fps="60"]').click());
  await until(async () => {
    const current = await evaluate(snapshot);
    if (current.state === 'off') throw Error(current.label);
    return current.state === 'on';
  }, 'interpolated playback');
  await evaluate(() => window.player.play());
  for (let n = 0; n < 30; n++) {
    await sleep(1000);
    const current = await evaluate(snapshot);
    report.samples.push(current);
    if (current.ended) break;
  }
  report.ended = await evaluate(snapshot);
  assert.equal(report.ended.ended, true);
  await until(async () => (await evaluate(snapshot)).state === 'off', 'automatic session release');
  await sleep(3000);
  report.stableEnd = await evaluate(snapshot);
  assert.equal(report.stableEnd.ended, true);
  assert.equal(report.stableEnd.time, report.ended.time);

  await evaluate(() => {window.player.seek(20); window.player.play();});
  await until(async () => {
    const current = await evaluate(snapshot);
    return current.time > 21 && current.time < 24 && current.ready >= 3;
  }, 'backward seek after end');
  report.replayed = await evaluate(snapshot);
  await sleep(4000);
  report.continued = await evaluate(snapshot);
  assert(report.continued.time - report.replayed.time > 3);
  assert.equal(report.continued.state, 'off');
  assert(report.continued.frames > report.replayed.frames);
  await evaluate(() => document.querySelector('[data-modeld-fps="60"]').click());
  await until(async () => (await evaluate(snapshot)).state === 'on', 'fresh session after replay');
  report.reopened = await evaluate(snapshot);
  await evaluate(() => window.player.pause());
  report.normal = await evaluate(layout);
  sameMenu(report.normal);
  const image = await cdp.send('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false}, session);
  fs.writeFileSync(output + '/normal.png', Buffer.from(image.data, 'base64'));

  // Use the browser's fullscreen API with user activation to exercise the native layout transition.
  await cdp.send('Runtime.evaluate', {
    expression: "document.querySelector('.bpx-player-container').requestFullscreen()",
    awaitPromise: true, userGesture: true
  }, session);
  await until(() => evaluate(() => !!document.fullscreenElement && !!document.querySelector('[data-modeld-state]')), 'fullscreen controls', 5);
  report.fullscreen = await evaluate(layout);
  sameMenu(report.fullscreen);
  await evaluate(() => document.exitFullscreen());
  await until(() => evaluate(() => !document.fullscreenElement && !!document.querySelector('[data-modeld-state]')), 'normal controls', 5);
  report.returned = await evaluate(layout);
  sameMenu(report.returned);
  report.passed = true;
} catch (error) {
  report.error = error.message;
  report.current = await evaluate(snapshot).catch(() => null);
  process.exitCode = 1;
} finally {
  await evaluate(() => document.querySelector('[data-modeld-fps][aria-checked="true"]')?.click()).catch(() => {});
  if (report.autoplay) await evaluate(() => window.player.setAutoplay?.(true)).catch(() => {});
  fs.writeFileSync(output + '/regression.json', JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
  cdp.close();
}
