// Optional player integrations never expand required installation access.
export const youtubeOrigin = 'https://www.youtube.com/*';
export const universalOrigins = ['https://*/*','http://*/*'];
export const isYoutube = url => /^https:\/\/www\.youtube\.com\//.test(url || '');
export const isBili = url => /^https:\/\/(?:www|m)\.bilibili\.com\//.test(url || '');
const dedicated = ['bilibili.com','bilibili.tv','b23.tv','youtube.com','youtu.be','youtube-nocookie.com'];
export function isUniversal(url) {
  try {
    const page = new URL(url);
    const host = page.hostname.replace(/\.+$/, '');
    return ['http:', 'https:'].includes(page.protocol) && host.includes('.') && !page.username && !page.password &&
      !/^[\d.]+$|:|(?:^|\.)(?:localhost|local|internal|intranet|lan|home|corp|localdomain|home\.arpa)$/i.test(host) &&
      !dedicated.some(domain => host === domain || host.endsWith('.'+domain));
  } catch {return false;}
}
const definitions = {
  youtube: {
    origins:[youtubeOrigin],
    files:['youtube-quality.js','surface.js','stream.js']
  },
  universal: {
    origins:universalOrigins,
    files:['direct.js','universal.js','surface.js','indicator.js','stream.js'],
    excludeMatches:dedicated.map(domain => '*://*.' + domain + '/*')
  }
};
export async function enabledSites() {
  const {sites = {}} = await chrome.storage.local.get('sites');
  const enabled = {};
  for (const [key, spec] of Object.entries(definitions))
    enabled[key] = !!sites[key] && await chrome.permissions.contains({origins:spec.origins});
  return enabled;
}
export async function allowedSite(sender) {
  if (sender.frameId !== 0 || !sender.documentId) return false;
  if (isYoutube(sender.url)) return (await enabledSites()).youtube;
  if (isUniversal(sender.url)) return (await enabledSites()).universal;
  return false;
}
function registrations(enabled) {
  const entries = [];
  for (const [key, {origins:matches, files:js, excludeMatches}] of Object.entries(definitions)) {
    if (!enabled[key]) continue;
    const id = 'modeld-' + key;
    const sites = excludeMatches ? {matches,excludeMatches} : {matches};
    entries.push({id:id + '-capture',...sites,js:['fragments.js','capture.js'],world:'MAIN',
      allFrames:key === 'universal',runAt:'document_start'});
    entries.push({id,...sites,js,world:'ISOLATED',runAt:'document_idle'});
  }
  return entries;
}
let operation = Promise.resolve();
export function syncSites(change) {
  const run = operation.then(async () => {
    const enabled = await enabledSites();
    if (change) {
      const {key,value} = change;
      const spec = Object.hasOwn(definitions, key) && definitions[key];
      if (!spec || typeof value !== 'boolean') throw Error('无效的网站设置');
      if (value && !(await chrome.permissions.contains({origins:spec.origins})))
        throw Error('请先授权网站访问');
      enabled[key] = value;
    }
    const wanted = registrations(enabled);
    const existing = (await chrome.scripting.getRegisteredContentScripts()).filter(s => s.id.startsWith('modeld-'));
    const ids = existing.filter(old => !wanted.some(s => s.id === old.id)).map(s => s.id);
    if (ids.length) await chrome.scripting.unregisterContentScripts({ids});
    const add = wanted.filter(s => !existing.some(old => old.id === s.id));
    if (add.length) await chrome.scripting.registerContentScripts(add);
    const update = wanted.filter(s => existing.some(old => old.id === s.id));
    if (update.length) await chrome.scripting.updateContentScripts(update);
    await chrome.storage.local.set({sites:enabled});
    return enabled;
  });
  operation = run.catch(() => {});
  return run;
}
export async function disablePages(key) {
  const spec = Object.hasOwn(definitions,key) && definitions[key];
  if (!spec) return;
  const tabs = (await chrome.tabs.query({url:spec.origins})).filter(t =>
    key === 'universal' ? isUniversal(t.url) : isYoutube(t.url));
  await Promise.allSettled(tabs.map(async tab => {
    await chrome.tabs.sendMessage(tab.id, {type:'modeld.disable'}).catch(() => {});
    await chrome.scripting.executeScript({target:{tabId:tab.id},world:'MAIN',
      func:() => window[Symbol.for('org.csbxd.modeld.fragments.v1')]?.close()});
  }));
}
// Read only a time window for the currently selected player. Returning through
// executeScript avoids exposing media or a native messaging port to postMessage.
export async function readPart(sender, src, time, future) {
  if (typeof src !== 'string' || !src.startsWith('blob:' + new URL(sender.url).origin + '/') ||
      src.length > 1024 || !Number.isFinite(time) || time < 0 || time > 604800)
    throw Error('无效的视频位置');
  const [{result} = {}] = await chrome.scripting.executeScript({
    target:{tabId:sender.tab.id, documentIds:[sender.documentId]}, world:'MAIN',
    args:[src,time,!!future], func:(url,time,future) => {
      const key = Symbol.for('org.csbxd.modeld.fragments.v1');
      const api = window[key];
      if (!api) return {missing:true};
      if (location.hostname === 'www.youtube.com') {
        const p = document.getElementById('movie_player'), v = p?.querySelector('video.html5-main-video');
        if (!v || v.currentSrc !== url || v.mediaKeys || !Number.isFinite(v.duration) ||
            p.matches('.ad-showing,.ad-interrupting,.ytp-live')) return null;
      }
      if (location.hostname === 'www.youtube.com') return api.read(url,time,future);
      // Top-level detection may choose a player embedded in a same-origin frame.
      const queue = [window];
      for (let i=0; i<queue.length && i<48; i++) {
        const frame = queue[i];
        try {
          if (frame.location.origin !== location.origin) continue;
          const part = frame[key]?.read(url,time,future);
          if (part) return part;
          for (let j=0;j<frame.frames.length && queue.length<48;j++) queue.push(frame.frames[j]);
        } catch {}
      }
      return null;
    }
  });
  if (result?.missing) throw Error('请刷新视频页后重新选择插帧');
  return result;
}
