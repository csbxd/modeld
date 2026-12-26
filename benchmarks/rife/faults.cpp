#include "modeld/rife.hpp"
#include <atomic>
#include <cstdlib>
#include <cuda_runtime.h>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <string>
#include <unistd.h>
#include <vector>

namespace {
namespace fs = std::filesystem;
using modeld::Image;
using modeld::Rife;
bool fail_record = false, fail_wait = false, watch_output = false, fail_after_pack = false;
std::atomic<bool> complete = true;
cudaStream_t pending_stream = nullptr;
void check(bool condition, const char *message) {
    if (!condition)
        throw std::runtime_error(message);
}
void cu(cudaError_t code) {
    check(code == cudaSuccess, cudaGetErrorString(code));
}
void CUDART_CB pending(void *) {
    complete.store(true);
}
void observe_output(cudaStream_t stream) {
    pending_stream = stream;
    complete.store(false);
    cu(cudaLaunchHostFunc(stream, pending, nullptr));
}
template <class F> void rejected(F f) {
    try {
        f();
    } catch (const std::exception &) {
        return;
    }
    throw std::runtime_error("Expected RIFE request to fail");
}
struct Cache {
    fs::path directory;
    explicit Cache(const fs::path &root) {
        auto pattern = (root / "rife-faults-XXXXXX").string();
        check(mkdtemp(pattern.data()) != nullptr, "Cannot create temporary test cache");
        directory = pattern;
    }
    ~Cache() {
        std::error_code ignored;
        fs::remove_all(directory, ignored);
    }
    fs::path file(const char *suffix) const {
        for (const auto &item : fs::directory_iterator(directory))
            if (item.path().extension() == suffix)
                return item.path();
        throw std::runtime_error("Missing serialized engine or cache");
    }
};
struct Destination {
    uint8_t *bytes = nullptr;
    ~Destination() {
        cudaFree(bytes);
    }
};
} // namespace

extern "C" cudaError_t __real_cudaStreamSynchronize(cudaStream_t);
extern "C" cudaError_t __wrap_cudaStreamSynchronize(cudaStream_t stream) {
    auto status = __real_cudaStreamSynchronize(stream);
    if (stream == pending_stream && status == cudaSuccess)
        pending_stream = nullptr;
    return status;
}
extern "C" cudaError_t __real_cudaEventRecord(cudaEvent_t, cudaStream_t);
extern "C" cudaError_t __real_cudaEventSynchronize(cudaEvent_t);
extern "C" cudaError_t __wrap_cudaEventRecord(cudaEvent_t event, cudaStream_t stream) {
    if (fail_record) {
        fail_record = false;
        observe_output(stream);
        return cudaErrorUnknown;
    }
    return __real_cudaEventRecord(event, stream);
}
extern "C" cudaError_t __wrap_cudaEventSynchronize(cudaEvent_t event) {
    if (fail_wait) {
        fail_wait = false;
        return cudaErrorUnknown;
    }
    return __real_cudaEventSynchronize(event);
}
extern "C" cudaError_t modeld_pack_nv12(const float *, uint8_t *, uint8_t *, int, int, int, int,
                                        cudaStream_t);
extern "C" cudaError_t benchmark_pack_nv12(const float *rgb, uint8_t *y, uint8_t *uv, int w, int h,
                                           int yp, int uvp, cudaStream_t stream) {
    auto status = modeld_pack_nv12(rgb, y, uv, w, h, yp, uvp, stream);
    if (fail_after_pack) {
        fail_after_pack = false;
        fail_record = true;
    }
    if (watch_output) {
        watch_output = false;
        observe_output(stream);
    }
    return status;
}

int main(int argc, char **argv) {
    try {
        if (argc != 3)
            throw std::runtime_error("Usage: rife-faults MODEL TEMP_DIRECTORY");
        Cache cache(argv[2]);
        constexpr int w = 320, h = 180, pixels = w * h;
        Image a, b;
        a.width = b.width = w;
        a.height = b.height = h;
        a.rgb.resize(3 * pixels);
        b.rgb.resize(3 * pixels);
        for (int i = 0; i < 3 * pixels; i++) {
            a.rgb[i] = i * 19;
            b.rgb[i] = i * 23 + 31;
        }
        Destination destination;
        cu(cudaMalloc(&destination.bytes, pixels * 3 / 2));
        std::vector<uint8_t> reference;
        auto validate = [&](bool faults) {
            Rife renderer(argv[1], cache.directory, w, h);
            auto submit = [&](float t, int pitch = 0) {
                renderer.enqueue(0, a, b, t, destination.bytes, destination.bytes + pixels,
                                 pitch ? pitch : w, w);
            };
            auto verify = [&] {
                submit(.5f);
                renderer.wait(0);
                std::vector<uint8_t> result(pixels * 3 / 2);
                cu(cudaMemcpy(result.data(), destination.bytes, result.size(),
                              cudaMemcpyDeviceToHost));
                if (reference.empty())
                    reference = result;
                check(result == reference, "Unexpected output after failure recovery");
            };
            verify();
            if (!faults)
                return;
            rejected([&] { submit(.5f, w - 1); });
            rejected([&] { submit(std::numeric_limits<float>::quiet_NaN()); });
            rejected([&] { submit(-.01f); });
            rejected([&] { submit(1.01f); });
            rejected([&] { renderer.enqueue(0, a, b, .5f, nullptr, nullptr, w, w); });
            // Both inputs are resident. Inject a failed event record after an
            // original-frame kernel, with work still outstanding on that stream.
            fail_record = true;
            rejected([&] { submit(0); });
            check(!fail_record && !pending_stream && complete.load(),
                  "Enqueue released an in-flight output");
            verify();
            fail_after_pack = true;
            rejected([&] { submit(.5f); });
            check(!fail_after_pack && !fail_record && !pending_stream && complete.load(),
                  "Inference output still in flight");
            verify();
            // A failed wait must also drain the asynchronous inference output.
            watch_output = true;
            submit(.5f);
            fail_wait = true;
            rejected([&] { renderer.wait(0); });
            check(!fail_wait && !pending_stream && complete.load(),
                  "Wait released an in-flight output");
            verify();
        };
        size_t before = 0, current = 0, total = 0;
        cu(cudaMemGetInfo(&before, &total));
        validate(true);
        cu(cudaMemGetInfo(&current, &total));
        std::cerr << "Context and JIT retained " << (long(before) - long(current)) / (1 << 20)
                  << " MiB after first destruction\n";
        const auto warm_free = current;
        const auto plan = cache.file(".plan"), jit = cache.file(".jit");
        const auto size = fs::file_size(plan);
        // Keep the length and stored digest intact, but alter one payload byte.
        {
            std::fstream stream(plan, std::ios::binary | std::ios::in | std::ios::out);
            stream.seekg(size / 2);
            auto byte = stream.get();
            check(byte != std::char_traits<char>::eof(), "Cannot read cache byte");
            stream.seekp(size / 2);
            stream.put(static_cast<char>(byte ^ 1));
            check(bool(stream), "Cannot write cache byte");
        }
        validate(false);
        fs::resize_file(plan, size / 2);
        validate(false);
        check(fs::file_size(plan) == size, "Truncated plan was not rebuilt");
        fs::resize_file(jit, 0);
        validate(false);
        check(fs::file_size(jit) > 0, "Empty JIT cache was not rebuilt");
        fs::resize_file(plan, 512ULL << 20);
        validate(false);
        check(fs::file_size(plan) == size, "Oversized cache entry was not replaced");
        auto digest = jit.string() + ".sha256";
        std::ofstream(digest, std::ios::binary) << "partial";
        validate(false);
        check(fs::file_size(digest) == 64, "Incomplete cache digest was not replaced");
        cu(cudaMemGetInfo(&current, &total));
        std::cerr << "Additional retained after five reloads "
                  << (long(warm_free) - long(current)) / (1 << 20) << " MiB\n";
        const auto after_rebuild = current;
        for (int i = 1; i <= 12; ++i) {
            validate(false);
            if (i % 4 == 0) {
                cu(cudaMemGetInfo(&current, &total));
                std::cerr << "Additional retained after " << i << " warm reloads "
                          << (long(after_rebuild) - long(current)) / (1 << 20) << " MiB\n";
            }
        }
        std::cout << "Input validation, asynchronous cleanup and cache recovery passed\n";
    } catch (const std::exception &error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
