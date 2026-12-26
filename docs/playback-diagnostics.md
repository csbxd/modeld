# Mac 上的插帧播放诊断

2026-12-26 在 16 英寸 MacBook Pro M1 Max 上测得。系统为 Gentoo Asahi Linux 7.3.4，KDE Wayland，内屏 3456×2234 @ 120 Hz，缩放 1.5。使用独立的 Chrome 159.0.8154.58 arm64 配置。取样时标签页可见，视口 1248×770 CSS 像素，本地视频均为原生 1920×1080，除无音轨对照外均包含 AAC。测试时 Chrome 进程输出静音。

**先看缓冲，再看解码。** 旧版在 1080p60 二倍速下无法持续按时生成分段。新版在此次回放中消除了因分段供应不足造成的等待。即使视频已预载，这台 Mac 的 Chrome 仍会掉帧。对本次 AV1 动画样本，改用 4 个软件解码线程可将二倍速长测丢帧率从 13.82% 降至 8.03%，未达到稳定显示全部 120 帧。

[测量记录](validation-2.2.0-playback.json)包含各轮帧计数、解码器、等待事件和时序对照。

## 为什么二倍速会卡

60 fps × 2 和 120 fps × 1 都要求每秒处理 120 帧。120 fps × 2 达到 240 帧，超过这块屏幕一次刷新一帧的上限。先判断视频是否按时到达，再看浏览器能否及时显示它。

1. **数据供应**。二倍速时 2 秒分段只够播 1 秒。观察前向缓冲、等待时间、媒体播放时钟和实际到达间隔。缓冲见底时出现 `DEMUXER_UNDERFLOW` 表示浏览器没及时得到压缩数据。生成、拉流、传输和扩展转发都可能影响到达时间。
2. **本机解码**。缓冲充足但出现 `DECODER_UNDERFLOW`，表示 Chrome 的解码端没能及时交出画面。这个信号可从 [Chromium 的缓冲原因](https://chromium.googlesource.com/chromium/src/media/+/master/base/buffering_state.h) 和 [视频渲染器](https://chromium.googlesource.com/chromium/src/media/+/master/renderers/video_renderer_impl.cc) 核实。短暂的内部缓冲变化可能被播放器吸收，不一定触发页面 `waiting`。
3. **合成和显示**。Chrome 的 [droppedVideoFrames](https://developer.mozilla.org/en-US/docs/Web/API/VideoPlaybackQuality/droppedVideoFrames) 包含解码前后错过显示时限的帧。单看掉帧率无法归因。[requestVideoFrameCallback](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestVideoFrameCallback) 的 `presentedFrames` 增量反映发给合成器的帧数，回调自身会漏采。下文的提交帧率没有测量屏幕物理扫描输出。

### 同一段 60 fps 画面，改变分段到达速度

《Sintel》预告片的本地测试片段从第 9 秒起取样，调整时间戳得到 30 fps，x264 CRF 16 编码为测试输入。s8030 通过 RIFE 4.26 Heavy FP32 生成 20 秒 1080p60 视频，NVENC AV1 目标 12、峰值 18 Mbps，含 AAC 测试音。2.1.7 基线和 2.2.0 测试构建的输出文件逐字节相同，SHA-256 为 `7d20c7645f6d69ccc3b414d5019d0248c4be69181821b7dc5b4015dea10d42ab`。

| 供应条件 | 旧版 | 新版 |
|---|---:|---:|
| 服务器输出帧率 | 80.52 fps | 126.84 fps |
| 生成 2 秒媒体平均用时 | 1.490 秒 | 0.946 秒 |
| 前两段准备完毕后的 16 秒内容 | 纯生成约 11.88 秒 | 含实际传输 7.85 秒 |
| 8 秒墙钟内页面等待 | 1.802 秒 | 0 秒 |
| 实际倍速 | 1.556× | 2.000× |
| 合成提交率 | 87.22 fps | 107.49 fps |

浏览器对照统一预存前两段再开播，固定 AV1 解码 4 线程。每种时序各回放三次，表中等待、倍速和提交率取中位数。旧版三轮各等 4 次，最低前向缓冲约 0.13 秒。新版三轮均无页面等待，最低前向缓冲约 1.98 秒，仍有 266/2879 帧被浏览器丢弃。

旧版仅按逐段渲染时间补数据，未叠加网络开销。新版按 NetBird 实际到达时间回放。未模拟浏览器扩展的 Native Messaging 转发和弹幕。新版前两段 2.890 秒才到齐，整片到齐用时 10.735 秒。二倍速播放时，前置缓冲帮助吸收了本片的抖动。片段时序的重复回放只验证该次传输，长视频或不同网络仍可能耗尽缓冲。后面的发布候选版本复测使用另一组输入。

最后一轮图优化后，相同片段的 AV1 输出从 80.52 提高到 140.12 fps，H.264 从 79.57 提高到 140.02 fps。两种编码各自与旧版的 20 秒完整输出逐字节一致。上表保留进行页面回放时的中间构建数据。详细计时见[最终同片记录](validation-2.2.0.json)。

### 完整预载后，浏览器还会掉帧吗

把同一 20 秒动画片段的 AV1 和 H.264 版本各重复三次，校正连续时间戳后生成普通 MP4 和分片 MP4。每种编码内部比较时，两种容器中的视频包 SHA-256 一致。普通 MP4 以本地 Blob 播放。分片 MP4 带录制时长，通过 MediaSource（MSE）预载全部数据。每轮二倍速取样 24 秒，排除窗口失焦和误删录制时长的初始重封装样本。丢帧率按合计计数计算，帧率和 CPU 核数取各轮中位数。CPU 核数用独立 Chrome 实例各进程消耗的 CPU 秒数除以墙钟秒数估算，包含渲染、音频和合成等开销。

| 条件 | 轮数 | 丢帧 / 总帧 | 丢帧率 | 合成提交 fps | Chrome CPU 核数 |
|---|---:|---:|---:|---:|---:|
| AV1，MSE，默认线程 | 2 | 788 / 5702 | 13.82% | 102.65 | 1.90 |
| AV1，MSE，4 线程 | 2 | 460 / 5728 | 8.03% | 109.89 | 1.66 |
| AV1，普通 MP4，默认线程 | 3 | 942 / 8363 | 11.26% | 105.05 | 1.92 |
| AV1，普通 MP4，4 线程 | 1 | 99 / 2859 | 3.46% | 115.54 | 1.65 |
| H.264，MSE，默认线程 | 2 | 690 / 5760 | 11.98% | 107.70 | 1.28 |
| H.264，MSE，VA-API | 3 | 712 / 8642 | 8.24% | 110.39 | 0.38 |
| H.264，普通 MP4，默认线程 | 3 | 323 / 8628 | 3.74% | 116.86 | 1.20 |
| H.264，普通 MP4，VA-API | 1 | 36 / 2877 | 1.25% | 118.47 | 0.33 |

默认线程下的一次 AV1 MSE 长测还剩 46.36 秒压缩数据时，页面仍然等待了 166 毫秒，Chrome 记录了视频解码不足。另一次用新版真实到达时序播放原始 20 秒文件，在缓冲 2.33 秒时也出现 155 毫秒等待和同一标记。这两次等待都与本机解码有关。其余掉帧仍需考虑合成、显示和负载。

音视频分轨实验使用相同的 AV1 和 AAC 压缩数据，分轨前后两路分别核对 SHA-256。4 线程二倍速，每种方式正反顺序各测 8 秒。单一 SourceBuffer 丢 129/1920 帧（6.72%），两个 SourceBuffer 丢 169/1920（8.80%）。未见额外分轨能解决掉帧。去掉音轨的对照丢 80/1881（4.25%），但两轮均出现等待，并且缺失声音。正式路径保留 AAC。

### 线程数和硬件解码

[Chromium 的软件解码线程选项](https://chromium.googlesource.com/chromium/src/+/main/media/base/video_decoder.cc) 可在启动时单独设置。这台机器有 2 个能效核和 8 个性能核。下表使用未经重新封装的 20 秒 AV1 样本，完整预载、二倍速、每档两轮各 7 秒，进程内实测 dav1d 工作线程数与参数一致。

| 线程数 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 默认 10 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 丢帧率 | 7.92% | 7.02% | 6.78% | 9.23% | 7.50% | 8.38% | 8.15% | 13.32% |

只把 Chrome 绑定到性能核时，另两轮短测的丢帧率约 7.56%。XWayland 默认线程为 8.45%。固定 4 线程并切换到 XWayland 为 7.02%，原生 Wayland 为 6.78%。不建议仅凭这些短测更改系统 CPU 调度或切换窗口后端。两种后端的测试视口均为 1248×770 CSS 像素、截图 1872×1155 像素。测试 4 线程只改变独立 Chrome 进程启动参数，保留原视频码流、码率、分辨率和时间轴。以默认和 4 线程分别定位同一 AV1 片段的 8 个位置，按 1920×1080 读取画布 RGBA，逐帧 SHA-256 一致。这仅验证了抽样位置。

- [Asahi 的硬件说明](https://asahilinux.org/2026/08/progress-report-7-2/) 与本机 `v4l2-ctl -d /dev/video0 --list-formats-out` 一致。这台 M1 Max 支持 H.264、HEVC 和 VP9 硬解，未暴露 AV1 硬解。默认环境没有 `asahi_drv_video.so`，`vainfo` 失败。Chrome 实际使用 `Dav1dVideoDecoder` 和 `FFmpegVideoDecoder`，两者的 `kIsPlatformVideoDecoder` 均为 false。单独启用 `PreferV4L2VideoAcceleration` 仍为软件解码。
- 按本机 Portage Manifest 校验源码后，临时构建 [asahi-va-driver 2.0](https://github.com/AsahiLinux/asahi-va-driver/tree/2.0)。只给隔离的 Chrome 指定临时 libva 模块，保留沙箱，未安装驱动或修改用户配置。H.264 切换到 `VaapiVideoDecoder`，平台解码标记变为 true，日志确认使用了 `/dev/video0 [avd]`。在同一 H.264 MSE 二倍速长测中，Chrome CPU 占用中位数从约 1.28 个核降到 0.38 个核，仍有 8.24% 丢帧。没有自动切换编码或为此修改系统配置。
- [MediaCapabilities](https://developer.mozilla.org/en-US/docs/Web/API/MediaCapabilities/decodingInfo) 的 `smooth` 是预测值。本次实测在已启用 GPU 合成、解码总开关显示 enabled 的情况下仍可走软解。请核实 [Chrome Media 面板](https://developer.chrome.com/docs/devtools/media-panel) 的播放器级解码器记录。

### 120 fps 输出的早期构建对照

使用相同机器上的 testsrc2 1080p60 测试图，服务端实际输出 20 秒、2400 帧。AV1 为 12/18 Mbps，H.264 为 QP 18。以下按各自的实际 NetBird 分段到达时刻回放，预存前两段后以正常速度采样 16 秒。内容与上面的动画片段不同。

| 条件 | 轮数 | 丢帧 / 总帧 | 丢帧率 | 合成提交 fps | Chrome CPU 核数 |
|---|---:|---:|---:|---:|---:|
| AV1，默认线程 | 1 | 71 / 1922 | 3.69% | 116.40 | 1.25 |
| AV1，4 线程 | 1 | 95 / 1921 | 4.95% | 116.25 | 1.29 |
| H.264，默认线程 | 1 | 72 / 1919 | 3.75% | 116.50 | 1.00 |
| H.264，4 线程 | 1 | 110 / 1921 | 5.73% | 115.69 | 1.20 |
| H.264，VA-API | 1 | 55 / 1920 | 2.87% | 117.50 | 0.31 |

AV1 生成约 127.93 fps，传到本机约 122.90 fps，前两段在 4.77 秒到齐。H.264 本次码率约 33.15 Mbps，生成约 127.17 fps，开局传输有抖动，前两段在 9.74 秒到齐，此后 16 秒内容用 15.86 秒送完。按该次记录，各组在采样期间均未出现页面等待。这组正常倍速结果未显示 4 线程普遍优于默认线程。首播准备时间和前置缓冲应与稳定播放时的掉帧分别评估。

使用同一批 testsrc2 视频包，将容器时间戳改为 60 fps，重复同一 AAC 测试音以覆盖新片长，再以二倍速播放。视频包 SHA-256 保持不变。以下比较完整预载后的 12 秒样本，数值为合成提交 fps。各组仅一至两轮，差异也会受实时桌面负载影响。

| 条件 | 120 fps × 1 | 60 fps × 2 |
|---|---:|---:|
| AV1，默认线程 | 116.34 | 111.99 |
| AV1，4 线程 | 116.81 | 111.98 |
| H.264，默认线程 | 115.78 | 111.23 |
| H.264，4 线程 | 118.97 | 110.27 |

### 发布候选版本的带宽复测

用较晚的 RC1 构建，在同一台服务器和 Mac 再次记录 NetBird 到达时间。AV1 与 H.264 的 120 fps 文件和上一组各自逐字节相同。下面用 4 个软件解码线程，按 RC1 的不同传输时序回放。每行对应一次传输和一次浏览器测试。前两段等待单独统计，120 fps 采样 18 秒，60 fps 二倍速采样 8 秒。

| 片源及编码 | 服务器 fps | Mac 接收 fps | 前两段到齐 | 页面等待 | 合成提交 fps | 丢帧率 |
|---|---:|---:|---:|---:|---:|---:|
| 60→120 AV1 | 141.25 | 116.16 | 7.11 秒 | 0.000 秒 | 118.21 | 1.58% |
| 60→120 H.264 | 140.60 | 92.90 | 6.38 秒 | 0.993 秒 | 110.75 | 2.45% |
| 30→60 AV1，2× | 139.96 | 119.48 | 2.89 秒 | 0.000 秒 | 108.40 | 9.58% |

接收 fps 从请求第一段起算，包含起步延迟。缓存片段的 NetBird 下载对照，单连接约 23.7–29.5 Mbps，2–4 连接合计约 28.2–31.7 Mbps。此测试图的 H.264 QP 18 平均视频码率约 33.15 Mbps，高于上述实测范围。回放时前向缓冲最低只剩 0.027 秒，Chrome 报告音频和视频均有 `DEMUXER_UNDERFLOW`，页面发生两次等待，实际仅 0.945×。AV1 12/18 Mbps 对本次链路更合适。两种编码均有损，不能据此判定同等画质或自动替换用户的编码选择。

### 和 B 站原生 60 fps 的差别

[B 站的画质介绍](https://www.bilibili.com/blackboard/activity-quality2pc.html) 展示了原生 60 fps 档位。原生流已有编码好的视频分片，无需一边播放一边生成中间帧。分辨率、编码、帧率、实际码率、画面内容和当时的浏览器后端仍会影响结果。

在独立未登录配置里，使用 B 站页面提供的 30 秒官方试看，确认选中 80 档、1920×1080 后二倍速取样 7 秒。两条原生流都走软件解码。

| 公开样本 | 原生编码及 DASH 标称参数 | 软件解码线程 | 媒体推进 | 丢帧 | 等待 |
|---|---|---|---:|---:|---:|
| [BV1no4y1b7xM](https://www.bilibili.com/video/BV1no4y1b7xM/) | H.264，29.412 fps，2.632 Mbps | 默认 | 13.997 秒 | 0 / 420 | 0 秒 |
| [BV137sU6pEcr](https://www.bilibili.com/video/BV137sU6pEcr/) | AV1，30 fps，0.646 Mbps | 4 线程 | 14.007 秒 | 0 / 420 | 0 秒 |

这两段在二倍速下都只需每秒送入约 60 帧，缓冲下限分别为 17.06 和 9.38 秒。会员 60 fps 原生轨在二倍速下每秒约需处理 120 帧。未使用个人登录状态，未取得 116 档，无法确认当时的编码、码率或硬解路径。上述试看只能验证当前原生路径，不能作为会员 1080p60 已实测的证据。

## 复现与换片测试

使用 Chrome 的独立测试目录和可见窗口。无头或 60 Hz 虚拟显示环境不适合判断 120 Hz 内屏。工具需要 Node.js 22.18 或更新版本，读取文件还需要 ffprobe。

```sh
profile=$(mktemp -d)
google-chrome --user-data-dir="$profile" --remote-debugging-port=0 \
  --no-first-run --no-default-browser-check --window-size=1280,900 about:blank &
```

要测试 4 线程，在上面的启动命令里加 `--video-threads=4`。Chrome 会复用同一数据目录的已有进程。请先正常退出该目录的全部 Chrome 进程，再首次启动，或使用另一个空测试目录。无需强制结束进程。此参数作用于该浏览器实例的所有相关软件解码任务。

使用 [高帧率测试脚本](../tests/high-fps.mjs) 输出的 MP4 和同名 JSON，或把初始化段和从 0 开始的连续分段按顺序拼接成一个文件。单个文件最多 96 MiB，支持 H.264 High 或 AV1 Main 8 位，音轨为 AAC 或无音轨。请保留 modeld 的 `mehd` 录制时长。[Chromium 的 fMP4 解析器](https://chromium.googlesource.com/chromium/src/media/+/master/formats/mp4/mp4_stream_parser.cc) 会根据初始化头区分录播和直播。二次封装若删掉录制时长，会干扰结果。

```sh
node tools/browser/diagnose-playback.mjs "$profile" --file test30-av1.mp4 --rate 2 --seconds 8
node tools/browser/diagnose-playback.mjs "$profile" --file test30-av1.mp4 --rate 2 --seconds 8 --timing test30-av1.json
node tools/browser/diagnose-playback.mjs "$profile" --file test60-av1.mp4 --rate 1 --seconds 16 --timing test60-av1.json
node tools/browser/diagnose-playback.mjs "$profile" --file regular.mp4 --direct --rate 2 --seconds 8
```

- 默认先把 fMP4 完整写入 MediaSource。加 `--direct` 则直接播放本地 MP4 的 Blob。文件内容只传入新开的测试标签页，播放结束后自动关闭该页。
- `--timing` 按录制数据模拟到达间隔。JSON 的 `bytes` 数组记录每段字节数，不含初始化头。优先使用 `arrival_seconds` 中各段到达的累计秒数，缺少时使用 `render_seconds` 的逐段渲染秒数。先预存前两段，后续按顺序加入。
- 每次本地播放预热 750 毫秒，采样 1 至 25 秒。请留足片长，二倍速取样 8 秒建议准备至少 18 秒素材。

也可以在同一测试配置中打开 B 站，选定画质和倍速，播放稳定后运行下方命令。保持该 BV 号对应的页面只有一个。使用有权限播放的 60 fps 视频时，可在同一窗口分别记录原生和插帧结果。工具不会改变页面的播放状态、清晰度或倍速。

```sh
node tools/browser/diagnose-playback.mjs "$profile" --bvid BV137sU6pEcr --seconds 15
```

输出为 JSON。检查 `result.valid` 和 `result.focused`。隐藏、切流、拖动、暂停、倍速变化、窗口变化或片尾会使样本无效，工具返回退出码 2。查看 `selected` 确认轨道，然后比较 `waitingMs`、`waits`、`mediaAheadSeconds`、`effectiveRate`、`droppedPercent`、`animationFps` 和 `compositorFps`。页面可能有多个播放器，`players` 中的解码器和 `underflows` 应结合分辨率和 Media 面板核实。测试报告只保留指定的数值和解码器信息，不写入签名地址、令牌、标题和原始页面日志。
