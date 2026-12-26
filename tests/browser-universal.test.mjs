import assert from 'node:assert/strict';
import fs from 'node:fs';
import {setImmediate} from 'node:timers/promises';
import {test} from 'node:test';
import vm from 'node:vm';

const code = fs.readFileSync(new URL('../browser/universal.js', import.meta.url), 'utf8');

function environment({host = 'player.example', frame = false, open, close} = {}) {
  let now = 0, index = 0, io;
  const timers = new Map(), elements = new Set(), history = [], idle = new Map();
  const window = new EventTarget();
  window.top = frame ? {} : window;
  function scope(props) {
    return Object.assign(new EventTarget(), {
      isConnected: true, children: [], firstElementChild:true,
      querySelectorAll(selector) {
        return selector === '*' ? this.children : this.children.filter(child=>selector.split(',').includes(child.localName));
      },
      insert(item) { this.children.push(item); this.observe?.([{addedNodes:[item]}]); }
    }, props);
  }
  const document = scope({nodeType:9, defaultView:window});
  function element(localName, root = document, props = {}) {
    const attrs = new Map();
    return {
      nodeType: 1, localName, ownerDocument: root.ownerDocument || root,
      isConnected: true, id:'', className:'', getRootNode: () => root,
      hasAttribute: name => attrs.has(name), getAttribute: name => attrs.get(name),
      setAttribute: (name, value = '') => attrs.set(name, value),
      getBoundingClientRect() {return {width:this.width, height:this.height};},
      checkVisibility() { return this.visible !== false; },
      ...props
    };
  }
  function video(id, values = {}, root = document) {
    const v = element('video', root, {
      width:720, height:405, videoWidth:1280, videoHeight:720,
      currentSrc:'https://media.example/'+id+'.mp4', readyState:4, playbackRate:1,
      currentTime:12, controls:true, muted:false, volume:1, duration:180, id, ...values
    });
    elements.add(v);
    root.insert(v);
    return v;
  }
  class IntersectionObserver {
    constructor(callback) { this.callback = callback; this.observed = new Set(); io = this; }
    observe(target) { this.observed.add(target); this.update(target); }
    update(target, rect = target.getBoundingClientRect()) {
      this.callback([{target, isIntersecting:!!rect, boundingClientRect:target.getBoundingClientRect(), intersectionRect:rect}]);
    }
    unobserve(target) { this.observed.delete(target); }
    disconnect() { this.observed.clear(); }
  }
  class MutationObserver {
    constructor(fn) {this.fn = fn;}
    observe(root) {this.root=root; root.observe=this.fn;}
    disconnect() {delete this.root.observe;}
  }
  const context = vm.createContext({
    window, document, URL, AbortController, MutationObserver, IntersectionObserver,
    innerWidth:1280, innerHeight:720, performance:{now:() => now},
    location:{hostname:host, protocol:'https:', origin:'https://'+host},
    requestIdleCallback(fn) {idle.set(++index, fn); return index;},
    cancelIdleCallback(key) {idle.delete(key);},
    setTimeout(fn, delay) {timers.set(++index,{fn, time:now+delay}); return index;},
    clearTimeout(key) {timers.delete(key);}
  });
  vm.runInContext(code, context);
  const detector = context.modeldUniversal((v, options) => {
    history.push(['open', v.id, options.kind]);
    options.signal.addEventListener('abort', () => history.push(['abort',v.id]));
    return open?.(v, options);
  }, (v, reason) => {
    history.push(['close', v.id, reason]);
    return close?.(v, reason);
  });
  async function tick(ms) {
    const end = now + ms;
    function advance(to) {
      for (const v of elements) if (!v.paused && !v.stalled) v.currentTime += (to - now) * v.playbackRate / 1000;
      now = to;
    }
    for (;;) {
      const item = [...timers].sort((a,b) => a[1].time - b[1].time)[0];
      if (!item || item[1].time > end) break;
      timers.delete(item[0]);
      advance(item[1].time);
      item[1].fn();
      await setImmediate();
    }
    advance(end);
    await setImmediate();
  }
  return {detector, video, tick, history, scope, document, window, element, timers, idle,
    intersection: (v, rect) => io.update(v, rect)};
}

test('discovery is dormant before mount and never runs on dedicated sites or in a nested frame', async () => {
  for (const opts of [{host:'www.bilibili.com'}, {host:'m.bilibili.com'}, {host:'youtube.com'},
    {host:'www.youtube-nocookie.com'}, {host:'music.youtube.com.'}, {host:'youtu.be'}, {frame:true}]) {
    const t = environment(opts);
    t.video('film');
    t.detector.mount();
    await t.tick(10000);
    assert.equal(t.timers.size, 0);
    assert.deepEqual(t.history, []);
  }
  const t = environment({host:'notyoutube.com'});
  t.video('film');
  await t.tick(10000);
  assert.deepEqual(t.history, []);
  t.detector.mount();
  t.detector.mount();
  await t.tick(1000);
  assert.deepEqual(t.history, [['open','film','url']]);
});

test('only a progressing main video can activate, after settling', async () => {
  const t = environment();
  const v = t.video('film', {stalled:true});
  t.detector.mount();
  await t.tick(2000);
  assert.equal(t.detector.current(), null);
  v.stalled=false;
  await t.tick(750);
  assert.equal(t.detector.current(), v);
  v.paused=true;
  await t.tick(120000);
  assert.equal(t.detector.current(), v);
  v.paused=false;
  await t.tick(1000);
  assert.equal(t.history.length,1);
  await t.detector.stop();
  assert.equal(t.timers.size,0);
  assert.equal(t.document.observe, undefined);
  assert.deepEqual(t.history.slice(1), [['abort','film'],['close','film','stop']]);
});

test('ignore live, protected, credentialed, camera, hidden, unsupported and preview elements', async () => {
  const t = environment();
  for (const props of [{duration:Infinity}, {duration:NaN}, {duration:4}, {mediaKeys:{}},
    {srcObject:{}}, {currentSrc:'https://user:pass@media.example/v.mp4'},
    {currentSrc:'blob:https://different.example/id'}, {currentSrc:'data:video/mp4;base64,AA=='},
    {currentSrc:'file:///secret'}, {currentSrc:''}, {visible:false}, {width:140,height:80},
    {muted:true, controls:false, loop:true}, {muted:true,controls:false,duration:30},
    {className:'player-preview'}, {className:'vjs-ad-playing'}, {className:'video-preroll'},
    {videoWidth:3840}, {videoHeight:721}, {readyState:0}, {ended:true}, {paused:true}]) t.video('excluded',props);
  for (const [name,value] of [['data-modeld-output',''],['data-live','true'],['data-ad','true'],['data-ad-slot','hero']])
    t.video('excluded').setAttribute(name,value);
  t.detector.mount();
  await t.tick(2000);
  assert.deepEqual(t.history,[]);
  const v = t.video('eligible',{videoWidth:1080,videoHeight:1920,currentSrc:'blob:https://player.example/id'});
  await t.tick(400);
  assert.equal(t.detector.current(), null);
  await t.tick(300);
  assert.equal(t.detector.current(), v);
  assert.deepEqual(t.history, [['open','eligible','blob']]);
});

test('visible area, playback and hysteresis select one primary without thrashing on scroll', async () => {
  const t = environment();
  const side = t.video('sidebar', {width:510,height:320,muted:true});
  const movie = t.video('film');
  t.detector.mount();
  await t.tick(1000);
  assert.equal(t.detector.current(), movie);
  side.muted=false;side.width=760;side.height=430;
  t.intersection(side);
  await t.tick(1200);
  assert.equal(t.history.length, 1);
  t.intersection(movie,null);
  await t.tick(230);
  t.intersection(movie);
  await t.tick(700);
  assert.equal(t.history.length, 1);
  movie.paused=true;
  await t.tick(1600);
  assert.equal(t.detector.current(), side);
  t.intersection(side,null);
  await t.tick(1400);
  assert.equal(t.detector.current(),null);
  assert.deepEqual(t.history.at(-1), ['close','sidebar','hidden']);
});

test('open shadow trees, same-origin frames and detached documents share a single lease', async () => {
  const t = environment();
  const host=t.element('custom-player');
  const shadow=host.shadowRoot=t.scope({ownerDocument:t.document,nodeType:11,host});
  const frame=t.element('iframe',shadow);
  shadow.insert(frame);
  const frameDoc=frame.contentDocument=t.scope({nodeType:9,defaultView:{frameElement:frame}});
  const v=t.video('inner', {}, frameDoc);
  t.document.insert(host);
  t.detector.mount();
  await t.tick(1000);
  assert.equal(t.detector.current(),v);
  frame.contentDocument=null;
  await t.tick(700);
  assert.equal(t.detector.current(),null);
  assert.equal(frameDoc.observe,undefined);
  assert.deepEqual(t.history.at(-1),['close','inner','removed']);
});

test('an encrypted event cancels the current request until a fresh source is loaded', async () => {
  const t = environment();
  const v = t.video('film');
  t.detector.mount();
  await t.tick(1000);
  function emit(type) {
    const event=new Event(type);
    Object.defineProperty(event,'target',{value:v});
    t.document.dispatchEvent(event);
  }
  emit('encrypted');
  assert.equal(t.detector.current(),null);
  await t.tick(2000);
  assert.equal(t.history.length,3);
  emit('emptied');
  v.currentSrc='https://media.example/new.mp4';
  await t.tick(1000);
  assert.equal(t.detector.current(),v);
});

test('dismiss and failed opens suppress only the same source, including manual remounts', async () => {
  const t=environment({open:v=>{if(v.reject)throw Error('unsupported');}});
  const v=t.video('film', {reject:true});
  t.detector.mount();
  await t.tick(4500);
  assert.deepEqual(t.history,[['open','film','url'],['abort','film'],['close','film','failed']]);
  v.reject=false;v.currentSrc='https://media.example/other.mp4';
  await t.tick(1600);
  assert.equal(t.detector.current(),v);
  await t.detector.dismiss();
  await t.tick(3000);
  assert.equal(t.detector.current(),null);
  await t.detector.stop();
  t.detector.mount();
  await t.tick(1600);
  assert.equal(t.detector.current(),null);
  v.currentSrc='https://media.example/third.mp4';
  await t.tick(1600);
  assert.equal(t.detector.current(),v);
});

test('replacing a pending activation aborts immediately, awaits the close, and ignores old rejection', async () => {
  let failed, resolved;
  const opening=new Promise((_, reject)=>{failed=reject;});
  const closing=new Promise(resolve=>{resolved=resolve;});
  const t=environment({open:v=>v.id==='previous'?opening:true, close:()=>closing});
  const first=t.video('previous');
  t.detector.mount();
  await t.tick(800);
  first.isConnected=false;
  const second=t.video('next');
  await t.tick(1600);
  assert.deepEqual(t.history,[['open','previous','url'],['abort','previous'],['close','previous','removed']]);
  resolved();
  await setImmediate();
  await t.tick(1200);
  assert.equal(t.detector.current(),second);
  failed(Error('stale'));
  await setImmediate();
  assert.equal(t.detector.current(),second);
  assert.deepEqual(t.history.at(-1),['open','next','url']);
});

test('a background tab releases playback and resumes discovery on visibility change', async () => {
  const t = environment();
  const v = t.video('film');
  t.detector.mount();
  await t.tick(1000);
  t.document.hidden=true;
  t.document.dispatchEvent(new Event('visibilitychange'));
  await t.tick(20000);
  assert.equal(t.detector.current(),null);
  assert.equal(t.timers.size,0);
  assert.equal(t.document.observe,undefined);
  t.document.hidden=false;
  t.document.dispatchEvent(new Event('visibilitychange'));
  await t.tick(1000);
  assert.equal(t.detector.current(),v);
});

test('resizing and entering fullscreen use current dimensions even if intersection stays at 100%', async () => {
  const t = environment();
  const v = t.video('film', {width:240,height:135});
  t.detector.mount();
  await t.tick(1000);
  assert.equal(t.detector.current(),v);
  v.width=1280;v.height=720;
  t.document.fullscreenElement=v;
  t.document.dispatchEvent(new Event('fullscreenchange'));
  await t.tick(2500);
  assert.equal(t.detector.current(),v);
  assert.equal(t.history.length,1);
});

test('long feeds defer shadow-root discovery in batches and release unfinished work when disabled', async () => {
  const t=environment();
  for (let i=0;i<1100;i++) t.document.insert(t.element('span'));
  const host=t.element('custom-player');
  const shadow=host.shadowRoot=t.scope({ownerDocument:t.document,nodeType:11,host});
  const film=t.video('film',{},shadow);
  t.document.insert(host);
  t.detector.mount();
  assert.equal(t.idle.size,1);
  await t.detector.stop();
  assert.equal(t.idle.size,0);
  t.detector.mount();
  let batches=0;
  while (t.idle.size) {
    const [key, callback]=t.idle.entries().next().value;
    t.idle.delete(key);
    callback({timeRemaining:()=>0});
    assert(++batches<10);
  }
  assert(batches>1);
  await t.tick(1000);
  assert.equal(t.detector.current(),film);
});

test('manual restart after dismissal reclaims a paused movie and observes its lifecycle', async () => {
  const t=environment();
  const v=t.video('film');
  t.detector.mount();
  await t.tick(900);
  await t.detector.dismiss();
  v.paused=true;
  await t.tick(2000);
  assert.equal(t.detector.current(),null);
  assert.equal(t.detector.candidate(),v);
  assert.equal(await t.detector.resume(),true);
  assert.equal(await t.detector.resume(v),true);
  assert.equal(t.detector.current(),v);
  assert.equal(t.history.filter(x=>x[0]==='open').length,2);
  t.document.hidden=true;
  t.document.dispatchEvent(new Event('visibilitychange'));
  await t.tick(1000);
  assert.equal(t.detector.current(),null);
  assert.equal(await t.detector.resume(v),false);
  assert.deepEqual(t.history.at(-1),['close','film','hidden']);
  t.document.hidden=false;
  t.document.dispatchEvent(new Event('visibilitychange'));
  v.paused=false;
  await t.tick(900);
  assert.equal(t.detector.current(),v);
});

test('manual restart rechecks the source after close and declines hidden or stale candidates', async () => {
  let resolve;
  const closing=new Promise(done=>{resolve=done;});
  const t=environment({close:()=>closing});
  const v=t.video('film');
  t.detector.mount();
  await t.tick(900);
  const dismissed=t.detector.dismiss();
  const retry=t.detector.resume(v);
  v.currentSrc='https://media.example/new.mp4';
  resolve();
  await dismissed;
  assert.equal(await retry,false);
  v.mediaKeys={};
  assert.equal(t.detector.candidate(),null);
  assert.equal(await t.detector.resume(v),false);
  const cover=t.video('card',{className:'video-preview'});
  assert.equal(await t.detector.resume(cover),false);
  const next=t.video('main');
  assert.equal(t.detector.candidate(),next);
  assert.equal(await t.detector.resume(next),true);
  t.intersection(next,null);
  await t.tick(1400);
  assert.equal(t.detector.current(),null);
});

test('manual retry explicitly attempts a previously rejected movie only once', async () => {
  const t=environment({open:()=>false});
  const v=t.video('film');
  t.detector.mount();
  await t.tick(1000);
  assert.equal(t.detector.current(),null);
  assert.equal(await t.detector.resume(v),false);
  await t.tick(3500);
  assert.equal(t.history.filter(x=>x[0]==='open').length,2);
  await t.detector.stop();
  assert.equal(t.detector.candidate(),null);
});

test('the popup can explain why a visible film is not a candidate without returning a URL',async()=>{
  for (const [props,text] of [[{mediaKeys:{}},/受保护/],[{duration:Infinity},/直播/],
    [{duration:3},/8 秒/],[{videoWidth:3840},/1080p/],[{ended:true},/已结束/],[{paused:true},/等待视频播放/]]) {
    const e = environment();
    e.video('do-not-disclose',props);
    e.detector.mount();
    await e.tick(840);
    assert.match(e.detector.explain(),text);
    assert(!e.detector.explain().includes('do-not-disclose'));
    await e.detector.stop();
  }
});
