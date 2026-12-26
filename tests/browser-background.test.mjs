import assert from 'node:assert/strict';
import {beforeEach, test} from 'node:test';

beforeEach(t => t.mock.timers.enable({apis:['setTimeout']}));

async function worker() {
  const messages = [], targets = [], badges = [];
  const state = {};
  const listener = () => ({addListener(fn) { this.handler = fn; }});
  const ports = [], stored = {};
  const connectNative = () => {
    const port = {
      onMessage: listener(), onDisconnect: listener(), disconnects: 0,
      disconnect() {this.disconnects++;},
      postMessage(request) {
        messages.push(request);
        const {id, action} = request;
        if (action === state.throwOn) throw Error('Post failed');
        if (action === state.hold) return;
        const result = action === 'fragment_support' ? {max_bytes:16<<20} :
          action === 'open' || action === 'fragment' ? {
          id: 'session' + id,
          mime_type:'video/mp4; codecs="av01.0.09M.08"',
          manifest: {media: {output_fps: state.actual ?? request.target_fps, segment_count: 8,
            duration_seconds:request.duration_seconds}},
          av1_vbr: {target_bps: 12e6, max_bps: 18e6}
        } : action === 'config_get' || action === 'config_save' ? {configured:true} : {};
        const response = action === state.failOn ? {id, ok:false, error:{message:'Host refused'}}
          : {id, ok:true, result};
        queueMicrotask(() => port.onMessage.handler(response));
      }
    };
    ports.push(port);
    return port;
  };
  const chrome = {
    runtime: {
      getURL: () => 'chrome-extension://test/', connectNative,
      onMessage: listener(), onInstalled: listener()
    },
    action: {
      async setBadgeText({text}) { badges.push(text); }, setBadgeBackgroundColor() {}
    },
    storage: {local: {
      async get() {return {...stored};},
      async set(value) {Object.assign(stored, value);}
    }},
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
  const popup = (type, values = {}) => new Promise(resolve => {
    chrome.runtime.onMessage.handler({type, ...values}, {url:'chrome-extension://test/popup.html'}, resolve);
  });
  const site = (type,values = {},run = 'run1',documentId = 'movie') => new Promise(resolve => {
    chrome.runtime.onMessage.handler({type:'stream.' + type,run,...values},
      {frameId:0,url:'https://watch.example.org/',tab:{id:23},documentId}, resolve);
  });
  return {send, site, popup, state, targets, messages, badges, ports, stored, get port() {return ports.at(-1);}};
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
    assert.equal(w.badges.at(-1), '…');
    assert((await w.send('session.view',{session:result.value.created.id,visibleFps:120})).ok);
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
      [Symbol.for('org.csbxd.modeld.page.v2_2_2')]: {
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
  assert.deepEqual(steps, ['page.js','restored','quality.js,surface.js,content.js']);
  steps.length = 0;
  await chrome.runtime.onInstalled.handler({reason:'install'});
  assert.deepEqual(steps, ['quality.js,surface.js,content.js']);
});

test('replacements keep both leases addressable until commit, abort or tab closure', async () => {
  for (const operation of ['commit','abort','stop']) {
    const w = await worker();
    const closes = () => w.messages.filter(m => m.action === 'close').map(m => m.session);
    try {
      const old = (await w.send('session.open', {targetFps:60})).value.created.id;
      await w.send('session.view',{session:old,visibleFps:60});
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
        assert.equal(w.badges.at(-1),operation === 'commit' ? '…' : '60');
        if (operation === 'commit') {
          await w.send('session.view',{session:kept,visibleFps:120});
          assert.equal(w.badges.at(-1),'120');
        }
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
    await w.send('session.view',{session:old,visibleFps:60});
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

test('the popup saves validated preferences locally without opening the native host', async () => {
  const w = await worker();
  const saved = await w.popup('config.save', {preferences:{targetFps:120,qp:14}});
  assert.equal(saved.ok, true);
  assert.deepEqual(Object.keys(saved.value), ['preferences']);
  assert.equal(saved.value.preferences.targetFps, 120);
  assert.equal(saved.value.preferences.qp, 14);
  assert.deepEqual(w.stored, saved.value);
  assert.equal((await w.popup('config.save', {preferences:{targetFps:90}})).ok, false);
  assert.equal(w.stored.preferences.targetFps, 120);
  assert.equal(w.ports.length, 0);
  const read = await w.send('config.get');
  assert.deepEqual(read.value, {...saved.value, service:{configured:true}});
  assert.deepEqual(w.messages.map(m => m.action), ['config_get']);
});

test('only extension pages may change settings or test the service', async () => {
  const w = await worker();
  const service = {endpoint:'http://test.example',token:'test-only'};
  const values = {service,preferences:{targetFps:120}};
  assert.equal((await w.send('config.save', values)).ok, false);
  assert.equal((await w.send('config.save', {preferences:values.preferences})).ok, false);
  assert.equal((await w.send('service.test')).ok, false);
  assert.equal(w.ports.length, 0);
  assert.deepEqual(w.stored, {});
  const result = await w.popup('config.save', values);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.service, {configured:true});
  assert.equal(result.value.preferences.targetFps, 120);
  assert.deepEqual(w.stored, {preferences:result.value.preferences});
  assert.deepEqual(w.messages[0].value, service);
  assert.equal((await w.popup('service.test')).ok, true);
  assert.deepEqual(w.messages.map(m => m.action), ['config_save','health']);
  w.state.failOn = 'config_save';
  assert.equal((await w.popup('config.save', {service,preferences:{targetFps:60}})).ok, false);
  assert.equal(w.stored.preferences.targetFps, 120);
});

test('idle disconnect is debounced and a late disconnect cannot disrupt the new port', async t => {
  const w = await worker();
  await w.send('config.get');
  const first = w.port;
  t.mock.timers.tick(14000);
  await w.popup('service.test');
  t.mock.timers.tick(14999);
  assert.equal(first.disconnects, 0);
  t.mock.timers.tick(1);
  assert.equal(first.disconnects, 1);
  assert.equal(w.ports.length, 1);
  try {
    const old = (await w.send('session.open',{targetFps:60})).value.created.id;
    assert.equal(w.ports.length, 2);
    first.onDisconnect.handler();
    t.mock.timers.tick(60000);
    assert.equal(w.port.disconnects, 0);
    assert.equal((await w.send('media.init',{session:old})).ok, true);
  } finally {
    await w.send('session.stop');
  }
  t.mock.timers.tick(15000);
  assert.equal(w.port.disconnects, 1);
  await w.send('session.stop');
  assert.equal(w.ports.length, 2);
});

test('in-flight requests including the last close postpone idle disconnect', async t => {
  const w = await worker();
  w.state.hold = 'health';
  const pending = w.popup('service.test');
  const health = w.messages.at(-1);
  await w.send('config.get');
  t.mock.timers.tick(50000);
  assert.equal(w.port.disconnects, 0);
  w.port.onMessage.handler({id:health.id,ok:true,result:{status:'ready'}});
  assert.equal((await pending).ok, true);
  t.mock.timers.tick(14000);
  await w.send('session.open', {targetFps:60});
  w.state.hold = 'close';
  const stopping = w.send('session.stop');
  const close = w.messages.at(-1);
  assert.equal(close.action, 'close');
  t.mock.timers.tick(30000);
  assert.equal(w.port.disconnects, 0);
  w.port.onMessage.handler({id:close.id,ok:true,result:null});
  await stopping;
  t.mock.timers.tick(15000);
  assert.equal(w.port.disconnects, 1);
});

test('host errors, timeouts and a rejected open all release the idle port', async t => {
  for (const kind of ['failOn','throwOn','hold','open']) {
    const w = await worker();
    if (kind === 'open') w.state.failOn = 'open';
    else w.state[kind] = 'health';
    const request = kind === 'open' ? w.send('session.open',{targetFps:60}) : w.popup('service.test');
    if (kind === 'hold') t.mock.timers.tick(120000);
    assert.equal((await request).ok, false);
    t.mock.timers.tick(15000);
    assert.equal(w.port.disconnects, 1);
    assert.equal(w.ports.length, 1);
  }
});

test('a canceled open keeps the host for its late response and closes exactly once', async t => {
  const w = await worker();
  w.state.hold = 'open';
  const opening = w.send('session.open', {targetFps:60});
  await new Promise(resolve => setImmediate(resolve));
  const request = w.messages.at(-1);
  assert.equal(request.action, 'open');
  await w.send('session.stop');
  t.mock.timers.tick(30000);
  assert.equal(w.port.disconnects, 0);
  w.port.onMessage.handler({id:request.id,ok:true,result:{id:'late-session'}});
  assert.equal((await opening).ok, false);
  assert.deepEqual(w.messages.map(m => m.action), ['open','close']);
  assert.equal(w.messages.at(-1).session, 'late-session');
  t.mock.timers.tick(15000);
  assert.equal(w.port.disconnects, 1);
  assert.equal(w.ports.length, 1);
});

test('partial media messages block idle teardown after the tab closes', async t => {
  const w = await worker();
  const session = (await w.send('session.open', {targetFps:60})).value.created.id;
  w.state.hold = 'segment';
  const transfer = w.send('media.segment', {session,index:1});
  const {id} = w.messages.at(-1);
  w.port.onMessage.handler({id, ok:true, data:'YWJj', done:false, bytes:4});
  await globalThis.chrome.tabs.onRemoved.handler(10);
  t.mock.timers.tick(30000);
  assert.equal(w.port.disconnects, 0);
  w.port.onMessage.handler({id, ok:true, data:'ZA==', done:true, bytes:4});
  assert.deepEqual((await transfer).value, {base64:'YWJjZA==',bytes:4});
  t.mock.timers.tick(15000);
  assert.equal(w.port.disconnects, 1);
});

test('opted-in generic playback keeps native audio, promotes a 60 fps source and drops stale ownership',async()=>{
  const w=await worker();
  const input={start:2,end:4,samples:120,data:'A'.repeat(96)};
  assert.equal((await w.site('begin',{fps:60})).ok,false);
  w.stored.sites={universal:true};
  chrome.permissions={async contains(){return true;}};
  assert((await w.site('begin',{fps:60})).ok);
  const r=await w.site('open',{input});
  assert(r.ok);
  const call=w.messages.find(m=>m.action==='fragment');
  assert.equal(call.target_fps,120);
  assert.equal(call.duration_seconds,2);
  assert.equal(call.data,input.data);
  for(const key of ['src','url','headers','video','audio','user_agent']) assert(!(key in call));
  assert.equal((await w.site('release',{session:r.value.created.id},'run1','previous')).ok,false);
  assert((await w.site('release',{session:r.value.created.id})).ok);
  assert.equal(w.badges.at(-1),'…');
  assert((await w.site('show',{visibleFps:120})).ok);
  assert.equal(w.badges.at(-1),'120');
  assert((await w.site('view',{visibleFps:0})).ok);
  assert.equal(w.badges.at(-1),'…');
  assert.equal((await w.site('view',{visibleFps:120},'other')).ok,false);
  assert.equal((await w.site('view',{visibleFps:60},'run1','old-doc')).ok,false);
  assert.equal((await w.site('view',{visibleFps:300})).ok,false);
  assert.equal(w.badges.at(-1),'…');
  assert((await w.site('view',{visibleFps:120})).ok);
  assert.equal(w.badges.at(-1),'120');
  assert((await w.site('stop')).ok);
  assert.equal(w.messages.filter(m=>m.action==='close').length,1);
  assert.equal(w.badges.at(-1),'');
});

test('a failed replacement cannot destroy the prior video window or restart a canceled one',async()=>{
  const w=await worker();
  w.stored.sites={universal:true};
  chrome.permissions={async contains(){return true;}};
  const input={start:0,end:5,data:'A'.repeat(4096)};
  await w.site('begin',{fps:60});
  const first=(await w.site('open',{input})).value.created;
  await w.site('show',{visibleFps:60});
  await w.site('begin',{fps:120,replace:'run1'},'run2');
  w.state.failOn='fragment';
  assert.equal((await w.site('open',{input},'run2')).ok,false);
  await w.site('stop',{},'run2');
  assert.equal(w.badges.at(-1),'60');
  assert(!w.messages.some(m=>m.action==='close'));
  assert((await w.site('release',{session:first.id})).ok);
  await w.site('begin',{fps:120,replace:'run1'},'run3');
  w.state.failOn=null;w.state.hold='fragment';
  const request=w.site('open',{input},'run3');
  await new Promise(resolve=>setImmediate(resolve));
  const id=w.messages.at(-1).id;
  await w.site('stop',{},'run3');
  w.port.onMessage.handler({id,ok:true,result:{id:'canceled'}});
  assert.equal((await request).ok,false);
  assert.deepEqual(w.messages.filter(m=>m.action==='close').map(m=>m.session),[first.id,'canceled']);
  await w.site('stop');
});
