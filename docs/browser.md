# B 站浏览器插帧

Chrome Manifest V3 扩展，在 B 站原播放器里使用远端 RIFE 4.26 Heavy FP32。

1. 先选好 B 站原画质和音轨，再打开播放器的**清晰度**菜单。普通窗口、网页全屏、浏览器全屏都在同一位置。
2. 选择 **60 FPS 插帧** 或 **120 FPS 插帧**。插帧沿用当前分辨率，60 FPS 原片请选择 120 FPS。准备首批分段期间，原视频可继续播放。选择另一插帧档时沿用同一播放器。
3. 选择任意原生画质（包括“自动”）即可切回。再次点击当前插帧档或按 **Alt+Shift+I** 也可取消准备或恢复原流。原有播放按钮、进度条、音量、倍速、全屏和网页弹幕继续使用同一个 video 元素。

插帧仅使用当前账号实际播放的片源，不会改变 B 站的画质权限或提高原片分辨率。当前选中画质明确显示“试用中”时，保留原播放器的试看流程。播放器版本没有该清晰度菜单时，仍可使用快捷键或扩展弹窗。

## 配置

在 Chrome 扩展弹窗点“设置”，可配置服务地址、可选直连 IP、API 密钥、前后缓冲、分段缓存、编码参数及自动开启选项。快捷键、扩展弹窗和自动开启默认使用 60 FPS，可在设置中改为 120 FPS。清晰度菜单中的两个档位始终独立选择。默认读取本机 `~/.config/modeld/client.json`，无需再次填写当前服务器信息。用户更改的浏览器连接配置保存在 `~/.config/modeld/browser.json`，新输入密钥写入该文件旁的私有 token 文件，权限均为 0600。

密钥由本机 native messaging 程序读取，不放入网页或扩展消息中的媒体地址。播放偏好保存在 Chrome 本机存储。默认手动开启，二维日漫保持关闭；自动开启需自行确认片源类型。

支持 SDR、原生 1080p 范围、最高 60 FPS 的输入。120 FPS 档需要扩展、本机组件和远端 modeld 均升级到 2.2 或以上版本。实际帧率按片源时基对齐，例如 59.94 FPS 原片对应约 119.88 FPS 输出。扩展检查返回的档位，旧服务不支持 120 FPS 时保留原流并提示升级。

扩展默认选择 AV1 VBR，输出分片 MP4 与原 AAC-LC 音轨。目标码率和峰值码率各自可填 1 至 20 Mbps 的整数，默认 12 和 18 Mbps。目标须小于或等于峰值。2.1.6 保存的峰值会沿用，首次显示的目标按原联动值取整。独立码率设置需要 modeld 2.1.7 或更新版本、支持 AV1 编码的 NVENC 显卡和支持 AV1 MediaSource 播放的浏览器。设置页也可选择 H.264，默认 QP 18。保存后重新开启插帧即可使用所选编码。

开启前检查实际选中的音轨。当前浏览器传输支持标准 AAC-LC；选中 Dolby 或 Hi-Res 音轨时，页面会提示切换音质，由用户选择后再开启插帧。

建议保留默认的 12 秒前向缓冲，特别是二倍速和网络波动时。前向缓冲可填写至少 4 秒的安全整数，后向缓冲可填写至少 0 秒的安全整数，例如 3600 或 86400。设置页和配置校验均接受这些大数值。实际缓存范围受浏览器媒体内存配额影响，配额不足时等待后续重试，已回收的分段可重新读取。保存后在下次开启插帧时使用新设置。

## 缓冲与掉帧

点击扩展图标可查看当前倍速、前向缓冲秒数和浏览器报告的掉帧计数。正在等待插帧分段时，先检查远端生成速度和传输速度。若已有充足缓冲仍掉帧，则检查本机解码和显示链路。2 倍速播放 60 FPS 需要每秒消费约 120 帧，120 FPS 档在 2 倍速下需要每秒约 240 帧。帧率档位无法保证任意素材、倍速、显示刷新率都能实时播放。扩展不会因缓冲或掉帧自动改用低分辨率、低精度模型或其他编码。

二倍速掉帧、缓冲等待与 Chrome 解码器的实测和复现方法见[播放诊断](playback-diagnostics.md)。

## Gentoo 安装

```sh
emerge --ask app-misc/modeld::gentoo-cs
emerge --ask www-plugins/modeld-browser::gentoo-cs
```

完整的 60 和 120 FPS 功能需要 modeld 2.2 或更新版本。2.1 服务只提供兼容的 60 FPS 功能。浏览器包安装本机连接程序、Chrome native host 注册和 Linux Chrome 安装策略。扩展通过签名 CRX 更新，Chrome 中可以停用。新安装或升级后刷新 B 站页面；浏览器若尚未读取策略，重开 Chrome。

扩展 ID：`iegbohgbehnfnnnkmgaolhhffinebpdk`。本机组件名称：`org.csbxd.modeld.browser`。无需 mpv、Python 或 VapourSynth。

## 实现

- 扩展从当前 B 站播放器读取实际选中的视频、AAC 音轨和官方备用 URL，保留完整文件名及签名。
- Chrome service worker 通过 native messaging 与 C++ 本机组件通信；因此 HTTPS 网页不需要直接连接 HTTP NetBird 服务。
- 本机组件只接收受限动作及 B 站媒体主机，API 密钥在本机读取。二进制响应拆分为小于 1 MiB 的消息，避免 Chrome native messaging 大小限制。
- `POST /api/v2/browser/sessions` 通过 `target_fps` 选择 60 或 120 FPS，通过 `video_codec` 选择 H.264 或 AV1 分片 MP4 输出。只有支持该档的服务才会收到新字段。
- fMP4 初始化头共享，片段保留绝对音视频解码时间，独立片段可用于远距离定位。
- 在原流上预取初始化头和首批分段，按实时进度重新定位，核对选中音视频文件，再暂停并卸下原 DASH source，以 MediaSource 接管相同 video。高分辨率按片源帧率、目标帧率、倍速和同页近期耗时预估准备位置。暂停时从当前位置取段，不跳过画面。远端开流或预取失败时保留原流。播放器内核通过 adapter 读取新的时钟和缓冲；关闭时重接原 DASH source 并恢复当前位置。原播放器可继续自行选择合适的源画质。
- 从 60 切到 120 或反向切换时，在新档就绪之前继续为旧档补充视频。新档失败时保留旧档，选择旧档可取消正在准备的切换。服务器如只有一个可用会话槽，先恢复原生画质并释放旧槽，再准备新档。
- 关闭时并行恢复原播放并回收远端会话，关闭操作完成后可再次开启插帧。
- 分段按需读取，MSE 保留配置的后向范围，后台字节缓存按 LRU 回收。页面离开或会话关闭会取消远端工作。
- 末段追加完成后调用 MediaSource.endOfStream，让浏览器正常触发片尾事件。片尾后定位到未缓冲的位置仍可追加分段并继续播放。
- 只向原生清晰度列表插入两项，监听该控件的重建。扩展使用独立的 `data-modeld-fps`，避免与 B 站的 4K 画质 ID 120 混淆。清晰度文字只在插帧期间覆盖显示，页面外部布局和原控件节点保留不变。

## 开发验证

[2.2.0 实际浏览器验证记录](validation-2.2.0-browser.json)包含原生菜单的 60→120 档切换、60 档二倍速、原生画质恢复、暂停短片、片尾回放、网页与浏览器全屏。使用隔离 Chrome 访客环境实际可播放的 360P 原流。此处只验证浏览器交互，物理屏幕显示和 1080p 吞吐应分别测量。

```sh
cmake -S . -B build-browser -G Ninja -DMODELD_CLIENT=OFF \
  -DMODELD_SERVER=OFF -DMODELD_BROWSER=ON
cmake --build build-browser
ctest --test-dir build-browser --output-on-failure
MODELD_BROWSER_HOST="$PWD/build-browser/modeld-browser-host" node --test tests/*.test.mjs
```

Chrome 开发测试使用独立 profile、开发者模式和 unpacked 扩展。打开测试视频后运行 `node tools/browser/verify.mjs CHROME_PROFILE REPORT_DIRECTORY BVID 60,120 1`，通过实际鼠标事件选择档位，检查时间推进、帧数、倍速、原控制条暂停和定位，再点原生画质恢复。最后两个参数可改为 `60 2` 验证二倍速。还可追加一个原生画质 ID，例如 `60 2 0` 验证从插帧切回“自动”。正式安装使用已签名 CRX，无需开启开发者模式。

对已打开的测试视频运行 `node tools/browser/verify-end.mjs CHROME_PROFILE REPORT_DIRECTORY BVID`，可验证片尾结束、结束后向未缓冲位置定位、原生清晰度菜单和全屏切换。请选择独立视频，例如 `BV1uE411a7UM`。合集可能在结束时自动切换下一集。旧版外部按钮的回归记录在 `docs/validation-2.1.1-browser.json`。

在独立测试 profile 中运行 `node tools/browser/verify-page.mjs CHROME_PROFILE REPORT_DIRECTORY BVID`，会新建测试页，检查页面初始化、开启插帧后延迟加载评论、两次开关后的节点身份和顺序、播放器外 DOM 变更、音量和倍速保留，以及网页全屏切换。测试 GPU 会话使用该 profile 注册的 native host 配置。旧版页面回归记录在 `docs/validation-2.1.2-browser.json`。

签名私钥保存在维护者的私有目录，不随源码或 ebuild 分发。扩展公钥在 manifest 中固定，便于本机程序限制允许的扩展来源。
