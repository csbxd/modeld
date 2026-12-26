// The desktop player rebuilds its panel on each trip into Settings > Quality.
// Leave the native video, settings button and native quality clicks under its control.
(() => {
  if (globalThis.modeldQualityMenu) return;
  const supportedPage = () => location.pathname === '/watch' && !!new URLSearchParams(location.search).get('v');
  const invalidated = () => globalThis.chrome && !chrome.runtime?.id;
  const styles = [
    '#movie_player .ytp-settings-menu[data-modeld-sized], #movie_player .ytp-settings-menu[data-modeld-sized] .ytp-quality-menu { height: var(--modeld-height) !important }',
    '#movie_player .ytp-quality-menu [data-modeld-fps]:focus-visible { outline: 2px solid currentColor; outline-offset: -2px }',
    '#movie_player .ytp-menuitem-content[data-modeld-label] > * { display: none !important }',
    '#movie_player .ytp-menuitem-content[data-modeld-label]::before { content: attr(data-modeld-label); white-space: nowrap }',
    '#movie_player .modeld-notice { position:absolute; bottom:76px; left:16px; z-index:100; max-width:calc(100% - 32px); padding:8px 12px; box-sizing:border-box; border-radius:8px; background:rgba(0,0,0,.8); color:white; font:14px/1.5 system-ui,sans-serif; pointer-events:none; overflow-wrap:anywhere }'
  ].join('\n');

  function option(fps) {
    const item = document.createElement('div');
    item.className = 'ytp-menuitem';
    item.dataset.modeldFps = String(fps);
    item.setAttribute('role', 'menuitemradio');
    item.tabIndex = 0;
    const label = document.createElement('div'), text = document.createElement('span'), badge = document.createElement('span');
    label.className = 'ytp-menuitem-label';
    badge.className = 'ytp-menu-label-secondary';
    label.append(text, badge);
    item.append(label);
    return {item, label, text, badge, fps};
  }

  // YouTube sets pixel heights before our rows exist. Grow only this submenu,
  // retaining the player's own scroll container near the top edge.
  function fit(player, settings, list) {
    const panel = list?.parentElement;
    const nativeHeight = parseFloat(panel?.style.height);
    if (nativeHeight && !panel.classList.contains('ytp-panel-animate-forward')) {
      const available = settings.getBoundingClientRect().bottom - player.getBoundingClientRect().top - 8;
      const contents = [...panel.children].reduce((sum, child) => sum + child.offsetHeight, 1);
      const height = Math.min(contents, Math.floor(available));
      if (height > nativeHeight + 1) {
        settings.style.setProperty('--modeld-height', height + 'px');
        settings.toggleAttribute('data-modeld-sized', true);
        return;
      }
    }
    settings.style.removeProperty('--modeld-height');
    settings.removeAttribute('data-modeld-sized');
  }

  // Keep exactly one checked radio while active. Restore the site's selection
  // before its own handlers run, including when they pick Auto.
  function nativeCheck(list, active) {
    const native = [...list.children].filter(item => !item.dataset.modeldFps);
    const selected = native.find(item => item.getAttribute('aria-checked') === 'true');
    const saved = native.find(item => item.hasAttribute('data-modeld-checked'));
    if (saved && (!active || selected)) {
      if (!selected) saved.setAttribute('aria-checked', 'true');
      saved.removeAttribute('data-modeld-checked');
    }
    if (active && selected) {
      selected.setAttribute('data-modeld-checked', '');
      selected.setAttribute('aria-checked', 'false');
    }
  }

  globalThis.modeldQualityMenu = (choose, restore) => {
    const options = [option(120), option(60)];
    const style = document.createElement('style'), notice = document.createElement('div');
    style.className = 'modeld-youtube-style';
    style.textContent = styles;
    notice.className = 'modeld-notice';
    notice.setAttribute('role', 'status');
    let state = {phase: 'off', fps: 0, error: ''};
    let player, settings, list, timer, qualityTitle, destroyed = false;

    function activate(event) {
      if (invalidated() || !supportedPage()) return;
      const row = event.target.closest('.ytp-menuitem');
      if (!row || row.parentElement !== list) return;
      const option = options.find(candidate => candidate.item === row);
      if (event.type === 'keydown' && !['Enter', ' '].includes(event.key)) return;
      if (event.type === 'keyup' && (!option || event.key !== ' ')) return;
      if (!option) {
        if (state.phase !== 'off' && state.phase !== 'closing' && row.getAttribute('role') === 'menuitemradio') {
          nativeCheck(list, false);
          restore(() => {});
        }
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat || state.phase === 'closing') return;
      // If the gear regains focus on Space-down, YouTube handles its release
      // as a play/pause shortcut and changes the user's playback state.
      if (event.type === 'keydown' && event.key === ' ') return;
      const button = player.querySelector('.ytp-settings-button');
      if (button?.getAttribute('aria-expanded') === 'true') button.click();
      choose(option.fps);
    }

    function render() {
      if (!settings) return;
      const {phase, fps, error, detail} = state;
      const active = phase === 'on' || phase === 'buffering';
      const chinese = /^zh/i.test(document.documentElement.lang);
      const status = phase === 'opening' ? (chinese ? '准备中…' : 'Loading…')
        : phase === 'closing' ? (chinese ? '恢复中…' : 'Restoring…')
        : phase === 'buffering' ? (chinese ? '缓冲中…' : 'Buffering…') : '';
      // Learn the localized parent row's title, falling back to the resolution
      // for sessions started via the popup before the menu was opened.
      for (const value of settings.querySelectorAll('.ytp-menuitem-content')) {
        const name = value.parentElement.querySelector('.ytp-menuitem-label')?.textContent.trim();
        if (phase !== 'off' && ((qualityTitle && name === qualityTitle) || /\d{3,4}p/i.test(value.textContent)))
          value.dataset.modeldLabel = status || fps + ' FPS';
        else delete value.dataset.modeldLabel;
      }
      if (!list) return;
      nativeCheck(list, active);
      list.dataset.modeldState = phase;
      if (error) list.dataset.modeldError = error;
      else delete list.dataset.modeldError;
      const video = player.querySelector('video.html5-main-video');
      const resolution = Math.min(video?.videoWidth, video?.videoHeight);
      for (const {item, label, text, badge, fps: value} of options) {
        const chosen = fps === value && phase !== 'off';
        const name = (resolution ? resolution + 'p ' : '') + value + ' FPS ';
        const hint = chosen && status || (chinese ? 'RIFE 插帧' : 'RIFE');
        if (label.parentElement !== item) item.replaceChildren(label);
        if (text.parentElement !== label || badge.parentElement !== label) label.replaceChildren(text, badge);
        if (text.textContent !== name) text.textContent = name;
        if (badge.textContent !== hint) badge.textContent = hint;
        if (item.getAttribute('aria-checked') !== String(chosen && active))
          item.setAttribute('aria-checked', String(chosen && active));
        item.setAttribute('aria-busy', String(chosen && phase === 'opening'));
        item.setAttribute('aria-disabled', String(phase === 'closing'));
        item.title = error || (chosen && detail) || (chosen && active
          ? (chinese ? '切回 YouTube 原画质' : 'Restore YouTube quality')
          : (chinese ? '保持当前分辨率，插帧至 ' : 'Interpolate at the current resolution to ') + value + ' FPS · RIFE Heavy FP32');
      }
    }

    function detach() {
      if (!list) return;
      nativeCheck(list, false);
      list.removeEventListener('click', activate, true);
      list.removeEventListener('keydown', activate, true);
      list.removeEventListener('keyup', activate, true);
      for (const {item} of options) item.remove();
      delete list.dataset.modeldState;
      delete list.dataset.modeldError;
      list = null;
    }

    const observer = new MutationObserver(mount);
    function unmount() {
      observer.disconnect();
      detach();
      if (settings) {
        fit(player, settings, null);
        for (const value of settings.querySelectorAll('[data-modeld-label]')) delete value.dataset.modeldLabel;
      }
      clearTimeout(timer);
      notice.remove();
      style.remove();
      player = settings = null;
    }
    function destroy() {
      if (destroyed) return;
      destroyed = true;
      document.removeEventListener('yt-navigate-finish', mount);
      unmount();
    }
    function mount() {
      if (destroyed) return;
      if (invalidated()) return destroy();
      const current = supportedPage() ? document.getElementById('movie_player') : null;
      const popup = current?.querySelector('.ytp-settings-menu');
      if (current !== player || settings !== popup) {
        unmount();
        player = current;
        settings = popup;
        if (player) observer.observe(player, {childList: true, attributes: true, attributeFilter: ['class']});
        if (settings) observer.observe(settings, {childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'aria-checked']});
      }
      if (!settings) return;
      if (style.parentElement !== player) {
        player.querySelector('.modeld-youtube-style')?.remove();
        player.append(style);
      }
      const video = player.querySelector('video.html5-main-video');
      const available = video && !video.mediaKeys && video.duration !== Infinity &&
        !['ad-showing', 'ad-interrupting', 'ytp-live'].some(name => player.classList.contains(name));
      const next = available ? settings.querySelector('.ytp-quality-menu .ytp-panel-menu') : null;
      if (list !== next) {
        detach();
        list = next;
        if (list) {
          qualityTitle = list.parentElement.querySelector('.ytp-panel-title')?.textContent.trim();
          list.addEventListener('click', activate, true);
          list.addEventListener('keydown', activate, true);
          list.addEventListener('keyup', activate, true);
        }
      }
      if (list) {
        for (const child of [...list.children]) {
          if (child.dataset.modeldFps && !options.some(({item}) => item === child)) child.remove();
        }
        if (options.some(({item}) => item.parentElement !== list)) list.prepend(...options.map(option => option.item));
      }
      render();
      fit(player, settings, list);
    }

    document.addEventListener('yt-navigate-finish', mount);
    mount();
    return {
      mount, destroy,
      update(value) {
        if (destroyed) return;
        if (value.error !== state.error) {
          clearTimeout(timer);
          notice.remove();
          if (value.error && player) {
            notice.textContent = value.error;
            player.append(notice);
            timer = setTimeout(() => notice.remove(), 6000);
          }
        }
        state = value;
        render();
      }
    };
  };
})();
