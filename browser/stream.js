// Video-only windows use the site's player as the authoritative clock.
// A slow network may delay the new picture but cannot pause the original.
(() => {
  if (globalThis.__modeldWindows) return;
  globalThis.__modeldWindows = true;
  const youtube = location.hostname === 'www.youtube.com';
  if (!youtube && !globalThis.modeldUniversal) return;
  const currentVideo = () => document.querySelector('#movie_player video.html5-main-video');
  const route = () => location.pathname === '/watch' ? new URLSearchParams(location.search).get('v') : null;
  const delay = ms => new Promise(resolve => setTimeout(resolve,ms));
  const supported = v => v?.isConnected && !v.mediaKeys && v.videoWidth && !v.srcObject &&
    Math.max(v.videoWidth,v.videoHeight) <= 1920 && Math.min(v.videoWidth,v.videoHeight) <= 1080 &&
    Number.isFinite(v.duration) && v.duration > 0 && v.duration <= 604800 &&
    (!youtube || (route() && currentVideo() === v && !v.closest('.ad-showing,.ad-interrupting,.ytp-live')));
  async function send(type, values = {}) {
    const response = await chrome.runtime.sendMessage({type,...values});
    if (!response?.ok) throw Error(response?.error || '无法连接本机插帧服务');
    return response.value;
  }
  function decode({base64}) {
    if (Uint8Array.fromBase64) return Uint8Array.fromBase64(base64);
    return Uint8Array.from(atob(base64), c => c.charCodeAt(0));
  }
  function bufferedEnd(v, t) {
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= t + .025 && v.buffered.end(i) > t + .002) return v.buffered.end(i);
    }
    return t;
  }
  let player, staging, detector, dismissed, lastMovie, disabled = false, epoch = 0;
  let error = '';
  const menu = youtube ? globalThis.modeldQualityMenu(select, restore) : null;
  const indicator = youtube ? null : globalThis.modeldIndicator?.();
  function state(inspect = false) {
    const next = staging || player, v = player?.video, clock = next?.clock;
    const stats = v?.getVideoPlaybackQuality();
    const visible = !!player?.active && !!player.surface?.visible && !clock?.ended;
    const media = (visible ? player : next)?.media;
    const actual = media?.output_rate;
    const available = !!next || !!(inspect && (youtube ? supported(currentVideo()) :
      (detector?.current() || detector?.candidate())));
    const closed = dismissed?.v?.isConnected && dismissed.v.currentSrc === dismissed.src;
    const detail = player && !visible ? '等待同步，继续显示原画质'
      : youtube && !next && !available ? '请播放 YouTube 普通点播视频，支持 1080p 及以下画质'
      : !youtube && !next && !error ? (closed ? '手动关闭，原画质播放' :
        (inspect && !available ? detector?.explain?.() || '正在识别播放中的主视频' : '等待视频播放')) : '';
    return {
      phase:staging ? 'opening' : !player ? 'off' : visible ? 'on' : 'buffering',
      fps:next?.fps || 0, error, detail, available, effective:visible,
      visibleFps:visible ? player.fps : 0, paused:!!clock?.paused,
      sourceFps:media?.source_fps, outputFps:actual ? actual.numerator / actual.denominator : media?.output_fps,
      presentedFps:visible ? player.surface.presentedFps ?? null : null,
      site:youtube ? 'youtube' : 'universal',
      ahead:v ? Math.max(0,bufferedEnd(v,clock.currentTime)-clock.currentTime) : 0,
      rate:clock?.playbackRate,frames:stats?.totalVideoFrames,dropped:stats?.droppedVideoFrames
    };
  }
  function render() {
    const view = state();
    menu?.update(view);
    if (indicator && !disabled) {
      const owner = staging || player;
      const keep = (error || dismissed) && lastMovie?.v?.isConnected && lastMovie.src === lastMovie.v.currentSrc;
      indicator.update(owner?.clock || (keep ? lastMovie.v : null),view);
    }
    if (player?.active && player.shown !== view.visibleFps) {
      const current = player;
      current.shown = view.visibleFps;
      current.call('view',{visibleFps:current.shown}).catch(() => {
        if (player === current) current.shown = undefined;
      });
    }
  }

  class Picture {
    constructor(clock, fps) {
      this.clock = clock;
      this.src = clock.currentSrc;
      this.id = route();
      this.fps = fps;
      this.run = crypto.randomUUID();
      this.source = new MediaSource();
      this.url = URL.createObjectURL(this.source);
      this.controller = new AbortController();
      this.active = true;
      this.generation = 0;
      this.keys = [];
      for (const event of ['play','pause']) clock.addEventListener(event,() => {
        if (player === this || staging === this) render();
      }, {signal:this.controller.signal});
      clock.addEventListener('seeking', () => {
        this.generation++;
        this.planned = this.partEnd = undefined;
      }, {signal:this.controller.signal});
    }
    call(type,values) {return send('stream.' + type,{run:this.run,...values});}
    valid() {
      return this.active && this.clock.currentSrc === this.src && supported(this.clock) &&
        (!youtube || this.id === route());
    }
    cancel() {
      if (this.active && (this === player || this === staging)) stop();
    }
    check() {
      if (!this.valid()) throw Error('原片已切换');
    }
    close() {
      if (!this.active) return;
      this.active = false;
      this.controller.abort();
      clearInterval(this.startTimer);
      this.cancelWrite?.();
      this.cancelOpen?.();
      this.direct?.destroy();
      this.surface?.destroy();
      URL.revokeObjectURL(this.url);
      this.call('stop').catch(() => {});
    }
    async write(work) {
      this.check();
      const buffer = this.buffer;
      await new Promise((resolve,reject) => {
        const done = event => {
          for (const type of ['abort','error','updateend']) buffer.removeEventListener(type,done);
          this.cancelWrite = null;
          if (event?.type === 'updateend') resolve();
          else reject(event instanceof Error ? event : Error('插帧缓冲写入失败'));
        };
        this.cancelWrite = done;
        for (const type of ['abort','error','updateend']) buffer.addEventListener(type,done);
        try {work();} catch (cause) {done(cause);}
      });
      this.check();
    }
    async init() {
      this.pref = await this.call('begin',{fps:this.fps,replace:player?.run});
      this.check();
      if (!this.src.startsWith('blob:')) {
        if (!globalThis.modeldDirectSource || youtube) throw Error('这个视频暂不支持插帧');
        this.direct = await globalThis.modeldDirectSource(this.clock,this.controller.signal);
        if (!this.active) this.direct.destroy();
        this.check();
      }
      this.surface = globalThis.modeldVideoSurface(this.clock,{
        nextFrame:time => this.keys.find(at => at >= time),
        invalid:() => this.cancel(),changed:() => {if (player === this) render();}
      });
      this.video = this.surface.video;
      this.video.addEventListener('error', () => this.fail(Error('浏览器解码插帧画面失败')), {signal:this.controller.signal});
      await new Promise((resolve,reject) => {
        const timeout = setTimeout(() => reject(Error('无法初始化插帧视频')),6000);
        this.cancelOpen = () => {clearTimeout(timeout);resolve();};
        this.source.addEventListener('sourceopen',this.cancelOpen,{once:true});
        this.video.src = this.url;
      });
      this.check();
      // Start a prepared picture as soon as the native clock reaches it,
      // even while another window is being uploaded or decoded.
      this.startTimer = setInterval(() => this.showWhenReady(),24);
    }
    fail(cause) {
      if (!this.active) return;
      if (this.frozen) {
        this.heldError = cause;
        return;
      }
      if (this === staging || this === player) {
        error = cause.message || '暂时无法插帧';
        this.close();
        if (this === staging) {
          staging = null;
          player?.resume();
        } else player = null;
        render();
      }
    }
    resume() {
      this.frozen = false;
      if (this.heldError) this.fail(this.heldError);
    }
    async open(time, future) {
      let input;
      if (this.direct) {
        const part = await this.direct.read(time);
        if (!part) return null;
        this.check();
        let data;
        if (part.data.toBase64) data = part.data.toBase64();
        else {
          const chunks = [];
          for (let i = 0; i < part.data.length; i += 0x6000)
            chunks.push(btoa(String.fromCharCode(...part.data.subarray(i,i+0x6000))));
          data = chunks.join('');
        }
        input = {start:part.start,end:part.end,data,samples:part.samples};
      }
      return this.call('open',{time,future,src:this.direct ? null : this.src,input});
    }
    showWhenReady() {
      const time = this.clock.currentTime;
      if (this.ready || this.frozen || !this.active || !this.video || this.clock.seeking || !this.buffer) return;
      const end = bufferedEnd(this.video,time);
      if (end <= time + .015) return;
      if (!this.clock.paused && end < time + .3 * this.clock.playbackRate && end < this.clock.duration - .12) return;
      clearInterval(this.startTimer);
      if (Math.abs(this.video.currentTime - time) > .024 || this.video.readyState < 2) this.video.currentTime = time;
      this.ready = this.surface.start().then(async () => {
        if (!this.active || this !== staging || this.frozen) return;
        this.shown = this.surface.visible ? this.fps : 0;
        await this.call('show',{visibleFps:this.shown});
        if (!this.active || this !== staging || this.frozen) return;
        const old = player;
        player = this;
        staging = null;
        old?.close();
        render();
      }).catch(cause => this.fail(cause));
    }
    async appendWindow(part, requested, generation, forward, began) {
      const {created:{id:session,manifest:{media},mime_type:mime},start,end} = part;
      this.media = media;
      const input = this.clock;
      if (!youtube && this.fps !== media.output_fps) {
        this.fps = media.output_fps;
        render();
      }
      if (!MediaSource.isTypeSupported(mime)) throw Error('浏览器不支持当前插帧编码，请在小窗更改');
      if (input.videoWidth !== media.width || input.videoHeight !== media.height)
        throw Error('原片清晰度已变化，请重新选择插帧');
      if (!this.buffer) this.buffer = this.source.addSourceBuffer(mime);
      else if (this.mime !== mime) this.buffer.changeType(mime);
      this.mime = mime;
      const now = Math.max(input.currentTime,requested);
      const segment = (now - start) / media.segment_seconds;
      const first = Math.max(0,Math.min(media.segment_count - 1,
        forward && !input.paused ? Math.ceil(segment - .04) : Math.floor(segment)));
      const [header, initial] = await Promise.all([
        send('media.init',{session}).then(decode),send('media.segment',{session,index:first}).then(decode)
      ]);
      this.check();
      if (generation !== this.generation || this.frozen) return;
      const elapsed = (performance.now() - began) / 1000;
      this.lead = Math.min(6, Math.max(.12, (this.lead ?? elapsed) * .6 + elapsed * .4 + .05));
      this.buffer.timestampOffset = start;
      this.buffer.appendWindowEnd = Math.max(.001,end + .001);
      await this.write(() => this.buffer.appendBuffer(header));
      this.source.duration = input.duration;
      for (let i = first; i < media.segment_count && !this.frozen && generation === this.generation; i++) {
        const chunk = i === first ? initial : await send('media.segment',{session,index:i}).then(decode);
        this.check();
        await this.write(() => this.buffer.appendBuffer(chunk));
        const rate = media.output_rate;
        const boundary = i * media.segment_seconds;
        const at = start + (rate ? Math.ceil(boundary * rate.numerator / rate.denominator) *
          rate.denominator / rate.numerator : boundary);
        this.keys = this.keys.filter(t => Math.abs(t-at) > .001 && bufferedEnd(this.video,t) > t);
        this.keys.push(at);
        this.keys.sort((a,b) => a-b);
        if (forward && i === first && generation === this.generation) {
          this.planned = generation;
          // Prime a keyframe offscreen before the site reaches this range.
          for (let k=0;k<this.video.buffered.length;k++) {
            const at = this.video.buffered.start(k);
            if (!this.ready && at > input.currentTime && at < input.currentTime + 12) {
              this.video.currentTime = at + .001;
              break;
            }
          }
        }
        this.showWhenReady();
        if (input.currentTime > end + .1) break;
      }
      if (!this.frozen && generation === this.generation) this.partEnd = end;
      this.buffer.appendWindowEnd = Infinity;
    }
    async loop() {
      await this.init();
      let missed = 0;
      while (this.active) {
        if (this.frozen) {await delay(120);continue;}
        this.check();
        this.showWhenReady();
        const t = this.clock.currentTime;
        const buffered = bufferedEnd(this.video,t);
        let until = buffered;
        const generation = this.generation;
        const ranges = this.video.buffered;
        let incoming = false;
        for (let i = 0; i < ranges.length; ++i) {
          if (ranges.start(i) <= t || ranges.start(i) > t + 12) continue;
          incoming = true;
          if (buffered === t && !this.clock.paused && this.planned === generation) until = ranges.end(i);
          break;
        }
        if (until > t && this.partEnd > until && this.partEnd - until < 1 / this.fps + .003)
          until = this.partEnd;
        const back = Math.min(t-4,t-this.pref.backSeconds);
        if (back > 0 && this.video.buffered.length && this.video.buffered.start(0) < back-5)
          await this.write(() => this.buffer.remove(0, back));
        if (until >= this.clock.duration - .12 || until-t >= this.pref.bufferSeconds ||
            (this.clock.paused && until > t+.25 && this.ready)) {
          await delay(200);
          continue;
        }
        // A late opt-in can encounter only a future keyframe. Keep showing
        // the original until it reaches the range already on the decoder.
        const waitingForFuture = incoming && buffered === t && !this.clock.paused;
        const forward = until === t && !this.clock.paused && !incoming && !this.clock.seeking;
        // A source window is several seconds long. Rendering the beginning
        // of an expiring window first can leave every request behind the
        // clock. Use the measured first-segment delay and stage a future GOP.
        const area = this.clock.videoWidth * this.clock.videoHeight / (1920*1080);
        const estimate = this.lead ?? (.15 + Math.sqrt(area) * (this.fps === 120 ? 4.25 : 2.25));
        const lead = forward && area >= .08 && this.clock.duration - t > 6 ?
          Math.min(6,estimate * this.clock.playbackRate,this.clock.duration-t-2) : 0;
        let requested = until + lead + .002;
        const began = performance.now();
        let part = await this.open(requested,forward);
        if (!part && lead && this.active && generation === this.generation) {
          requested = until + .002;
          part = await this.open(requested,forward);
        }
        if (!this.active) return;
        if (!part) {
          if (waitingForFuture) {await delay(180);continue;}
          if (until - t > .15) missed = 0;
          else if (++missed > 45)
            throw Error('未取得可用视频分片，请刷新视频页再试');
          await delay(240);
          continue;
        }
        missed = 0;
        try {
          if (!this.frozen && generation === this.generation)
            await this.appendWindow(part,requested,generation,forward && (lead > 0 || part.start > t + .05),began);
        } finally {
          await this.call('release',{session:part.created.id}).catch(() => {});
        }
        if (this.active && !this.frozen) await delay(20);
      }
    }
  }
  function stop() {
    ++epoch;
    staging?.close();
    player?.close();
    staging = player = null;
    render();
    if (!error && !dismissed) lastMovie = null;
  }
  function restore(resume) {stop();resume?.();}
  function select(fps, clock = currentVideo()) {
    if (disabled) return false;
    if (staging && player) {
      staging.close();
      staging = null;
      player.resume();
      render();
      return true;
    }
    if (staging?.fps === fps || (!staging && player?.fps === fps)) {stop();return false;}
    if (!supported(clock)) {
      error = '请选择已开始播放的 1080p 及以下普通点播视频';
      render();
      return false;
    }
    ++epoch;
    error = '';
    lastMovie = {v:clock,src:clock.currentSrc};
    staging?.close();
    if (player) player.frozen = true;
    const next = new Picture(clock,fps);
    staging = next;
    render();
    next.loop().catch(cause => next.fail(cause));
    return true;
  }
  async function toggle() {
    if (disabled) return;
    if (player || staging) {
      const v = (player || staging).clock;
      dismissed = {v,src:v.currentSrc};
      detector?.dismiss();stop();return;
    }
    if (detector && !detector.current()) {
      const prior = dismissed?.v;
      await detector.resume(prior && prior.currentSrc === dismissed.src ? prior : detector.candidate());
      return;
    }
    const n = epoch;
    try {
      const pref = await send('preferences.get');
      if (n === epoch) select(pref.targetFps, youtube ? currentVideo() : detector?.current());
    } catch (cause) {error = cause.message;render();}
  }
  const events = new AbortController();
  const options = {signal:events.signal};
  function check() {
    if (disabled) return;
    if (!chrome.runtime?.id) return disable();
    if ((player && !player.valid()) || (staging && !staging.valid())) stop();
    if (!player && !staging && lastMovie &&
        (!lastMovie.v.isConnected || lastMovie.v.currentSrc !== lastMovie.src || document.hidden)) {
      lastMovie = dismissed = null;
      error = '';
      render();
    }
    if (player && player.shown === undefined) render();
    menu?.mount();
  }
  function disable() {
    disabled = true;
    document.dispatchEvent(new Event('modeld.release-media'));
    if (!youtube) for (const frame of document.querySelectorAll('iframe,frame')) {
      try {frame.contentDocument?.dispatchEvent(new Event('modeld.release-media'));} catch {}
    }
    clearInterval(timer);
    events.abort();
    detector?.stop();
    stop();
    indicator?.destroy?.();
    menu?.destroy?.();
    if (chrome.runtime?.id) chrome.runtime.onMessage.removeListener(receive);
    delete globalThis.__modeldWindows;
  }
  function receive(msg,sender,reply) {
    if (msg.type === 'modeld.permissions' && !msg.enabled?.[youtube?'youtube':'universal']) return disable();
    if (msg.type === 'modeld.status') reply(state(true));
    if (msg.type === 'modeld.toggle') {toggle();reply({ok:true});}
    if (msg.type === 'modeld.disable') {disable();reply({ok:true});}
    if (msg.type === 'modeld.failure') {error = msg.error;stop();}
  }
  chrome.runtime.onMessage.addListener(receive);
  document.addEventListener('keydown', event => {
    if (event.altKey && event.shiftKey && event.code === 'KeyI' && !event.repeat &&
        !event.target.closest('input,textarea,[contenteditable="true"]')) {
      event.preventDefault();toggle();
    }
  },options);
  window.addEventListener('pagehide',stop,options);
  document.addEventListener('fullscreenchange',check,options);
  const timer = setInterval(check,750);
  if (youtube) {
    document.addEventListener('yt-navigate-finish',check,options);
    document.addEventListener('yt-page-data-updated',check,options);
    menu.mount();
  } else {
    detector = globalThis.modeldUniversal(async (v,{signal}) => {
      const pref = await send('preferences.get');
      if (disabled || signal.aborted) return false;
      dismissed = null;
      return select(pref.targetFps,v);
    }, v => {
      if (player?.clock === v || staging?.clock === v) stop();
    });
    detector.mount();
  }
})();
