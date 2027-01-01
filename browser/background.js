import{preferences}from'./settings.js';
import {allowedSite,disablePages,enabledSites,isBili,isUniversal,readPart,syncSites,universalOrigins,youtubeOrigin} from './sites.js';
const host='org.csbxd.modeld.browser';
let port = null, next = 0, idleTimer = null;
const pending = new Map(), tabs = new Map();

// A native messaging port keeps the MV3 worker and host alive, including
// after a one-off configuration read. Let Chrome update an idle extension.
function cancelIdle() {
  clearTimeout(idleTimer);
  idleTimer = null;
}
function disconnectWhenIdle() {
  if (!port || tabs.size || pending.size || idleTimer !== null) return;
  const connection = port;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (connection !== port || tabs.size || pending.size) return;
    port = null;
    connection.disconnect();
  }, 15000);
}
function connect() {
  const connection = chrome.runtime.connectNative(host);
  connection.onMessage.addListener(message => {
    if (connection !== port) return;
    const entry = pending.get(message.id);
    if (!entry) return;
    if (!message.ok) {
      entry.reject(Object.assign(Error(message.error?.message || '本机连接失败'), message.error));
    } else if ('data' in message) {
      entry.parts.push(message.data);
      if (message.done) entry.resolve({base64:entry.parts.join(''), bytes:message.bytes});
    } else {
      entry.resolve(message.result);
    }
  });
  connection.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError?.message || '本机插帧服务连接已断开';
    // A late event from an idle disconnect cannot invalidate a newer port.
    if (connection !== port) return;
    cancelIdle();
    port = null;
    for (const entry of pending.values()) entry.reject(Error(error));
    pending.clear();
    // A new host process cannot address the old process's sessions. Drop
    // both local leases even if the tab no longer has a content script.
    for (const [id,state] of tabs) {
      tabs.delete(id);
      releaseLocal(state);
      releaseLocal(state.previous);
      badge(id);
      const target = state.documentId ? {documentId:state.documentId} : {};
      chrome.tabs.sendMessage(id, {type:'modeld.failure',error}, target).catch(() => {});
    }
  });
  return connection;
}
async function native(action, values = {}) {
  cancelIdle();
  if (!port) {
    if (values.session) throw Error('本机插帧服务连接已断开');
    port = connect();
  }
  const id = ++next;
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error('远端处理超时，请重试')), 120000);
      pending.set(id, {resolve, reject, parts:[]});
      port.postMessage({id, action, ...values});
    });
  } finally {
    // Include host errors, timeouts and synchronous postMessage failures.
    clearTimeout(timer);
    pending.delete(id);
    disconnectWhenIdle();
  }
}
const extensionPage=sender=>sender.url?.startsWith(chrome.runtime.getURL(''));
async function page(sender,operation,parameters){
  const target={tabId:sender.tab.id,...(sender.documentId?{documentIds:[sender.documentId]}:{})};
  const dash = operation === 'dash';
  if (!dash || parameters.op === 'start')
    await chrome.scripting.executeScript({target,world:'MAIN',files:[dash ? 'dash.js' : 'page.js']});
  const result=await chrome.scripting.executeScript({target,world:'MAIN',
    func:async(operation,parameters)=>{
      try{
        if (operation === 'dash') {
          const dispatch = window[Symbol.for('org.csbxd.modeld.dash.1')];
          if (!dispatch && parameters.op === 'restore') return {ok:true};
          return {ok:true,value:await dispatch(parameters.op,parameters)};
        }
        return {ok:true,value:await window[Symbol.for('org.csbxd.modeld.page.v2_2_2')][operation](parameters)};
      }
      catch(error){return {ok:false,error:error.message};}
    },args:[operation,parameters??null]});
  const value=result[0]?.result;
  if(!value?.ok)throw Error(value?.error||'无法操作 B 站播放器');return value.value;
}
function releaseLocal(state) {
  if (!state) return;
  clearInterval(state.lease);
  state.cache.clear();
}
async function dispose(state) {
  releaseLocal(state);
  if (state?.created) await native('close', {session:state.created.id}).catch(() => {});
}
function badge(tabId, state) {
  const fps = state?.shown || 0;
  const text = !state ? '' : fps ? String(fps) : '…';
  const title = !state ? 'RIFE 插帧' : fps ? '插帧画面已显示 · ' + fps + ' FPS'
    : state.waiting ? '正在同步或缓冲' : '正在准备插帧，当前显示原画质';
  chrome.action.setBadgeText({tabId,text}).catch(() => {});
  if (state) chrome.action.setBadgeBackgroundColor({tabId,color:fps ? '#087b61' : '#a65d05'})?.catch(() => {});
  chrome.action.setTitle?.({tabId,title})?.catch(() => {});
}
function reportPicture(tabId, state, message) {
  const visible = message.visibleFps;
  if (![0,60,120].includes(visible)) throw Error('无效的显示帧率');
  state.shown = visible;
  state.waiting = !visible;
  const head = tabs.get(tabId);
  if (state === head || state === head?.previous) badge(tabId,state);
  return null;
}
async function stop(tabId) {
  const state = tabs.get(tabId);
  if (!state) return;
  tabs.delete(tabId);
  badge(tabId);
  await Promise.all([dispose(state), dispose(state.previous)]);
  disconnectWhenIdle();
}
function rollback(tabId, state) {
  if (tabs.get(tabId) !== state) return;
  if (state.previous) tabs.set(tabId, state.previous);
  else tabs.delete(tabId);
  badge(tabId, state.previous);
  state.previous = null;
  void dispose(state);
  disconnectWhenIdle();
}
async function open(tabId, sender, message) {
  const targetFps = message.targetFps;
  if (targetFps !== 60 && targetFps !== 120) throw Error('插帧目标须为 60 或 120 FPS');
  const previous = message.replace ? tabs.get(tabId) : null;
  if (message.replace && (!previous?.created || previous.previous ||
      previous.documentId !== sender.documentId || previous.created.id !== message.replace))
    throw Error('原插帧会话已变更');
  // Keep the old lease and its cache alive until a complete replacement
  // range exists. Only one pending replacement per tab is allowed.
  const old = previous ? null : stop(tabId);
  const state = {cache:new Map(),cacheBytes:0,clock:0,paused:true,error:null,
    documentId:sender.documentId,previous};
  cancelIdle();
  tabs.set(tabId, state);
  if (!previous) badge(tabId,state);
  const check = () => {
    if (tabs.get(tabId) !== state) throw Error('已取消插帧');
  };
  try {
    await old;
    check();
    const local = await chrome.storage.local.get('preferences');
    const pref = preferences(local.preferences);
    const source = await page(sender, 'probe', {nativeClock:!!message.nativeClock});
    const output = pref.videoCodec === 'av1'
      ? {video_codec:'av1',target_bitrate_mbps:pref.av1TargetBitrateMbps,max_bitrate_mbps:pref.av1MaxBitrateMbps}
      : {video_codec:'h264',qp:pref.qp};
    let created;
    const deadline = Date.now() + 45000;
    for (;;) {
      check();
      try {
        created = await native('open', {video:source.video,audio:message.nativeClock ? null : source.audio,
          user_agent:source.user_agent,target_fps:targetFps,...output});
        break;
      } catch (error) {
        // A single-slot server cannot open the replacement until we restore
        // native DASH and close the old lease. Let the content script do it.
        if (previous || error.code !== 'session_limit' || !error.retryable || Date.now() >= deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    if (tabs.get(tabId) !== state) {
      await native('close', {session:created.id}).catch(() => {});
      throw Error('已取消插帧');
    }
    state.created = created;
    if (created.manifest?.media?.output_fps !== targetFps)
      throw Error('服务未返回 ' + targetFps + ' FPS，请更新本机组件和服务端');
    if (pref.videoCodec === 'av1' && (created.av1_vbr?.target_bps !== pref.av1TargetBitrateMbps * 1000000 ||
        created.av1_vbr?.max_bps !== pref.av1MaxBitrateMbps * 1000000))
      throw Error('无法确认 AV1 码率，请更新本机组件和服务端');
    state.preferences = pref;
    state.paused = source.paused;
    const renew = () => native('lease', {session:created.id,paused:state.paused})
      .then(() => {state.error = null;}, error => {state.error = error.message;});
    state.lease = setInterval(renew, 10000);
    await renew();
    check();
    return {created, preferences:pref, source:{identity:source.identity,nativeClock:!!message.nativeClock}};
  } catch (error) {
    rollback(tabId, state);
    throw error;
  }
}
async function streamRequest(message, sender) {
  const tabId = sender.tab.id, documentId = sender.documentId;
  const {run} = message;
  if (typeof run !== 'string' || !run || run.length > 64) throw Error('无效的播放请求');
  if (message.type === 'stream.begin') {
    if (![60,120].includes(message.fps)) throw Error('请选择 60 或 120 FPS');
    const last = tabs.get(tabId);
    const previous = last?.stream && !last.previous && last.documentId === documentId &&
      last.run === message.replace ? last : null;
    if (message.replace && !previous) throw Error('原插帧会话已变更');
    const old = previous ? null : stop(tabId);
    const state = {stream:true,run,documentId,previous,site:isUniversal(sender.url)?'universal':'youtube',
      fps:message.fps,cache:new Map(),clock:0,cacheBytes:0};
    tabs.set(tabId,state);
    if (!previous) badge(tabId,state);
    try {
      await old;
      const support = await native('fragment_support').catch(() => null);
      if (!support?.max_bytes) throw Error('请将本机 modeld-browser 更新至 2.3 或以上版本');
      const values = await chrome.storage.local.get('preferences');
      state.preferences = preferences(values.preferences);
      if (tabs.get(tabId) !== state) throw Error('已取消插帧');
      return state.preferences;
    } catch (error) {
      rollback(tabId,state);
      throw error;
    }
  }
  const head = tabs.get(tabId);
  const state = head?.run === run ? head : head?.previous;
  if (!state?.stream || state.run !== run || state.documentId !== documentId)
    throw Error('插帧会话已关闭');
  if (message.type === 'stream.view') return reportPicture(tabId,state,message);
  if (message.type === 'stream.stop') {
    if (head === state) rollback(tabId,state);
    else {head.previous = null;await dispose(state);}
    return null;
  }
  if (message.type === 'stream.show') {
    if (head !== state) throw Error('切换已取消');
    const prior = state.previous;
    state.previous = null;
    reportPicture(tabId,state,{visibleFps:message.visibleFps ?? 0});
    void dispose(prior);
    return null;
  }
  if (message.type === 'stream.release') {
    if (!state.created || message.session !== state.created.id) return null;
    const active = state.created;
    state.created = null;
    state.cache.clear();state.cacheBytes = 0;
    await native('close',{session:active.id}).catch(() => {});
    return null;
  }
  if (message.type !== 'stream.open' || state.created || state.opening) throw Error('分片请求已变更');
  state.opening = true;
  try {
    const part = state.site === 'universal' && message.input ? message.input
      : await readPart(sender,message.src,message.time,message.future);
    const live = () => tabs.get(tabId) === state || tabs.get(tabId)?.previous === state;
    if (!live()) throw Error('已取消插帧');
    if (!part) return null;
    const {start,end,data} = part;
    if (![start,end].every(Number.isFinite) || start < -0.2 || end > 604801 ||
        end - start < .01 || end - start > 16 || typeof data !== 'string' ||
        data.length < 44 || data.length > 22369624) throw Error('视频分段无效');
    const p = state.preferences;
    const encoding = p.videoCodec === 'av1'
      ? {video_codec:'av1',target_bitrate_mbps:p.av1TargetBitrateMbps,max_bitrate_mbps:p.av1MaxBitrateMbps}
      : {video_codec:'h264',qp:p.qp};
    // A 59.94/60 fps source cannot be doubled at the normal 60 fps preset.
    // Only auto-discovered videos promote that preset. An explicit choice in
    // a site's quality menu always means the exact requested output rate.
    if (state.site === 'universal' && !state.started && Number.isInteger(part.samples) &&
        Math.abs(part.samples / (end - start) - 60) < .12) state.fps = 120;
    let created;
    for (let attempt = 0; ; attempt++) {
      if (!live()) throw Error('已取消插帧');
      try {
        created = await native('fragment',{target_fps:state.fps,duration_seconds:end-start,...encoding,data});
        break;
      } catch (cause) {
        if (!cause.retryable || cause.code !== 'session_limit' || attempt >= 4) throw cause;
        await new Promise(resolve => setTimeout(resolve,80 * 2**attempt));
      }
    }
    const media = created.manifest?.media;
    if (!live() || media?.output_fps !== state.fps ||
        !(Math.abs(media.duration_seconds - (end-start)) < .002) ||
        created.mime_type?.includes('mp4a.') || (p.videoCodec === 'av1' &&
          (created.av1_vbr?.target_bps !== p.av1TargetBitrateMbps * 1e6 ||
           created.av1_vbr?.max_bps !== p.av1MaxBitrateMbps * 1e6))) {
      await native('close',{session:created.id}).catch(() => {});
      throw Error('分片已取消或输出参数不符');
    }
    state.created = created;
    state.started = true;
    return {start,end,created};
  } finally {
    state.opening = false;
  }
}
async function route(message,sender){
  const tabId=sender.tab?.id;
  if(message.type==='config.get'){
    const local=await chrome.storage.local.get('preferences');
    return {service:await native('config_get'),preferences:preferences(local.preferences),
      ...(extensionPage(sender) ? {sites:await enabledSites()} : {})};
  }
  if (message.type === 'site.set') {
    if (!extensionPage(sender)) throw Error('仅扩展页可修改网站权限');
    const sites = await syncSites(message);
    if (!message.value) {
      for (const [id,state] of tabs)
        if (state.stream && state.site === message.key) void stop(id);
      await disablePages(message.key);
    }
    return sites;
  }
  if (message.type === 'config.save') {
    if (!extensionPage(sender)) throw Error('仅扩展页可以修改设置');
    const saved = {preferences:preferences(message.preferences)};
    if (message.service !== undefined)
      saved.service = await native('config_save', {value:message.service});
    await chrome.storage.local.set({preferences:saved.preferences});
    return saved;
  }
  if (message.type === 'service.test') {
    if (!extensionPage(sender)) throw Error('仅扩展页可以测试连接');
    return native('health');
  }
  if(message.type==='tab.status'){
    if(!extensionPage(sender))throw Error('无效操作');
    const state=tabs.get(message.tabId);
    const playback=await chrome.tabs.sendMessage(message.tabId,{type:'modeld.status'}).catch(()=>null);
    return {active:!!state,...playback,error:playback?.error||state?.error||null};
  }
  if(message.type==='tab.toggle'){
    if(!extensionPage(sender))throw Error('无效操作');
    const tab=await chrome.tabs.get(message.tabId);
    return chrome.tabs.sendMessage(tab.id,{type:'modeld.toggle'});
  }
  if (!Number.isInteger(tabId)) throw Error('请在视频页使用');
  const bili = isBili(sender.url);
  if (!bili) {
    if (!await allowedSite(sender)) throw Error('请先在扩展小窗启用本站插帧');
    if (message.type.startsWith('stream.')) return streamRequest(message,sender);
    if (!['media.init','media.segment','preferences.get'].includes(message.type)) throw Error('无效的媒体操作');
  }
  if(message.type==='preferences.get'){
    const local=await chrome.storage.local.get('preferences');
    return preferences(local.preferences);
  }
  if(message.type==='page.dash')return page(sender,'dash',message.value);
  if(message.type==='page.probe')return {identity:(await page(sender,'probe',{nativeClock:true})).identity};
  if(message.type==='page.takeover')return page(sender,'takeover',message.value);
  if(message.type==='page.restore')return page(sender,'restore');
  if(message.type==='session.stop'){
    if(tabs.get(tabId)?.documentId===sender.documentId)await stop(tabId);
    return null;
  }
  if (message.type === 'session.open') return open(tabId, sender, message);
  const head = tabs.get(tabId);
  const state = head?.created?.id === message.session ? head : head?.previous;
  if (!state?.created || state.documentId !== sender.documentId || message.session !== state.created.id)
    throw Error('插帧会话已关闭');
  if (message.type === 'session.view') return reportPicture(tabId,state,message);
  if (message.type === 'session.cancelReplacement') {
    // The new native open may still be pending and have no session ID yet.
    if (head.previous === state) rollback(tabId, head);
    return null;
  }
  if (message.type === 'session.commit' || message.type === 'session.abort') {
    if (head !== state || !state.previous) throw Error('切换请求已失效');
    if (message.type === 'session.abort') rollback(tabId, state);
    else {
      const old = state.previous;
      state.previous = null;
      if (message.keepPicture) state.shown = old.shown;
      badge(tabId, state);
      void dispose(old);
    }
    return null;
  }
  if(message.type==='session.pause'){state.paused=Boolean(message.paused);await native('lease',{session:state.created.id,paused:state.paused});return null;}
  if(message.type==='media.init')return native('init',{session:state.created.id});
  if(message.type==='media.segment'){
    const index=message.index;
    if(!Number.isInteger(index)||index<0||index>=state.created.manifest.media.segment_count)throw Error('无效分段位置');
    let entry=state.cache.get(index);
    if(entry){entry.used=++state.clock;return entry.promise;}
    entry={used:++state.clock,bytes:0,promise:null};
    entry.promise=native('segment',{session:state.created.id,index}).then(value=>{
      entry.bytes=value.bytes;state.cacheBytes+=value.bytes;
      while(state.cacheBytes>state.preferences.cacheMiB*1048576){
        const candidates=[...state.cache.entries()].filter(([,e])=>e.bytes>0).sort((a,b)=>a[1].used-b[1].used);
        if(!candidates.length)break;const [key,e]=candidates[0];state.cache.delete(key);state.cacheBytes-=e.bytes;
      }
      return value;
    }).catch(error=>{state.cache.delete(index);throw error;});
    state.cache.set(index,entry);return entry.promise;
  }
  throw Error('未知请求');
}
chrome.runtime.onMessage.addListener((message,sender,reply)=>{
  route(message,sender).then(value=>reply({ok:true,value})).catch(error=>reply({ok:false,error:error.message,code:error.code}));
  return true;
});
chrome.tabs.onRemoved.addListener(tabId=>stop(tabId));
chrome.tabs.onUpdated?.addListener((tabId,change) => {
  const state = tabs.get(tabId);
  if (change.status === 'loading' && state?.stream && change.url &&
      !(state.site === 'universal' ? isUniversal(change.url) : /^https:\/\/www\.youtube\.com\/watch\?/.test(change.url))) stop(tabId);
});
// Chrome dismisses the action popup to show a permission dialog. The
// extension worker must finish the user's opt-in after that popup is gone.
chrome.permissions?.onAdded.addListener(({origins = []}) => {
  if (origins.includes(youtubeOrigin)) syncSites({key:'youtube',value:true}).catch(() => {});
  if (universalOrigins.some(s => origins.includes(s))) syncSites({key:'universal',value:true}).catch(() => {});
});
function refreshPermissions() {
  syncSites().then(enabled => {
    for (const [id,state] of tabs) if (state.stream && !enabled[state.site]) stop(id);
    chrome.tabs.query({}).then(all => {
      for (const t of all) chrome.tabs.sendMessage(t.id,{type:'modeld.permissions',enabled}).catch(() => {});
    });
  }).catch(() => {});
}
chrome.permissions?.onRemoved.addListener(({origins = []}) => {
  // Dropping wildcard access can briefly clear a narrower YouTube grant.
  // Allow the popup's same-click request to settle before tearing down its
  // already-open player. Site requests still check actual permissions.
  if (origins.some(origin => universalOrigins.includes(origin))) setTimeout(refreshPermissions,350);
  else refreshPermissions();
});
chrome.runtime.onStartup?.addListener(() => syncSites().catch(() => {}));
chrome.runtime.onInstalled.addListener(async details=>{
  const values=await chrome.storage.local.get('preferences');
  if(!values.preferences)await chrome.storage.local.set({preferences:preferences()});
  await chrome.storage.local.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'});
  if (chrome.permissions) await syncSites();
  const existing=await chrome.tabs.query({url:['https://www.bilibili.com/video/*','https://www.bilibili.com/bangumi/play/*','https://m.bilibili.com/video/*']});
  await Promise.allSettled(existing.map(async tab=>{
    if(details?.reason==='update')await page({tab},'migrate').catch(()=>{});
    await chrome.scripting.executeScript({target:{tabId:tab.id},files:['quality.js','content.js']});
  }));
});
