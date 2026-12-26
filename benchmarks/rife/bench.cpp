#include "modeld/limits.hpp"
#include "modeld/rife.hpp"
#include <algorithm>
#include <array>
#include <chrono>
#include <cuda_runtime.h>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <nlohmann/json.hpp>
#include <openssl/evp.h>
#include <stdexcept>
#include <string>
#include <vector>

namespace {
using Clock = std::chrono::steady_clock;
using Json = nlohmann::json;
using namespace modeld;
template <class Renderer> constexpr int depth() {
    if constexpr (requires { Renderer::queue_depth; })
        return Renderer::queue_depth;
    return 2; // modeld 2.1
}
constexpr int slots = depth<Rife>();
void cu(cudaError_t code) {
    if (code != cudaSuccess)
        throw std::runtime_error(cudaGetErrorString(code));
}
double seconds(Clock::time_point start) {
    return std::chrono::duration<double>(Clock::now() - start).count();
}
std::string sha256(const std::vector<uint8_t> &data) {
    unsigned char bytes[32];
    unsigned length = 0;
    if (!EVP_Digest(data.data(), data.size(), bytes, &length, EVP_sha256(), nullptr) ||
        length != 32)
        throw std::runtime_error("SHA-256 failed");
    std::string hash;
    for (unsigned i = 0; i < length; ++i) {
        hash += "0123456789abcdef"[bytes[i] >> 4];
        hash += "0123456789abcdef"[bytes[i] & 15];
    }
    return hash;
}
struct Frame {
    uint8_t *bytes = nullptr;
    ~Frame() {
        cudaFree(bytes);
    }
};
struct Request {
    int a, b;
    float t;
};
std::vector<uint8_t> capture;
bool captured = false;
} // namespace

extern "C" cudaError_t modeld_pack_nv12(const float *, uint8_t *, uint8_t *, int, int, int, int,
                                        cudaStream_t);
extern "C" cudaError_t benchmark_pack_nv12(const float *rgb, uint8_t *y, uint8_t *uv, int width,
                                           int height, int yp, int uvp, cudaStream_t stream) {
    // Enabled only in a separate correctness pass after all timed runs.
    if (!capture.empty()) {
        auto code =
            cudaMemcpyAsync(capture.data(), rgb, capture.size(), cudaMemcpyDeviceToHost, stream);
        if (code != cudaSuccess)
            return code;
        code = cudaStreamSynchronize(stream);
        if (code != cudaSuccess)
            return code;
        captured = true;
    }
    return modeld_pack_nv12(rgb, y, uv, width, height, yp, uvp, stream);
}

int main(int argc, char **argv) {
    try {
        if (argc == 4 && std::string(argv[1]) == "--compare") {
            std::ifstream baseline(argv[2]), candidate(argv[3]);
            const Json a = Json::parse(baseline), b = Json::parse(candidate);
            for (const auto *key : {"width", "height", "samples", "nv12_sha256", "fp32_sha256"})
                if (a.at(key) != b.at(key) || a.at(key).empty())
                    throw std::runtime_error(std::string("Different or empty ") + key);
            std::cout << a.at("nv12_sha256").size() << " identical NV12 frames, "
                      << a.at("fp32_sha256").size() << " identical FP32 outputs\n";
            return 0;
        }
        if (argc != 8)
            throw std::runtime_error(
                "Usage: rife-bench MODEL CACHE WIDTH HEIGHT MANIFEST PAIRS OUTPUT.json");
        const int w = std::stoi(argv[3]), h = std::stoi(argv[4]), pairs = std::stoi(argv[6]);
        if (!supported_dimensions(w, h) || pairs < 0 || pairs > 1000000)
            throw std::runtime_error("Invalid native dimensions or pair count");
        const std::filesystem::path manifest = argv[5];
        std::ifstream file(manifest);
        auto samples = Json::parse(file).at("samples");
        std::vector<Image> images;
        std::vector<Request> checks;
        Json ids = Json::array();
        for (const auto &sample : samples) {
            if (sample.at("width") != w || sample.at("height") != h)
                continue;
            const int first = static_cast<int>(images.size());
            ids.push_back(sample.at("id"));
            std::ifstream data(manifest.parent_path() / sample.at("rgb_file").get<std::string>(),
                               std::ios::binary);
            for (int i = 0; i < 3; i++) {
                auto &image = images.emplace_back();
                image.width = w;
                image.height = h;
                image.rgb.resize(static_cast<size_t>(w) * h * 3);
                if (!data.read(reinterpret_cast<char *>(image.rgb.data()), image.rgb.size()))
                    throw std::runtime_error("Cannot read RGB triplet");
            }
            for (float t : {0.f, .25f, .5f, .75f, 1.f})
                checks.push_back({first, first + 2, t});
            checks.push_back({first, first + 1, .5f});
            checks.push_back({first + 1, first + 2, .5f});
        }
        if (images.empty())
            throw std::runtime_error("Need RGB triplets for this size");
        // Force discontinuous cache eviction in addition to consecutive overlapping frame pairs.
        const int count = static_cast<int>(images.size());
        for (int i = 0; i < count; ++i)
            checks.push_back({(i * 5) % count, (i * 7 + 2) % count, .375f});
        auto started = Clock::now();
        size_t free_before = 0, free_after = 0, total = 0;
        cu(cudaSetDevice(0));
        cu(cudaMemGetInfo(&free_before, &total));
        Rife model(argv[1], argv[2], w, h);
        const double startup = seconds(started);
        cu(cudaMemGetInfo(&free_after, &total));
        const int pitch = ((w + 63) / 64 + 1) * 64;
        std::array<Frame, slots> frames;
        for (auto &frame : frames)
            cu(cudaMalloc(&frame.bytes, static_cast<size_t>(pitch) * h * 3 / 2));
        auto run = [&](int size, auto request, auto consume) {
            const auto begin = Clock::now();
            for (int i = 0; i < size + slots; ++i) {
                const int slot = i % slots;
                auto *out = frames[slot].bytes;
                if (i >= slots) {
                    model.wait(slot);
                    consume(out);
                }
                if (i < size) {
                    const auto [a, b, t] = request(i);
                    model.enqueue(slot, images.at(a), images.at(b), t, out, out + pitch * h, pitch,
                                  pitch);
                }
            }
            return seconds(begin);
        };
        auto collect = [&](bool reverse) {
            Json hashes = Json::array();
            std::vector<uint8_t> bytes(static_cast<size_t>(w) * h * 3 / 2);
            run(
                static_cast<int>(checks.size()),
                [&](int i) { return checks.at(reverse ? checks.size() - i - 1 : i); },
                [&](uint8_t *out) {
                    cu(cudaMemcpy2D(bytes.data(), w, out, pitch, w, h * 3 / 2,
                                    cudaMemcpyDeviceToHost));
                    hashes.push_back(sha256(bytes));
                });
            if (reverse)
                std::reverse(hashes.begin(), hashes.end());
            return hashes;
        };
        auto hashes = collect(false);
        auto midpoint = [&](int i) { return Request{i % count, (i + 1) % count, .5f}; };
        auto twice = [&](int i) {
            return Request{(i / 2) % count, (i / 2 + 1) % count, i % 2 ? .5f : 0.f};
        };
        auto discard = [](uint8_t *) {};
        Json trials = Json::array();
        if (pairs) {
            run(60, midpoint, discard);
            for (int i = 0; i < 3; ++i) {
                const auto mid = run(pairs, midpoint, discard);
                const auto both = run(2 * pairs, twice, discard);
                trials.push_back({{"midpoint_fps", pairs / mid},
                                  {"original_plus_midpoint_fps", 2 * pairs / both}});
                std::cerr << trials.back().dump() << '\n';
            }
        }
        // Reverse the work to exercise different upload evictions and slot assignments.
        if (hashes != collect(true))
            throw std::runtime_error("Inconsistent NV12 after stream or cache reuse");
        Json fp32 = Json::array();
        capture.resize(static_cast<size_t>(w) * h * 3 * sizeof(float));
        for (const auto &[a, b, t] : checks) {
            if (t <= 0.f || t >= 1.f)
                continue;
            auto *out = frames.front().bytes;
            captured = false;
            model.enqueue(0, images.at(a), images.at(b), t, out, out + pitch * h, pitch, pitch);
            model.wait(0);
            if (!captured)
                throw std::runtime_error("FP32 output capture did not run");
            fp32.push_back(sha256(capture));
        }
        cudaDeviceProp device{};
        int driver = 0;
        cu(cudaGetDeviceProperties(&device, 0));
        cu(cudaDriverGetVersion(&driver));
        Json report = {{"device", device.name},
                       {"cuda_driver", driver},
                       {"width", w},
                       {"height", h},
                       {"queue_depth", slots},
                       {"gpu_bytes", int64_t(free_before) - int64_t(free_after)},
                       {"pairs", pairs},
                       {"startup_seconds", startup},
                       {"samples", ids},
                       {"nv12_sha256", hashes},
                       {"fp32_sha256", fp32},
                       {"trials", trials}};
        std::ofstream result(argv[7]);
        if (!(result << report.dump(2) << '\n'))
            throw std::runtime_error("Cannot write report");
    } catch (const std::exception &e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
