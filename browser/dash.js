// Operate only on the active, clear DASH video track. The site's MediaSource,
// audio SourceBuffer, element, controls and playback clock stay attached.
(() => {
  const key = Symbol.for('org.csbxd.modeld.dash.1');
  if (window[key]) return;
  let current, serial = Promise.resolve();
  function track() {
    const player = window.player, video = player?.mediaElement?.() || document.querySelector('video');
    const dash = player?.__core?.()?.getCorePlayer?.();
    const proc = dash?.getActiveStream?.()?.getProcessors?.()?.find(p => p.getType() === 'video');
    const source = proc?.getMediaSource?.(), sink = proc?.getBuffer?.(), buffer = sink?.getBuffer?.();
    const schedule = proc?.getScheduleController?.(), fragments = proc?.getFragmentModel?.();
    const rep = proc?.getCurrentRepresentationInfo?.();
    if (!video || video.mediaKeys || !buffer?.changeType || !source || source.readyState === 'closed' ||
        !schedule?.stop || !schedule.start || !schedule.setSeekTarget || !proc.switchInitData ||
        !fragments?.executeRequest || !fragments.removeExecutedRequestsOverlappingTimeRange ||
        !sink.append || !rep?.codec || !dash.getAutoSwitchQualityFor || !dash.setAutoSwitchQualityFor)
      throw Error('当前播放器没有可切换的 DASH 视频轨');
    return {video, dash, proc, source, sink, buffer, schedule, fragments, rep};
  }
  function live(s) {
    return s.source.readyState !== 'closed' && s.video.isConnected &&
      window.player?.__core?.()?.getCorePlayer?.() === s.dash && s.proc.getBuffer?.()?.getBuffer?.() === s.buffer;
  }
  function wait(buffer) {
    if (!buffer.updating) return;
    return new Promise((resolve,reject) => {
      const finish = event => {
        clearTimeout(timer);
        for (const name of ['updateend','abort','error']) buffer.removeEventListener(name,finish);
        if (event?.type === 'updateend') resolve();
        else reject(Error('视频缓冲写入中断'));
      };
      const timer = setTimeout(finish, 6000);
      for (const name of ['updateend','abort','error']) buffer.addEventListener(name,finish);
    });
  }
  function claim(s) {
    const {dash, schedule, fragments, sink, buffer} = s;
    s.auto = dash.getAutoSwitchQualityFor('video');
    s.offset = buffer.timestampOffset;
    s.execute = fragments.executeRequest;
    s.append = sink.append;
    // DASH restarts its scheduler on play, seek and low buffer. Quiesce only
    // this processor, including late completions from before the cut.
    s.stop = () => schedule.stop();
    const reopen = () => {
      if (live(s) && s.source.readyState === 'ended' && !buffer.updating)
        buffer.timestampOffset = buffer.timestampOffset;
    };
    s.video.addEventListener('seeking',reopen);
    s.release = () => {
      s.video.removeEventListener('seeking',reopen);
      if (fragments.executeRequest === s.stop) fragments.executeRequest = s.execute;
      if (sink.append === s.stop) sink.append = s.append;
    };
    try {
      dash.setAutoSwitchQualityFor('video', false);
      schedule.stop();
      fragments.executeRequest = s.stop;
      sink.append = s.stop;
      if (fragments.executeRequest !== s.stop || sink.append !== s.stop)
        throw Error('当前视频轨不支持切换');
      fragments.abortRequests?.();
    } catch (error) {
      s.release();
      dash.setAutoSwitchQualityFor('video',s.auto);
      schedule.start();
      throw error;
    }
    current = s;
    s.heartbeat = setInterval(() => {
      if (current === s && (!live(s) || Date.now() - s.touched > 150000))
        dispatch('restore').catch(() => {});
    }, 3000);
    s.touched = Date.now();
  }
  async function restore() {
    const s = current;
    if (!s) return;
    current = null;
    clearInterval(s.heartbeat);
    s.release();
    if (!live(s)) return;
    const {video, dash, buffer, schedule, proc, fragments, rep} = s;
    schedule.stop();
    try {
      await wait(buffer);
      if (!live(s)) return;
      // Leave the current GOP playing until the native replacement is ready.
      const time = video.currentTime;
      const end = rangeEnd(buffer,time);
      const points = proc.getRepresentationController?.()?.getCurrentRepresentation?.()?.segments || [];
      const boundary = points.find(seg => seg.presentationStartTime > time + .6 * video.playbackRate
        && seg.presentationStartTime <= end + .002);
      const resume = video.paused ? time : boundary?.presentationStartTime ?? time;
      if (buffer.buffered.length && resume < s.source.duration) {
        buffer.remove(Math.max(0, resume), Infinity);
        await wait(buffer);
      }
      fragments.removeExecutedRequestsOverlappingTimeRange(resume,Infinity);
      buffer.changeType(rep.codec);
      buffer.timestampOffset = s.offset;
      if (resume > time) {
        const prior = buffer.appendWindowStart;
        buffer.appendWindowStart = Math.max(prior,resume - .001);
        let timer;
        const reset = () => {
          if (!live(s)) return;
          if (buffer.updating) { buffer.addEventListener('updateend',reset,{once:true}); return; }
          clearTimeout(timer);
          if (buffer.appendWindowStart === Math.max(prior,resume-.001))
            buffer.appendWindowStart = prior;
          buffer.removeEventListener('updateend',check);
          video.removeEventListener('seeking',reset);
        };
        const check = () => {
          if (rangeEnd(buffer,resume + .01) > resume + .02) reset();
        };
        buffer.addEventListener('updateend',check);
        video.addEventListener('seeking',reset,{once:true});
        timer = setTimeout(reset,5000);
      }
      schedule.setSeekTarget(resume + .001);
      proc.switchInitData(rep.quality, false);
      await wait(buffer);
    } finally {
      if (live(s)) {
        dash.setAutoSwitchQualityFor('video',s.auto);
        schedule.start();
      }
    }
  }
  function rangeEnd(buffer,time) {
    const r = buffer.buffered;
    for (let i=0;i<r.length;i++)
      if (r.start(i) <= time + .001 && r.end(i) > time) return r.end(i);
    return time;
  }
  // The site can round the duration up to the next second. With the video
  // scheduler suspended it never marks its own final request completed.
  function finishTail({source,video,duration}) {
    if (source.readyState !== 'open' || !duration || video.currentTime < duration - 8 ||
        Math.abs(source.duration - duration) > 1) return;
    const buffers = Array.from(source.sourceBuffers);
    if (buffers.length && buffers.every(b => !b.updating && b.buffered.length &&
        b.buffered.end(b.buffered.length-1) >= duration - .025))
      source.endOfStream();
  }
  async function write(s, data) {
    if (!live(s)) throw Error('播放器已切换');
    s.buffer.appendBuffer(Uint8Array.fromBase64(data));
    await wait(s.buffer);
  }
  async function handle(op, args) {
    if (op === 'restore') return restore();
    if (!current && op !== 'start') throw Error('插帧已关闭');
    const s = current || track(), {buffer, video} = s;
    if (!live(s)) throw Error('播放器已切换');
    s.touched = Date.now();
    if (op === 'range') {
      finishTail(s);
      const target = s.schedule.getBufferTarget?.();
      return {end:rangeEnd(buffer,video.currentTime), target: target > 0 ? target : null};
    }
    if (op === 'start') {
      if (video.seeking || Math.abs(video.currentTime - args.time) > Math.max(1, video.playbackRate))
        throw Error('切换期间播放位置已变化');
      if (args.cut > video.currentTime && rangeEnd(buffer,video.currentTime) < args.cut - .025)
        throw Error('切换位置未缓冲');
      if (!current) claim(s);
      await wait(buffer);
      if (!live(s)) throw Error('播放器已切换');
      buffer.changeType(args.mime);
      buffer.timestampOffset = 0;
      await write(s,args.header);
      for (const part of args.parts) await write(s,part);
      const end = args.end;
      if (buffer.buffered.length && buffer.buffered.end(buffer.buffered.length-1) > end + .025) {
        buffer.remove(end - .000001, Infinity);
        await wait(buffer);
      }
      s.cut = args.cut;
      s.duration = args.duration;
      finishTail(s);
      return true;
    }
    if (op === 'append') {
      await wait(buffer);
      // Do not keep playing the previous representation after a backward seek.
      const removeBefore = Math.max(video.currentTime - Math.max(6,args.back),
        video.currentTime > s.cut + .1 ? s.cut : 0);
      if (buffer.buffered.length && buffer.buffered.start(0) < removeBefore - .01) {
        buffer.remove(0, removeBefore - .000001);
        await wait(buffer);
      }
      if (video.currentTime > s.cut + .1) s.cut = 0;
      await write(s,args.part);
      finishTail(s);
      return true;
    }
    throw Error('未知视频轨操作');
  }
  function dispatch(op,args) {
    const work = serial.then(()=>handle(op,args));
    serial = work.catch(()=>{});
    return work;
  }
  dispatch.active = () => !!current && live(current);
  Object.defineProperty(window,key,{value:dispatch});
})();
