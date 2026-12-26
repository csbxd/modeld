// Runs at document_start only on a site enabled by the user. Mirror the
// clear video fragments that the site has successfully submitted to MSE.
// Never read network requests, player credentials, audio or decrypted frames.
(() => {
  const key = Symbol.for('org.csbxd.modeld.fragments.v1');
  try {if (window !== top && top.location.origin !== location.origin) return;} catch {return;}
  const host = location.hostname.replace(/\.+$/, '');
  if (!host.includes('.') || /^[\d.]+$|:|(?:^|\.)(?:localhost|local|internal|intranet|lan|home|corp|localdomain|home\.arpa)$/i.test(host)) return;
  if (window[key] || !globalThis.MediaSource || !globalThis.modeldFragmentParser) return;
  const parserFor = globalThis.modeldFragmentParser;
  const lookahead = globalThis.modeldFragmentLookahead;
  const urls = new Map(), sources = new WeakMap();
  const parts = [];
  const maxCached = 48 << 20;
  let cached = 0, enabled = true;
  function primary() {
    return document.querySelector('#movie_player video.html5-main-video')?.currentSrc ||
      Array.from(document.querySelectorAll('video')).find(v => !v.paused && v.videoWidth)?.currentSrc;
  }
  function evict(test) {
    for (let i = parts.length - 1; i >= 0; --i) {
      if (!test(parts[i])) continue;
      cached -= parts[i].data.byteLength;
      parts.splice(i, 1);
    }
  }
  function remember(track, item) {
    if (!enabled || track.source.closed || track.source.protected) return;
    // Rebuffering the same range at a new quality supersedes the old video.
    evict(p => p.track.source === track.source && p.end > item.start + .004 && item.end > p.start + .004);
    parts.push({...item, track});
    cached += item.data.byteLength;
    if (parts.length > 60 || cached > maxCached) {
      const active = urls.get(primary());
      while (parts.length > 60 || cached > maxCached) {
        const other = parts.findIndex(p => p.track.source !== active);
        cached -= parts.splice(Math.max(0,other),1)[0].data.byteLength;
      }
    }
  }
  function discard(source) {
    for (const track of source.tracks) track.parser?.reset();
    evict(entry => entry.track.source === source);
  }
  function state(ms) {
    if (!sources.has(ms)) {
      const s = {tracks:new Set()};
      sources.set(ms, s);
      ms.addEventListener('sourceclose', () => {
        s.closed = true;
        discard(s);
        s.tracks.clear();
        for (const [url, current] of urls) if (current === s) urls.delete(url);
        sources.delete(ms);
      }, {once:true});
    }
    return sources.get(ms);
  }
  const create = URL.createObjectURL;
  const add = MediaSource.prototype.addSourceBuffer;
  function createObjectURL(obj) {
    const url = Reflect.apply(create, this, arguments);
    if (enabled && obj instanceof MediaSource) {
      if (urls.size >= 12) {
        const selected = primary();
        const key = [...urls.keys()].find(url => url !== selected);
        urls.delete(key);
      }
      urls.set(url, state(obj));
    }
    return url;
  }
  function addSourceBuffer(type) {
    const buffer = Reflect.apply(add, this, arguments);
    if (!enabled || !/^video\/(mp4|webm)\b/i.test(type)) return buffer;
    const source = state(this);
    if (source.tracks.size >= 4) return buffer;
    const track = {source};
    source.tracks.add(track);
    const setup = mime => {
      track.parser?.reset();
      track.parser = parserFor(mime, part => remember(track, part));
    };
    setup(type);
    const append = buffer.appendBuffer;
    buffer.appendBuffer = function(data) {
      const result = Reflect.apply(append, this, arguments);
      if (enabled && !source.closed && !source.protected && this === buffer) {
        try {
          if (data?.byteLength > 0 && data.byteLength <= (16 << 20) && buffer.mode === 'segments')
            track.parser.append(data, buffer.timestampOffset);
          else track.parser.reset();
        } catch {track.parser.reset();}
      }
      return result;
    };
    if (buffer.changeType) {
      const change = buffer.changeType;
      buffer.changeType = function(mime) {
        const result = Reflect.apply(change, this, arguments);
        if (this === buffer) setup(mime);
        return result;
      };
    }
    buffer.addEventListener('abort', () => track.parser.reset(true));
    buffer.addEventListener('error', () => {
      track.parser.reset();
      evict(p => p.track === track);
    });
    return buffer;
  }
  function encrypted(event) {
    const source = urls.get(event.target?.currentSrc);
    if (source) {source.protected = true; discard(source);}
  }
  function read(url, time, future) {
    const source = urls.get(url);
    if (!enabled || !source || source.closed || source.protected) return null;
    const candidates = parts.filter(p => p.track.source === source && p.end > time + .001)
      .sort((a,b) => a.start - b.start);
    const part = candidates.find(p => p.start <= time + .006) ||
      (future ? candidates.find(p => p.start <= time + 12) : undefined);
    if (!part) return null;
    const {start,samples} = part;
    const next = candidates.find(p => p !== part && p.track === part.track &&
      p.start > part.end - .003 && p.start <= part.end + .1);
    const data = next && lookahead ? lookahead(part,next) : part.data;
    // Only a validated, consecutive MP4 keyframe can extend the window.
    const end = data !== part.data && !part.codec.startsWith('V_') ? next.start : part.end;
    let encoded;
    if (data.toBase64) encoded = data.toBase64();
    else {
      const chunks = [];
      for (let i = 0; i < data.length; i += 0x6000)
        chunks.push(btoa(String.fromCharCode(...data.subarray(i, i + 0x6000))));
      encoded = chunks.join('');
    }
    return {start, end, samples, data:encoded};
  }
  function close() {
    enabled = false;
    if (MediaSource.prototype.addSourceBuffer === addSourceBuffer) MediaSource.prototype.addSourceBuffer = add;
    if (URL.createObjectURL === createObjectURL) URL.createObjectURL = create;
    for (const source of urls.values()) discard(source);
    urls.clear();
    evict(() => true);
    document.removeEventListener('encrypted', encrypted, true);
    document.removeEventListener('modeld.release-media', close);
    if (window[key]?.close === close) delete window[key];
  }
  URL.createObjectURL = createObjectURL;
  MediaSource.prototype.addSourceBuffer = addSourceBuffer;
  document.addEventListener('encrypted', encrypted, true);
  document.addEventListener('modeld.release-media',close,{once:true});
  Object.defineProperty(window,key,{value:{read,close},configurable:true});
})();
