# modeld 2.3

在 B 站、YouTube、其他兼容网页播放器或 mpv 中使用远端 GPU 做 **RIFE 4.26 Heavy FP32 插帧**。支持 60 和 120 FPS 两档，在原生分辨率推理，保留音轨。Rust 负责调度，C++、CUDA、TensorRT-RTX 和 NVENC 负责视频处理，运行时无需 Python 或 VapourSynth。

## 浏览器

**B 站**先选原视频的清晰度和音轨，在同一个**清晰度菜单**选择 **60 FPS 插帧** 或 **120 FPS 插帧**。准备期间原视频继续播放。切回任意原生清晰度即可关闭，快捷键为 **Alt+Shift+I**。只使用当前账号实际选中的视频和音轨。点击扩展图标可查看缓冲和掉帧计数。

**YouTube** 需要先在扩展小窗勾选“YouTube 插帧”，允许访问 YouTube 并刷新视频页。桌面版播放器的 **设置 → 画质** 内即可选择插帧帧率。选回原生画质会退出插帧，原有声音和时间轴继续运行。

**其他网站** 点击扩展图标，打开首屏的“通用插帧”。该选项默认关闭，授权后会识别当前可见、正在播放的主视频，并将短时长的视频分片发到用户配置的服务。仅支持可读取的普通点播，直播、加密媒体、无法匿名分段读取的源和不支持的容器继续原生播放。B 站和 YouTube 继续使用专用入口。

**查看当前状态**时，点击 Chrome 工具栏的 RIFE 图标。绿色 60 或 120 表示插帧画面已显示，琥珀色省略号表示正在准备或同步。小窗列出原片和输出帧率、浏览器提交速率、缓冲、掉帧数和掉帧比例。扩展不会在视频上弹出状态提示。

点击 Chrome 工具栏的扩展图标，直接在小窗调整帧率、编码、缓冲和自动开启，或在同一小窗向下滚动到“服务连接”测试本机配置。保存和测试期间视频页保持打开。见[安装与播放设置](docs/browser.md)、[二倍速播放诊断](docs/playback-diagnostics.md)和[真实网页验证](docs/validation-2.3.0-browser.json)。

## mpv 播放

打开视频后按 **Ctrl+Shift+i** 开启，再按恢复原视频。59.94 或 60 FPS 片源自动使用 120 FPS 档，其他常见片源使用 60 FPS 档。准备期间原视频继续播放，再次按键可取消。新文件默认关闭插帧。

开启后，s8030 读取网站原片源和分离音轨，asa 接收完整处理后的主媒体。音轨、字幕与附件直接复制。mpv 自己处理前向缓存、后向定位与数据不足时的缓冲等待；插件不改动用户暂停状态，也不修改 mpv 源码。

同一文件的已完成插帧分段默认保留 256 MiB，可跨拖动和开关复用。缓存按最近使用顺序回收，离开文件或退出后释放。切换主媒体会重建原始文件的 demux 缓存。播放列表、位置、章节、音画延迟、主副字幕及被脚本删除的临时 ASS 均由播放快照恢复。

本地文件通过绑定 NetBird 地址的临时 Range 接口提供给服务端，只共享选定文件。网站使用 mpv 已解析的媒体 URL；B 站插件按实际选中轨道解析 DASH，并查询同一编码的官方备用地址。网页解析器是 mpv 原有环境的一部分。

## 安装与配置

Gentoo ebuild 位于 [gentoo-cs](https://github.com/csbxd/gentoo-cs)。

```sh
# 在 GPU 服务器安装或升级
emerge --ask app-misc/modeld::gentoo-cs
# 在播放端按需安装浏览器扩展和 mpv 插件
emerge --ask www-plugins/modeld-browser::gentoo-cs media-plugins/mpv-modeld::gentoo-cs
```

服务端：使用 [server.example.json](config/server.example.json) 配置 `/etc/modeld/server.json`，把 `listen` 改为 NetBird 地址，启用 systemd 或 OpenRC 的 `modeld`。Portage 管理 SDK、模型权重、服务账号和服务定义；`/etc/modeld/api.token` 在首次安装时生成，升级保留。首次启动预热 1920×1080 模型，`GET /healthz` 返回 ready 后可用。

客户端：把 [client.example.json](config/client.example.json) 保存为 `~/.config/modeld/client.json`，配置 `endpoint` 和私有 `token_file`，文件权限设为 0600。`connect_address` 可指定实际 NetBird IP，保留 HTTP Host、TLS SNI 和证书校验使用的域名；`source_bind` 默认自动选择 NetBird 地址。

将 `/usr/lib64/mpv/scripts/modeld.so` 链接到 `~/.config/mpv/scripts/modeld.so`，重开 mpv。先升级 GPU 服务端，再升级播放端。2.1 的连接配置可继续使用，120 FPS 需要 2.2 或以上版本。

### 指定服务端 GPU

服务端只通过环境变量 `CUDA_VISIBLE_DEVICES` 选卡。未设置时沿用 CUDA 默认的第 0 张卡。每个进程只使用第一张可见卡，RIFE 推理和 NVENC 编码共用这张卡。

运行 `nvidia-smi -L` 查看编号和 UUID。多卡主机建议使用完整的 `GPU-…` UUID，避免增减显卡后编号改变。临时按编号启动的示例为 `CUDA_VISIBLE_DEVICES=1 modeld --config /etc/modeld/server.json`。

使用 systemd 时，运行 `sudo systemctl edit modeld.service`，将下面的示例 UUID 替换为目标卡的 UUID。

```ini
[Service]
Environment="CUDA_VISIBLE_DEVICES=GPU-01234567-89ab-cdef-0123-456789abcdef"
```

使用 OpenRC 时，在 `/etc/conf.d/modeld` 中写入 `export CUDA_VISIBLE_DEVICES=1`，也可将 `1` 换成 UUID。

重启 `modeld` 后，在启动日志中核对显卡型号、UUID 和 PCI 地址。空值、无效编号或找不到目标卡会导致启动失败。`--check-config` 只检查配置文件和凭据，实际选卡在启动服务时完成。

## 管理

```sh
modelctl --version
modelctl check-config
modelctl health
modelctl models
modelctl status
modelctl sessions
modelctl inspect SESSION_ID
modelctl open request.json
modelctl lease SESSION_ID paused
modelctl close SESSION_ID
modelctl source video.mkv
modelctl logs 100
modelctl log-path
```

`open -` 从标准输入读取请求；`--config FILE` 选择配置。`source` 输出一个可放入请求的输入对象，命令退出即停止共享。`close` 对应 HTTP 204，因此打印 `null`。

日志默认在 `~/.local/state/modeld/mpv.log`，跟随 `XDG_STATE_HOME`，0600 权限并按 2 MiB 轮换。日志记录版本、播放阶段、请求状态、缓存、定位和 mpv 警告，并隐藏凭据、媒体路径和签名参数。服务端日志包含事件、源探测、渲染与队列故障，状态接口提供当前会话与队列信息。

## 画质与范围

支持原生偶数尺寸、最长边不超过 1920、最短边不超过 1080、最高 60 FPS 的可定位 SDR 文件。原始帧率必须低于目标档位。常见 29.97 和 59.94 FPS 片源在对应两倍帧率档按 60000/1001 和 120000/1001 输出，时间轴跟随原片。AV1 输入使用 FFmpeg libdav1d。

GPU 保留 4.26 Heavy 原始 FP32 权重并关闭 TF32。分离 RGB 和特征图的采样，跳过后续运算用不到的坐标和通道。原帧不占推理流，相邻帧复用上传缓存。解码、GPU 计算和编码可以重叠。具体实现见[架构](docs/architecture.md)、[API](docs/api.md)和[逐帧验证](benchmarks/rife/README.md)。

浏览器默认用 AV1 VBR 12/18 Mbps，也可选 H.264 QP 18。mpv 默认传输为 HEVC QP 18。视频编码仍有损，升帧率后固定每秒码率由更多帧共享。扩展不会为追赶播放时钟偷偷调低模型精度、分辨率或编码配置。音轨在支持的封装内直接复制。

[GPU 逐帧对照](benchmarks/rife/results/2026-12-26/README.md)覆盖 224 张模型浮点输出和 280 张 NV12 视频帧，均与 2.1.7 逐字节一致。在 s8030 上用 20 秒运动测试图循环 15 次，将 5 分钟 1080p60 片源转成 120 FPS AV1，服务器平均输出 140.79 帧/秒，Mac 通过 NetBird 平均收到 140.32 帧/秒。这里测到客户端收到分段为止，解码、合成与显示请看[播放诊断](docs/playback-diagnostics.md)。

实时性取决于每秒需要生成多少帧、输入解码、服务器负载、网络和播放设备。60→120 和 30→60 后以二倍速观看都需要每秒约 60 次推理。24→60 在二倍速时约需 96 次，30→120 在正常速度下约需 90 次。选择 120 FPS 不保证所有片源和倍速都能实时播放。见[完整验证记录](docs/validation-2.2.0.json)。暂不支持 HDR、4K、直播、DRM、多段拼接输入、超分与 LLM。

模型来自 [vs-mlrt external models](https://github.com/AmusementClub/vs-mlrt/releases/tag/external-models)，SHA-256：

```text
990ceae958e3da49a112125fa2ba3d1bcc361e97012e609492e37f33527d7955
```

源码 MIT；NVIDIA SDK 使用其自身许可，模型与 SDK 由独立 ebuild 获取。[现有 GPU 后端对比数据](benchmarks/tensorrt/results/2026-11-17/README.md) 保留为独立开发记录。

## 开发与验证

```sh
cargo test --locked -p modeld-protocol

cmake -S . -B build-client -G Ninja -DMODELD_SERVER=OFF -DMODELD_BROWSER=ON
cmake --build build-client
ctest --test-dir build-client --output-on-failure
MODELD_BROWSER_HOST="$PWD/build-client/modeld-browser-host" node --test tests/*.test.mjs

cmake -S . -B build-server -G Ninja -DMODELD_CLIENT=OFF \
  -DMODELD_SERVER=ON -DBUILD_TESTING=OFF -DCMAKE_CUDA_COMPILER=/opt/cuda/bin/nvcc \
  -DCMAKE_CUDA_ARCHITECTURES=89
cmake --build build-server
MODELD_NATIVE_LIB_DIR="$PWD/build-server" cargo test --locked
MODELD_NATIVE_LIB_DIR="$PWD/build-server" cargo clippy --locked --all-targets -- -D warnings
MODELD_NATIVE_LIB_DIR="$PWD/build-server" cargo build --locked --release
```

只构建服务端时可关闭 CMake 测试。若要在服务端运行 CTest，请安装启用了 SSL 的 cpp-httplib 开发包并将 `BUILD_TESTING` 设为 `ON`。Rust 服务端始终链接实际原生后端。协议 crate 可在无 GPU 的机器测试。路由、取消和调度测试使用测试专用 renderer。

`tests/native-api.mjs` 连接独立的实际 GPU 测试 API，验证超时、取消、原生音视频、音频备用源与竖屏。`tests/main-media.mjs` 使用真实渲染后的 12 秒夹具，主动阻塞后续分段，检查 mpv 缓冲等待、时钟停住、用户暂停值、缓存定位、被删除的 ASS、播放列表和开关复用。Node.js 仅用于手工集成测试。用 `bash tests/create-fixtures.sh 新目录` 生成夹具；`native-api.mjs` 的 `probes` 阶段使用 3 秒取源预算，`media` 阶段使用正常的 30 秒预算。`modeld --check-config FILE` 可在加载 GPU 之前校验服务端配置和凭据。

`bash tests/create-rate-fixtures.sh 新目录` 生成 20 秒的 1080p60 和 30 FPS 整数及分数帧率测试视频、独立 AAC 音轨。用测试服务可读的私有 HTTP Range 源提供这些文件，再运行 `node tests/high-fps.mjs API TOKEN_FILE SOURCE_ORIGIN RESULT_DIRECTORY`。脚本校验实际解码时间、逐帧 PTS、分段关键帧、音频连续性、冷定位、推理计数和 MIME，并分别报告服务端渲染与客户端到达速度。结果目录含测试片和逐段时序。请使用独立实例和没有其他 GPU 作业的环境测速。

`bash tests/create-seek-fixtures.sh 新目录` 配合 `node tests/seek-timeline.mjs API TOKEN_FILE SOURCE_ORIGIN RESULT_DIRECTORY` 验证短片、毫秒时间戳及分段边界上的音轨。使用 2 秒分段。

要做 5 分钟的 1080p60→120 持续测试，在已生成码率测试文件的目录中准备 300 秒视频和独立音轨。下例只拼接原有视频码流。将两个文件放到同一测试源，运行 `node tests/continuous-120.mjs API TOKEN_FILE SOURCE_ORIGIN REPORT.json`。脚本记录每段生成和到达时间，验证 36,000 张输出帧及 17,999 次中间帧推理。

```sh
ffmpeg -v error -n -stream_loop 14 -i test60.mp4 -map 0:v:0 -an -c copy -movflags +faststart long60.mp4
ffmpeg -v error -n -f lavfi -i 'sine=frequency=650:sample_rate=48000:duration=300' -vn -c:a aac -b:a 192k -use_editlist 0 -movflags +faststart longaudio.m4a
```
