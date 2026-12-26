import assert from 'node:assert/strict';
import fs from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';

class Element {
  constructor(tag, className = '') {
    this.tag = tag;
    this.className = className;
    this.dataset = {};
    this.attrs = new Map();
    this.listeners = new Map();
    this.children = [];
    this.classList = {contains: name => this.className.split(' ').includes(name)};
  }
  querySelector(selector) {
    for (const child of this.children) {
      if (child.classList.contains(selector.slice(1))) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }
  closest(selector) {
    return this.classList.contains(selector.slice(1)) ? this : this.parentElement?.closest(selector);
  }
  remove() {
    if (!this.parentElement) return;
    const children = this.parentElement.children;
    children.splice(children.indexOf(this), 1);
    this.parentElement = null;
  }
  replaceChildren(...nodes) {
    for (const child of [...this.children]) child.remove();
    this.append(...nodes);
  }
  append(...nodes) {
    for (const node of nodes) {
      node.remove();
      this.children.push(node);
      node.parentElement = this;
    }
  }
  prepend(...nodes) {
    for (const node of nodes.reverse()) {
      node.remove();
      this.children.unshift(node);
      node.parentElement = this;
    }
  }
  setAttribute(name, value) { this.attrs.set(name, value); }
  removeAttribute(name) { this.attrs.delete(name); }
  hasAttribute(name) { return this.attrs.has(name); }
  toggleAttribute(name, enabled) { if (enabled) this.attrs.set(name, ''); else this.attrs.delete(name); }
  addEventListener(type, handler) { this.listeners.set(type, handler); }
  removeEventListener(type, handler) { if (this.listeners.get(type) === handler) this.listeners.delete(type); }
  dispatch(type, target, key) {
    let stopped = false;
    this.listeners.get(type)?.({type, target, key, preventDefault() {}, stopImmediatePropagation() { stopped = true; }});
    return stopped;
  }
}

function fixture() {
  const document = new Element('document'), chosen = [], nativeClicks = [];
  document.createElement = tag => new Element(tag);
  const control = new Element('div', 'bpx-player-ctrl-quality');
  const result = new Element('div', 'bpx-player-ctrl-quality-result');
  const title = new Element('span', 'bpx-player-ctrl-quality-result-name');
  title.textContent = '自动';
  result.append(title);
  control.append(result);
  document.append(control);
  function build() {
    control.querySelector('.bpx-player-ctrl-quality-menu')?.remove();
    const menu = new Element('ul', 'bpx-player-ctrl-quality-menu');
    for (const value of ['120', '16', '0']) {
      const item = new Element('li', 'bpx-player-ctrl-quality-menu-item' + (value === '0' ? ' bpx-state-active' : ''));
      item.dataset.value = value;
      item.setAttribute('data-value', value);
      item.click = () => nativeClicks.push(value);
      menu.append(item);
    }
    control.append(menu);
    return menu;
  }
  const menu = build();
  const stale = new Element('li', 'bpx-player-ctrl-quality-menu-item');
  stale.dataset.modeldFps = '120';
  menu.prepend(stale);
  let observer, replay;
  const context = {
    document, setTimeout, clearTimeout,
    MutationObserver: class {
      constructor(fn) { observer = fn; }
      observe() {}
      disconnect() {}
    }
  };
  vm.runInNewContext(fs.readFileSync(new URL('../browser/quality.js', import.meta.url), 'utf8'), context);
  const ui = context.modeldQualityMenu(fps => chosen.push(fps), callback => { replay = callback; });
  return {control, result, title, menu, ui, chosen, nativeClicks, context,
    rebuild() { const next = build(); observer(); return next; },
    replay() { replay(); }};
}

test('real quality IDs including 4K=120 stay disjoint and native clicks pass through when off', () => {
  const {menu, ui, chosen} = fixture();
  for (let i = 0; i < 4; i++) ui.mount();
  assert.deepEqual(menu.children.map(li => li.dataset.value), [undefined, undefined, '120', '16', '0']);
  assert.deepEqual(menu.children.map(li => li.dataset.modeldFps), ['120', '60', undefined, undefined, undefined]);
  assert.equal(menu.dispatch('click', menu.children[2]), false);
  assert.equal(menu.dispatch('click', menu.children[0].children[0]), true);
  assert.equal(menu.dispatch('keydown', menu.children[1], 'Enter'), true);
  assert.equal(menu.dispatch('keydown', menu.children[1], ' '), true);
  assert.equal(menu.dispatch('keydown', menu.children[1], 'Tab'), false);
  assert.deepEqual(chosen, [120, 60, 60]);
});

test('the active label survives native rebuilds and leaves original text and options untouched', () => {
  const f = fixture();
  f.ui.update({phase: 'opening', fps: 60, error: ''});
  assert.equal(f.menu.children[1].attrs.get('aria-busy'), 'true');
  f.ui.update({phase: 'on', fps: 60, error: ''});
  assert.equal(f.result.dataset.modeldLabel, '60 FPS');
  assert.equal(f.title.textContent, '自动');
  const next = f.rebuild();
  assert.equal(f.menu.listeners.size, 0);
  assert.equal(next.children.length, 5);
  assert.equal(next.children[1].attrs.get('aria-checked'), 'true');
  assert.equal(next.children[0].attrs.get('aria-checked'), 'false');
  next.children[0].children[1].remove();
  f.ui.mount();
  assert.equal(next.children[0].children[1].textContent, 'RIFE');
  f.ui.update({phase: 'off', fps: 0, error: ''});
  assert.equal('modeldLabel' in f.result.dataset, false);
  assert.equal(next.children[4].classList.contains('bpx-state-active'), true);
});

test('native selection resolves the rebuilt menu after restoration, with no replay for current quality', () => {
  const f = fixture();
  f.ui.update({phase: 'on', fps: 120, error: ''});
  assert.equal(f.menu.dispatch('click', f.menu.children[3]), true);
  assert.deepEqual(f.nativeClicks, []);
  const next = f.rebuild();
  f.ui.update({phase: 'off', fps: 0, error: ''});
  f.replay();
  assert.deepEqual(f.nativeClicks, ['16']);
  f.ui.update({phase: 'on', fps: 120, error: ''});
  assert.equal(next.dispatch('click', next.children[4]), true);
  f.ui.update({phase: 'off', fps: 0, error: ''});
  f.replay();
  assert.deepEqual(f.nativeClicks, ['16']);
});

test('an invalidated extension context stops managing the new menu', () => {
  const f = fixture();
  f.context.chrome = {runtime: {}};
  assert.equal(f.menu.dispatch('click', f.menu.children[0]), false);
  const next = f.rebuild();
  assert.equal(next.children.length, 3);
  assert.equal(f.menu.listeners.size, 0);
});

test('the old toolbar is identified by its shadow controls and only its measured spacing is cleared', () => {
  for (const example of ['expected', 'different-margin', 'different-toolbar', 'fullscreen']) {
    const f = fixture(), {document} = f.context;
    const old = new Element('div'), base = 12, height = 48;
    old.shadowRoot = {querySelector: selector => example !== 'different-toolbar' &&
      ['#toggle[title="Alt+Shift+I"]','#state','#settings'].includes(selector)};
    old.setAttribute('id', 'modeld-browser');
    old.style = {setProperty(property, value, priority) {
      assert.deepEqual([property, value, priority], ['display','none','important']);
      old.hiddenByUpdate = true;
    }};
    old.getBoundingClientRect = () => ({height: old.hiddenByUpdate ? 0 : height});
    document.body = new Element('body');
    document.body.append(old);
    document.getElementById = id => old.attrs.get('id') === id ? old : null;
    if (example === 'fullscreen') old.setAttribute('data-controls','');
    let margin = example === 'different-margin' ? '93px' : '60px';
    let priority = 'important';
    const wrapper = new Element('div', 'bpx-player-container');
    wrapper.style = {
      getPropertyValue: () => margin,
      getPropertyPriority: () => priority,
      removeProperty() {margin = ''; priority = '';},
      setProperty(key,value,next) {margin = value; priority = next;}
    };
    document.append(wrapper);
    f.context.getComputedStyle = () => ({marginBottom: base + 'px'});
    f.ui.mount();
    assert.equal(old.parentElement === document.body, example === 'different-toolbar');
    assert.equal(margin, example === 'expected' ? '' : example === 'different-margin' ? '93px' : '60px');
    assert.equal(priority, example === 'expected' ? '' : 'important');
    if (example === 'different-toolbar') {
      assert.equal(old.hasAttribute('id'), true);
      assert.equal(old.getBoundingClientRect().height, height);
    } else {
      // Simulate the stale 2.1.7 interval and fullscreen handlers moving its root back.
      for (const host of [document.body, f.control, document.body]) {
        host.append(old);
        f.ui.mount();
        assert.equal(old.inert, true);
        assert.equal(old.hasAttribute('id'), false);
        assert.equal(old.getBoundingClientRect().height, 0);
      }
    }
  }
});


test('a failed selection leaves the Bilibili picture clear and retains the error in its menu', () => {
  const {context, ui, menu} = fixture();
  const player = new Element('div','bpx-player-container');
  context.document.append(player);
  ui.update({phase:'off',fps:0,error:'Unable to prepare video'});
  assert.equal(player.children.length,0);
  assert.equal(menu.dataset.modeldError,'Unable to prepare video');
  assert.equal(menu.children[0].title,'Unable to prepare video');
  ui.update({phase:'off',fps:0,error:''});
  assert.equal(menu.dataset.modeldError,undefined);
});
