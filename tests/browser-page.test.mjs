import assert from 'node:assert/strict';
import fs from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';

function page(audio, {hasAudio = true, selectedLabel, legacy} = {}) {
  const videoUrl = 'https://upos-test.bilivideo.com/video.m4s';
  const aac = 'https://upos-test.bilivideo.com/audio.m4s';
  let paused = 0, detached = 0;
  const element = Object.assign(new EventTarget(), {videoWidth: 1920, videoHeight: 1080, currentTime: 10, duration: 60, paused: false,
    playbackRate: 1, volume: 0.5, muted: false, buffered: {length: 0}, isConnected: true, readyState: 4,
    pause() { this.paused = true; }, async play() { this.paused = false; },
    removeAttribute(name) { delete this[name]; }, load() { this.currentTime = 0; this.playbackRate = 1; }
  });
  const dash = {
    constructor: function OriginalDash() {},
    toString: () => 'Original Dash',
    getSource: () => ({video: [{baseUrl: videoUrl}], audio: hasAudio ? [{baseUrl: aac}] : []}),
    attachSource(source) {if (!source) detached++; else element.readyState = 4;}
  };
  const core = {player: dash, getCorePlayer: () => dash, getCurrentPlayURLFor: type => type === 'video' ? videoUrl : audio};
  const window = {player: {__core: () => core, mediaElement: () => element, getManifest: () => ({}), pause() {paused++; element.pause();}}};
  if (legacy) Object.defineProperty(window, Symbol.for('org.csbxd.modeld.page'), {value: legacy});
  vm.runInNewContext(fs.readFileSync(new URL('../browser/page.js', import.meta.url), 'utf8'), {
    window, document: {title: 'Test video', querySelector(selector) {
      if (selector === '.bpx-player-ctrl-quality-menu [data-value].bpx-state-active' && selectedLabel)
        return {textContent: selectedLabel};
      return null;
    }}, navigator: {userAgent: 'Test browser'}, URL, Symbol,
    location: {origin: 'https://www.bilibili.com'}
  });
  return {bridge: window[Symbol.for('org.csbxd.modeld.page.v2_2_2')], element, core, dash, player: window.player,
    changes: () => ({paused, detached}), aac};
}

test('the exact selected AAC audio track is retained', () => {
  const p = page('https://upos-test.bilivideo.com/audio.m4s');
  assert.deepEqual([...p.bridge.probe().audio], [p.aac]);
  assert.deepEqual(p.changes(), {paused: 0, detached: 0});
});

test('an unsupported selected audio track is reported before the original player changes', () => {
  for (const selected of ['dolby.m4s', 'hires.flac']) {
    const p = page('https://upos-test.bilivideo.com/' + selected);
    assert.throws(() => p.bridge.probe(), /AAC/);
    assert.deepEqual(p.changes(), {paused: 0, detached: 0});
    assert.equal(p.core.player, p.dash);
    assert.equal(p.element.currentTime, 10);
    assert.equal(p.element.paused, false);
  }
});

test('native audio stays on the site and never supplies the selected audio URL to the service', () => {
  for (const selected of ['audio.m4s', 'dolby.m4s', 'hires.flac']) {
    const p = page('https://upos-test.bilivideo.com/' + selected);
    const source = p.bridge.probe({nativeClock:true});
    assert.equal(source.audio, null);
    assert(!source.identity.includes(selected));
    assert.deepEqual(p.changes(), {paused:0, detached:0});
  }
});

test('silent videos do not gain an audio track', () => {
  const p = page(null, {hasAudio: false});
  assert.equal(p.bridge.probe().audio, null);
});

test('audio initialization must finish before an existing track can be selected', () => {
  const p = page(null);
  assert.throws(() => p.bridge.probe(), /音轨尚未准备好/);
  assert.deepEqual(p.changes(), {paused: 0, detached: 0});
});

test('the media adapter preserves native methods outside its own replacements', async () => {
  const p = page('https://upos-test.bilivideo.com/audio.m4s');
  await p.bridge.takeover({url: 'blob:https://www.bilibili.com/test', duration: 60});
  assert.equal(p.core.player.constructor, p.dash.constructor);
  assert.equal(p.core.player.toString(), 'Original Dash');
});

test('a selected PCDN track uses an official URL for the same file', () => {
  const p = page('https://audio.edge.mountaintoys.cn/audio.m4s');
  p.core.getCurrentPlayURLFor = type => type === 'video'
    ? 'https://video.edge.mountaintoys.cn/video.m4s'
    : 'https://audio.edge.mountaintoys.cn/audio.m4s';
  const source = p.bridge.probe();
  assert.deepEqual([...source.video], ['https://upos-test.bilivideo.com/video.m4s']);
  assert.deepEqual([...source.audio], [p.aac]);
});

test('a PCDN track with no matching official file leaves the original player intact', () => {
  const p = page('https://upos-test.bilivideo.com/audio.m4s');
  p.core.getCurrentPlayURLFor = () => 'https://untrusted.example/other.m4s';
  assert.throws(() => p.bridge.probe(), /官方备用地址/);
  assert.deepEqual(p.changes(), {paused: 0, detached: 0});
});

const source = 'https://upos-test.bilivideo.com/audio.m4s';
const blob = 'blob:https://www.bilibili.com/test';

test('60 ↔ 120 swaps media on the same detached DASH instance and restores the latest state', async () => {
  const p = page(source);
  const identity = p.bridge.probe().identity;
  p.element.playbackRate = 2;
  p.element.muted = true;
  const initial = await p.bridge.takeover({url: blob, duration: 60, identity});
  p.element.dispatchEvent(new Event('modeld.handoff'));
  const adapter = p.core.player;
  assert.equal(initial.paused, false);
  assert.equal(initial.position, 10);
  p.element.currentTime = 16.7;
  p.element.volume = 0.37;
  await p.element.play();
  assert.equal(p.bridge.probe().position, 16.7);
  const replacement = await p.bridge.takeover({url: blob + '2', duration: 60, identity});
  p.element.dispatchEvent(new Event('modeld.handoff'));
  assert.equal(p.core.player, adapter);
  assert.deepEqual(p.changes(), {paused: 1, detached: 1});
  assert.equal(replacement.position, 16.7);
  p.element.currentTime = 20.2;
  await Promise.all([p.bridge.restore(), p.bridge.restore()]);
  assert.equal(p.core.player, p.dash);
  assert.equal(p.element.currentTime, 20.2);
  assert.equal(p.element.playbackRate, 2);
  assert.equal(p.element.volume, 0.37);
  assert.equal(p.element.muted, true);
  assert.equal(p.element.paused, false);
});

test('a canceled handoff preserves the original pause intent even after metadata arrives', async () => {
  for (const ready of [0,1,2,4]) for (const paused of [true,false]) {
    const p = page(source);
    p.element.paused = paused;
    await p.bridge.takeover({url: blob, duration: 60});
    p.element.currentTime = 0;
    p.element.readyState = ready;
    await p.bridge.restore();
    assert.equal(p.element.currentTime, 10);
    assert.equal(p.element.paused, paused);
  }
});

test('an interrupted DASH detach restores the original clock and playback intent', async () => {
  for (const detached of [false,true]) {
    const p = page(source);
    let current = p.dash.getSource();
    p.dash.getSource = () => current;
    p.dash.attachSource = value => {
      if (!value) {
        if (detached) {current = null; p.element.currentTime = 0;}
        throw Error('Interrupted detach');
      }
      current = value;
    };
    await assert.rejects(p.bridge.takeover({url: blob, duration: 60}), /Interrupted detach/);
    assert(current);
    assert.equal(p.core.player, p.dash);
    assert.equal(p.element.currentTime, 10);
    assert.equal(p.element.paused, false);
    assert.equal(p.bridge.active(), false);
  }
});

test('updating an open 2.1.7 tab retires the old immutable page bridge before taking over', async () => {
  let retired = 0;
  const old = {active: () => retired === 0, probe: () => ({cid: 9}), async restore() {retired++;}};
  const p = page(source, {legacy: old});
  p.player.getManifest = () => ({cid: 9});
  await p.bridge.migrate();
  assert.equal(retired, 1);
  const {identity} = p.bridge.probe();
  assert(identity);
  await p.bridge.takeover({url: blob, duration: 60, identity});
  await p.bridge.takeover({url: blob + '2', duration: 60, identity});
  assert.equal(p.element.src, blob + '2');
  assert.equal(retired, 1);
  const newer = page(source, {legacy: {...old, active: () => true}});
  newer.player.getManifest = () => ({cid: 10});
  await newer.bridge.migrate();
  assert.equal(retired, 1);
});

test('a replacement src on the same element and same episode is never overwritten', async () => {
  const p = page(source);
  await p.bridge.takeover({url: blob, duration: 60});
  p.element.src = blob + '-native-replacement';
  p.element.currentTime = 42;
  assert.throws(() => p.bridge.probe(), /播放器已切换/);
  await p.bridge.restore();
  assert.equal(p.core.player, p.dash);
  assert.equal(p.element.src, blob + '-native-replacement');
  assert.equal(p.element.currentTime, 42);
});

test('a different source after preparation must not be overwritten by a stale session', async () => {
  const p = page(source);
  await assert.rejects(p.bridge.takeover({url: blob, duration: 60, identity: 'a different selection'}), /清晰度/);
  assert.equal(p.core.player, p.dash);
  assert.deepEqual(p.changes(), {paused: 0, detached: 0});
});

test('an episode change reusing the same core never restores the previous media or clock', async () => {
  const p = page(source);
  p.player.getManifest = () => ({cid: 42});
  await p.bridge.takeover({url: blob, duration: 60});
  p.player.getManifest = () => ({cid: 43});
  p.element.currentTime = 0.25;
  p.element.src = 'blob:https://www.bilibili.com/new-episode';
  assert.throws(() => p.bridge.probe(), /已切换/);
  await p.bridge.restore();
  assert.equal(p.core.player, p.dash);
  assert.equal(p.element.src, 'blob:https://www.bilibili.com/new-episode');
  assert.equal(p.element.currentTime, 0.25);
});

test('only an explicit trial in progress on the active native item stays with Bilibili', () => {
  const trial = page(source, {selectedLabel: '1080P 高清试用中'});
  assert.throws(() => trial.bridge.probe(), /结束 B 站试看/);
  assert.deepEqual(trial.changes(), {paused: 0, detached: 0});
  for (const selectedLabel of ['1080P 60帧大会员', '1080P 高清', '720P 准高清可试用', '360P 流畅', '自动']) {
    const regular = page(source, {selectedLabel});
    assert.equal(regular.bridge.probe().width, 1920);
  }
});
