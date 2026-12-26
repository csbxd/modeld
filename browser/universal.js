// Installed only on authorized sites. Discovery stays in the content script.
// The activation callback receives the winning element, never a page-wide URL list.
(() => {
  if (globalThis.modeldUniversal) return;
  const dedicated = /(?:^|\.)(?:bilibili\.com|bilibili\.tv|b23\.tv|youtube\.com|youtube-nocookie\.com|youtu\.be)\.?$/i;
  const secondary = /(?:^|[\s_-])(?:ads?|adverts?|advertising|advertisement|(?:pre|mid|post)-?roll|preview|teaser|thumb(?:nail)?s?)(?:$|[\s_-])/i;
  const mediaEvents = ['playing', 'pause', 'ended', 'emptied', 'encrypted', 'error', 'resize'];
  function parent(el) {
    if (el.parentElement) return el.parentElement;
    const root = el.getRootNode();
    return root.nodeType === 11 ? root.host : el.ownerDocument.defaultView?.frameElement;
  }

  // A detached iframe's descendants can still report isConnected.
  function attached(node) {
    if (!node.isConnected) return false;
    const doc = node.ownerDocument || node;
    if (doc === document) return true;
    const frame = doc.defaultView?.frameElement;
    return frame?.contentDocument === doc && attached(frame);
  }

  function source(v) {
    if (v.srcObject || v.mediaKeys || v.error || v.ended || !v.currentSrc ||
        !Number.isFinite(v.duration) || v.duration < 8 || v.duration > 604800) return;
    const w = v.videoWidth, h = v.videoHeight;
    if (Math.min(w, h) < 32 || Math.max(w, h) > 1920 || Math.min(w, h) > 1080 || w % 2 || h % 2) return;
    let url;
    try { url = new URL(v.currentSrc); } catch { return; }
    if (url.protocol === 'blob:') return url.origin === location.origin ? 'blob' : undefined;
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return 'url';
  }

  function score(v, fraction, current) {
    if (!fraction) return 0;
    const audible = !v.muted && v.volume > 0;
    if (!current && !audible && !v.controls && (v.loop || v.duration < 45)) return 0;
    // Resizing a fully visible player need not cross an observation threshold.
    const box = v.getBoundingClientRect();
    const w = box.width * fraction.x, h = box.height * fraction.y, area = w * h;
    if (Math.min(w, h) < 96 || Math.max(w, h) < 192 ||
        area < 0.3 * Math.min(box.width * box.height, innerWidth * innerHeight)) return 0;
    let fullscreen = false;
    for (let el = v; el; el = parent(el)) {
      if (el.hidden || el.hasAttribute('data-modeld-output') || el.hasAttribute('data-ad-slot') ||
          el.getAttribute('data-live') === 'true' || el.getAttribute('data-ad') === 'true' ||
          secondary.test(el.id + ' ' + el.className)) return 0;
      if (el === el.ownerDocument.fullscreenElement) fullscreen = true;
      if ((el === v || el.localName === 'iframe' || el.localName === 'frame') &&
          !(current && el === v && v.hasAttribute('data-modeld-source-active')) &&
          !el.checkVisibility({opacityProperty: true, visibilityProperty: true})) return 0;
    }
    if (document.fullscreenElement && !fullscreen) return 0;
    // Hysteresis keeps similar-sized tiles from alternating on every reflow.
    return area * (audible ? 2 : 1) * (v.controls ? 1.15 : 1) * (current ? 1.25 : 1);
  }

  globalThis.modeldUniversal = (activate, deactivate) => {
    const roots = new Map(), videos = new Map(), pending = new Set();
    const encrypted = new WeakSet(), blocked = new WeakMap();
    let controller, visibility, timer, nextScan, active, contender, closing, hiddenAt, scheduled;

    function schedule() {
      if (!controller || !roots.size || document.hidden || scheduled) return;
      scheduled = true;
      clearTimeout(timer);
      timer = setTimeout(choose, 50);
    }
    function release(reason) {
      if (!active) return closing || Promise.resolve();
      const previous = active;
      active = null;
      hiddenAt = undefined;
      previous.abort.abort();
      // An old asynchronous close must finish before opening another lease.
      closing = (async () => {
        try { await deactivate(previous.video, reason); } catch {}
      })().finally(() => { closing = null; schedule(); });
      return closing;
    }
    function refuse(reason) {
      if (active) blocked.set(active.video, active.src);
      return release(reason);
    }
    async function start(candidate) {
      const entry = active = {...candidate, abort: new AbortController()};
      let result;
      try {
        result = await activate(entry.video, {kind: entry.kind, signal: entry.abort.signal});
      } catch { result = false; }
      if (active !== entry) return false;
      if (result !== false) return true;
      await refuse('failed');
      return false;
    }
    // A user can turn the chosen movie back on even while paused. An explicit
    // restart still needs normal visibility, replacement and cleanup handling.
    function candidate() {
      if (!controller || document.hidden) return null;
      let best, paused;
      for (const [video, fraction] of videos) {
        if (!fraction || !attached(video) || encrypted.has(video) || video.seeking ||
            video.readyState < 2 || video.playbackRate <= 0 || !source(video)) continue;
        const weight = score(video, fraction, video === active?.video);
        if (!weight) continue;
        if (video.paused) {
          if (!paused || weight > paused.weight) paused = {video, weight};
        } else if (!best || weight > best.weight) best = {video, weight};
      }
      return (best || paused)?.video || null;
    }
    // Only used when a popup asks for details. Never return DOM text, the
    // video address or information about hidden videos to the worker.
    function explain() {
      if (document.hidden) return '请切回视频标签页';
      let best, weight = 0;
      for (const [v, fraction] of videos) {
        if (!attached(v) || !fraction) continue;
        const value = score(v, fraction, false);
        if (value > weight) {weight = value;best = v;}
      }
      if (!best) return '未找到可见的主视频，请播放视频并将画面移到可视区域';
      if (best.mediaKeys || encrypted.has(best)) return '受保护的视频保留原画质';
      if (best.srcObject || best.duration === Infinity) return '直播和实时视频暂不支持插帧';
      if (best.error) return '原视频无法播放';
      if (best.ended) return '视频已结束';
      if (best.duration < 8) return '短于 8 秒的视频已跳过';
      if (Math.max(best.videoWidth,best.videoHeight) > 1920 ||
          Math.min(best.videoWidth,best.videoHeight) > 1080) return '请切换到 1080p 或以下画质';
      if (best.readyState < 2 || best.seeking) return '正在等待原视频就绪';
      if (!source(best)) return '当前视频的尺寸或来源暂不支持插帧';
      return best.paused ? '等待视频播放' : '正在识别播放中的主视频';
    }
    async function resume(video = candidate()) {
      if (!video || !controller) return false;
      const owner = controller, src = video.currentSrc;
      if (closing) await closing;
      if (owner !== controller || video.currentSrc !== src || video !== candidate()) return false;
      if (active) return active.video === video;
      blocked.delete(video);
      contender = null;
      return start({video, src, kind:source(video), w:video.videoWidth, h:video.videoHeight});
    }
    function media(event) {
      const v = event.target;
      if (v.localName !== 'video') return;
      if (event.type === 'encrypted') encrypted.add(v);
      if (event.type === 'emptied') encrypted.delete(v);
      if (v === active?.video && ['encrypted', 'emptied', 'error', 'ended'].includes(event.type))
        release(event.type);
      schedule();
    }
    function visit(el) {
      if (el.localName === 'video') {
        if (!videos.has(el)) {
          videos.set(el, null);
          visibility.observe(el);
          schedule();
        }
      } else if (el.localName === 'iframe' || el.localName === 'frame') {
        // contentDocument is null for cross-origin and sandboxed frames.
        if (el.contentDocument) watch(el.contentDocument);
      } else if (el.shadowRoot) watch(el.shadowRoot);
    }
    function scan(node) {
      if (node.nodeType === 1) visit(node);
      if (!node.firstElementChild) return;
      const children = node.querySelectorAll('*');
      if (children.length <= 1024) {
        for (const child of children) visit(child);
        return;
      }
      // Discover ordinary players immediately. Yield during open-shadow
      // discovery on long feeds instead of blocking a frame for the page.
      for (const child of node.querySelectorAll('video,iframe,frame')) visit(child);
      let i = 0, job;
      function batch(deadline) {
        pending.delete(job);
        const start = performance.now();
        do {
          const end = Math.min(i + 256, children.length);
          for (; i < end; i++) {
            const child = children[i];
            if (child.shadowRoot && attached(child)) watch(child.shadowRoot);
          }
        } while (i < children.length && deadline.timeRemaining() > 1 && performance.now() - start < 3);
        if (i < children.length) pending.add(job = requestIdleCallback(batch, {timeout:250}));
      }
      pending.add(job = requestIdleCallback(batch, {timeout:250}));
    }
    function load(event) {
      if (event.target.localName === 'iframe' || event.target.localName === 'frame') visit(event.target);
    }
    function watch(root) {
      if (roots.has(root)) return;
      const changes = new MutationObserver(records => {
        const added = new Set();
        for (const record of records) for (const node of record.addedNodes)
          if (node.nodeType === 1 && node.isConnected) added.add(node);
        for (const node of added) if (!added.has(node.parentElement)) scan(node);
        if (active && !attached(active.video)) schedule();
      });
      roots.set(root, changes);
      changes.observe(root, {childList: true, subtree: true});
      for (const event of mediaEvents) root.addEventListener(event, media, true);
      root.addEventListener('load', load, true);
      scan(root);
    }
    function unwatch(root, observer) {
      observer.disconnect();
      for (const event of mediaEvents) root.removeEventListener(event, media, true);
      root.removeEventListener('load', load, true);
      roots.delete(root);
    }
    function choose() {
      scheduled = false;
      if (!controller || document.hidden) return;
      if (globalThis.chrome && !chrome.runtime?.id) return stop();
      const now = performance.now();
      // attachShadow on an already-mounted host emits no childList mutation.
      const sweep = now >= nextScan && !pending.size;
      if (sweep) nextScan = now + 8000;
      for (const [root, observer] of roots) {
        if (!attached(root)) unwatch(root, observer);
        else if (sweep) scan(root);
      }
      let best, visible = false;
      for (const [video, fraction] of videos) {
        const current = video === active?.video;
        if (!attached(video)) {
          visibility.unobserve(video);
          videos.delete(video);
          if (current) release('removed');
          continue;
        }
        if (!current && (video.paused || video.seeking || video.readyState < 2 || video.playbackRate <= 0)) continue;
        const kind = !encrypted.has(video) && source(video), src = video.currentSrc;
        if (current && (!kind || active.src !== src || active.w !== video.videoWidth || active.h !== video.videoHeight))
          release('sourcechange');
        if (!kind) continue;
        const weight = score(video, fraction, current);
        if (current && weight) visible = true;
        if (!weight || video.paused || video.ended || video.seeking || video.readyState < 2) continue;
        if (!best || best.weight < weight) best = {video, weight, kind, src, w: video.videoWidth, h: video.videoHeight};
      }
      if (!active || visible) hiddenAt = undefined;
      else if (now - (hiddenAt ??= now) >= 900) release('hidden');
      if (!best || best.video === active?.video || blocked.get(best.video) === best.src) {
        contender = null;
      } else if (best.video !== contender?.video || best.src !== contender.src) {
        contender = {...best, since: now, position: best.video.currentTime};
      } else if (!closing && now - contender.since >= 500 && best.video.currentTime > contender.position) {
        // Require real playback, not a poster, a seek or a briefly hovered card.
        if (active) release('replaced');
        else { contender = null; start(best); }
      }
      if (controller && !scheduled) timer = setTimeout(choose, contender ? 250 : videos.size ? 500 : 4000);
    }
    function suspend(reason = 'hidden') {
      clearTimeout(timer);
      scheduled = false;
      for (const job of pending) cancelIdleCallback(job);
      pending.clear();
      for (const [root, observer] of roots) unwatch(root, observer);
      visibility?.disconnect();
      videos.clear();
      contender = null;
      return release(reason);
    }
    function observePage() {
      if (!controller || document.hidden || roots.size) return;
      nextScan = performance.now() + 8000;
      watch(document);
      schedule();
    }
    function mount() {
      if (controller || window !== window.top || dedicated.test(location.hostname) ||
          !['http:', 'https:'].includes(location.protocol)) return;
      controller = new AbortController();
      const options = {signal: controller.signal};
      visibility = new IntersectionObserver(entries => {
        for (const {target, isIntersecting, boundingClientRect: box, intersectionRect: rect} of entries) {
          if (!videos.has(target)) continue;
          videos.set(target, isIntersecting && box.width && box.height ?
            {x:rect.width / box.width, y:rect.height / box.height} : null);
        }
        schedule();
      }, {threshold: [0, 0.1, 0.3, 0.5, 0.75, 1]});
      document.addEventListener('visibilitychange', () => document.hidden ? suspend() : observePage(), options);
      document.addEventListener('fullscreenchange', schedule, options);
      window.addEventListener('pagehide', () => suspend(), options);
      window.addEventListener('pageshow', observePage, options);
      observePage();
    }
    function stop() {
      controller?.abort();
      controller = null;
      return suspend('stop');
    }
    return {mount, stop, candidate, resume, explain, current: () => active?.video || null, dismiss: () => refuse('dismiss')};
  };
})();
