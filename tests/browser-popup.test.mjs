import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {setImmediate as flush} from 'node:timers/promises';
import {preferences} from '../browser/settings.js';

const read = name => readFileSync(new URL('../browser/' + name, import.meta.url), 'utf8');
const html = read('popup.html');

// Use the actual form constraints and radio values. Model just the DOM features
// touched by the popup, including hidden ancestors and disabled fieldsets.
function formDOM() {
  const ids = {}, groups = {}, stack = [];
  const document = {getElementById:id => ids[id]};
  for (const [,end,tag,attrs] of html.matchAll(/<(\/?)(button|form|fieldset|input|section|div|span|p|strong)\b([^>]*)>/g)) {
    if (end) {stack.pop(); continue;}
    const attributes = Object.fromEntries([...attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)]
      .map(([,key,value]) => [key,value ?? true]));
    const parents = [...stack];
    const node = {
      value:'', checked:false, hidden:false, disabled:false, ...attributes,
      setAttribute(key,value) {this[key] = value;},
      removeAttribute(key) {delete this[key];},
      parents,
      scrollIntoView(options) {this.scroll = options.block;},
      get locked() {return this.disabled || parents.some(p => p.disabled);},
      focus() {if (!this.locked && !parents.some(p => p.hidden)) document.activeElement = this;},
      get valueAsNumber() {return this.value === '' ? NaN : Number(this.value);},
      get validity() {
        if (this.locked) return {valid:true};
        if (!this.value) return {valid:!this.required};
        if (this.type === 'url') return {valid:URL.canParse(this.value)};
        const n = this.valueAsNumber;
        return {valid:Number.isFinite(n) && n >= Number(this.min) &&
          (!this.max || n <= Number(this.max)) && (n - this.min) % Number(this.step || 1) === 0};
      }
    };
    if (node.id) ids[node.id] = node;
    if (node.type === 'radio') (groups[node.name] ??= []).push(node);
    if (tag !== 'input') stack.push(node);
  }
  ids.settings.elements = {namedItem(name) {
    const radios = groups[name];
    return {
      get value() {return radios.find(r => r.checked)?.value;},
      set value(v) {for (const r of radios) r.checked = r.value === v;}
    };
  }};
  ids.settings.querySelectorAll = selector => Object.values(ids).filter(node => selector.slice(1,-1) in node);
  return {ids,document,groups};
}

async function popup(t, options = {}) {
  t.mock.timers.enable({apis:['setTimeout']});
  const {ids,document,groups} = formDOM(), messages = [], windows = [];
  const state = {
    service:{configured:true,endpoint:'https://gpu.example',connect_address:''},
    playback:{active:false,phase:'off'}, errors:{}, ...options,
    preferences:preferences(options.preferences)
  };
  const chrome = {
    tabs:{
      async query() {return [{id:7,url:state.url}];},
      create:() => windows.push('tab')
    },
    runtime:{
      getManifest:() => ({version:options.extensionVersion || JSON.parse(read('manifest.json')).version}),
      openOptionsPage:() => windows.push('options'),
      async sendMessage(request) {
        messages.push(structuredClone(request));
        const type = request.type;
        if (state.errors[type]) return {ok:false,error:state.errors[type]};
        let value;
        if (type === 'config.get') {
          value = {service:state.service,preferences:state.preferences,sites:state.sites};
        } else if (type === 'config.save') {
          state.preferences = preferences(request.preferences);
          value = {preferences:state.preferences};
          if (request.service) {
            const {endpoint,connect_address} = request.service;
            value.service = state.service = {endpoint,connect_address,configured:true};
          }
        } else if (type === 'service.test') {
          value = {version:'2.2.1',browser:{output_fps_options:[60,120]}};
        } else if (type === 'tab.status') {
          value = state.playback;
        } else if (type === 'tab.toggle') {
          const active = !state.playback.active;
          state.playback = {active, phase:active ? 'on' : 'off', fps:state.preferences.targetFps};
        } else throw Error('Unexpected request ' + type);
        return {ok:true,value:structuredClone(value)};
      }
    }
  };
  globalThis.document = document;
  globalThis.chrome = chrome;
  t.after(() => {
    delete globalThis.document;
    delete globalThis.chrome;
    assert.deepEqual(windows, []);
  });
  await import('../browser/popup.js?test=' + Math.random());
  await flush();
  const radio = name => ids.settings.elements.namedItem(name);
  const edit = (name,value) => {
    const node = ids[name] ?? radio(name);
    assert(!node.locked);
    if (node.type === 'checkbox') node.checked = value;
    else node.value = String(value);
    ids.settings.oninput({target:node});
  };
  const click = async name => {
    assert(!ids[name].locked, name + ' must be enabled');
    if (name === 'save') ids.settings.onsubmit({preventDefault() {}});
    else await ids[name].onclick();
    await flush();
  };
  return {ids,document,groups,state,messages,edit,click,radio,types:() => messages.map(m => m.type)};
}

test('the toolbar popup owns its settings and never requests a separate tab or options page', () => {
  const manifest = JSON.parse(read('manifest.json'));
  assert.equal(manifest.action.default_popup, 'popup.html');
  assert(!manifest.options_page && !manifest.options_ui);
  assert.match(html, /<form[^>]+novalidate/);
  assert.match(html, /type="module" src="popup.js"/);
  assert.match(html, /href="popup.css"/);
  assert.doesNotMatch(html, /options\.html|target="_blank"/);
  assert.doesNotMatch(read('popup.js'), /tabs\.create|openOptionsPage|options\.open|window\.open/);
});

test('settings remain editable off-site, preserving existing preferences without rewriting the service', async t => {
  const {ids,edit,click,radio,messages,types} = await popup(t, {
    url:'https://example.org/', preferences:{targetFps:120,videoCodec:'h264',autoEnable:true,qp:14,bufferSeconds:86400}
  });
  assert.equal(ids.toggle.disabled, true);
  assert.equal(ids.save.disabled, true);
  assert.equal(radio('fps').value, '120');
  assert.equal(radio('codec').value, 'h264');
  assert.equal(ids['av1-target-bitrate'].hidden, false);
  assert.equal(ids.auto.checked, true);
  assert.equal(ids.buffer.value, '86400');
  assert.equal(ids.qp.value, '14');
  edit('qp',15);
  edit('auto',false);
  await click('save');
  assert.deepEqual(types(), ['config.get','config.save']);
  assert.deepEqual(messages.at(-1), {type:'config.save',preferences:preferences({
    targetFps:120, videoCodec:'h264', qp:15, autoEnable:false, bufferSeconds:86400
  })});
  assert.equal(ids.endpoint.value, 'https://gpu.example');
  assert.equal(ids.save.disabled, true);
});

test('save and test includes settings and connection edits, clears a saved token, and never resends it', async t => {
  const {ids,edit,click,messages,types} = await popup(t, {service:{configured:false,endpoint:'',connect_address:''}});
  edit('endpoint','https://new.example');
  edit('connect','192.0.2.1');
  edit('token','test-only-credential-not-for-production');
  edit('fps',120);
  edit('auto',true);
  await click('test');
  assert.deepEqual(types(), ['config.get','config.save','service.test']);
  assert.deepEqual(messages[1].service,{endpoint:'https://new.example',connect_address:'192.0.2.1',token:'test-only-credential-not-for-production'});
  assert.equal(messages[1].preferences.targetFps, 120);
  assert.equal(messages[1].preferences.autoEnable, true);
  assert.equal(ids.token.value, '');
  assert.match(ids.connection.textContent, /60 \/ 120 FPS/);
  await click('test');
  assert.deepEqual(types(), ['config.get','config.save','service.test','service.test']);
});

test('form validation focuses the first bad field and leaves the entire draft intact', async t => {
  const {ids,document,edit,click,types} = await popup(t);
  edit('av1-target-bitrate',19);
  edit('endpoint','ftp://invalid.example');
  await click('test');
  assert.deepEqual(types(), ['config.get']);
  assert.equal(document.activeElement, ids['av1-target-bitrate']);
  assert.equal(ids['av1-target-bitrate'].scroll, 'center');
  assert.match(ids.result.textContent, /目标码率/);
  edit('av1-max-bitrate',20);
  assert.equal(ids['av1-target-bitrate']['aria-invalid'], undefined);
  await click('save');
  assert.equal(document.activeElement, ids.endpoint);
  assert.equal(ids['av1-target-bitrate'].value, '19');
  assert.deepEqual(types(), ['config.get']);
  edit('endpoint','https://new.example');
  await click('save');
  assert.deepEqual(types(), ['config.get','config.save']);
});

test('failed load retries, and a rejected save keeps both drafts available for correction', async t => {
  const {ids,state,edit,click,messages} = await popup(t, {errors:{'config.get':'Host unavailable'}});
  assert.equal(ids.fields.disabled, true);
  assert.match(ids.result.textContent, /Host unavailable/);
  delete state.errors['config.get'];
  await click('save');
  assert.equal(ids.fields.disabled, false);
  edit('buffer',26);
  edit('token','full-length test credential kept after a failed write');
  state.errors['config.save'] = 'Invalid key';
  await click('save');
  assert.equal(ids.token.value, 'full-length test credential kept after a failed write');
  assert.equal(ids.buffer.value, '26');
  assert.equal(ids.save.disabled, false);
  assert.match(ids.result.textContent, /Invalid key/);
  delete state.errors['config.save'];
  edit('token','valid test credential for the mock only');
  await click('save');
  assert.equal(messages.at(-1).preferences.bufferSeconds, 26);
  assert.equal(ids.token.value, '');
});

test('the shortcut saves edits before activation, but closing an active stream leaves edits alone', async t => {
  const {ids,state,edit,click,messages,types} = await popup(t, {url:'https://www.bilibili.com/video/BVexample'});
  edit('fps',120);
  edit('auto',true);
  assert.equal(ids.toggle.disabled,false);
  await click('toggle');
  assert.deepEqual(types(), ['config.get','tab.status','config.save','tab.toggle','tab.status']);
  assert.equal(messages[3].tabId, 7);
  assert.equal(state.playback.fps, 120);
  assert.equal(state.preferences.autoEnable, true);
  edit('cache', 512);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(ids.cache.value, '512');
  await click('toggle');
  assert.equal(state.playback.active,false);
  assert.equal(types().filter(type => type === 'config.save').length,1);
  assert.equal(ids.cache.value,'512');
  assert.equal(ids.save.disabled,false);
});

test('the form validates numeric constraints and stores both codecs even when H.264 is selected', async t => {
  const {ids,document,state,edit,click,types} = await popup(t);
  for (const value of [0,1.5,21,'']) {
    edit('av1-target-bitrate',value);
    await click('save');
    assert.equal(document.activeElement, ids['av1-target-bitrate']);
    assert.equal(ids['av1-target-bitrate'].scroll, 'center');
    assert.equal(ids['av1-target-bitrate']['aria-invalid'], 'true');
    assert.deepEqual(types(), ['config.get']);
  }
  edit('codec','h264');
  edit('av1-target-bitrate',10);
  edit('qp',0);
  await click('save');
  assert.equal(state.preferences.qp,0);
  assert.equal(state.preferences.av1TargetBitrateMbps,10);
});

test('bad service credentials and numeric addresses bring the offending input into view', async t => {
  const {ids,document,edit,click,state,types} = await popup(t);
  edit('token','short');
  await click('save');
  assert.equal(document.activeElement,ids.token);
  assert.deepEqual(types(),['config.get']);
  edit('token','');
  edit('connect','invalid-address');
  state.errors['config.save'] = 'connect_address must be a numeric address';
  await click('save');
  assert.equal(document.activeElement,ids.connect);
  assert.equal(ids.connect.scroll,'center');
  assert.equal(ids.connect.value,'invalid-address');
  assert.equal(ids.token.value,'');
});

test('failed validation or save prevents enabling a stream with stale settings', async t => {
  const {ids,document,edit,click,state,types} = await popup(t,{url:'https://www.bilibili.com/bangumi/play/ep1'});
  edit('buffer',3);
  await click('toggle');
  assert.equal(document.activeElement,ids.buffer);
  assert.deepEqual(types(),['config.get','tab.status']);
  edit('buffer',30);
  state.errors['config.save'] = 'Storage busy';
  await click('toggle');
  assert.deepEqual(types(),['config.get','tab.status','config.save']);
  assert.equal(ids.buffer.value,'30');
  assert.equal(ids.save.disabled,false);
});

test('a new installation asks for a key before the first toggle even when only preferences changed', async t => {
  const {ids,document,edit,click,types} = await popup(t, {
    url:'https://m.bilibili.com/video/BVexample',
    service:{configured:false,endpoint:'https://gpu.example',connect_address:''}
  });
  edit('fps',120);
  await click('toggle');
  assert.equal(document.activeElement,ids.token);
  assert.deepEqual(types(),['config.get','tab.status']);
  edit('token','this is only a dummy key for the mock');
  await click('toggle');
  assert.deepEqual(types(),['config.get','tab.status','config.save','tab.toggle','tab.status']);
  assert.equal(ids.token.value,'');
});

test('the service shortcut scrolls the one form without changing or saving a draft', async t => {
  const {ids,document,edit,click,types} = await popup(t);
  edit('buffer',24);
  await click('jump');
  assert.equal(ids.service.scroll,'start');
  assert.equal(ids.endpoint.scroll,'nearest');
  assert.equal(document.activeElement,ids.endpoint);
  assert.deepEqual(types(),['config.get']);
  assert.equal(ids.buffer.value,'24');
});

test('all playback, site and connection settings share one scroller, outside the save bar, with no codec-dependent hiding', async t => {
  const {ids,document,groups,edit,click,types} = await popup(t);
  assert.equal(ids.version.textContent,'扩展 ' + JSON.parse(read('manifest.json')).version);
  assert.doesNotMatch(html, /role="tab|<details|aria-expanded|<dialog/);
  assert.doesNotMatch(read('popup.js'), /window\.location|location\.href/);
  assert(ids.fields.parents.includes(ids.scroll));
  assert(!ids.save.parents.includes(ids.scroll));
  assert.deepEqual(groups.fps.map(input => input.value), ['60','120']);
  assert.deepEqual(groups.codec.map(input => input.value), ['av1','h264']);
  for (const codec of ['h264','av1']) {
    edit('codec',codec);
    const fields = ['universal','youtube','av1-target-bitrate','av1-max-bitrate','qp','buffer','back','cache','auto','endpoint','connect','token'];
    for (const input of [...groups.fps,...groups.codec,...fields.map(id => ids[id])]) {
      assert(input.parents.includes(ids.fields),input.id || input.name);
      assert(!input.hidden && !input.locked && !input.parents.some(p => p.hidden),input.id || input.name);
    }
  }
  edit('qp',41);
  await click('save');
  assert.equal(document.activeElement,ids.qp);
  assert.equal(ids.qp.scroll,'center');
  assert.deepEqual(types(),['config.get']);
  edit('qp',14);
  edit('av1-target-bitrate',19);
  edit('codec','h264');
  await click('save');
  assert.equal(document.activeElement,ids['av1-target-bitrate']);
  assert.equal(ids.qp.value,'14');
  assert.deepEqual(types(),['config.get']);
});

test('an unconfigured host keeps site switches in view and provides a direct service shortcut', async t => {
  const {ids,document,edit,click} = await popup(t, {
    extensionVersion:'3.4.5',service:{configured:false,endpoint:'https://gpu.example',connect_address:''}
  });
  assert.equal(ids.service.scroll,undefined);
  assert.match(ids.result.textContent,/服务连接/);
  await click('jump');
  assert.equal(ids.service.scroll,'start');
  assert.equal(document.activeElement,ids.endpoint);
  edit('token','new mock credential string above 32 characters');
  await click('test');
  assert.match(ids.connection.textContent,/v2\.2\.1/);
  assert.equal(ids.version.textContent,'扩展 3.4.5');
  assert.equal(ids.token.value,'');
});

test('the universal switch remains the first setting even when playback figures are visible', async t => {
  const {ids} = await popup(t);
  assert.equal(html.match(/<input[^>]+id="([^"]+)"/)?.[1], 'universal');
  assert(html.indexOf('id="universal"') < html.indexOf('id="youtube"'));
  assert(html.indexOf('id="youtube"') < html.indexOf('id="metrics"'));
  assert(html.indexOf('id="youtube"') < html.indexOf('id="playback-title"'));
  assert.match(html, /<strong>通用插帧<\/strong>/);
  assert(!ids.universal.checked && !ids.youtube.checked);
});

const watch = 'https://watch.example.org/sample';
const granted = {universal:true};
const visible = {
  phase:'on',active:true,effective:true,available:true,fps:120,visibleFps:120,
  sourceFps:60000/1001,outputFps:120000/1001,presentedFps:117.741,frames:2741,dropped:18,rate:1,ahead:7.524
};

test('generic playback distinguishes output cadence, recent browser submissions and decoder statistics', async t => {
  const {ids,state,edit}=await popup(t,{url:watch,sites:granted,playback:visible});
  assert.equal(ids.status.textContent,'插帧生效 · 59.94 → 119.88 FPS');
  assert.equal(ids.status.className,'active');
  assert(!ids.live.hidden && !ids.statistics.hidden);
  assert.equal(ids.presented.textContent,'117.7 帧/秒');
  assert.equal(ids.ahead.textContent,'7.5 秒');
  assert.equal(ids.dropped.textContent,'18 / 2741');
  assert.equal(ids['drop-label'].textContent,'掉帧 0.66%');
  assert.equal(ids.live['data-state'],'active');
  assert.equal(ids.toggle.textContent,'关闭插帧');
  edit('buffer',45);
  state.playback={...visible,paused:true};
  t.mock.timers.tick(1000);await flush();
  assert.match(ids.status.textContent,/暂停/);
  assert.equal(ids.presented.textContent,'已暂停');
  assert.equal(ids.buffer.value,'45');
  state.playback={...visible,presentedFps:null,frames:0};
  t.mock.timers.tick(1000);await flush();
  assert.equal(ids.presented.textContent,'采样中');
  assert.equal(ids.dropped.textContent,'—');
  assert.equal(ids['drop-label'].textContent,'掉帧 / 总帧');
  state.playback={...visible,presentedFps:0};
  t.mock.timers.tick(1000);await flush();
  assert.equal(ids.presented.textContent,'0 帧/秒');
});

test('tiny nonzero drops remain visible and an empty pending session shows no invented metrics',async t=>{
  const {ids,state}=await popup(t,{url:watch,sites:granted,playback:{...visible,dropped:1,frames:120000}});
  assert.equal(ids['drop-label'].textContent,'掉帧 <0.01%');
  state.playback={active:true,effective:false,phase:'opening',ahead:0,frames:0};
  t.mock.timers.tick(1000);await flush();
  assert.equal(ids.status.className,'waiting');
  assert(ids.statistics.hidden && ids.live.hidden);
  state.playback={...visible,dropped:0};
  t.mock.timers.tick(1000);await flush();
  assert.equal(ids['drop-label'].textContent,'掉帧 0%');
});

test('a live session and a requested FPS never indicate success while the native picture is showing', async t => {
  const {ids,state}=await popup(t,{url:watch,sites:granted,playback:visible});
  for (const phase of ['opening','buffering','on']) {
    state.playback={...visible,effective:false,visibleFps:0,phase};
    t.mock.timers.tick(1000);await flush();
    assert.equal(ids.status.className,'waiting');
    assert.match(ids.status.textContent,/原画质/);
    assert.doesNotMatch(ids.status.textContent,/生效|120/);
    assert.equal(ids.presented.textContent,'—');
    assert.equal(ids.toggle.textContent,'关闭插帧');
  }
  state.playback={phase:'off',active:false,error:'此视频不支持匿名分段读取'};
  t.mock.timers.tick(1000);await flush();
  assert.equal(ids.status.className,'error');
  assert.match(ids.status.textContent,/原画质/);
  assert.equal(ids.metrics.textContent,state.playback.error);
  assert(ids.statistics.hidden && !ids.live.hidden);
  state.playback={phase:'off',active:false,available:false,detail:'正在识别播放中的主视频'};
  t.mock.timers.tick(1000);await flush();
  assert.match(ids.status.textContent,/等待/);
  assert(ids.toggle.disabled);
  assert.equal(ids.metrics.textContent,state.playback.detail);
  state.playback={...state.playback,available:true,detail:'手动关闭，原画质播放'};
  t.mock.timers.tick(1000);await flush();
  assert(!ids.toggle.disabled);
  assert.match(ids.status.textContent,/未开启/);
  assert.equal(ids.metrics.textContent,state.playback.detail);
});

test('during replacement the title follows the visible cadence even if requested and prepared output differ',async t=>{
  const {ids,state}=await popup(t,{url:watch,sites:granted,playback:{
    ...visible,phase:'opening',sourceFps:30,outputFps:120,visibleFps:60,rate:2
  }});
  assert.equal(ids.status.textContent,'插帧生效 · 30 → 60 FPS');
  assert.match(ids.metrics.textContent,/2× 播放 · 正在准备 120 FPS/);
  state.playback={...visible,phase:'on',sourceFps:30,outputFps:120,visibleFps:120};
  t.mock.timers.tick(1000);await flush();
  assert.equal(ids.status.textContent,'插帧生效 · 30 → 120 FPS');
  assert(ids.metrics.hidden);
});

test('revoked access, stale tabs and failed status reads clear the previous picture and metrics',async t=>{
  const {ids,state}=await popup(t,{url:watch,sites:granted,playback:visible});
  state.errors['tab.status']='disconnected';
  t.mock.timers.tick(1000);await flush();
  assert.equal(ids.status.className,'error');
  assert(ids.live.hidden && ids.toggle.disabled);
  delete state.errors['tab.status'];
  state.playback={active:false};
  t.mock.timers.tick(1000);await flush();
  assert.match(ids.status.textContent,/刷新视频页/);
  assert(ids.live.hidden);
  state.url='https://www.youtube.com/watch?v=example';
  t.mock.timers.tick(1000);await flush();
  assert.match(ids.status.textContent,/未授权/);
  assert(ids.live.hidden && ids.toggle.disabled);
});
