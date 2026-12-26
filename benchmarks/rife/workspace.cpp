#include "modeld/rife.hpp"
#include <chrono>
#include <cuda.h>
#include <cuda_runtime.h>
#include <future>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>
namespace {
using Clock = std::chrono::steady_clock;
enum class Fault { none, create, map, access, unmap };
Fault next = Fault::none;
bool test_fixed = false;
bool inject(Fault at) {
    if (next != at)
        return false;
    next = Fault::none;
    return true;
}
void require(bool ok, const char *why) {
    if (!ok)
        throw std::runtime_error(why);
}
void cu(cudaError_t status) {
    require(status == cudaSuccess, cudaGetErrorString(status));
}
long free_bytes() {
    size_t available, total;
    cu(cudaMemGetInfo(&available, &total));
    return static_cast<long>(available);
}
template <class F> void expect_error(Fault fault, F task) {
    next = fault;
    bool rejected = false;
    try {
        task();
    } catch (const std::exception &e) {
        rejected = std::string(e.what()).find("CUDA VMM: ") != std::string::npos;
    }
    require(next == Fault::none && rejected, "Expected VMM error");
}
struct Device {
    uint8_t *output = nullptr;
    ~Device() {
        cudaFree(output);
    }
};
} // namespace
extern "C" CUresult __real_cuDeviceGetAttribute(int *, CUdevice_attribute, CUdevice);
extern "C" CUresult __wrap_cuDeviceGetAttribute(int *value, CUdevice_attribute attr,
                                                CUdevice device) {
    if (test_fixed && attr == CU_DEVICE_ATTRIBUTE_VIRTUAL_ADDRESS_MANAGEMENT_SUPPORTED) {
        *value = 0;
        return CUDA_SUCCESS;
    }
    return __real_cuDeviceGetAttribute(value, attr, device);
}
extern "C" CUresult __real_cuMemCreate(CUmemGenericAllocationHandle *, size_t,
                                       const CUmemAllocationProp *, unsigned long long);
extern "C" CUresult __real_cuMemMap(CUdeviceptr, size_t, size_t, CUmemGenericAllocationHandle,
                                    unsigned long long);
extern "C" CUresult __real_cuMemSetAccess(CUdeviceptr, size_t, const CUmemAccessDesc *, size_t);
extern "C" CUresult __real_cuMemUnmap(CUdeviceptr, size_t);
extern "C" CUresult __wrap_cuMemCreate(CUmemGenericAllocationHandle *h, size_t n,
                                       const CUmemAllocationProp *p, unsigned long long flags) {
    return inject(Fault::create) ? CUDA_ERROR_OUT_OF_MEMORY : __real_cuMemCreate(h, n, p, flags);
}
extern "C" CUresult __wrap_cuMemMap(CUdeviceptr ptr, size_t n, size_t off,
                                    CUmemGenericAllocationHandle h, unsigned long long flags) {
    return inject(Fault::map) ? CUDA_ERROR_INVALID_VALUE : __real_cuMemMap(ptr, n, off, h, flags);
}
extern "C" CUresult __wrap_cuMemSetAccess(CUdeviceptr ptr, size_t n, const CUmemAccessDesc *d,
                                          size_t count) {
    return inject(Fault::access) ? CUDA_ERROR_INVALID_VALUE
                                 : __real_cuMemSetAccess(ptr, n, d, count);
}
extern "C" CUresult __wrap_cuMemUnmap(CUdeviceptr ptr, size_t n) {
    return inject(Fault::unmap) ? CUDA_ERROR_INVALID_VALUE : __real_cuMemUnmap(ptr, n);
}
extern "C" cudaError_t modeld_pack_nv12(const float *, uint8_t *, uint8_t *, int, int, int, int,
                                        cudaStream_t);
extern "C" cudaError_t benchmark_pack_nv12(const float *rgb, uint8_t *y, uint8_t *uv, int width,
                                           int height, int yp, int uvp, cudaStream_t stream) {
    return modeld_pack_nv12(rgb, y, uv, width, height, yp, uvp, stream);
}
int main(int argc, char **argv) {
    try {
        if (argc != 4)
            throw std::runtime_error("Usage: rife-workspace MODEL CACHE REPEATS");
        constexpr int w = 1920, h = 1080;
        constexpr size_t pixels = w * h, bytes = pixels * 3 / 2;
        int repeats = std::stoi(argv[3]);
        require(repeats > 0, "Need positive repeat count");
        cu(cudaSetDevice(0));
        Device device;
        cu(cudaMalloc(&device.output, bytes));
        modeld::Image a, b;
        a.width = b.width = w;
        a.height = b.height = h;
        a.rgb.resize(pixels * 3);
        b.rgb.resize(pixels * 3);
        for (size_t i = 0; i < a.rgb.size(); i++) {
            a.rgb[i] = (i * 19 + i / 331) % 256;
            b.rgb[i] = (i * 13 + i / 1267) % 256;
        }
        auto base = free_bytes();
        auto storage = modeld::Rife::make_workspace();
        modeld::Rife model(argv[1], argv[2], w, h, storage);
        auto active = free_bytes();
        std::vector<uint8_t> expected(bytes), actual(bytes), original(bytes);
        auto invoke = [&](float t) {
            auto begin = Clock::now();
            model.enqueue(0, a, b, t, device.output, device.output + pixels, w, w);
            model.wait(0);
            auto ms = std::chrono::duration<double, std::milli>(Clock::now() - begin).count();
            cu(cudaMemcpy(actual.data(), device.output, bytes, cudaMemcpyDeviceToHost));
            return ms;
        };
        invoke(0.f);
        original = actual;
        invoke(.5f);
        expected = actual;
        require(original != expected, "Unexpected identical midpoint");
        model.trim();
        auto idle = free_bytes();
        require(idle - active >= (900L << 20), "Expected at least 900 MiB released");
        for (auto f : {Fault::create, Fault::map, Fault::access}) {
            expect_error(f, [&] { invoke(.5f); });
            require(free_bytes() >= idle - (8L << 20), "Memory retained after failed remap");
            invoke(.5f);
            require(actual == expected, "Mismatch after failed remap");
            model.trim();
        }
        invoke(.5f);
        expect_error(Fault::unmap, [&] { model.trim(); });
        model.trim();
        require(free_bytes() >= idle - (8L << 20), "Unmap recovery leak");
        std::cerr << "Fault cases passed, active " << (base - active) / (1 << 20) << " MiB, idle "
                  << (base - idle) / (1 << 20) << " MiB\n";
        for (int i = 0; i < repeats; i++) {
            auto direct = invoke(0.f);
            require(actual == original, "Mismatch in direct frame");
            require(free_bytes() >= idle - (8L << 20), "Direct frame remapped scratch");
            auto t1 = invoke(.5f);
            require(actual == expected, "First remap mismatch");
            auto t2 = invoke(.5f);
            require(actual == expected, "Second remap mismatch");
            auto warm = invoke(.5f);
            require(actual == expected, "Warm mismatch");
            auto full = free_bytes();
            auto trim =
                std::async(std::launch::async, [&] {
                    auto begin = Clock::now();
                    model.trim();
                    return std::chrono::duration<double, std::milli>(Clock::now() - begin).count();
                }).get();
            model.trim();
            auto reclaimed = free_bytes();
            require(reclaimed >= idle - (8L << 20), "Retained memory after reaping");
            std::cout << i << ' ' << (base - full) / (1 << 20) << ' '
                      << (base - reclaimed) / (1 << 20) << ' ' << direct << ' ' << t1 << ' ' << t2
                      << ' ' << warm << ' ' << trim << std::endl;
        }
        // A smaller profile shares the arena and must not change the large
        // graph's output when the original bindings are remapped.
        modeld::Rife small(argv[1], argv[2], 640, 360, storage);
        small.trim();
        invoke(.5f);
        require(actual == expected, "Profile reuse mismatch");
        model.trim();
        test_fixed = true;
        auto fixed = modeld::Rife::make_workspace();
        modeld::Rife fixed_small(argv[1], argv[2], 640, 360, fixed);
        modeld::Rife fallback(argv[1], argv[2], w, h, fixed);
        fallback.trim();
        fallback.enqueue(0, a, b, .5f, device.output, device.output + pixels, w, w);
        fallback.wait(0);
        cu(cudaMemcpy(actual.data(), device.output, bytes, cudaMemcpyDeviceToHost));
        require(actual == expected, "Fixed workspace mismatch");
        std::cerr << "Remap, direct frame and cross-thread idle checks passed\n";
    } catch (const std::exception &e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
