import {preferences} from './settings.js';
import {isUniversal,isYoutube,universalOrigins,youtubeOrigin} from './sites.js';

const $ = id => document.getElementById(id);
const form = $('settings');
$('version').textContent = '扩展 ' + chrome.runtime.getManifest().version;
const serviceFields = ['endpoint', 'connect', 'token'];
const numeric = {
  av1TargetBitrateMbps: ['av1-target-bitrate', 'AV1 目标码率'],
  av1MaxBitrateMbps: ['av1-max-bitrate', 'AV1 峰值码率'],
  qp: ['qp', 'H.264 量化参数'],
  bufferSeconds: ['buffer', '前向缓冲'],
  backSeconds: ['back', '后向缓冲'],
  cacheMiB: ['cache', '分段缓存']
};
let saved, original, busy = false, loaded = false;
let current, active = false, canToggle = false, refreshTimer, refreshId = 0;

async function send(type, values = {}) {
  const response = await chrome.runtime.sendMessage({type, ...values});
  if (!response?.ok) throw Error(response?.error || '扩展连接失败');
  return response.value;
}
function message(id, text, style = '') {
  $(id).textContent = text;
  $(id).className = style;
}
function showService() {
  $('service').scrollIntoView({block: 'start'});
  $('endpoint').focus({preventScroll: true});
  $('endpoint').scrollIntoView({block: 'nearest'});
}
$('jump').onclick = showService;

const selected = name => form.elements.namedItem(name).value;
function populate() {
  const {service, preferences:pref} = saved;
  $('endpoint').value = service.endpoint;
  $('connect').value = service.connect_address;
  $('token').value = '';
  form.elements.namedItem('fps').value = String(pref.targetFps);
  form.elements.namedItem('codec').value = pref.videoCodec;
  $('auto').checked = pref.autoEnable;
  $('youtube').checked = !!saved.sites?.youtube;
  $('universal').checked = !!saved.sites?.universal;
  for (const [key, [id]] of Object.entries(numeric)) $(id).value = String(pref[key]);
  original = snapshot();
}
function snapshot() {
  return [selected('fps'),selected('codec'),$('auto').checked,
    ...Object.values(numeric).map(([id]) => $(id).value),$('endpoint').value,$('connect').value];
}
function serviceChanged() {
  return !!saved && ($('endpoint').value.trim() !== saved.service.endpoint ||
    $('connect').value.trim() !== saved.service.connect_address || !!$('token').value.trim());
}
function dirty() {
  return !!original && (snapshot().some((v,i) => v !== original[i]) || !!$('token').value);
}
function buttons() {
  $('fields').disabled = !loaded || busy;
  $('save').disabled = busy || (loaded && !dirty());
  $('save').textContent = loaded ? '保存设置' : '重试';
  $('test').textContent = serviceChanged() ? '保存并测试' : '测试连接';
  $('toggle').disabled = busy || !canToggle || (!loaded && !active);
  $('toggle').textContent = active ? '关闭插帧' : dirty() ? '保存并开启' : '开启插帧';
}
function invalid(id, reason) {
  $(id).setAttribute('aria-invalid', 'true');
  const error = Error(reason);
  error.field = id;
  throw error;
}
function readPreferences() {
  const result = {...saved.preferences, autoEnable:$('auto').checked,
    targetFps:Number(selected('fps')),videoCodec:selected('codec')};
  for (const [key, [id, title]] of Object.entries(numeric)) {
    const field = $(id);
    const value = field.valueAsNumber;
    if (!field.validity.valid || !Number.isSafeInteger(value)) {
      const range = field.max ? field.min + ' 至 ' + field.max : '不小于 ' + field.min;
      invalid(id, title + '须为 ' + range + ' 的整数');
    }
    result[key] = value;
  }
  if (result.av1TargetBitrateMbps > result.av1MaxBitrateMbps)
    invalid('av1-target-bitrate', '目标码率不能超过峰值码率');
  return preferences(result);
}
function connectionNotice() {
  message('connection', saved.service.configured ? '本机已配置' : '填写服务地址和密钥后保存');
}
form.oninput = event => {
  if (['youtube','universal'].includes(event.target.id)) return;
  form.querySelectorAll('[aria-invalid]').forEach(element => element.removeAttribute('aria-invalid'));
  if (serviceFields.includes(event.target.id)) {
    if (serviceChanged()) message('connection', '保存后将使用新连接');
    else connectionNotice();
  }
  message('result', dirty() ? '有未保存的更改' : '下次开启插帧时生效');
  buttons();
};
async function action(work) {
  if (busy) return;
  busy = true;
  try {
    // Read and validate while inputs are still enabled. Disabled controls are
    // excluded from browser validity checks.
    const operation = work();
    buttons();
    await operation;
  } catch (error) {
    message('result', error.message, 'error');
    if (error.field) queueMicrotask(() => {
      const field = $(error.field);
      field.focus({preventScroll: true});
      field.scrollIntoView({block: 'center'});
    });
  } finally {
    busy = false;
    buttons();
    if (work === load && loaded && !saved.service.configured) showService();
  }
}
async function load() {
  saved = await send('config.get');
  populate();
  loaded = true;
  if (saved.sites?.youtube || saved.sites?.universal) refresh();
  connectionNotice();
  message('result', '下次开启插帧时生效');
}
async function save() {
  const values = {preferences:readPreferences()};
  if (serviceChanged()) {
    if (!$('endpoint').validity.valid || !/^https?:\/\//i.test($('endpoint').value.trim()))
      invalid('endpoint','请填写有效的 HTTP 或 HTTPS 服务地址');
    values.service = {endpoint:$('endpoint').value.trim(),connect_address:$('connect').value.trim(),
      token:$('token').value.trim()};
    if (!saved.service.configured && !values.service.token)
      invalid('token', '请先填写 API 密钥');
    if (values.service.token && values.service.token.length < 32)
      invalid('token', 'API 密钥至少需要 32 个字符');
  }
  message('result', '正在保存…');
  let updated;
  try {
    updated = await send('config.save',values);
  } catch (error) {
    if (error.message === 'connect_address must be a numeric address') invalid('connect','请填写有效的直连 IP，或留空');
    if (error.message === 'Invalid client configuration' || error.message === 'Invalid API endpoint')
      invalid('endpoint', '请填写服务地址和端口，不含路径或查询参数');
    throw error;
  }
  saved = {...saved,...updated};
  populate();
  if (updated.service) connectionNotice();
  message('result', '已保存，下次开启插帧时生效', 'success');
}
form.onsubmit = event => {
  event.preventDefault();
  if (!loaded) action(load);
  else if (dirty()) action(save);
};
$('test').onclick = () => action(async () => {
  if (serviceChanged()) await save();
  if (!saved.service.configured) invalid('token','请先填写 API 密钥');
  message('connection', '正在连接…');
  try {
    const {version,browser} = await send('service.test');
    const rates = browser.output_fps_options || [browser.output_fps];
    const codecs = browser.av1_vbr?.target_bitrate_mbps_range ? 'AV1、H.264' : 'H.264';
    message('connection', '已连接 v' + version + '\n' + codecs + ' · ' + rates.join(' / ') + ' FPS', 'success');
  } catch (error) {
    message('connection',error.message,'error');
  }
});

// Request site access directly in the user's click, separately from saving
// connection and playback fields. A declined grant leaves all drafts intact.
function siteSwitch(key, origins) {
  const box = $(key);
  box.onchange = () => action(async () => {
    const value = box.checked;
    try {
      if (value && !(await chrome.permissions.request({origins}))) throw Error('未授权，网站功能保持关闭');
      saved.sites = await send('site.set',{key,value});
      if (!value && !(key === 'youtube' && saved.sites.universal)) {
        const keepYoutube = key === 'universal' && saved.sites.youtube;
        await chrome.permissions.remove({origins});
        // Chrome also removes explicit origins below the revoked wildcard.
        // Restore only a previously enabled narrow grant, in this click.
        if (keepYoutube) {
          const request = {origins:[youtubeOrigin]};
          try {
            if (!await chrome.permissions.contains(request) && !await chrome.permissions.request(request))
              throw Error('请重新开启 YouTube 支持');
            saved.sites = await send('site.set',{key:'youtube',value:true});
          } catch {
            saved.sites.youtube = false;
            throw Error('已关闭通用插帧，请重新开启 YouTube 支持');
          } finally {
            $('youtube').checked = saved.sites.youtube;
          }
        }
      }
      message('result',value ? '已开启，请刷新视频页' : '已关闭','success');
      await refresh();
    } finally {
      box.checked = !!saved.sites?.[key];
    }
  });
}
siteSwitch('youtube',[youtubeOrigin]);
siteSwitch('universal',universalOrigins);
async function refresh() {
  const request = ++refreshId;
  clearTimeout(refreshTimer);
  try {
    const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
    if (request !== refreshId) return;
    current = tab;
    const supportedSite = (isYoutube(tab?.url) && saved?.sites?.youtube) ||
      (isUniversal(tab?.url) && saved?.sites?.universal);
    if (!supportedSite && !/^https:\/\/(?:www|m)\.bilibili\.com\/(?:video|bangumi\/play)\//.test(tab?.url || '')) {
      active = canToggle = false;
      message('status',isYoutube(tab?.url) ? '请在下方开启 YouTube 支持' : '在支持的视频页开启插帧');
      $('metrics').hidden = true;
      return;
    }
    const state = await send('tab.status',{tabId:tab.id});
    if (request !== refreshId) return;
    active = state.active;
    canToggle = !!state.phase && state.phase !== 'closing';
    const phase = {opening:'正在准备',closing:'恢复原流中',on:'插帧中',buffering:'缓冲中'}[state.phase];
    const summary = !state.phase ? '请刷新视频页' : phase
      ? phase + (state.fps ? ' · ' + state.fps + ' FPS' : '') : '原生画质 · Alt + Shift + I';
    message('status',summary,active ? 'active' : '');
    const timing = state.frames && active && Number.isFinite(state.ahead)
      ? state.rate + '× · 已缓冲 ' + state.ahead.toFixed(1) + ' 秒 · 掉帧 ' + state.dropped + ' / ' + state.frames : '';
    const detail = state.error || state.detail || '';
    const metrics = [timing,detail].filter(Boolean).join('　');
    $('metrics').hidden = !metrics;
    message('metrics',metrics,state.error ? 'error' : '');
  } catch {
    canToggle = false;
    message('status','暂时无法读取播放状态');
  } finally {
    if (request === refreshId) {
      buttons();
      refreshTimer = setTimeout(refresh,1000);
    }
  }
}
$('toggle').onclick = () => action(async () => {
  if (!canToggle) return;
  const tabId = current.id;
  if (!active && !saved?.service.configured && !$('token').value.trim())
    invalid('token', '请先填写 API 密钥');
  if (!active && dirty()) await save();
  await send('tab.toggle',{tabId});
  await refresh();
});
action(load);
refresh();
