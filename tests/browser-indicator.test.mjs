import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../browser/indicator.js',import.meta.url),'utf8');
const live = {
  phase:'on', effective:true, visibleFps:60, fps:60, sourceFps:30, outputFps:60, paused:false
};

function fixture(t) {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const hosts = new Set();
  let observers = 0;
  function element() {
    return Object.assign(new EventTarget(),{
      style:{}, dataset:{}, children:[],
      setAttribute(name,value) {this[name] = value;},
      attachShadow() {return this.shadowRoot = element();},
      append(...nodes) {this.children.push(...nodes);},
      remove() {hosts.delete(this);}
    });
  }
  const win = Object.assign(new EventTarget(),{
    performance:{now:()=>Date.now()}, setTimeout, clearTimeout,
    getComputedStyle:()=>({display:'block',visibility:'visible',position:'static',zIndex:'auto'}),
    ResizeObserver:class {
      observe() {observers++;}
      disconnect() {observers--;}
    }
  });
  const doc = Object.assign(new EventTarget(),{defaultView:win,createElement:element});
  function movie() {
    return Object.assign(element(),{
      isConnected:true, ownerDocument:doc, parentNode:element(), getRootNode:()=>doc,
      paused:false, volume:.47, playbackRate:1.5, currentTime:10,
      clientWidth:800, clientHeight:450, clientLeft:0, clientTop:0, offsetLeft:27, offsetTop:22,
      getBoundingClientRect:()=>({left:0,top:0,right:800,bottom:450}),
      after(node) {hosts.add(node);node.parentNode=this.parentNode;}
    });
  }
  const world={Event,AbortController};
  vm.runInNewContext(source,world);
  const indicator = world.modeldIndicator(), v=movie();
  const host=()=>[...hosts][0];
  const chip=()=>host().shadowRoot.children[0];
  const text=()=>chip().children.slice(1).map(node=>node.textContent).join(' ');
  const shown=()=>host()?.style.display==='block';
  const move=(which=v, type='pointermove')=>which.parentNode.dispatchEvent(
    Object.assign(new Event(type),{clientX:40,clientY:60}));
  const update=patch=>indicator.update(v,{...live,...patch});
  t.after(()=>{indicator.destroy();assert.equal(observers,0);assert.equal(hosts.size,0);});
  return {indicator,v,doc,win,host,chip,text,shown,move,movie,update,hosts};
}

test('only the visible output announces success, including a rate change that is still staging', t=>{
  const {update,host,text,shown,hosts,v}=fixture(t);
  update({phase:'opening',effective:false,visibleFps:0});
  assert(shown());
  assert.equal(text(),'准备插帧 原画质');
  update({});
  assert.equal(text(),'插帧中 30 → 60 FPS');
  assert.equal(host().dataset.state,'live');
  assert(host().inert && host()['aria-hidden']==='true');
  assert.match(host().style.cssText,/pointer-events:none/);
  update({phase:'opening',fps:120,outputFps:120});
  assert.equal(text(),'插帧中 30 → 60 FPS');
  update({visibleFps:120,fps:120,sourceFps:60000/1001,outputFps:120000/1001});
  assert.equal(text(),'插帧中 59.94 → 119.88 FPS');
  update({paused:true});
  assert.equal(text(),'插帧已暂停 60 FPS');
  assert.equal(hosts.size,1);
  assert.deepEqual([v.paused,v.volume,v.playbackRate,v.currentTime],[false,.47,1.5,10]);
});

test('native fallback removes stale FPS immediately and coalesces short disruptions',t=>{
  const {update,text,shown,host}=fixture(t);
  update({});
  update({phase:'buffering',effective:false});
  assert(!shown());
  assert(!text().includes('FPS'));
  t.mock.timers.tick(200);
  update({});
  t.mock.timers.tick(119);
  assert(!shown());
  t.mock.timers.tick(1);
  assert(shown());
  assert.equal(host().dataset.state,'live');
  update({effective:false});
  t.mock.timers.tick(320);
  assert.equal(text(),'正在同步 原画质');
  assert(shown());
  update({phase:'off',effective:false,error:'https://example.invalid/?token=secret',detail:'private'});
  assert.equal(text(),'插帧未生效 原画质');
  update({phase:'off'});
  assert.equal(text(),'插帧已关闭 原画质');
});

test('the timer expires even with repeated metrics, and a pointer or tap can recall the cue',t=>{
  const {update,move,shown}=fixture(t);
  update({});
  t.mock.timers.tick(1600);
  update({presentedFps:58,dropped:7});
  t.mock.timers.tick(1000);
  assert(!shown());
  move();
  assert(shown());
  t.mock.timers.tick(2800);
  assert(!shown());
  move(undefined,'pointerdown');
  assert(shown());
});

test('a compact player, captions, fullscreen and picture-in-picture preserve the host controls',t=>{
  const {doc,win,chip,host,v,text,update,shown}=fixture(t);
  v.clientWidth=192;v.clientHeight=108;
  update({fps:120,visibleFps:120,sourceFps:59.94,outputFps:119.88});
  assert.equal(text(),'插帧中 119.88 FPS');
  assert.equal(chip().style.top,'8px');
  v.clientWidth=900;v.clientHeight=540;
  win.dispatchEvent(new Event('resize'));
  assert.equal(host().style.width,'900px');
  assert.equal(chip().style.bottom,'92px');
  v.textTracks=[{mode:'showing'}];
  win.dispatchEvent(new Event('resize'));
  assert.equal(chip().style.top,'8px');
  doc.fullscreenElement=v;
  doc.dispatchEvent(new Event('fullscreenchange'));
  assert(!shown());
  doc.fullscreenElement=v.parentNode;
  doc.dispatchEvent(new Event('fullscreenchange'));
  assert(shown());
  doc.pictureInPictureElement=v;
  v.dispatchEvent(new Event('enterpictureinpicture'));
  assert(!shown());
  doc.pictureInPictureElement=null;
  v.dispatchEvent(new Event('leavepictureinpicture'));
  assert(shown());
});

test('switching videos, reparenting, null and repeated teardown leave no observers or stale cues',t=>{
  const {indicator,host,hosts,movie,update,v}=fixture(t);
  update({});
  const old=host();
  v.parentNode=new EventTarget();
  update({});
  assert.notEqual(host(),old);
  const next=movie();
  indicator.update(next,live);
  assert.equal(hosts.size,1);
  assert.equal(host().parentNode,next.parentNode);
  indicator.update(next,{phase:'buffering'});
  indicator.update(null);
  t.mock.timers.tick(3000);
  assert.equal(hosts.size,0);
  next.isConnected=false;
  indicator.update(next,live);
  assert.equal(hosts.size,0);
  indicator.destroy();
  indicator.destroy();
});
