// The host player owns every control. This short-lived cue only describes
// what is actually visible on its clock, including returns to native video.
(() => {
  if (globalThis.modeldIndicator) return;
  const tones = {live:'#67e8ba',waiting:'#ffd37a',native:'#d7e1e6'};
  const rate = fps => Number.isFinite(fps) && fps > 0 && fps <= 120.01 ? String(+fps.toFixed(2)) : '';
  function describe(s) {
    const live = s.effective === true && (s.phase === 'on' || s.phase === 'opening') &&
      (s.visibleFps === 60 || s.visibleFps === 120);
    if (live) {
      const from = rate(s.sourceFps);
      const output = rate(s.outputFps);
      const to = output && Math.abs(s.outputFps - s.visibleFps) < .2 ? output : String(s.visibleFps);
      const compact = to + ' FPS';
      const value = (from && !s.paused ? from + ' → ' : '') + compact;
      return {mode:s.paused ? 'paused' : 'live', tone:'live', text:s.paused ? '插帧已暂停' : '插帧中', value, compact};
    }
    // Never reflect exception messages, source addresses or page text here.
    if (s.error) return {mode:'failed',tone:'native',text:'插帧未生效',value:'原画质'};
    if (s.phase === 'opening') return {mode:'opening',tone:'waiting',text:'准备插帧',value:'原画质'};
    if (s.phase === 'buffering' || s.phase === 'on')
      return {mode:'buffering',tone:'waiting',text:'正在同步',value:'原画质'};
    return {mode:'off',tone:'native',text:'插帧已关闭',value:'原画质'};
  }

  function mount(v) {
    const doc = v.ownerDocument, win = doc.defaultView, parent = v.parentNode;
    const host = doc.createElement('span');
    host.dataset.modeldIndicator = '';
    host.inert = true;
    host.setAttribute('aria-hidden','true');
    host.style.cssText = 'all:initial;position:absolute;display:none;pointer-events:none!important;' +
      'box-sizing:border-box;overflow:hidden;contain:strict;margin:0;padding:0;border:0';
    const shadow = host.attachShadow({mode:'open'});
    const chip = doc.createElement('span'), dot = doc.createElement('span');
    const text = doc.createElement('span'), value = doc.createElement('span');
    chip.style.cssText = 'position:absolute;right:12px;display:flex;align-items:center;gap:7px;' +
      'max-width:calc(100% - 16px);padding:6px 10px;border-radius:8px;box-sizing:border-box;' +
      'background:rgba(10,18,24,.88);box-shadow:0 1px 4px #0003,inset 0 0 0 1px #ffffff24;' +
      'color:#fff;font:550 12px/1.25 system-ui,sans-serif;font-variant-numeric:tabular-nums;' +
      'white-space:nowrap;direction:ltr;pointer-events:none;user-select:none';
    dot.style.cssText = 'width:7px;height:7px;border-radius:50%;flex:none';
    value.style.cssText = 'padding-left:7px;border-left:1px solid #ffffff45;overflow:hidden;text-overflow:ellipsis';
    chip.append(dot,text,value);
    shadow.append(chip);
    v.after(host);
    const events = new AbortController();
    const on = (el,name,fn) => el.addEventListener(name,fn,{passive:true,capture:true,signal:events.signal});
    let key, status, hideTimer, settleTimer, nextCheck = 0, disposed = false;
    function hide() {
      host.style.display = 'none';
      win.clearTimeout(hideTimer);
    }
    function position() {
      if (disposed || !v.isConnected || parent !== v.parentNode || doc.hidden || v.clientWidth < 150 ||
          v.clientHeight < 80 || doc.fullscreenElement === v || v.getRootNode()?.fullscreenElement === v ||
          doc.pictureInPictureElement === v)
        return false;
      if (host.parentNode !== v.parentNode) v.after(host);
      const s = win.getComputedStyle(v);
      if (s.visibility === 'hidden' || s.display === 'none') return false;
      const fixed = s.position === 'fixed';
      const box = fixed && v.getBoundingClientRect();
      Object.assign(host.style, {
        position:fixed ? 'fixed' : 'absolute',
        left:((fixed ? box.left : v.offsetLeft) + v.clientLeft) + 'px',
        top:((fixed ? box.top : v.offsetTop) + v.clientTop) + 'px',
        width:v.clientWidth+'px',height:v.clientHeight+'px',
        transform:fixed ? 'none' : s.transform,transformOrigin:s.transformOrigin,
        zIndex:String(Math.max(1, (parseInt(s.zIndex,10) || 0) + 1))
      });
      // Small players, active captions and native controls need more room.
      const captions = Array.from(v.textTracks || []).some(track => track.mode === 'showing');
      const top = captions || v.clientHeight < 220;
      chip.style.top = top ? '8px' : 'auto';
      chip.style.bottom = top ? 'auto' : Math.max(64, Math.round(v.clientHeight*.17)) + 'px';
      chip.style.right = v.clientWidth < 320 ? '8px' : '12px';
      const label = v.clientWidth < 240 && status.compact || status.value;
      if (value.textContent !== label) value.textContent = label;
      return true;
    }
    function show() {
      if (!status || !position()) return hide();
      host.style.display = 'block';
      win.clearTimeout(hideTimer);
      hideTimer = win.setTimeout(hide, status.mode === 'failed' ? 3600 : 2600);
    }
    function update(state) {
      const next = describe(state);
      const signature = next.mode + '/' + next.value;
      if (signature === key) return;
      key = signature;
      win.clearTimeout(settleTimer);
      const previous = status;
      status = next;
      host.dataset.state = next.mode;
      text.textContent = next.text;
      value.textContent = next.value;
      value.style.color = dot.style.background = tones[next.tone];
      // Remove a success claim immediately. Brief sync misses during seeks
      // should not cause a flurry of amber/green announcements.
      if (next.mode === 'buffering') {
        hide();
        settleTimer = win.setTimeout(show,320);
      } else if (previous?.mode === 'buffering' && next.tone === 'live') {
        settleTimer = win.setTimeout(show,120);
      } else show();
    }
    function reveal(e) {
      const now = win.performance.now();
      if (e.type === 'pointermove' && now < nextCheck) return;
      nextCheck = now + 400;
      const rect = v.getBoundingClientRect();
      if (e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom)
        show();
    }
    const resized = () => {if (host.style.display !== 'none' && !position()) hide();};
    const observer = new win.ResizeObserver(resized);
    observer.observe(v);
    on(parent,'pointermove',reveal);
    on(parent,'pointerdown',reveal);
    on(v,'pointerenter',reveal);
    on(v,'enterpictureinpicture',hide);
    on(v,'leavepictureinpicture',show);
    on(doc,'fullscreenchange',show);
    on(doc,'visibilitychange',hide);
    on(win,'resize',resized);
    on(win,'scroll',resized);
    return {
      update,parent,
      destroy() {
        disposed = true;
        events.abort();
        observer.disconnect();
        win.clearTimeout(settleTimer);
        hide();
        host.remove();
      }
    };
  }

  globalThis.modeldIndicator = () => {
    let current, view;
    function destroy() {
      view?.destroy();
      view = current = null;
    }
    return {destroy,update(video,state) {
      if (!video?.isConnected || !video.parentNode || !video.ownerDocument.defaultView) return destroy();
      if (current !== video || view?.parent !== video.parentNode) {
        destroy();
        current = video;
        view = mount(video);
      }
      view.update(state);
    }};
  };
})();
