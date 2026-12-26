import assert from 'node:assert/strict';
import fs from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';

const script = fs.readFileSync(new URL('../browser/youtube-quality.js', import.meta.url), 'utf8');

class Element {
  constructor(className = '', textContent = '') {
    this.className = className;
    this.classList = {contains: name => this.className.split(' ').includes(name)};
    this.textContent = textContent;
    this.dataset = {};
    this.attributes = new Map();
    this.children = [];
    this.listeners = new Map();
    this.offsetHeight = 0;
    this.style = {setProperty(k,v) { this[k] = v; }, removeProperty(k) { delete this[k]; }};
  }
  append(...children) {
    for (const child of children) { child.remove(); child.parentElement = this; this.children.push(child); }
  }
  prepend(...children) {
    for (const child of children.reverse()) { child.remove(); child.parentElement = this; this.children.unshift(child); }
  }
  remove() {
    if (!this.parentElement) return;
    const siblings = this.parentElement.children;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentElement = null;
  }
  replaceChildren(...children) {
    for (const child of [...this.children]) child.remove();
    this.append(...children);
  }
  setAttribute(k,v) { this.attributes.set(k,v); }
  getAttribute(k) { return this.attributes.get(k); }
  hasAttribute(k) { return this.attributes.has(k); }
  removeAttribute(k) { this.attributes.delete(k); }
  toggleAttribute(k, set) { if (set) this.setAttribute(k, ''); else this.removeAttribute(k); }
  addEventListener(type, handler) { this.listeners.set(type,handler); }
  removeEventListener(type) { this.listeners.delete(type); }
  dispatch(type, target, key) {
    let stopped = false;
    this.listeners.get(type)?.({type, target, key, preventDefault() {}, stopImmediatePropagation() { stopped = true; }});
    return stopped;
  }
  getBoundingClientRect() { return {top:0, bottom:this.bottom ?? 500}; }
  closest(selector) {
    return this.classList.contains(selector.split('.').at(-1)) ? this : this.parentElement?.closest(selector);
  }
  querySelectorAll(selector) {
    const [parent, leaf] = selector.split(' ');
    if (leaf) return this.querySelectorAll(parent).flatMap(node => node.querySelectorAll(leaf));
    const match = node => selector === '[data-modeld-label]' ? 'modeldLabel' in node.dataset
      : node.classList.contains(selector.split('.').at(-1));
    return this.children.flatMap(node => [...(match(node) ? [node] : []), ...node.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function fixture({pathname = '/watch', lang = 'zh-Hans-CN'} = {}) {
  const document = new Element(), player = new Element(), settings = new Element('ytp-settings-menu');
  const video = Object.assign(new Element('html5-main-video'), {videoWidth:1920, videoHeight:1080, duration:120});
  const gear = new Element('ytp-settings-button'), actions = [];
  gear.setAttribute('aria-expanded','true');
  gear.click = () => { actions.push('close'); gear.setAttribute('aria-expanded','false'); };
  player.append(video, gear, settings);
  document.getElementById = id => id === 'movie_player' ? player : null;
  document.createElement = () => new Element();
  document.documentElement = {lang};
  function build(type = 'quality') {
    const panel = new Element('ytp-panel ytp-' + type + '-menu');
    panel.style.height = '218px';
    const header = new Element('ytp-panel-title', 'Qualität');
    header.offsetHeight = 57;
    const menu = new Element('ytp-panel-menu');
    menu.offsetHeight = 256;
    for (const name of ['1080p60', '720p', 'Automatisch']) {
      const row = new Element('ytp-menuitem', name);
      row.setAttribute('role', 'menuitemradio');
      row.setAttribute('aria-checked', String(name === 'Automatisch'));
      row.append(new Element('ytp-menuitem-label', name));
      menu.append(row);
    }
    panel.append(header, menu);
    settings.replaceChildren(panel);
    return menu;
  }
  const list = build(), stale = new Element('ytp-menuitem');
  stale.dataset.modeldFps = '60';
  list.prepend(stale);
  let observe;
  const context = {
    document, URLSearchParams, location:{pathname, search:'?v=example'}, chrome:{runtime:{id:'test'}},
    setTimeout() {}, clearTimeout() {},
    MutationObserver: class {
      constructor(callback) { observe = callback; }
      observe() {}
      disconnect() {}
    }
  };
  vm.runInNewContext(script, context);
  const ui = context.modeldQualityMenu(fps => actions.push(fps), resume => { actions.push('restore'); resume(); });
  const update = (phase, fps=60, error='') => ui.update({phase, fps, error});
  return {player, settings, list, video, document, actions, ui, context, update,
    build(type) { const next = build(type); observe(); return next; }};
}

test('YouTube uses its own radio rows, handles nested clicks and closes the native settings gear', () => {
  const {list, actions, ui} = fixture();
  ui.mount(); ui.mount();
  assert.deepEqual(list.children.map(n => n.dataset.modeldFps), ['120','60',undefined,undefined,undefined]);
  const [high, normal, native] = list.children;
  assert.equal(high.getAttribute('role'), 'menuitemradio');
  assert.equal(high.children[0].children[0].textContent, '1080p 120 FPS ');
  assert.equal(normal.children[0].children[1].textContent, 'RIFE 插帧');
  assert.equal(list.dispatch('click', native), false);
  assert.equal(list.dispatch('click', high.children[0].children[1]), true);
  assert.deepEqual(actions, ['close',120]);
});

test('Space activates on release without a player shortcut, Enter activates once, arrows stay native', () => {
  const {list, actions} = fixture({lang:'en'});
  const normal = list.children[1];
  assert.equal(normal.children[0].children[1].textContent, 'RIFE');
  assert.equal(list.dispatch('keydown', normal, 'ArrowUp'), false);
  assert.equal(list.dispatch('keydown', normal, ' '), true);
  assert.deepEqual(actions, []);
  assert.equal(list.dispatch('keyup', normal, ' '), true);
  assert.equal(list.dispatch('keydown', normal, 'Enter'), true);
  assert.equal(list.dispatch('keyup', normal, 'Enter'), false);
  assert.deepEqual(actions, ['close',60,60]);
});

test('one check survives panel rebuilds and native clicks restore synchronously without swallowing the event', () => {
  const {list, actions, update, build} = fixture();
  update('opening',120);
  assert.equal(list.children[0].getAttribute('aria-busy'),'true');
  update('on',120);
  const checked = menu => menu.children.filter(n => n.getAttribute('aria-checked') === 'true');
  assert.deepEqual(checked(list),[list.children[0]]);
  const next = build();
  assert.equal(list.listeners.size,0);
  assert.deepEqual(checked(list),[list.children.at(-1)]);
  assert.deepEqual(checked(next),[next.children[0]]);
  assert.equal(next.dispatch('click', next.children[3].children[0]),false);
  assert.deepEqual(actions,['restore']);
  update('off',0);
  assert.deepEqual(checked(next),[next.children.at(-1)]);
});

test('only the quality panel grows and its localized parent label is restored without rewriting native text', () => {
  const {settings, build, ui, update} = fixture();
  assert.equal(settings.style['--modeld-height'],'314px');
  settings.bottom = 256; ui.mount();
  assert.equal(settings.style['--modeld-height'],'248px');
  const speed = build('speed');
  assert.equal(settings.hasAttribute('data-modeld-sized'), false);
  assert.equal(speed.children.length,3);
  const row = new Element('ytp-menuitem'), value = new Element('ytp-menuitem-content', 'Automatisch');
  row.append(new Element('ytp-menuitem-label', 'Qualität'), value);
  settings.replaceChildren(row);
  ui.mount(); update('on',60);
  assert.equal(value.dataset.modeldLabel,'60 FPS');
  update('off',0);
  assert.equal(value.dataset.modeldLabel,undefined);
  assert.equal(value.textContent,'Automatisch');
});

test('SPA navigation, advertising, live video and protected streams leave native quality controls alone', () => {
  const f = fixture({pathname:'/'});
  assert.equal(f.list.listeners.size,0);
  f.context.location.pathname = '/watch';
  f.document.dispatch('yt-navigate-finish');
  assert.equal(f.list.children.length,5);
  for (const [key, value] of [['duration',Infinity], ['mediaKeys',{}]]) {
    const old = f.video[key]; f.video[key] = value; f.ui.mount();
    assert.equal(f.list.children.length,3);
    f.video[key] = old; f.ui.mount();
    assert.equal(f.list.children.length,5);
  }
  for (const name of ['ad-showing','ad-interrupting','ytp-live']) {
    f.player.className = name; f.ui.mount();
    assert.equal(f.list.children.length,3);
  }
  f.player.className = ''; f.ui.mount();
  assert.equal(f.list.children.length,5);
  f.context.location.search = '?list=playlist';
  f.document.dispatch('yt-navigate-finish');
  assert.equal(f.list.children.length,3);
  assert.equal(f.list.listeners.size,0);
});

test('YouTube errors stay in the menu and popup, and stale extension worlds cannot restart playback', () => {
  const {context, list, player, actions, ui, update} = fixture();
  update('off',0,'<b>failed</b>');
  assert.equal(player.querySelector('.modeld-notice'), null);
  assert.equal(list.children[0].title,'<b>failed</b>');
  update('off',0);
  assert.equal(player.querySelector('.modeld-notice'),null);
  delete context.chrome.runtime.id;
  ui.mount();
  assert.equal(list.dispatch('click',list.children[0]),false);
  assert.deepEqual(actions,[]);
});

test('destroy restores the selected native radio, geometry and labels, and ignores late updates', () => {
  const {ui, player, settings, list, document, update} = fixture();
  const row = new Element('ytp-menuitem'), quality = new Element('ytp-menuitem-content', 'Auto (1080p)');
  row.append(new Element('ytp-menuitem-label', 'Quality'), quality);
  settings.append(row);
  update('on', 120, 'retry');
  assert.equal(quality.dataset.modeldLabel, '120 FPS');
  ui.destroy(); ui.destroy();
  ui.mount(); update('on', 60, 'late');
  assert.equal(list.children.length, 3);
  assert.equal(list.listeners.size, 0);
  assert.equal(list.children.at(-1).getAttribute('aria-checked'), 'true');
  assert.equal(quality.dataset.modeldLabel, undefined);
  assert.equal(settings.style['--modeld-height'], undefined);
  assert.equal(player.querySelector('.modeld-youtube-style'), null);
  assert.equal(player.querySelector('.modeld-notice'), null);
  assert.equal(document.listeners.size, 0);
});
