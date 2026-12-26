import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {allowedSite,enabledSites,readPart,syncSites,youtubeOrigin,isUniversal,universalOrigins} from '../browser/sites.js';

function fixture(t) {
  const granted = new Set();
  const scripts = new Map();
  const local = {};
  let executed;
  globalThis.chrome = {
    permissions:{async contains({origins}) {return origins.every(o=>granted.has(o));}},
    storage:{local:{
      async get() {return {...local};},
      async set(values) {Object.assign(local,values);}
    }},
    scripting:{
      async getRegisteredContentScripts() {return [...scripts.values()];},
      async registerContentScripts(entries) {
        for (const item of entries) {assert(!scripts.has(item.id));scripts.set(item.id,item);}
      },
      async updateContentScripts(entries) {
        for (const item of entries) {assert(scripts.has(item.id));scripts.set(item.id,item);}
      },
      async unregisterContentScripts({ids}) {for(const id of ids) scripts.delete(id);},
      async executeScript(options) {executed = options;return [{result:{start:3,end:5}}];}
    }
  };
  t.after(()=>{delete globalThis.chrome;});
  return {granted,scripts,local,executed:()=>executed};
}
const sender = {tab:{id:44},frameId:0,documentId:'watch1',url:'https://www.youtube.com/watch?v=demo'};

test('YouTube is optional, revocable, registered before the player and limited to approved documents',async t=>{
  const {granted,scripts} = fixture(t);
  const manifest = JSON.parse(fs.readFileSync(new URL('../browser/manifest.json',import.meta.url)));
  assert(!manifest.host_permissions.includes(youtubeOrigin));
  assert(!manifest.content_scripts.some(spec => spec.matches.includes(youtubeOrigin)));
  await syncSites();assert.equal(scripts.size,0);
  await assert.rejects(syncSites({key:'youtube',value:true}),/授权/);
  assert.equal(await allowedSite(sender),false);
  granted.add(youtubeOrigin);
  await Promise.all([syncSites({key:'youtube',value:true}),syncSites()]);
  assert.equal(scripts.size,2);
  assert.deepEqual(scripts.get('modeld-youtube').matches,[youtubeOrigin]);
  assert.equal(scripts.get('modeld-youtube-capture').world,'MAIN');
  assert.equal(scripts.get('modeld-youtube-capture').runAt,'document_start');
  assert.deepEqual(scripts.get('modeld-youtube-capture').js,['fragments.js','capture.js']);
  assert.equal(await allowedSite(sender),true);
  assert.equal(await allowedSite({...sender,frameId:3}),false);
  assert.equal(await allowedSite({...sender,url:'https://example.org/'}),false);
  granted.clear();
  assert.equal((await enabledSites()).youtube,false);
  assert.equal(await allowedSite(sender),false);
  await syncSites();
  assert.equal(scripts.size,0);
});

test('only a same-origin buffered video may supply a window and only from its originating document',async t=>{
  const f=fixture(t);
  for (const src of ['file:///video.mp4','https://example.org/video.mp4','blob:https://example.org/a'])
    await assert.rejects(readPart(sender,src,1,true),/无效/);
  assert.equal(f.executed(),undefined);
  const src='blob:https://www.youtube.com/video';
  assert.deepEqual(await readPart(sender,src,3.1,false),{start:3,end:5});
  assert.deepEqual(f.executed().target,{tabId:44,documentIds:['watch1']});
  assert.deepEqual(f.executed().args,[src,3.1,false]);
});

test('generic discovery excludes dedicated players and local names, and both integrations can coexist',async t=>{
  const {granted,scripts} = fixture(t);
  for (const host of ['www.bilibili.com','bilibili.com','m.youtube.com','www.youtube.com','youtu.be',
    'youtube-nocookie.com','localhost','127.0.0.1','192.168.1.1','[::1]','server','media.lan','video.home.arpa'])
    assert(!isUniversal('https://'+host+'/watch'));
  assert(isUniversal('https://watch.example.org/videos/32'));
  granted.add(youtubeOrigin);
  await syncSites({key:'youtube',value:true});
  for (const origin of universalOrigins) granted.add(origin);
  await syncSites({key:'universal',value:true});
  assert.equal(scripts.size,4);
  assert(scripts.get('modeld-universal').excludeMatches.includes('*://*.youtube.com/*'));
  assert.equal(scripts.get('modeld-universal').world,'ISOLATED');
  assert.deepEqual(scripts.get('modeld-universal').js,['direct.js','universal.js','surface.js','stream.js']);
  assert(scripts.get('modeld-universal-capture').allFrames);
  assert(await allowedSite({...sender,url:'https://watch.example.org/videos/32'}));
  await syncSites({key:'youtube',value:false});
  assert.equal(await allowedSite(sender),false);
  assert.equal(scripts.size,2);
});

test('upgrading a registered generic player drops the old floating indicator and preserves the site grant',async t=>{
  const {granted,scripts,local}=fixture(t);
  for(const origin of universalOrigins) granted.add(origin);
  local.sites = {universal:true};
  scripts.set('modeld-universal',{id:'modeld-universal',js:['direct.js','universal.js','surface.js','indicator.js','stream.js']});
  await syncSites();
  assert.equal(local.sites.universal,true);
  assert.deepEqual(scripts.get('modeld-universal').js,['direct.js','universal.js','surface.js','stream.js']);
  assert.deepEqual(scripts.get('modeld-universal-capture').js,['fragments.js','capture.js']);
  assert.equal(scripts.size,2);
});
