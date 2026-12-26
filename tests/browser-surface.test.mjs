import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

function fixture(options={}) {
  const observer = class {observe() {} disconnect() {}};
  let raf, frame, root, tick = 0, invalidated = 0;
  const win = Object.assign(new EventTarget(), {
    ResizeObserver:observer, MutationObserver:observer, performance:{now:() => tick},
    requestAnimationFrame(fn) {raf = fn;return 1;}, cancelAnimationFrame() {raf = null;},
    setTimeout,clearTimeout, getComputedStyle() {return {display:'block',visibility:'visible',objectFit:'contain'};}
  });
  const picture = Object.assign(new EventTarget(), {
    style:{}, currentTime:15, duration:80, playbackRate:1, readyState:4, videoWidth:640, videoHeight:360,
    paused:true, seeking:false,
    requestVideoFrameCallback(fn) {frame = fn;return 1;}, cancelVideoFrameCallback() {frame = null;},
    async play() {this.paused = false;},pause() {this.paused = true;},
    load(){},removeAttribute(){}
  });
  const doc = Object.assign(new EventTarget(), {
    defaultView:win,
    createElement(tag) {
      if (tag === 'video') return picture;
      return {style:{},dataset:{},setAttribute(){},attachShadow:() => ({append(){}}),
        remove(){this.isConnected = false;}};
    }
  });
  const clock = Object.assign(new EventTarget(), {
    ownerDocument:doc,isConnected:true, parentNode:{},currentTime:15,playbackRate:2,
    readyState:4,paused:false,muted:false,volume:0.65,src:'blob:site-native',
    clientWidth:900,clientHeight:508,offsetTop:18,offsetLeft:12,clientTop:0,clientLeft:0,
    after(el){el.parentNode=this.parentNode;el.isConnected=true;root=el;}
  });
  const world = {Event,AbortController};
  vm.runInNewContext(readFileSync(new URL('../browser/surface.js',import.meta.url),'utf8'),world);
  const surface = world.modeldVideoSurface(clock,{...options,invalid(){invalidated++;}});
  return {clock,picture,root,surface,doc,frame(t = tick, n){tick=t;frame(tick,{mediaTime:picture.currentTime,presentationTime:t,presentedFrames:n});},
    next(){tick += 400;raf(tick);}, invalid:()=>invalidated, released:()=>!raf&&!frame&&!root.isConnected};
}
test('native picture stays visible until a synchronized frame, then continues through stalls, seeks and close',async()=>{
  const f = fixture(), {clock,picture,root,surface} = f;
  const started = surface.start();
  assert.match(root.style.cssText,/opacity:0/);
  assert(picture.muted && picture.playsInline && !picture.paused);
  f.frame();
  await started;
  assert.equal(root.style.opacity,'1');
  assert.equal(root.style.width,'900px');
  assert.equal(picture.playbackRate,2);
  picture.readyState = 1;
  picture.dispatchEvent(new Event('waiting'));
  assert(!surface.visible);
  picture.readyState = 4;
  clock.currentTime = 41;
  clock.seeking = true;
  clock.dispatchEvent(new Event('seeking'));
  assert.equal(picture.currentTime,41);
  clock.seeking = false;
  f.frame();
  assert(surface.visible);
  assert.equal(clock.src,'blob:site-native');
  assert.deepEqual([clock.volume,clock.muted,clock.paused,clock.playbackRate],[.65,false,false,2]);
  surface.destroy();surface.destroy();
  assert(f.released());
  clock.dispatchEvent(new Event('emptied'));
  assert.equal(f.invalid(),0);
});
test('paused handoff and resuming follow the site clock without waiting for a second decoded frame',async()=>{
  const f = fixture(), {clock,picture,surface}=f;
  clock.paused=true;
  await surface.start();
  assert(surface.visible && picture.paused);
  clock.paused=false;
  clock.dispatchEvent(new Event('playing'));
  assert(!picture.paused);
  picture.currentTime-=0.042;
  f.next();
  assert(picture.playbackRate > 2 && picture.playbackRate <= 2.065);
  assert.equal(clock.playbackRate,2);
  picture.currentTime=12;
  f.next();
  assert.equal(picture.currentTime,clock.currentTime);
  assert(!surface.visible);
  f.frame();
  assert(surface.visible);
  surface.destroy();
});
test('native source and encrypted changes relinquish the picture without touching the site', async()=>{
  const f=fixture();
  const started=f.surface.start();
  f.clock.dispatchEvent(new Event('encrypted'));
  f.clock.dispatchEvent(new Event('emptied'));
  assert.equal(f.invalid(),2);
  f.surface.destroy();
  await started;
  assert(f.released());
});

test('compositor rate counts only visible submissions, and resets on pauses, stalls and visibility changes', async () => {
  const f=fixture();
  const started = f.surface.start();
  f.frame(0,0);
  await started;
  assert.equal(f.surface.presentedFps,null);
  for(let i=1;i<=11;i++) f.frame(i*200,i*12);
  assert.equal(f.surface.presentedFps,60);
  f.clock.paused = true;
  f.clock.dispatchEvent(new Event('pause'));
  assert.equal(f.surface.presentedFps,null);
  f.clock.paused = false;
  f.clock.dispatchEvent(new Event('playing'));
  for(let i=1;i<=11;i++) f.frame(2200+i*200,132+i*24);
  assert.equal(f.surface.presentedFps,120);
  f.doc.hidden = true;
  f.doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(f.surface.visible,false);
  assert.equal(f.surface.presentedFps,null);
  f.doc.hidden = false;
  f.doc.dispatchEvent(new Event('visibilitychange'));
  f.frame(6000,500);
  assert.equal(f.surface.presentedFps,null);
  f.surface.destroy();
});

test('a delayed decoder waits at a future keyframe instead of seeking into the same GOP',async () => {
  const f = fixture({nextFrame: t => Math.ceil(t/2)*2});
  f.clock.playbackRate = 1;
  const play = f.surface.start();
  f.frame();
  await play;
  f.clock.currentTime = 15.7;
  f.next();
  assert(!f.surface.visible);
  assert(f.picture.paused);
  assert(Math.abs(f.picture.currentTime-16.001) < .001);
  f.frame();
  f.next();
  assert(f.picture.paused);
  assert.equal(f.clock.currentTime,15.7);
  f.clock.currentTime = 16;
  f.next();
  assert(!f.picture.paused);
  assert(f.surface.visible);
  f.surface.destroy();
});
