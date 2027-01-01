#pragma once
#include <atomic>
#include <cstdint>
#include <filesystem>
#include <memory>
#include <vector>
namespace modeld {
struct Image {
    inline static std::atomic<uint64_t> next_id{1};
    // Cache key. Once submitted, the pixels for an id must remain immutable.
    uint64_t id = next_id.fetch_add(1);
    int width = 0, height = 0;
    std::vector<uint8_t> rgb;
    double time = 0;
};
class Rife {
    struct Impl;
    std::unique_ptr<Impl> impl;

  public:
    // Bind this thread to the same visible CUDA device for RIFE and NVENC.
    static void activate_device();
    // One completion event per pending output, independent of model execution contexts.
    static constexpr int queue_depth = 5;
    // Profiles may share a workspace only if construction and inference are
    // serialized. Wait for every output before switching profiles.
    struct Workspace;
    static std::shared_ptr<Workspace> make_workspace();
    Rife(const std::filesystem::path &model, const std::filesystem::path &cache, int width,
         int height, std::shared_ptr<Workspace> workspace = {});
    ~Rife();
    // Only after all profiles sharing this workspace have completed all waits.
    void trim();
    // One producer per profile. Reuse a slot or release its NV12 destination
    // only after wait(slot). A failed enqueue drains any work referencing it.
    void enqueue(int slot, const Image &first, const Image &last, float t, uint8_t *y, uint8_t *uv,
                 int y_stride, int uv_stride);
    void wait(int slot);
    int width() const;
    int height() const;
};
} // namespace modeld
