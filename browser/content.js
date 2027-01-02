(() => {
  if (globalThis.__modeldBrowserContent222) return;
  globalThis.__modeldBrowserContent222 = true;
  for (const old of document.querySelectorAll?.('.bpx-player-video-wrap [data-modeld-output]') || [])
    old.remove();
  async function call(type, values = {}) {
    const reply = await chrome.runtime.sendMessage({type, ...values});
    if (!reply?.ok) throw Object.assign(Error(reply?.error || '扩展连接失败'), {code:reply?.code});
    return reply.value;
  }
  function bytes({base64}) {
    if (Uint8Array.fromBase64) return Uint8Array.fromBase64(base64);
    const text = atob(base64), result = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) result[i] = text.charCodeAt(i);
    return result;
  }
  const routeKey = () => location.pathname + '?p=' + (new URLSearchParams(location.search).get('p') || '1');
  const video = () => document.querySelector('.bpx-player-video-wrap video,.bpx-player-video-wrap bwp-video')
    || document.querySelector('video,bwp-video');
  function hasRange(v, time) {
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= time + 0.08 && v.buffered.end(i) > time + 1e-6) return i;
    }
    return -1;
  }
  function ahead(v) {
    const i = hasRange(v, v.currentTime);
    return i < 0 ? 0 : v.buffered.end(i) - v.currentTime;
  }
  // Estimate only the first two media requests, after the session has opened.
  // For a constant cadence, gcd(source, output) frames/s coincide exactly. A
  // 30 -> 60 conversion therefore costs about half as much inference as 60 -> 120.
  const recent = new Map();
  function preparation(media, codec) {
    const {width, height, source_fps: source, output_fps: target, segment_seconds: seconds} = media;
    const area = width * height / (1920 * 1080);
    if (!area || !source) return {wall: 0, record() {}};
    const nominal = Math.round(source);
    const aligned = Math.abs(source - nominal) < 0.001 || Math.abs(source - nominal * 1000 / 1001) < 0.001;
    let common = target, other = nominal;
    while (other) [common, other] = [other, common % other];
    const generated = target - (aligned ? common : 0);
    // s8030 sustains about 68 new 1080p FP32 frames/s. Include the measured
    // per-segment decode/encode/transfer margin and learn from this tab's runs.
    const estimate = 2 * seconds * area * (generated / 68 + 0.12);
    const key = [width, height, source.toFixed(2), target, seconds, codec].join('/');
    const wall = recent.get(key) ?? (area >= 0.4 ? estimate : 0);
    return {wall, record(elapsed) {
      if (elapsed < 0.05) return;
      // A one-time cold profile build should not cause long waits on warm opens.
      const measured = Math.min(elapsed, estimate * 1.5 + 0.4);
      if (recent.size >= 8 && !recent.has(key)) recent.delete(recent.keys().next().value);
      recent.set(key, wall ? wall * 0.4 + measured * 0.6 : measured);
    }};
  }
  let player = null, preparing = null, closing = null, restoring = null, epoch = 0, fps = 0;
  let phase = 'off', error = '', originalRoute = '';
  const menu = globalThis.modeldQualityMenu(select, restoreNative);
  function playbackState() {
    const v = player?.video, quality = v?.getVideoPlaybackQuality?.();
    const effective = !!player?.running && !player.initializing && !v.ended &&
      (player.attached && !v.seeking && v.readyState >= (v.paused ? 2 : 3));
    const media = player?.playingMedia();
    const actual = media?.output_rate;
    return {site:'bilibili', phase, fps, error, dash:!!player?.nativeClock && player.attached, detail:player?.detail, effective, available:true,
      visibleFps:effective ? media.output_fps : 0, paused:!!player?.clock?.paused,
      sourceFps:media?.source_fps, outputFps:actual ? actual.numerator / actual.denominator : media?.output_fps,
      presentedFps:effective ? player.presentedFps ?? null : null,
      ahead:v ? ahead(v) : 0, rate:player?.clock?.playbackRate,
      frames:quality?.totalVideoFrames, dropped:quality?.droppedVideoFrames};
  }
  function render() {
    menu.update({phase, fps, error, detail: player?.detail || ''});
    player?.publish();
  }

  class Playback {
    constructor(opened, replacing) {
      this.created = opened.created;
      this.preferences = opened.preferences;
      this.media = this.created.manifest.media;
      this.identity = opened.source?.identity;
      this.clock = video();
      this.nativeClock = opened.source?.nativeClock;
      this.video = this.clock;
      this.source = this.nativeClock ? null : new MediaSource();
      this.url = this.source && URL.createObjectURL(this.source);
      this.sourceClosed = () => {
        if (this.running && player === this) stop();
      };
      this.source?.addEventListener('sourceclose', this.sourceClosed);
      this.replacing = replacing;
      this.attached = false;
      this.running = true;
      this.generation = 0;
      this.serial = Promise.resolve();
      this.busy = false;
      this.events = [];
      this.initializing = true;
      this.tailAppended = false;
    }
    failure(cause) {
      if (this.running && player === this) fail(cause);
    }
    listen(type, handler) {
      this.video.addEventListener(type, handler);
      this.events.push([type, handler]);
    }
    mutate(work) {
      const promise = this.serial.then(() => {
        if (this.running) return work();
      });
      this.serial = promise.catch(() => {});
      return promise;
    }
    write(work) {
      return this.mutate(() => new Promise((resolve, reject) => {
        const cleanup = () => {
          for (const type of ['updateend', 'error', 'abort']) this.buffer.removeEventListener(type, done);
        };
        const done = event => {
          cleanup();
          if (event.type === 'updateend' || !this.running) resolve();
          else reject(Error('浏览器解码缓冲出错'));
        };
        for (const type of ['updateend', 'error', 'abort']) this.buffer.addEventListener(type, done);
        try { work(); } catch (e) { cleanup(); reject(e); }
      }));
    }
    append(data) { return this.write(() => this.buffer.appendBuffer(data)); }
    boundary(index) {
      const {segment_seconds, output_rate} = this.media;
      if (!output_rate) return index * segment_seconds;
      const {numerator, denominator} = output_rate;
      // The first video PTS at or after the nominal segment boundary.
      return Math.ceil(index * segment_seconds * numerator / denominator) * denominator / numerator;
    }
    index(time) {
      const i = Math.floor(time / this.media.segment_seconds);
      return Math.min(this.media.segment_count - 1, Math.max(0, time < this.boundary(i) ? i - 1 : i));
    }
    request(type, values = {}) { return call(type, {session: this.created.id, ...values}); }
    playingMedia() {
      return this.oldUntil && this.video.currentTime < this.oldUntil && !this.seekHistory
        ? this.priorMedia || this.media : this.media;
    }
    publish() {
      if (!this.running || this.initializing || this !== player) return;
      const visible = playbackState().visibleFps;
      if (this.shown === visible) return;
      this.presentedFps = null;
      this.shown = visible;
      this.request('session.view',{visibleFps:visible}).catch(() => {this.shown = undefined;});
    }
    hold(value) {
      this.switching = value;
      if (!value) this.committing = false;
      // Retain just enough of the current quality to cover the handoff. While
      // staging, suppress this lease's extra GPU prefetch, not explicit reads.
      this.request('session.pause', {paused:value || this.video.paused}).catch(() => {});
    }
    payload(reply) { return this.nativeClock ? reply.base64 : bytes(reply); }
    segment(index) { return this.request('media.segment', {index}).then(reply=>this.payload(reply)); }
    // Reuse an active MSE pipeline only when the selected source, track
    // layout and video codec agree. The codec levels themselves may differ.
    splicePoint(first, count) {
      const old = player, v = this.video, m = this.media;
      const codec = this.preferences.videoCodec === 'av1' ? 'av01.' : 'avc1.';
      if (this.nativeClock || !this.replacing || !old?.running || old.video !== v || !this.identity ||
          old.identity !== this.identity || !old.buffer || !old.header ||
          old.source.readyState === 'closed' || v.paused || v.seeking || v.ended ||
          v.readyState < 3 || v.src !== old.url || v.srcObject || routeKey() !== originalRoute ||
          old.preferences.videoCodec !== this.preferences.videoCodec ||
          !old.created.mime_type.includes(codec) || !this.created.mime_type.includes(codec) ||
          m.width !== old.media.width || m.height !== old.media.height ||
          m.segment_seconds !== old.media.segment_seconds ||
          m.duration_seconds !== old.media.duration_seconds || m.segment_count !== old.media.segment_count ||
          old.created.mime_type.includes('mp4a.') !== this.created.mime_type.includes('mp4a.') ||
          (old.created.mime_type !== this.created.mime_type && !old.buffer.changeType)) return -1;
      const now = v.currentTime, until = now + ahead(v);
      for (let i = Math.max(first, this.index(now) + 1); i < first + count; i++) {
        const time = this.boundary(i);
        if (i >= m.segment_count || time > until + 0.002) break;
        // At fractional rates the first video PTS in the two fragments can
        // differ. Only splice where both video and the copied AAC cut agree.
        if (time > now + 0.35 * v.playbackRate && Math.abs(time - old.boundary(i)) < 1e-7)
          return i;
      }
      return -1;
    }
    async splice(prepared, cutIndex) {
      const old = player, cut = this.boundary(cutIndex);
      const live = () => this.running && old.running && old === player;
      // Freeze only the old fetch loop, never the media element or its clock.
      old.committing = true;
      const generation = ++old.generation;
      await old.serial;
      if (!live()) return;
      if (old.generation !== generation || this.splicePoint(cutIndex, 1) !== cutIndex)
        throw Error('播放进度已变化，保留原插帧档');
      const change = old.created.mime_type !== this.created.mime_type;
      let initialized = false, wrote = false;
      try {
        if (change) {
          old.buffer.changeType(this.created.mime_type);
          initialized = true;
        }
        await old.append(prepared.header);
        initialized = true;
        if (!live()) return;
        if (old.generation !== generation || this.splicePoint(cutIndex, 1) !== cutIndex)
          throw Error('播放进度已变化，保留原插帧档');
        // Copy over the already buffered range first. A synchronous quota
        // rejection leaves the old picture and future fragments intact.
        const next = prepared.first + prepared.segments.length;
        for (let i = cutIndex; i < next; ++i) {
          await old.append(prepared.segments[i - prepared.first]);
          if (!live()) return;
          wrote = true;
          if (old.generation !== generation) throw Error('播放位置已变化，保留原插帧档');
        }
        // Drop stale future GOPs, including disconnected ranges from seeks.
        const end = this.boundary(next);
        const ranges = old.buffer.buffered;
        if (ranges.length && ranges.end(ranges.length - 1) > end + 0.025) {
          await old.write(() => old.buffer.remove(end - 1e-6, Infinity));
          if (!live()) return;
        }
        if (old.generation !== generation || routeKey() !== originalRoute || this.video.src !== old.url)
          throw Error('播放位置已变化，保留原插帧档');
        await this.request('session.commit',{keepPicture:true});
        if (!live()) return;
      } catch (cause) {
        if (!live()) return;
        try {
          if (wrote) await old.write(() => old.buffer.remove(cut - 1e-6, Infinity));
          if (!live()) return;
          if (initialized) {
            if (change) old.buffer.changeType(old.created.mime_type);
            await old.append(old.header);
          }
          if (wrote) old.tailAppended = false;
        } catch {
          // A fatal MSE parser error cannot be recovered on this SourceBuffer.
          if (live()) await fail(Error('切换失败，已恢复原生画质'));
          return;
        }
        if (cause.name === 'QuotaExceededError') throw Error('缓冲空间不足，保留原插帧档');
        throw cause;
      }
      // Keep the old object and its listeners, updating only the lease and
      // decoding configuration. No src assignment, pause, play, seek or load.
      old.priorMedia = old.playingMedia();
      old.created = this.created;
      old.shown = undefined;
      old.preferences = this.preferences;
      old.media = this.media;
      old.header = prepared.header;
      old.tailAppended = prepared.first + prepared.segments.length === this.media.segment_count;
      old.oldUntil = cut;
      old.seekHistory = old.generation !== generation;
      old.sample = null;
      old.detail = old.drops = '';
      this.discard();
      preparing = null;
      old.hold(false);
      old.finishTail(old.tailAppended).then(() => old.pump()).catch(cause => old.failure(cause));
      old.status();
    }
    async prepare() {
      // Keep DASH playing while the GPU and network prepare the first playable range.
      const v = this.video, seconds = this.media.segment_seconds;
      const init = this.request('media.init').then(reply=>this.payload(reply));
      const prediction = preparation(this.media, this.preferences.videoCodec);
      let lead = v.paused || !prediction.wall ? 0 : prediction.wall * v.playbackRate;
      for (let pass = 0; pass < 3 && this.running; pass++) {
        const startTime = v.currentTime, began = Date.now();
        const usableLead = this.replacing ? Math.min(lead, Math.max(0, ahead(v) - 0.15)) : lead;
        let first = Math.min(this.index(startTime + usableLead), Math.max(this.index(startTime), this.media.segment_count - 2));
        // Start on a common future keyframe if the current range covers it.
        // The second prepared fragment doubles as a fallback if rendering is slow.
        const future = this.splicePoint(first, 3);
        if (future >= 0) first = future;
        // Let the server prefetch N+1 after N. Racing two HTTP requests here can
        // run N+1 first, forcing two extra DASH seeks on the serial GPU worker.
        const [header, initial] = await Promise.all([init, this.segment(first)]);
        if (!this.running) return;
        const segments = [initial];
        let next = first + 1;
        if (next < this.media.segment_count) segments.push(await this.segment(next++));
        if (!this.running) return;
        if (pass === 0 && segments.length === 2) prediction.record((Date.now() - began) / 1000);
        // The clock may already be too close to a prepared keyframe to
        // overwrite it safely, even while that fragment is still in the future.
        // Fetch up to three more in order; stop as soon as a safe cut exists.
        for (let extra = 0; extra < 3 && this.splicePoint(first, segments.length) < 0; ++extra) {
          const nearEnd = !extra && !v.paused && next < this.media.segment_count &&
            this.index(v.currentTime) === next - 1 && this.boundary(next) - v.currentTime < 0.75 * v.playbackRate;
          if (!nearEnd && this.splicePoint(next, 1) < 0) break;
          segments.push(await this.segment(next++));
          if (!this.running) return;
        }
        if (this.splicePoint(first, segments.length) >= 0) return {header, first, segments};
        const elapsed = (Date.now() - began) / 1000;
        const end = Math.min(this.media.duration_seconds, this.boundary(next));
        // At high playback rates the first range may already have passed. Align the
        // next render to a future boundary using the measured preparation time.
        const deadline = Date.now() + 5500;
        while (this.running && !v.paused && v.currentTime < this.boundary(first) &&
               v.currentTime >= startTime && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 40));
        }
        if (this.index(v.currentTime) >= first && this.index(v.currentTime) < next &&
            (v.paused || end === this.media.duration_seconds || end - v.currentTime > 0.5 * v.playbackRate)) {
          // A nearby buffered keyframe avoids decoding almost a whole GOP
          // just to display its final frames. Let the original reach it naturally.
          const current = this.index(v.currentTime), boundary = this.boundary(current + 1);
          if (current + 1 < next && boundary - v.currentTime < 0.4 * v.playbackRate) {
            const until = Date.now() + 480;
            while (this.running && !v.paused && !v.seeking && v.readyState >= 3 &&
                   this.index(v.currentTime) === current && Date.now() < until)
              await new Promise(resolve => setTimeout(resolve, 12));
          }
          return {header, first, segments};
        }
        lead = v.paused || v.currentTime < this.boundary(first) ? 0 :
          Math.min(2.5 * seconds, elapsed) * v.playbackRate + seconds / 2;
      }
      if (this.running) throw Error('当前进度变化太快，请暂停片刻再选择插帧');
    }
    dash(op, values = {}) { return call('page.dash', {value:{op,...values}}); }
    async beginDash(prepared) {
      const v = this.video, old = this.replacing ? player : null;
      const probe = await call('page.probe');
      if (!this.running) return;
      if (probe.identity !== this.identity || video() !== v || v.mediaKeys)
        throw Error('准备期间原视频或清晰度发生变化，请重新选择插帧');
      if (old) {
        old.committing = true;
        old.generation++;
        await old.writing;
        if (!this.running) return;
      }
      const end = prepared.first + prepared.segments.length;
      const first = Math.max(prepared.first,this.index(v.currentTime));
      if (first >= end) throw Error('播放位置已变化，请重新选择插帧');
      this.claiming = this.dash('start', {
        time:v.currentTime, cut:this.boundary(first), end:this.boundary(end),
        mime:this.created.mime_type, header:prepared.header, duration:this.media.duration_seconds,
        parts:prepared.segments.slice(first-prepared.first)
      });
      await this.claiming;
      if (!this.running) return;
      if (old) {
        await this.request('session.commit',{keepPicture:true});
        if (!this.running) return;
        old.discard();
        player = this;
        preparing = null;
      }
      this.attached = true;
      this.initializing = false;
      this.nextIndex = end;
      this.listen('seeking', () => {
        this.generation++;
        this.nextIndex = this.lastAppended = undefined;
        this.nextPoll = 0;
        this.pump();
      });
      this.listen('waiting', () => {this.nextPoll = 0; this.status(); this.pump();});
      this.listen('playing', () => this.status());
      this.listen('error', () => this.failure(Error('视频轨解码失败')));
      for (const event of ['play','pause']) this.listen(event, () =>
        this.request('session.pause',{paused:v.paused || !!this.switching}).catch(()=>{}));
      this.request('session.pause',{paused:v.paused}).catch(()=>{});
      this.timer = setInterval(() => this.pump(), 300);
      this.statusTimer = setInterval(() => this.status(), 500);
      this.measureDash();
      phase = 'on';
      render();
      this.pump();
    }
    measureDash() {
      let previous;
      const reset = () => {previous = null; this.presentedFps = null;};
      for (const type of ['pause','waiting','seeking','ratechange']) this.listen(type,reset);
      const measure = (now,frame) => {
        if (!this.running) return;
        if (!previous || now-previous.at > 3500) previous={at:now,n:frame.presentedFrames};
        else if (now-previous.at >= 1500) {
          this.presentedFps=Math.round((frame.presentedFrames-previous.n)*1000/(now-previous.at));
          previous={at:now,n:frame.presentedFrames};
        }
        this.callback = this.video.requestVideoFrameCallback(measure);
      };
      this.callback = this.video.requestVideoFrameCallback?.(measure);
    }
    async pumpDash() {
      if (!this.running || !this.attached || this.busy || this.committing) return;
      this.busy = true;
      const generation = this.generation;
      const valid = () => this.running && !this.committing && generation === this.generation;
      try {
        const v = this.video, m = this.media;
        // Keep a sequential cursor even when audio leads an exhausted video
        // range. Deriving the next request from the clock would leave holes.
        if (this.nextPoll > Date.now()) return;
        while (valid()) {
          const {end, target:siteTarget} = await this.dash('range');
          if (!valid()) return;
          const limit = Math.min(this.preferences.bufferSeconds, siteTarget || Infinity);
          const target = this.switching ? Math.min(4,limit) : limit;
          const at = this.index(end+.001);
          const index = end > v.currentTime + .002 ? at : (this.nextIndex ?? at);
          if (end-v.currentTime >= target || end >= m.duration_seconds-.002 ||
              this.nextIndex === m.segment_count) {
            this.nextPoll = Date.now() + Math.min(1500, 850 / v.playbackRate);
            return;
          }
          const data = await this.segment(index);
          if (!valid()) return;
          this.writing = this.dash('append', {part:data,back:this.preferences.backSeconds});
          await this.writing;
          if (!valid()) return;
          this.nextIndex = index + 1;
          if (this.switching) return;
          if (this.lastAppended === index) {
            this.nextPoll = Date.now()+500;
            return;
          }
          this.lastAppended = index;
        }
      } catch (cause) {
        if (valid()) this.failure(cause);
      } finally {
        this.busy = false;
        if (this.running && generation !== this.generation) this.pump();
      }
    }
    async begin() {
      if (!MediaSource.isTypeSupported(this.created.mime_type)) {
        throw Error(this.preferences.videoCodec === 'av1'
          ? '这台浏览器不能播放 AV1 插帧，请在扩展设置中选择 H.264'
          : '这台浏览器不能解码插帧输出');
      }
      const prepared = await this.prepare();
      if (!this.running) return;
      if (routeKey() !== originalRoute || !this.clock.isConnected || this.clock !== video()) {
        throw Error('播放器已切换，请重新选择插帧');
      }
      if (this.nativeClock) return this.beginDash(prepared);
      if (this.replacing) {
        const cut = this.splicePoint(prepared.first, prepared.segments.length);
        if (cut >= 0) return this.splice(prepared, cut);
        // commit closes the old HTTP connection. Invalidate its outstanding
        // reads before a canceled GET can tear down the new selection.
        player.committing = true;
        player.generation++;
        await this.request('session.commit');
        if (!this.running) return;
        // Only retire the current player after the new media is in memory.
        player.discard();
        player = this;
        preparing = null;
      }
      const opened = new Promise(resolve => {
        this.cancelOpen = resolve;
        this.source.addEventListener('sourceopen', resolve, {once: true});
      });
      this.attached = true;
      this.takeover = call('page.takeover', {value: {
        url: this.url, duration: this.media.duration_seconds, identity: this.identity
      }});
      const saved = await this.takeover;
      if (!this.running) return;
      this.listen('error', () => this.failure(Error('视频解码失败，已切回原流')));
      const timeout = setTimeout(() => this.failure(Error('浏览器未能打开插帧媒体')), 8000);
      await opened;
      clearTimeout(timeout);
      if (!this.running) return;
      this.buffer = this.source.addSourceBuffer(this.created.mime_type);
      this.header = prepared.header;
      await this.append(this.header);
      if (!this.running) return;
      this.source.duration = this.media.duration_seconds;
      const target = Math.max(0, Math.min(saved.position, this.media.duration_seconds - 0.001));
      this.video.currentTime = target;
      this.listen('modeld.before-seek', () => {
        // Reopen an ended MediaSource before a native seek into an evicted range.
        if (this.source.readyState === 'ended' && !this.buffer.updating)
          this.buffer.timestampOffset = this.buffer.timestampOffset;
      });
      this.listen('seeking', () => {
        if (this.initializing || !this.running) return;
        this.generation++;
        if (this.oldUntil) this.seekHistory = true;
        this.pump().catch(cause => this.failure(cause));
      });
      this.listen('play', () => this.request('session.pause', {paused: !!this.switching}).catch(() => {}));
      this.listen('pause', () => this.request('session.pause', {paused: true}).catch(() => {}));
      const skip = Math.max(0, this.index(target) - prepared.first);
      for (const data of prepared.segments.slice(skip)) {
        if (!this.running) return;
        await this.append(data);
      }
      if (!this.running) return;
      await this.finishTail(skip < prepared.segments.length && prepared.first + prepared.segments.length === this.media.segment_count);
      if (!this.running) return;
      this.initializing = false;
      const range = hasRange(this.video, target);
      if (range >= 0 && this.video.currentTime < this.video.buffered.start(range))
        this.video.currentTime = this.video.buffered.start(range) + 0.001;
      if (range < 0 && !this.video.ended) await this.fill(this.index(target), 2);
      if (!this.running) return;
      this.timer = setInterval(() => this.pump().catch(cause => this.failure(cause)), 300);
      if (!saved.paused) this.video.play().catch(() => {});
      this.video.dispatchEvent(new Event('modeld.handoff'));
      this.request('session.pause', {paused: this.video.paused}).catch(() => {});
      this.statusTimer = setInterval(() => this.status(), 500);
      phase = 'on';
      render();
      this.pump().catch(cause => this.failure(cause));
    }
    status() {
      this.publish();
      if (!this.running || this.switching) return;
      const v = this.video, playing = !v.paused && !v.ended && !v.seeking;
      const buffer = ahead(v), waiting = playing && v.readyState < 3 && buffer < 0.15;
      const aligning = this.nativeClock && (v.seeking || (!v.paused && v.readyState < 3));
      const next = waiting || aligning ? 'buffering' : 'on';
      const quality = v.getVideoPlaybackQuality?.();
      const now = Date.now();
      // Dropped frames can be caused by decoding, presentation, or a refresh-rate
      // limit. Only report the observation, separately from waiting for segments.
      if (!playing || waiting || !quality) {
        this.sample = null;
        this.drops = '';
      } else if (!this.sample || now - this.sample.at >= 2000) {
        if (this.sample) {
          const frames = quality.totalVideoFrames - this.sample.frames;
          const dropped = quality.droppedVideoFrames - this.sample.dropped;
          this.drops = buffer > 1 && frames > 0 && dropped > frames * 0.05
            ? '已缓冲，近两秒播放掉帧 ' + dropped + ' / ' + frames : '';
        }
        this.sample = {at: now, frames: quality.totalVideoFrames, dropped: quality.droppedVideoFrames};
      }
      const queued = this.oldUntil && v.currentTime < this.oldUntil;
      const detail = aligning ? '正在等待插帧视频分段' : queued && !waiting ? '即将在关键帧切换'
        : waiting ? '正在等待插帧分段' : this.drops || '';
      if (phase !== next || this.detail !== detail) {
        phase = next; this.detail = detail; render();
      }
    }
    async finishTail(appended) {
      if (appended) this.tailAppended = true;
      if (appended || this.segmentPresent(this.media.segment_count - 1)) {
        await this.mutate(() => {
          if (this.source.readyState === 'open') this.source.endOfStream();
        });
      }
    }
    async fill(start, count) {
      const generation = this.generation;
      let tail = false;
      for (let i = start; i < Math.min(this.media.segment_count, start + count); i++) {
        if (!this.running || generation !== this.generation) return;
        if (this.segmentPresent(i)) continue;
        const data = await this.segment(i);
        if (!this.running || generation !== this.generation) return;
        await this.append(data);
        if (!this.running || generation !== this.generation) return;
        if (i === this.media.segment_count - 1) tail = true;
      }
      await this.finishTail(tail);
    }
    segmentPresent(index) {
      // Audio rounding can cover a tiny unrequested video tail. Only an actual
      // successful final append authorizes endOfStream.
      if (index === this.media.segment_count - 1 && !this.tailAppended) return false;
      const start = this.boundary(index);
      const end = Math.min(this.boundary(index + 1), this.media.duration_seconds);
      const tolerance = Math.min(0.08, (end - start) / 4);
      const ranges = this.video.buffered;
      for (let i = 0; i < ranges.length; i++)
        if (ranges.start(i) <= start + tolerance && ranges.end(i) >= end - tolerance) return true;
      return false;
    }
    async pump() {
      if (this.nativeClock) return this.pumpDash();
      if (!this.running || this.busy || this.committing || !this.buffer || this.source.readyState === 'closed') return;
      if (this.source.readyState === 'ended' && this.video.ended) return;
      this.busy = true;
      const generation = this.generation;
      try {
        // Once the new rate is playing, evict old-rate history. A later
        // backward seek will request data from the new lease.
        if (this.oldUntil && (this.seekHistory || this.video.currentTime >= this.oldUntil + 0.1)) {
          const cut = this.oldUntil;
          await this.write(() => this.buffer.remove(0, cut - 0.08));
          if (!this.running || generation !== this.generation) return;
          this.oldUntil = 0;
          this.priorMedia = null;
          this.seekHistory = false;
          await this.finishTail(false);
        }
        // MSE extends removals to the next random access point. Keep the current
        // GOP and the AAC packet overlapping its start, even with zero lookback.
        const keep = this.video.currentTime - this.preferences.backSeconds;
        if (keep > 0) {
          const trim = this.boundary(this.index(keep)) - 0.08;
          if (this.video.buffered.length && this.video.buffered.start(0) < trim - 5) {
            await this.write(() => this.buffer.remove(0, trim));
            if (!this.running || generation !== this.generation) return;
            await this.finishTail(false);
          }
        }
        if (!this.running || generation !== this.generation) return;
        const position = this.video.currentTime, available = ahead(this.video);
        const end = position + available;
        const atEnd = this.tailAppended && this.source.readyState === 'ended' &&
          end >= this.media.duration_seconds - 0.02;
        // When both leases are alive, the visible stream keeps a small safety
        // margin and leaves the remaining GPU time to the requested quality.
        const target = this.switching ? Math.min(this.preferences.bufferSeconds,
          Math.max(2 * this.media.segment_seconds, 3 * this.video.playbackRate)) : this.preferences.bufferSeconds;
        if (available < target && !atEnd) {
          const start = this.index(end + (available ? 0.025 : 0));
          await this.fill(start, this.switching ? 1 : 2);
        }
      } catch (cause) {
        if (generation === this.generation && cause.name !== 'QuotaExceededError') throw cause;
      } finally {
        this.busy = false;
        if (this.running && generation !== this.generation) this.pump().catch(cause => this.failure(cause));
      }
    }
    retire() {
      this.running = false;
      this.generation++;
      this.source?.removeEventListener('sourceclose', this.sourceClosed);
      this.cancelOpen?.();
      clearInterval(this.timer);
      clearInterval(this.statusTimer);
      for (const [type, handler] of this.events) this.video.removeEventListener(type, handler);
      if (this.buffer?.updating) try { this.buffer.abort(); } catch {}
      if (this.callback != null) this.video.cancelVideoFrameCallback?.(this.callback);
    }
    discard() {
      this.retire();
      if (this.url) URL.revokeObjectURL(this.url);
    }
    async restore() {
      this.retire();
      await this.takeover?.catch(() => {});
      try {
        if (this.nativeClock && this.claiming) {
          await this.claiming.catch(() => {});
          await this.dash('restore');
        } else if (this.attached) await call('page.restore');
      } finally { if (this.url) URL.revokeObjectURL(this.url); }
    }
  }

  // The last segment can be buffered long before playback ends. Watch the
  // actual player, including while the first remote open is still pending.
  let watchedVideo;
  function playbackEnded() {
    if (watchedVideo?.ended) stop();
  }
  function watchEnd(v) {
    watchedVideo?.removeEventListener('ended', playbackEnded);
    watchedVideo = v;
    watchedVideo?.addEventListener('ended', playbackEnded);
  }
  async function stop() {
    epoch++;
    if (closing) return closing;
    watchEnd(null);
    preparing?.discard();
    preparing = null;
    const current = player;
    player = null;
    error = ''; phase = 'closing';
    restoring = current?.restore().catch(cause => { error = cause.message; }) || Promise.resolve();
    closing = Promise.all([restoring, call('session.stop').catch(() => {})]).finally(() => {
      closing = null; restoring = null; phase = 'off'; fps = 0; render();
    });
    render();
    return closing;
  }
  async function fail(cause) {
    const message = cause?.message || String(cause);
    const stopped = stop(), current = epoch;
    await stopped;
    if (current !== epoch) return;
    error = message;
    render();
  }
  async function restoreNative(resume) {
    const route = routeKey(), original = video();
    const stopped = stop(), latest = epoch;
    // Allow Bilibili's own quality handler as soon as local DASH is ready.
    // A stalled remote DELETE should never hold a native selection hostage.
    await restoring;
    if (route === routeKey() && original === video() && epoch === latest) resume();
    await stopped;
  }
  async function select(targetFps) {
    if (closing) return;
    if (phase === 'opening' && player?.switching && !player.committing) {
      // During a rate switch, either canceling the pending rate or choosing
      // the visible one again should leave the visible stream untouched.
      epoch++;
      preparing?.discard();
      preparing = null;
      const keep = player;
      const canceled = keep.request('session.cancelReplacement').catch(() => {});
      keep.hold(false);
      fps = keep.media.output_fps;
      phase = 'on';
      render();
      return canceled;
    }
    if (fps === targetFps) return stop();
    if (phase === 'opening') {
      const route = routeKey(), original = video();
      const stopped = stop(), latest = epoch;
      await stopped;
      if (epoch !== latest || route !== routeKey() || original !== video()) return;
    }
    const clock = video();
    if (clock?.ended) {
      if (player) await stop();
      return;
    }
    watchEnd(clock);
    const previous = player;
    previous?.hold(true);
    const current = ++epoch;
    let replacementId;
    originalRoute = routeKey();
    error = ''; phase = 'opening'; fps = targetFps; render();
    try {
      if (clock?.mediaKeys) throw Error('受保护的视频无法插帧');
      const nativeClock = previous?.nativeClock ?? !!clock?.parentElement;
      const opened = await call('session.open', {targetFps, replace:previous?.created.id, nativeClock});
      if (current !== epoch) return;
      if (clock !== video() || clock?.ended) return stop();
      if (previous) replacementId = opened.created.id;
      if (opened.created.manifest.media.output_fps !== targetFps) throw Error('插帧帧率与所选档位不一致');
      const next = new Playback(opened, !!previous);
      if (previous) preparing = next;
      else player = next;
      await next.begin();
    } catch (cause) {
      if (current !== epoch) return;
      if (previous && player === previous && previous.running && preparing?.claiming) {
        // The shared video track may already contain the new codec's init.
        // Restore DASH before any old-lease fragment can reach the decoder.
        await fail(cause);
        return;
      }
      if (previous && player === previous && previous.running) {
        if (cause.code === 'session_limit' && !previous.nativeClock) {
          // A one-slot service must go through the native stream to free its
          // slot. Keep that stream playing while preparing the new target.
          const route = routeKey(), original = video(), stopped = stop(), latest = epoch;
          await stopped;
          if (epoch === latest && routeKey() === route && video() === original) await select(targetFps);
          return;
        }
        preparing?.discard();
        preparing = null;
        if (replacementId) {
          await call('session.abort', {session:replacementId}).catch(() => {});
          if (current !== epoch) return;
        }
        previous.hold(false);
        previous.pump().catch(reason => previous.failure(reason));
        fps = previous.media.output_fps;
        error = cause.message;
        phase = 'on';
        render();
      } else await fail(cause);
    }
  }
  async function toggle() {
    if (phase !== 'off') return stop();
    const current = epoch, route = routeKey();
    try {
      const preferences = await call('preferences.get');
      if (current === epoch && route === routeKey()) await select(preferences.targetFps);
    } catch (cause) {
      if (current === epoch) { error = cause.message; render(); }
    }
  }
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message.type === 'modeld.toggle') { toggle(); reply({ok: true}); }
    if (message.type === 'modeld.failure' && phase !== 'off' && !closing) fail(Error(message.error));
    if (message.type === 'modeld.status') reply(playbackState());
  });
  document.addEventListener('keydown', event => {
    if (chrome.runtime?.id && event.altKey && event.shiftKey && event.code === 'KeyI' && !event.repeat &&
        !event.target.closest('input,textarea,[contenteditable="true"]')) {
      event.preventDefault();
      toggle();
    }
  });
  const maintenance = setInterval(() => {
    if (!chrome.runtime?.id) {
      clearInterval(maintenance);
      watchEnd(null);
      epoch++;
      player?.discard();
      preparing?.discard();
      player = preparing = null;
      return;
    }
    menu.mount();
    if (phase !== 'off' && (watchedVideo?.ended || routeKey() !== originalRoute ||
        (player && (!player.clock.isConnected || player.clock !== video())))) stop();
  }, 1000);
  window.addEventListener('modeld.native-source-change', () => { if (phase !== 'off') stop(); });
  document.addEventListener('fullscreenchange', menu.mount);
  window.addEventListener('pagehide', () => { if (phase !== 'off') stop(); else epoch++; });
  render();
  call('config.get').then(value => {
    if (value.service.configured && value.preferences.autoEnable)
      setTimeout(() => { if (epoch === 0) toggle(); }, 2500);
  }).catch(() => {}); // The page remains usable if the optional native host is absent.
})();
