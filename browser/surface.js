// One master clock and one audible stream. The page continues playing its
// original video while a silent, independently buffered picture catches up.
(() => {
  if (globalThis.modeldVideoSurface) return;
  globalThis.modeldVideoSurface = (clock, {invalid, changed, nextFrame} = {}) => {
    const doc = clock.ownerDocument, win = doc.defaultView;
    const root = doc.createElement('span');
    root.dataset.modeldOutput = '';
    root.setAttribute('aria-hidden', 'true');
    root.inert = true;
    root.style.cssText = 'all:initial;display:block;position:absolute;pointer-events:none!important;' +
      'overflow:hidden;line-height:0;margin:0;padding:0;border:0;opacity:0';
    const video = doc.createElement('video');
    video.muted = video.defaultMuted = video.playsInline = video.disablePictureInPicture = true;
    video.tabIndex = -1;
    video.style.cssText = 'display:block;width:100%;height:100%;pointer-events:none';
    // Keep site selectors, media shortcuts and observers on the actual player.
    root.attachShadow({mode:'open'}).append(video);
    const events = new AbortController();
    const on = (target, type, listener) => target.addEventListener(type, listener, {signal:events.signal});
    let closed = false, visible = false, running = false, moving = false;
    let frame, timer, deadline, resolve, reject, lastSync = 0, lastSeek = -Infinity;
    let geometryValid = false, presented = false, parked;
    // Snapshot only compositor submissions while the interpolated picture
    // is actually visible. The configured output FPS can be much higher.
    const samples = [];
    let lastFrame = 0, measured;
    function resetMeasurement() {
      samples.length = 0;
      measured = undefined;
    }
    function recordFrame(now, meta) {
      const frames = meta.presentedFrames, at = meta.presentationTime ?? now;
      if (!visible || !shouldPlay() || !Number.isFinite(frames) || !Number.isFinite(at)) {
        resetMeasurement();
        return;
      }
      if (now - lastFrame > 700 || frames < samples.at(-1)?.frames) resetMeasurement();
      lastFrame = now;
      if (samples.length && at - samples.at(-1).at < 170) return;
      samples.push({frames,at});
      while (samples.length > 1 && at - samples[1].at >= 2000) samples.shift();
      const first = samples[0], elapsed = at - first.at;
      if (elapsed >= 1500 && frames > first.frames)
        measured = Math.round((frames - first.frames) * 1000 / elapsed);
    }
    function display(show) {
      show = !!show && !doc.hidden;
      if (visible === show) return;
      resetMeasurement();
      visible = show;
      root.style.opacity = show ? '1' : '0';
      if (show) {
        win.clearTimeout(deadline);
        resolve?.();
        resolve = reject = null;
      }
      changed?.(show);
    }
    function geometry() {
      if (closed) return;
      if (!clock.isConnected || !clock.parentNode || !root.isConnected) return invalid?.();
      if (root.parentNode !== clock.parentNode) clock.after(root);
      const s = win.getComputedStyle(clock);
      geometryValid = clock.clientWidth > 0 && clock.clientHeight > 0 && s.visibility !== 'hidden' &&
        s.display !== 'none' && doc.fullscreenElement !== clock && doc.pictureInPictureElement !== clock;
      if (!geometryValid) { display(false); return; }
      // An absolutely positioned sibling uses the same containing block as
      // the native picture. Player transforms also apply to our picture.
      Object.assign(root.style, {
        width:clock.clientWidth + 'px', height:clock.clientHeight + 'px',
        left:(clock.offsetLeft + clock.clientLeft) + 'px', top:(clock.offsetTop + clock.clientTop) + 'px',
        transform:s.transform, transformOrigin:s.transformOrigin, zIndex:s.zIndex,
        borderRadius:s.borderRadius, clipPath:s.clipPath, filter:s.filter
      });
      video.style.objectFit = s.objectFit;
      video.style.objectPosition = s.objectPosition;
    }
    function shouldPlay() {
      return !clock.paused && !clock.ended && !clock.seeking && clock.readyState >= 3;
    }
    function seek(time) {
      if (!Number.isFinite(time) || video.readyState < 1) return;
      display(false);
      presented = false;
      lastSeek = win.performance.now();
      video.dispatchEvent(new Event('modeld.before-seek'));
      video.currentTime = Math.max(0, Math.min(time, video.duration - 0.001));
    }
    function contains(time) {
      const ranges = video.buffered;
      if (!ranges) return true;
      for (let i = 0; i < ranges.length; i++)
        if (ranges.start(i) <= time + .002 && ranges.end(i) > time + .002) return true;
      return false;
    }
    function sync(force = false) {
      if (closed || !running) return;
      if (!clock.isConnected || clock.mediaKeys || (globalThis.chrome && !chrome.runtime?.id))
        return invalid?.();
      const now = win.performance.now(), play = shouldPlay();
      const rate = clock.playbackRate, delta = clock.currentTime - video.currentTime;
      if (!play && !video.paused) video.pause();
      if (parked !== undefined) {
        if (force || !play) {
          parked = undefined;
          force = true;
        } else if (clock.currentTime + .012 * rate < parked) {
          if (!video.paused) video.pause();
          return;
        } else parked = undefined;
      }
      const rateScale = Math.max(1,rate);
      // Decode starvation is different from a user seek. Repeatedly seeking
      // to the moving clock can decode the same two-second GOP many times.
      // Let small offsets converge. For larger ones, prime a known future
      // keyframe while the original picture keeps playing.
      const stranded = video.seeking && !contains(video.currentTime) && contains(clock.currentTime);
      if (force) seek(clock.currentTime);
      else if ((stranded || !video.seeking) && now - lastSeek > (play ? 720 : 300) &&
          Math.abs(delta) > (play ? .22 * rateScale : .024) && contains(clock.currentTime)) {
        const at = play ? nextFrame?.(clock.currentTime + .05 * rateScale) : undefined;
        if (Number.isFinite(at) && at > clock.currentTime && at - clock.currentTime < 2.15 * rateScale &&
            contains(at + .003)) {
          parked = at + .001;
          if (!video.paused) video.pause();
          seek(parked);
          return;
        }
        if (!play || stranded || Math.abs(delta) > .5 * rateScale) seek(clock.currentTime);
      }
      // Small offsets are corrected without a seek or a discontinuity. Never
      // change the rate, volume or pause intent of the site's own element.
      const correction = !play || Math.abs(delta) < 0.012 ? 0 : visible
        ? Math.max(-0.065,Math.min(0.065,delta))
        : Math.max(-0.3,Math.min(0.3,delta*4));
      const desired = Math.max(0.0625, Math.min(16, rate + correction));
      if (Math.abs(video.playbackRate - desired) > 0.003) video.playbackRate = desired;
      if (play && video.paused && !moving && !video.ended) {
        moving = true;
        video.play().catch(() => {}).finally(() => {moving = false;});
      }
      // A paused seek can submit its only frame before 'seeked'. No second
      // video frame callback is promised while the master remains paused.
      if (video.readyState >= 2 && !video.seeking && video.videoWidth &&
          (!video.requestVideoFrameCallback || !play)) presented = true;
      // Rejoin within a single 25 fps source frame after a short decoder
      // stall. A slightly wider exit threshold prevents rapid flicker.
      const tolerance = (visible ? 0.065 : 0.04) * Math.max(1, rate);
      display(geometryValid && presented && !clock.seeking && !video.seeking && !clock.ended &&
        clock.readyState >= 2 && video.readyState >= (play ? 3 : 2) && Math.abs(delta) <= tolerance);
    }
    function loop(now) {
      if (closed) return;
      if (now - lastSync > 45) { lastSync = now; sync(); }
      frame = win.requestAnimationFrame(loop);
    }
    let callback;
    function watchFrame() {
      if (closed || !video.requestVideoFrameCallback) return;
      callback = video.requestVideoFrameCallback((now, meta) => {
        if (closed) return;
        presented = !video.seeking && Math.abs(meta.mediaTime - video.currentTime) < 0.16 * Math.max(1, clock.playbackRate);
        if (!visible) sync();
        recordFrame(now,meta);
        watchFrame();
      });
    }
    clock.after(root);
    const observer = new win.ResizeObserver(geometry);
    observer.observe(clock);
    const style = new win.MutationObserver(geometry);
    style.observe(clock, {attributes:true, attributeFilter:['class','style']});
    on(doc, 'fullscreenchange', geometry);
    on(doc, 'visibilitychange', () => {resetMeasurement();sync();});
    on(clock, 'ratechange', resetMeasurement);
    on(clock, 'pause', resetMeasurement);
    on(win, 'resize', geometry);
    for (const type of ['enterpictureinpicture','leavepictureinpicture']) on(clock, type, geometry);
    // Native controls are rendered within the video element on simple sites.
    // Leave the bottom controls accessible while the pointer is over them.
    const controls = () => {
      if (clock.controls) video.style.clipPath = 'inset(0 0 64px 0)';
      win.clearTimeout(timer);
      timer = win.setTimeout(() => {video.style.clipPath = '';}, 2400);
    };
    on(clock, 'pointermove', controls);
    for (const type of ['play','playing','pause','waiting','seeked','ratechange','ended'])
      on(clock, type, () => sync());
    on(clock, 'seeking', () => sync(true));
    on(clock, 'resize', () => {
      if (video.videoWidth && clock.videoWidth &&
          (video.videoWidth !== clock.videoWidth || video.videoHeight !== clock.videoHeight)) invalid?.();
    });
    for (const type of ['emptied','encrypted']) on(clock, type, () => invalid?.());
    for (const type of ['playing','seeked','loadeddata','canplay']) on(video, type, () => sync());
    on(video, 'waiting', () => display(false));
    geometry();
    watchFrame();
    return {
      video,
      get visible() {return visible;},
      get presentedFps() {
        return visible && shouldPlay() && win.performance.now() - lastFrame < 700 ? measured ?? null : null;
      },
      resetMeasurement,
      start() {
        if (closed || running) return Promise.reject(Error('画面已关闭或正在播放'));
        running = true;
        const ready = new Promise((yes, no) => {resolve = yes; reject = no;});
        deadline = win.setTimeout(() => reject?.(Error('插帧画面未能同步，已保留原画质')), 12000);
        geometry();
        sync();
        frame = win.requestAnimationFrame(loop);
        return ready;
      },
      destroy() {
        if (closed) return;
        closed = true;
        events.abort();
        observer.disconnect();
        style.disconnect();
        win.clearTimeout(timer);
        win.clearTimeout(deadline);
        win.cancelAnimationFrame(frame);
        if (callback !== undefined) video.cancelVideoFrameCallback?.(callback);
        resolve?.();
        resolve = reject = null;
        root.remove();
        video.pause();
        video.removeAttribute('src');
        video.load();
      }
    };
  };
})();
