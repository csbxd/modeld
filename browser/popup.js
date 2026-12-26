const element = id => document.getElementById(id);
let current;
async function send(type, value = {}) {
  const response = await chrome.runtime.sendMessage({type, ...value});
  if (!response?.ok) throw Error(response?.error || '连接失败');
  return response.value;
}
async function refresh() {
  [current] = await chrome.tabs.query({active: true, currentWindow: true});
  if (!/^https:\/\/(?:www|m)\.bilibili\.com\/(?:video|bangumi\/play)\//.test(current?.url || '')) {
    element('status').textContent = '打开一个 B 站视频页后使用';
    element('toggle').disabled = true;
    return;
  }
  const state = await send('tab.status', {tabId: current.id});
  const title = {opening: '正在准备', closing: '正在恢复原流', on: '插帧已开启', buffering: '正在缓冲'};
  const status = state.active ? [title[state.phase] || '插帧', state.fps + ' FPS'].join(' · ')
    : '在播放器清晰度菜单中选择 60 或 120 FPS 插帧';
  element('status').textContent = state.error || state.detail || status;
  element('metrics').textContent = state.active && state.frames && ['on', 'buffering'].includes(state.phase)
    ? state.rate + ' 倍速 · 已缓冲 ' + state.ahead.toFixed(1) + ' 秒 · 掉帧 ' + state.dropped + ' / ' + state.frames : '';
  element('toggle').disabled = state.phase === 'closing';
  element('toggle').textContent = state.active ? '关闭插帧' : '开启插帧';
  setTimeout(update, 1000);
}
function update() {
  refresh().catch(error => { element('status').textContent = error.message; });
}
element('toggle').onclick = async () => {
  try {
    await send('tab.toggle', {tabId: current.id});
    window.close();
  } catch (error) { element('status').textContent = error.message; }
};
element('options').onclick = () => chrome.runtime.openOptionsPage();
update();
