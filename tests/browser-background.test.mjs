import assert from 'node:assert/strict';
import {test} from 'node:test';

async function worker() {
  const messages = [], targets = [], badges = [];
  const state = {};
  const listener = () => ({addListener(fn) { this.handler = fn; }});
  const port = {
    onMessage: listener(), onDisconnect: listener(),
    postMessage(request) {
      messages.push(request);
      const {id, action} = request;
      const result = action === 'open' ? {
        id: 'session' + id,
        manifest: {media: {output_fps: state.actual ?? request.target_fps, segment_count: 8}},
        av1_vbr: {target_bps: 12e6, max_bps: 18e6}
      } : {};
      queueMicrotask(() => port.onMessage.handler({id, ok: true, result}));
    }
  };
  const chrome = {
    runtime: {
      getURL: () => 'chrome-extension://test/', connectNative: () => port,
      onMessage: listener(), onInstalled: listener()
    },
    action: {
      async setBadgeText({text}) { badges.push(text); }, setBadgeBackgroundColor() {}
    },
    storage: {local: {async get() { return {}; }}},
    tabs: {onRemoved: listener()},
    scripting: {
      async executeScript({target, args}) {
        targets.push(target);
        const value = args?.[0] === 'probe' ? {
          video: ['https://cdn.bilivideo.com/test.m4s'], audio: null, paused: false, identity: 'current'
        } : null;
        return [{result: {ok: true, value}}];
      }
    }
  };
  globalThis.chrome = chrome;
  await import('../browser/background.js?test=' + Math.random());
  const send = (type, values = {}, documentId = 'video1') => new Promise(resolve => {
    chrome.runtime.onMessage.handler({type, ...values},
      {url: 'https://www.bilibili.com/video/test', tab: {id: 10}, documentId}, resolve);
  });
  return {send, state, targets, messages, badges, port};
}

test('background sends the exact target FPS, AV1 rates and source, and uses the sender document', async () => {
  const w = await worker();
  try {
    const result = await w.send('session.open', {targetFps: 120});
    assert.equal(result.ok, true);
    assert.equal(result.value.source.identity, 'current');
    assert.equal(Object.hasOwn(result.value.source, 'video'), false);
    assert(w.targets.every(target => target.documentIds[0] === 'video1' && target.tabId === 10));
    const open = w.messages.find(entry => entry.action === 'open');
    assert.equal(open.target_fps, 120);
    assert.equal(open.video_codec, 'av1');
    assert.equal(open.target_bitrate_mbps, 12);
    assert.equal(open.max_bitrate_mbps, 18);
    assert.deepEqual(open.video, ['https://cdn.bilivideo.com/test.m4s']);
    assert.equal(w.badges.at(-1), '120');
    await w.send('session.stop', {}, 'stale');
    assert.equal(w.messages.some(entry => entry.action === 'close'), false);
    const session = result.value.created.id;
    assert.equal((await w.send('session.pause', {session, paused: true}, 'stale')).ok, false);
    assert.equal((await w.send('session.pause', {session: 'previous', paused: true})).ok, false);
    assert.equal((await w.send('session.pause', {session, paused: true})).ok, true);
  } finally {
    await w.send('session.stop');
    assert.equal(w.badges.at(-1), '');
  }
});

test('invalid targets are refused and a stale native host cannot silently return 60 FPS', async () => {
  const w = await worker();
  try {
    for (const targetFps of [0, 30, 90, 240, '120']) {
      assert.equal((await w.send('session.open', {targetFps})).ok, false);
    }
    assert.equal(w.messages.length, 0);
    w.state.actual = 60;
    const result = await w.send('session.open', {targetFps: 120});
    assert.equal(result.ok, false);
    assert.match(result.error, /120 FPS/);
    assert.deepEqual(w.messages.map(({action}) => action), ['open', 'close']);
    assert.equal(w.badges.includes('120'), false);
  } finally { await w.send('session.stop'); }
});

test('an extension update awaits migration of active tabs and leaves new documents usable', async () => {
  await worker();
  const chrome = globalThis.chrome, steps = [];
  chrome.storage.local.get = async () => ({preferences:{}});
  chrome.storage.local.setAccessLevel = async () => {};
  chrome.tabs.query = async () => [{id:1},{id:2}];
  chrome.scripting.executeScript = async ({target,files,func,args}) => {
    if (target.tabId === 2) throw Error('Tab closed');
    if (files) {
      steps.push(files.join(','));
      return [];
    }
    const old = globalThis.window;
    globalThis.window = {
      [Symbol.for('org.csbxd.modeld.page.v2_2')]: {
        async migrate() {
          await new Promise(resolve => setImmediate(resolve));
          steps.push('restored');
        }
      }
    };
    try { return [{result:await func(...args)}]; }
    finally { globalThis.window = old; }
  };
  await chrome.runtime.onInstalled.handler({reason:'update'});
  assert.deepEqual(steps, ['page.js','restored','quality.js,content.js']);
  steps.length = 0;
  await chrome.runtime.onInstalled.handler({reason:'install'});
  assert.deepEqual(steps, ['quality.js,content.js']);
});

test('replacements keep both leases addressable until commit, abort or tab closure', async () => {
  for (const operation of ['commit','abort','stop']) {
    const w = await worker();
    const closes = () => w.messages.filter(m => m.action === 'close').map(m => m.session);
    try {
      const old = (await w.send('session.open', {targetFps:60})).value.created.id;
      const fresh = (await w.send('session.open', {targetFps:120,replace:old})).value.created.id;
      assert.deepEqual(closes(), []);
      assert.equal(w.badges.at(-1),'60');
      for (const session of [old,fresh]) {
        assert.equal((await w.send('media.segment',{session,index:1})).ok,true);
        assert.equal((await w.send('media.init',{session},'stale')).ok,false);
      }
      assert.equal((await w.send('session.commit',{session:old})).ok,false);
      if (operation === 'stop') {
        await w.send('session.stop');
        assert.deepEqual(closes().sort(),[old,fresh].sort());
      } else {
        assert.equal((await w.send('session.' + operation,{session:fresh})).ok,true);
        const [kept,retired] = operation === 'commit' ? [fresh,old] : [old,fresh];
        assert.equal((await w.send('media.init',{session:kept})).ok,true);
        assert.equal((await w.send('media.init',{session:retired})).ok,false);
        assert.equal(w.badges.at(-1),operation === 'commit' ? '120' : '60');
        assert.deepEqual(closes(),[retired]);
      }
    } finally { await w.send('session.stop'); }
    assert.equal(closes().length,2);
  }
});

test('stale or rejected replacements cannot take over the old session', async () => {
  const w = await worker();
  try {
    const old = (await w.send('session.open',{targetFps:60})).value.created.id;
    assert.equal((await w.send('session.open',{targetFps:120,replace:old},'newdoc')).ok,false);
    assert.equal((await w.send('session.open',{targetFps:120,replace:'other'})).ok,false);
    w.state.actual = 60;
    assert.equal((await w.send('session.open',{targetFps:120,replace:old})).ok,false);
    assert.equal((await w.send('media.init',{session:old})).ok,true);
    assert.equal(w.badges.at(-1),'60');
  } finally {await w.send('session.stop');}
});

test('canceling by the visible lease closes only its own pending replacement', async () => {
  const w = await worker();
  try {
    const old = (await w.send('session.open',{targetFps:60})).value.created.id;
    const fresh = (await w.send('session.open',{targetFps:120,replace:old})).value.created.id;
    assert.equal((await w.send('session.cancelReplacement',{session:old},'stale')).ok,false);
    assert.equal((await w.send('session.cancelReplacement',{session:old})).ok,true);
    assert.equal((await w.send('media.init',{session:old})).ok,true);
    assert.equal((await w.send('media.init',{session:fresh})).ok,false);
    assert.deepEqual(w.messages.filter(m => m.action === 'close').map(m => m.session),[fresh]);
  } finally {await w.send('session.stop');}
});

test('a disconnected native host releases both leases even if the page has gone', async () => {
  const w = await worker();
  const originalInterval = globalThis.setInterval, originalClear = globalThis.clearInterval;
  const leases = new Set(), notifications = [];
  globalThis.setInterval = handler => {leases.add(handler); return handler;};
  globalThis.clearInterval = handler => leases.delete(handler);
  globalThis.chrome.tabs.sendMessage = async (id, message, target) => {
    notifications.push({id,type:message.type,target});
    throw Error('No receiving end');
  };
  try {
    const old = (await w.send('session.open',{targetFps:60})).value.created.id;
    const fresh = (await w.send('session.open',{targetFps:120,replace:old})).value.created.id;
    assert.equal(leases.size,2);
    w.port.onDisconnect.handler();
    assert.equal(leases.size,0);
    assert.deepEqual(notifications,[{id:10,type:'modeld.failure',target:{documentId:'video1'}}]);
    assert.equal(w.badges.at(-1),'');
    assert.equal((await w.send('media.init',{session:old})).ok,false);
    assert.equal((await w.send('media.init',{session:fresh})).ok,false);
    assert.equal(w.messages.some(m => m.action === 'close'),false);
  } finally {
    globalThis.setInterval = originalInterval;
    globalThis.clearInterval = originalClear;
    await w.send('session.stop');
  }
});
