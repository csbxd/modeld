// Bilibili owns the menu and may rebuild it when the stream or screen mode changes.
(() => {
  if (globalThis.modeldQualityMenu) return;
  const controlSelector = '.bpx-player-ctrl-quality';
  const listSelector = '.bpx-player-ctrl-quality-menu';
  const itemSelector = '.bpx-player-ctrl-quality-menu-item';
  const styles = [
    '.bpx-player-ctrl-quality .bpx-player-ctrl-quality-menu-wrap { overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin }',
    '.bpx-player-ctrl-quality-result[data-modeld-label] > * { display: none !important }',
    '.bpx-player-ctrl-quality-result[data-modeld-label]::before { content: attr(data-modeld-label); white-space: nowrap }',
    '.bpx-player-ctrl-quality-menu[data-modeld-active] > .bpx-state-active:not([data-modeld-fps]) { color: inherit !important }',
    '.bpx-player-ctrl-quality-menu > [data-modeld-fps][aria-checked="true"] { color: #00aeec !important }',
    '.bpx-player-ctrl-quality-menu > [data-modeld-fps]:focus-visible { outline: 2px solid #00aeec; outline-offset: -2px }',
    '.bpx-player-ctrl-quality-menu [data-modeld-fps] .modeld-badge { position: absolute; right: 12px; height: 16px; padding: 0 5px; border-radius: 8px; font-size: 12px; color: #60d5ff; border: 1px solid currentColor; box-sizing: border-box; line-height: 14px }',
    '.modeld-notice { position:absolute; bottom:68px; left:20px; z-index:100; max-width:calc(100% - 40px); padding:8px 12px; box-sizing:border-box; border-radius:5px; background:rgba(20,20,20,.9); color:white; font:14px/1.5 system-ui,sans-serif; pointer-events:none; overflow-wrap:anywhere }'
  ].join('\n');

  function option(fps) {
    const item = document.createElement('li');
    // Native data-value=120 denotes 4K, not a frame rate. Keep our IDs disjoint.
    item.dataset.modeldFps = String(fps);
    item.className = 'bpx-player-ctrl-quality-menu-item';
    item.setAttribute('role', 'menuitemradio');
    item.tabIndex = 0;
    const text = document.createElement('span');
    text.className = 'bpx-player-ctrl-quality-text';
    text.textContent = fps + ' FPS 插帧';
    const badge = document.createElement('span');
    badge.className = 'modeld-badge';
    badge.setAttribute('aria-hidden', 'true');
    item.append(text, badge);
    return {item, text, badge, fps};
  }

  function removeLegacyToolbar() {
    const old = document.getElementById?.('modeld-browser'), shadow = old?.shadowRoot;
    if (!shadow?.querySelector('#toggle[title="Alt+Shift+I"]') ||
        !shadow.querySelector('#state') || !shadow.querySelector('#settings')) return;
    if (old.parentElement === document.body && !old.hasAttribute('data-controls')) {
      const container = document.querySelector('.bpx-player-container') ||
        document.querySelector('#bilibili-player,.bpx-player-primary-area');
      const wrapper = container?.closest('#playerWrap,.player-wrap') ||
        container?.closest('#bilibili-player') || container;
      const height = old.getBoundingClientRect().height;
      const value = wrapper?.style.getPropertyValue('margin-bottom');
      // 2.1.7 added the toolbar height to the computed margin. Only remove
      // that inline override if it still matches the exact old calculation.
      if (height > 0 && value?.endsWith('px')) {
        const priority = wrapper.style.getPropertyPriority('margin-bottom');
        wrapper.style.removeProperty('margin-bottom');
        const base = parseFloat(getComputedStyle(wrapper).marginBottom) || 0;
        if (Math.abs(parseFloat(value) - base - height) > 0.01)
          wrapper.style.setProperty('margin-bottom', value, priority);
      }
    }
    // Chrome can keep the old isolated world's interval and ResizeObserver
    // alive after updating the extension. They can reinsert this exact node.
    // Make it permanently layout-neutral before detaching it so the old
    // reserveSpacing() sees zero height even after a fullscreen transition.
    old.style.setProperty('display', 'none', 'important');
    old.inert = true;
    old.removeAttribute('id');
    old.remove();
  }

  globalThis.modeldQualityMenu = (choose, restore) => {
    const options = [option(120), option(60)];
    const style = document.createElement('style');
    style.className = 'modeld-quality-style';
    style.textContent = styles;
    const notice = document.createElement('div');
    notice.className = 'modeld-notice';
    notice.setAttribute('role', 'status');
    let control, list, timer, replay;
    let state = {phase: 'off', error: '', fps: 0};

    function noticeText(message) {
      clearTimeout(timer);
      notice.remove();
      if (!message) return;
      notice.textContent = message;
      document.querySelector('.bpx-player-container')?.append(notice);
      timer = setTimeout(() => notice.remove(), 6000);
    }
    function render() {
      if (!list) return;
      const {phase, fps, error, detail} = state;
      const result = control.querySelector('.bpx-player-ctrl-quality-result');
      const active = phase === 'on' || phase === 'buffering';
      const label = phase === 'off' ? '' : phase === 'opening' ? '准备中…'
        : phase === 'closing' ? '恢复中…' : phase === 'buffering' ? '缓冲中…' : fps + ' FPS';
      list.dataset.modeldState = phase;
      list.toggleAttribute('data-modeld-active', active);
      if (error) list.dataset.modeldError = error;
      else delete list.dataset.modeldError;
      if (result) {
        if (label) result.dataset.modeldLabel = label;
        else delete result.dataset.modeldLabel;
      }
      for (const {item, text, badge, fps: value} of options) {
        const chosen = fps === value && phase !== 'off';
        const status = chosen && phase === 'opening' ? '准备中' : chosen && phase === 'buffering' ? '缓冲中' : 'RIFE';
        // Quality changes can rewrite each LI's innerHTML, cloning its children.
        if (badge.parentElement !== item || text.parentElement !== item || item.children.length !== 2)
          item.replaceChildren(text, badge);
        if (badge.textContent !== status) badge.textContent = status;
        item.setAttribute('aria-checked', String(chosen && active));
        item.setAttribute('aria-busy', String(chosen && phase === 'opening'));
        item.setAttribute('aria-disabled', String(phase === 'closing'));
        item.title = error || (chosen && detail) || (chosen ? (active ? '切回 B 站原流' : '取消准备')
          : '保持当前分辨率，用 RIFE Heavy FP32 插帧至 ' + value + ' FPS');
      }
    }

    function activate(event) {
      if (globalThis.chrome && !chrome.runtime?.id) return;
      const item = event.target.closest(itemSelector);
      if (!item || item === replay || item.parentElement !== list) return;
      const option = options.find(option => option.item === item);
      if (event.type === 'keydown' && (!option || !['Enter', ' '].includes(event.key))) return;
      if (!option && (state.phase === 'off' || !item.hasAttribute('data-value'))) return;
      // Bilibili delegates clicks on the UL, including clicks on nested text/badges.
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat) return;
      if (option) {
        choose(option.fps);
      } else {
        const value = item.dataset.value;
        restore(() => {
          // The site may have replaced its menu while DASH was reattaching.
          mount();
          const selected = [...(list?.children || [])].find(li => li.dataset.value === value);
          if (selected && !selected.classList.contains('bpx-state-active')) {
            replay = selected;
            try { selected.click(); } finally { replay = null; }
          }
        });
      }
    }

    const observer = new MutationObserver(() => mount());
    function mount() {
      if (globalThis.chrome && !chrome.runtime?.id) {
        observer.disconnect();
        list?.removeEventListener('click', activate, true);
        list?.removeEventListener('keydown', activate, true);
        return;
      }
      removeLegacyToolbar();
      const current = document.querySelector(controlSelector);
      const menu = current?.querySelector(listSelector);
      if (control !== current) {
        observer.disconnect();
        control = current;
        if (control) observer.observe(control, {subtree: true, childList: true});
      }
      if (list !== menu) {
        list?.removeEventListener('click', activate, true);
        list?.removeEventListener('keydown', activate, true);
        list = menu;
        // After an extension update Chrome can keep the previous content script's
        // DOM but discard its isolated JS world. Adopt a clean pair of options.
        for (const child of [...(list?.children || [])]) {
          if (child.dataset.modeldFps && !options.some(({item}) => item === child)) child.remove();
        }
        list?.addEventListener('click', activate, true);
        list?.addEventListener('keydown', activate, true);
      }
      if (!list) return;
      if (style.parentElement !== control) {
        control.querySelector('.modeld-quality-style')?.remove();
        control.append(style);
      }
      if (options.some(({item}) => item.parentElement !== list)) {
        list.prepend(...options.map(({item}) => item));
      }
      render();
    }
    mount();
    return {
      mount,
      update(value) {
        if (value.error !== state.error) noticeText(value.error);
        state = value;
        render();
      }
    };
  };
})();
