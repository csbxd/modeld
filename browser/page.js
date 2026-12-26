(()=>{
  // Older versions installed a non-configurable bridge in the page's main
  // world. Chrome can replace the extension without reloading the document.
  const key=Symbol.for('org.csbxd.modeld.page.v2_2_2');
  if(window[key])return;
  let active=null,restoring=null;
  const video=()=>window.player?.mediaElement?.()||document.querySelector('video,bwp-video');
  async function migrate(){
    if(active)return restore();
    const legacy=['org.csbxd.modeld.page.v2_2','org.csbxd.modeld.page']
      .map(name=>window[Symbol.for(name)]).find(api=>api?.active?.());
    if(!legacy?.active?.())return;
    const cid=window.player?.getManifest?.()?.cid,prior=legacy.probe()?.cid;
    if(cid&&prior&&String(cid)!==String(prior))return;
    await legacy.restore();
  }
  const allowed=value=>{
    try{const u=new URL(value);return ['http:','https:'].includes(u.protocol)&&(/\.(bilivideo\.com|bilivideo\.cn)$/).test(u.hostname);}catch{return false;}
  };
  const file=value=>{try{return new URL(value).pathname.split('/').pop();}catch{return '';}};
  function urls(selected,entries){
    if(!file(selected))throw Error('尚未取得当前媒体地址，请先播放几秒');
    const candidates=[];
    const add=value=>{if(typeof value==='string'&&allowed(value)&&file(value)===file(selected)&&!candidates.includes(value))candidates.push(value);};
    for(const entry of entries||[]){
      add(entry.baseUrl);
      for(const backup of entry.backupUrl||[])add(backup);
    }
    candidates.sort((a,b)=>{
      const rank=value=>{const u=new URL(value);return (u.protocol==='https:'?0:2)+(u.hostname.startsWith('upos-')?0:1);};
      return rank(a)-rank(b);
    });
    const result=candidates.filter(value=>value!==selected);
    if(allowed(selected))result.push(selected);
    if(!result.length)throw Error('当前媒体没有同一文件的官方备用地址');
    return result.slice(0,9);
  }
  function sameMedia(state){
    const p=window.player,info=p?.getManifest?.()||{};
    return p?.__core?.()===state.k&&state.v===video()&&
      (!state.source.cid||!info.cid||String(state.source.cid)===String(info.cid));
  }
  function ownsSource(state){
    return sameMedia(state)&&state.k.player===state.adapter&&
      (!state.url||(state.v.src===state.url&&!state.v.srcObject));
  }
  function probe(options){
    if(active){
      if(!ownsSource(active))throw Error('播放器已切换，请重新选择插帧');
      return {...active.source,position:active.v.currentTime,paused:active.v.paused};
    }
    const p=window.player,k=p?.__core?.(),v=video(),dash=k?.getCorePlayer?.();
    if(!p||!k||!v||!dash||typeof k.getCurrentPlayURLFor!=='function')throw Error('当前页面播放器尚未准备好');
    const manifest=dash.getSource?.()||{};
    const selectedVideo=k.getCurrentPlayURLFor('video'),selectedAudio=k.getCurrentPlayURLFor('audio');
    const info=p.getManifest?.()||{};
    const selectedItem=document.querySelector?.('.bpx-player-ctrl-quality-menu [data-value].bpx-state-active');
    if(selectedItem?.textContent?.includes('试用中'))
      throw Error('请先结束 B 站试看，选择可完整播放的画质后再插帧');
    const videoUrls=urls(selectedVideo,manifest.video);
    const audioEntries=manifest.audio||[];
    if(!options?.nativeClock&&!selectedAudio&&audioEntries.length)throw Error('当前音轨尚未准备好，请先播放几秒后再开启插帧');
    let audio=null;
    if(selectedAudio&&!options?.nativeClock){
      const exact=audioEntries.find(entry=>file(entry.baseUrl)===file(selectedAudio));
      // The browser transport accepts the selected AAC track without changing audio quality.
      if(!exact)throw Error('当前选中的音轨不在标准 AAC 列表中，请先在 B 站切换为标准音质');
      audio=urls(selectedAudio,audioEntries);
    }
    if(v.videoWidth>0&&(Math.max(v.videoWidth,v.videoHeight)>1920||Math.min(v.videoWidth,v.videoHeight)>1080))
      throw Error('请在 B 站选择 1080p 或以下画质');
    return {video:videoUrls,audio,width:v.videoWidth,height:v.videoHeight,
      identity:JSON.stringify([info.bvid,info.cid,file(selectedVideo),options?.nativeClock?'':file(selectedAudio)]),
      position:v.currentTime,duration:v.duration,paused:v.paused,bvid:info.bvid,cid:info.cid,p:info.p,
      user_agent:navigator.userAgent,title:document.title};
  }
  function snapshot(v){
    return {paused:v.paused,position:v.currentTime,rate:v.playbackRate,volume:v.volume,muted:v.muted};
  }
  function levels(v,state){
    v.playbackRate=state.rate;v.volume=state.volume;v.muted=state.muted;
  }
  function attach(state,url,saved){
    const v=state.v;
    if(state.handoff)v.removeEventListener('modeld.handoff',state.handoff);
    state.url=url;
    state.saved=saved;
    state.pending=true;
    state.handoff=()=>{state.pending=false;};
    v.addEventListener('modeld.handoff',state.handoff,{once:true});
    v.src=url;levels(v,saved);
  }
  async function takeover({url,duration,identity}){
    if(restoring)await restoring;
    if(typeof url!=='string'||!url.startsWith('blob:'+location.origin+'/'))throw Error('无效的网页媒体地址');
    const source=probe(),p=window.player,k=p.__core(),original=k.player,v=video();
    if(identity&&identity!==source.identity)throw Error('准备期间原视频或清晰度发生变化，请重新选择插帧');
    const saved=snapshot(v);
    if(active){
      // Switching 60 <-> 120 leaves the same native DASH instance detached.
      attach(active,url,saved);
      return saved;
    }
    const originalSource=original.getSource();
    try{
      p.pause();
      original.attachSource(null);
    }catch(error){
      const prior={source,k,original,originalSource,v,adapter:original,saved,pending:true};
      if(sameMedia(prior)&&k.player===original){
        if(!original.getSource())await reattach(prior);
        else if(!saved.paused)v.play().catch(()=>{});
      }
      throw error;
    }
    const ahead=()=>{for(let i=0;i<v.buffered.length;i++)if(v.buffered.start(i)<=v.currentTime+0.1&&v.buffered.end(i)>v.currentTime)return v.buffered.end(i)-v.currentTime;return 0;};
    const replacements={
      play:()=>v.play(),pause:()=>v.pause(),isPaused:()=>v.paused,isSeeking:()=>v.seeking,
      time:()=>v.currentTime,duration:()=>Number.isFinite(v.duration)?v.duration:duration,
      seek:t=>{
        v.dispatchEvent(new Event('modeld.before-seek'));
        v.currentTime=Math.max(0,Math.min(duration,Number(t)));
      },
      getVideoElement:()=>v,getBufferLength:ahead,isReady:()=>true,isDynamic:()=>false,
      setQualityFor:(...args)=>restore().then(()=>{
        window.dispatchEvent(new Event('modeld.native-source-change'));
        if(window.player?.__core?.()===k)original.setQualityFor(...args);
      }),
      setVolume:n=>{v.volume=n;},getVolume:()=>v.volume,setMute:n=>{v.muted=n;},isMuted:()=>v.muted,
      setPlaybackRate:n=>{v.playbackRate=n;},getPlaybackRate:()=>v.playbackRate
    };
    k.player=new Proxy(original,{get:(target,name)=>Object.hasOwn(replacements,name)?replacements[name]:Reflect.get(target,name)});
    active={source,k,original,originalSource,v,adapter:k.player};
    attach(active,url,saved);
    return saved;
  }
  async function restore(){
    if(restoring)return restoring;
    if(!active)return;
    const state=active;active=null;
    state.v.removeEventListener('modeld.handoff',state.handoff);
    restoring=reattach(state).finally(()=>{restoring=null;});
    return restoring;
  }
  async function reattach(state){
    const {v,k,original,originalSource}=state;
    if(!v.isConnected||!ownsSource(state)){
      // The site may reuse its core for the next episode. Never reattach the
      // previous episode or reset a newly selected source in that case.
      if(k.player===state.adapter)k.player=original;
      if(window.player?.__core?.()!==k)try{original.reset?.();}catch{}
      return;
    }
    // Until the first range is ready, metadata can describe the temporary
    // pause and zero clock imposed by takeover. Preserve the saved intent.
    const saved=state.pending||v.readyState<1?state.saved:snapshot(v);
    v.pause();v.removeAttribute('src');v.load();k.player=original;
    original.attachSource(originalSource);
    const ready=()=>{
      if(v.readyState<1)return false;
      if(!v.isConnected||!sameMedia(state)||k.player!==original)return true;
      try{v.currentTime=saved.position;levels(v,saved);if(!saved.paused)v.play().catch(()=>{});else v.pause();}catch{}
      return true;
    };
    if(!ready())await new Promise((resolve,reject)=>{
      const done=()=>{
        clearTimeout(timer);v.removeEventListener('loadedmetadata',done);
        if(ready()||!sameMedia(state))resolve();
        else reject(Error('恢复原流超时，请重新选择 B 站画质'));
      };
      const timer=setTimeout(done,8000);v.addEventListener('loadedmetadata',done,{once:true});
    });
  }
  Object.defineProperty(window,key,{value:{probe,takeover,restore,migrate,active:()=>!!active},configurable:false});
})();
