# RIFE 生产路径回归基准

[s8030 实测结果](results/2026-12-26/README.md)

测试与服务共用 `Rife::enqueue` 和 `Rife::wait`。将同一版基准分别指向两个源码目录，使用同一台 GPU、同一组原尺寸 RGB24 三帧文件。需要 C++20、TensorRT-RTX、CUDA、OpenSSL、nlohmann-json。测试使用独立的缓存目录。

在仓库根目录运行下面的 Bash 命令。已有同一组 Xiph 三帧文件时，可将 `samples` 指向该目录并跳过 `prepare.sh`。下载和转换样本需要 curl、Perl 和 FFmpeg。

```bash
set -eu
work=$(mktemp -d)
samples="$work/samples"
bash benchmarks/tensorrt/prepare.sh "$samples"
mkdir "$work/baseline"
git archive 60b7a11 src/rife.cpp src/kernels.cu \
    include/modeld/rife.hpp include/modeld/limits.hpp | tar xf - -C "$work/baseline"

export NVIDIA_TF32_OVERRIDE=0
model=/usr/share/modeld/models/rife-4.26-heavy.onnx
for variant in baseline current; do
    tree="$PWD"
    if [ "$variant" = baseline ]; then tree="$work/baseline"; fi
    build="$work/build-$variant"
    cmake -S benchmarks/rife -B "$build" -G Ninja \
        -DCMAKE_BUILD_TYPE=Release -DCMAKE_CUDA_ARCHITECTURES=89 \
        -DMODELD_SOURCE="$tree" -DCMAKE_CUDA_COMPILER=/opt/cuda/bin/nvcc
    cmake --build "$build"
    for run in cold warm; do
        "$build/rife-bench" "$model" "$work/cache-$variant" \
            1920 1080 "$samples/manifest.json" 120 "$work/$variant-$run.json"
    done
done
"$work/build-current/rife-bench" --compare "$work/baseline-warm.json" "$work/current-warm.json"
cmake --build "$work/build-current" --target rife-faults
"$work/build-current/rife-faults" "$model" "$work"
printf '结果保存在 %s\n' "$work"
```

- `startup_seconds` 包含设备初始化、加载权重、模型构建或缓存恢复、执行上下文、CUDA Graph 和预热。首次测试应指向未使用的缓存目录。`gpu_bytes` 记录创建模型前后的显存差值。
- `midpoint_fps` 是相邻输入逐对生成中间帧的吞吐。计时包含主机 RGB 拷贝、上传、模型、NV12 写入与队列排空。
- `original_plus_midpoint_fps` 交替输出原帧和插值帧，每两帧只做一次中点推理，包含原帧处理。输入循环遍历所有测试图像，包括跨样本的跳变。仅测 GPU 渲染阶段，未计入解码、NVENC、复用和网络。
- `nv12_sha256` 校验有效 NV12 像素，显式测试带行对齐的目标。每组三帧取首尾帧，在 t 为 0、0.25、0.5、0.75、1 时输出，随后分别取首中、中尾帧计算中点，再用不连续索引、t 为 0.375 检查缓存回收。每次测速前后重复验证，后一次倒序提交，改变槽位和图片回收顺序。将测试对数设成 0 可单独检查像素一致性。
- `fp32_sha256` 仅包含插值项，顺序与上述 NV12 一致，跳过 t 为 0 和 1 的原帧。基准在独立一轮中读取进入 NV12 转换前的 FP32 RGB。生产编译不包含读取逻辑。
- `rife-faults` 是 Linux 下的独立异常恢复测试，需要支持 `--wrap` 的链接器。测试在指定目录内新建临时缓存，模拟 CUDA 事件和缓存文件故障，校验输出恢复，并报告反复加载、释放后的显存变化。临时缓存由测试程序自行清理。

### Shared workspace checks

On an idle VMM-capable GPU, build the optional `rife-workspace` target. Run
`rife-workspace MODEL.onnx CACHE_DIRECTORY 30` to check release after idle,
remapping after failed allocations, two per-stream bindings, unmodified original
frames, profile changes and the fixed-memory fallback. Its linker wrappers
exist only in the benchmark executable. The free-memory checks assume no other
process is allocating or releasing device memory during a run.
