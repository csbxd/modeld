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
  for (const [,end,tag,attrs] of html.matchAll(/<(\/?)(button|form|fieldset|input|section|div|p)\b([^>]*)>/g)) {
    if (end) {stack.pop(); continue;}
    const attributes = Object.fromEntries([...attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)]
      .map(([,key,value]) => [key,value ?? true]));
    const parents = [...stack];
    const node = {
      value:'', checked:false, hidden:false, disabled:false, ...attributes,
      setAttribute(key,value) {this[key] = value;},
      removeAttribute(key) {delete this[key];},
      closest(selector) {return parents.findLast(p => selector.split(',').some(s => s.trim() === '#' + p.id));},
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
  return {ids,document};
}

async function popup(t, options = {}) {
  t.mock.timers.enable({apis:['setTimeout']});
  const {ids,document} = formDOM(), messages = [], windows = [];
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
      openOptionsPage:() => windows.push('options'),
      async sendMessage(request) {
        messages.push(structuredClone(request));
        const type = request.type;
        if (state.errors[type]) return {ok:false,error:state.errors[type]};
        let value;
        if (type === 'config.get') {
          value = {service:state.service,preferences:state.preferences};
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
  return {ids,document,state,messages,edit,click,radio,types:() => messages.map(m => m.type)};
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
  assert.equal(ids['av1-fields'].hidden, true);
  assert.equal(ids.auto.checked, true);
  assert.equal(ids.buffer.value, '86400');
  assert.equal(ids.qp.value, '14');
  edit('qp',15);
  edit('auto',false);
  await click('service-tab');
  await click('save');
  assert.deepEqual(types(), ['config.get','config.save']);
  assert.deepEqual(messages.at(-1), {type:'config.save',preferences:preferences({
    targetFps:120, videoCodec:'h264', qp:15, autoEnable:false, bufferSeconds:86400
  })});
  assert.equal(ids.endpoint.value, 'https://gpu.example');
  assert.equal(ids.save.disabled, true);
});

test('save and test includes both panels, clears a saved token, and never resends it', async t => {
  const {ids,edit,click,messages,types} = await popup(t, {service:{configured:false,endpoint:'',connect_address:''}});
  assert.equal(ids['service-panel'].hidden, false);
  edit('endpoint','https://new.example');
  edit('connect','192.0.2.1');
  edit('token','test-only-credential-not-for-production');
  await click('playback-tab');
  edit('fps',120);
  edit('auto',true);
  await click('service-tab');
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

test('cross-panel validation focuses the first bad field and leaves the entire draft intact', async t => {
  const {ids,document,edit,click,types} = await popup(t);
  edit('av1-target-bitrate',19);
  await click('service-tab');
  edit('endpoint','ftp://invalid.example');
  await click('test');
  assert.deepEqual(types(), ['config.get']);
  assert.equal(ids['playback-panel'].hidden, false);
  assert.equal(document.activeElement, ids['av1-target-bitrate']);
  assert.match(ids.result.textContent, /目标码率/);
  edit('av1-max-bitrate',20);
  assert.equal(ids['av1-target-bitrate']['aria-invalid'], undefined);
  await click('save');
  assert.equal(document.activeElement, ids.endpoint);
  assert.equal(ids['service-panel'].hidden, false);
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
  await click('service-tab');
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

test('the active codec enforces numeric constraints, while hiding an incomplete field preserves its saved value', async t => {
  const {ids,document,state,edit,click,types} = await popup(t);
  for (const value of [0,1.5,21,'']) {
    edit('av1-target-bitrate',value);
    await click('save');
    assert.equal(document.activeElement, ids['av1-target-bitrate']);
    assert.equal(ids['av1-target-bitrate']['aria-invalid'], 'true');
    assert.deepEqual(types(), ['config.get']);
  }
  edit('codec','h264');
  assert.equal(ids['av1-fields'].hidden,true);
  assert.equal(ids['h264-fields'].hidden,false);
  edit('qp',0);
  await click('save');
  assert.equal(state.preferences.qp,0);
  assert.equal(state.preferences.av1TargetBitrateMbps,12);
});

test('bad service credentials and numeric addresses bring focus back from the playback panel', async t => {
  const {ids,document,edit,click,state,types} = await popup(t);
  await click('service-tab');
  edit('token','short');
  await click('playback-tab');
  await click('save');
  assert.equal(document.activeElement,ids.token);
  assert.deepEqual(types(),['config.get']);
  edit('token','');
  edit('connect','invalid-address');
  state.errors['config.save'] = 'connect_address must be a numeric address';
  await click('playback-tab');
  await click('save');
  assert.equal(document.activeElement,ids.connect);
  assert.equal(ids.connect.value,'invalid-address');
  assert.equal(ids['service-panel'].hidden,false);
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
  assert.equal(ids['service-panel'].hidden,false);
  await click('playback-tab');
  edit('fps',120);
  await click('toggle');
  assert.equal(document.activeElement,ids.token);
  assert.equal(ids['service-panel'].hidden,false);
  assert.deepEqual(types(),['config.get','tab.status']);
  edit('token','this is only a dummy key for the mock');
  await click('toggle');
  assert.deepEqual(types(),['config.get','tab.status','config.save','tab.toggle','tab.status']);
  assert.equal(ids.token.value,'');
});

test('keyboard navigation changes panels and focus without saving the draft', async t => {
  const {ids,document,edit,types} = await popup(t);
  edit('buffer',24);
  let from = 'playback';
  for (const [key,to] of [['ArrowRight','service'],['Home','playback'],['End','service'],['ArrowLeft','playback']]) {
    let prevented = false;
    ids[from + '-tab'].onkeydown({key,preventDefault() {prevented = true;}});
    assert(prevented);
    assert.equal(document.activeElement,ids[to + '-tab']);
    assert.equal(ids[to + '-tab']['aria-selected'],'true');
    assert.equal(ids[to + '-panel'].hidden,false);
    assert.equal(ids[from + '-panel'].hidden,true);
    from = to;
  }
  assert.deepEqual(types(),['config.get']);
  assert.equal(ids.buffer.value,'24');
});
