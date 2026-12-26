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
  let player, staging, detector, dismissed, disabled = false, epoch = 0;
  let error = '';
  const menu = youtube ? globalThis.modeldQualityMenu(select, restore) : null;
  function state() {
    const next = staging || player, v = player?.video, clock = next?.clock;
    const stats = v?.getVideoPlaybackQuality();
    const visible = player?.surface?.visible;
    return {
      phase:staging ? 'opening' : !player ? 'off' : visible ? 'on' : 'buffering',
      fps:next?.fps || 0, error,
      detail:player && !visible ? '等待同步，继续显示原画质'
        : !youtube && !next && !error ? '正在识别播放中的主视频' : '',
      ahead:v ? Math.max(0,bufferedEnd(v,clock.currentTime)-clock.currentTime) : 0,
      rate:clock?.playbackRate,frames:stats?.totalVideoFrames,dropped:stats?.droppedVideoFrames
    };
  }
  function render() { menu?.update(state()); }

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
      clock.addEventListener('seeking', () => {this.generation++;}, {signal:this.controller.signal});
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
      if (this.ready || this.frozen || !this.active || bufferedEnd(this.video,time) <= time + .015) return;
      this.video.currentTime = time;
      this.ready = this.surface.start().then(async () => {
        if (!this.active || this !== staging || this.frozen) return;
        await this.call('show');
        if (!this.active || this !== staging || this.frozen) return;
        const old = player;
        player = this;
        staging = null;
        old?.close();
        render();
      }).catch(cause => this.fail(cause));
    }
    async appendWindow(part, requested, generation) {
      const {created:{id:session,manifest:{media},mime_type:mime},start,end} = part;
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
      const first = Math.max(0,Math.min(media.segment_count - 1,Math.floor((now - start)/media.segment_seconds)));
      const [header, initial] = await Promise.all([
        send('media.init',{session}).then(decode),send('media.segment',{session,index:first}).then(decode)
      ]);
      this.check();
      if (generation !== this.generation || this.frozen) return;
      this.buffer.timestampOffset = start;
      this.buffer.appendWindowEnd = Math.max(.001,end + .001);
      await this.write(() => this.buffer.appendBuffer(header));
      this.source.duration = input.duration;
      for (let i = first; i < media.segment_count && !this.frozen && generation === this.generation; i++) {
        const chunk = i === first ? initial : await send('media.segment',{session,index:i}).then(decode);
        this.check();
        await this.write(() => this.buffer.appendBuffer(chunk));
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
        const until = buffered > t && this.partEnd > buffered && this.partEnd - buffered < 1 / this.fps + .003
          ? this.partEnd : buffered;
        const generation = this.generation;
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
        const ranges = this.video.buffered;
        let incoming = false;
        for (let i = 0; i < ranges.length; ++i)
          if (ranges.start(i) > t && ranges.start(i) <= t + 12) { incoming = true; break; }
        const waitingForFuture = incoming && buffered === t && !this.clock.paused;
        const part = await this.open(until + .002, until === t && !this.clock.paused && !incoming);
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
          if (!this.frozen && generation === this.generation) await this.appendWindow(part,until + .002,generation);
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
    menu?.destroy?.();
    if (chrome.runtime?.id) chrome.runtime.onMessage.removeListener(receive);
    delete globalThis.__modeldWindows;
  }
  function receive(msg,sender,reply) {
    if (msg.type === 'modeld.permissions' && !msg.enabled?.[youtube?'youtube':'universal']) return disable();
    if (msg.type === 'modeld.status') reply(state());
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
