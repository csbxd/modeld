#include "modeld/rife.hpp"
#include "modeld/limits.hpp"
#include <NvInfer.h>
#include <NvOnnxParser.h>
#include <array>
#include <cmath>
#include <cstring>
#include <cuda.h>
#include <cuda_runtime.h>
#include <fstream>
#include <iostream>
#include <limits>
#include <map>
#include <openssl/evp.h>
#include <optional>
#include <stdexcept>
#include <unistd.h>
namespace {
// CUDA applies CUDA_VISIBLE_DEVICES before enumeration. Never pass a physical
// index from the environment to an API expecting a process-local ordinal.
constexpr int first_visible_device = 0;

std::string gpu_uuid(const cudaUUID_t &uuid) {
    constexpr char hex[] = "0123456789abcdef";
    std::string result = "GPU-";
    for (size_t i = 0; i < sizeof(uuid.bytes); ++i) {
        if (i == 4 || i == 6 || i == 8 || i == 10)
            result += '-';
        const auto byte = static_cast<unsigned char>(uuid.bytes[i]);
        result += hex[byte >> 4];
        result += hex[byte & 15];
    }
    return result;
}
void cu(cudaError_t code) {
    if (code != cudaSuccess)
        throw std::runtime_error(std::string("CUDA: ") + cudaGetErrorString(code));
}
const cudaDeviceProp &gpu_properties() {
    // Every profile in this process shares one GPU. Report it once at warmup.
    static const auto properties = [] {
        cudaDeviceProp prop{};
        cu(cudaGetDeviceProperties(&prop, first_visible_device));
        char pci[32]{};
        cu(cudaDeviceGetPCIBusId(pci, sizeof(pci), first_visible_device));
        std::cerr << "[modeld] GPU: " << prop.name << ", " << gpu_uuid(prop.uuid) << ", PCI " << pci
                  << '\n';
        return prop;
    }();
    return properties;
}
struct Logger : nvinfer1::ILogger {
    void log(Severity severity, const char *msg) noexcept override {
        if (severity <= Severity::kWARNING)
            std::cerr << "[TensorRT-RTX] " << msg << '\n';
    }
};
std::vector<char> read(const std::filesystem::path &p) {
    std::ifstream f(p, std::ios::binary | std::ios::ate);
    // Bound the initial allocation even if a cache file has a spurious size.
    // The pinned ONNX is 23 MB and its 1080p engine is about 30 MB.
    constexpr std::streamoff max_blob = 256LL << 20;
    const auto size = f.tellg();
    if (!f || size <= 0 || size > max_blob)
        throw std::runtime_error("Cannot read " + p.string());
    std::vector<char> data(static_cast<size_t>(size));
    if (!f.seekg(0).read(data.data(), data.size()))
        throw std::runtime_error("Cannot read " + p.string());
    return data;
}
void save(const std::filesystem::path &path, const void *data, size_t size) {
    auto tmp = path;
    tmp += ".tmp." + std::to_string(getpid());
    std::ofstream out(tmp, std::ios::binary);
    out.write(static_cast<const char *>(data), size);
    out.close();
    std::error_code ec;
    if (out)
        std::filesystem::rename(tmp, path, ec);
    if (!out || ec) {
        std::filesystem::remove(tmp, ec);
        throw std::runtime_error("Cannot save RIFE cache");
    }
}
std::string hash(const std::vector<char> &data) {
    unsigned char md[32];
    unsigned n = 0;
    if (!EVP_Digest(data.data(), data.size(), md, &n, EVP_sha256(), nullptr) || n != 32)
        throw std::runtime_error("Cannot verify RIFE data");
    static const char *chars = "0123456789abcdef";
    std::string h;
    for (unsigned i = 0; i < n; i++) {
        h += chars[md[i] >> 4];
        h += chars[md[i] & 15];
    }
    return h;
}
std::vector<char> read_cache(const std::filesystem::path &path) {
    // Reject incomplete or corrupt cache entries before deserializing any GPU code.
    std::ifstream digest(path.string() + ".sha256", std::ios::binary | std::ios::ate);
    if (!digest || digest.tellg() != 64)
        return {};
    std::string expected(64, '\0');
    if (!digest.seekg(0).read(expected.data(), expected.size()))
        return {};
    try {
        auto data = read(path);
        if (hash(data) == expected)
            return data;
    } catch (const std::runtime_error &) {
        // Cache files can disappear during a profile rebuild.
    }
    return {};
}
void save_cache(const std::filesystem::path &path, const std::vector<char> &bytes) {
    const auto signature = hash(bytes);
    save(path, bytes.data(), bytes.size());
    save(path.string() + ".sha256", signature.data(), signature.size());
}
// These rewrites are specific to the pinned 4.26 Heavy model. The ONNX parser
// retains tensor names. Keep replacement weights alive through engine build.
class RifeGraph {
    using Tensor = nvinfer1::ITensor;
    using Dims4 = nvinfer1::Dims4;
    nvinfer1::INetworkDefinition &net;
    const int height, width;
    std::map<std::string, nvinfer1::ILayer *> producers;
    std::vector<float> final_weights;
    std::array<std::vector<int32_t>, 4> indices;
    int next_index = 0;

    template <class T> static T *require(T *value) {
        if (!value)
            throw std::runtime_error("Cannot construct optimized RIFE graph");
        return value;
    }
    nvinfer1::ILayer *layer(const std::string &name) const {
        auto it = producers.find(name);
        if (it == producers.end())
            throw std::runtime_error("Missing RIFE tensor: " + name);
        return it->second;
    }
    Tensor *resize(Tensor *source, int scale) {
        auto *op = require(net.addResize(*source));
        op->setResizeMode(nvinfer1::InterpolationMode::kLINEAR);
        op->setCoordinateTransformation(nvinfer1::ResizeCoordinateTransformation::kHALF_PIXEL);
        const float factors[]{1, 1, 1.f / scale, 1.f / scale};
        op->setScales(factors, 4);
        return op->getOutput(0);
    }
    Tensor *select_grid(Tensor *source, int axis, int extent, int scale) {
        auto &data = indices.at(next_index++);
        for (int i = scale / 2; i < extent; i += scale) {
            data.push_back(i - 1);
            data.push_back(i);
        }
        const auto count = static_cast<int64_t>(data.size());
        auto *index = require(net.addConstant(nvinfer1::Dims{1, {count}},
                                              {nvinfer1::DataType::kINT32, data.data(), count}));
        return require(net.addGather(*source, *index->getOutput(0), axis))->getOutput(0);
    }
    // Warp each RGB / feature tensor separately. GridSample is independent
    // across channels, so the full-resolution 2x19-channel concatenation and
    // subsequent split need not be materialized.
    void warp(int block) {
        const int scale = 16 >> block;
        const auto grid_name = block == 1
                                   ? "/GridSample_output_0"
                                   : "/GridSample_" + std::to_string(block - 1) + "_output_0";
        auto *grid = layer(grid_name);
        auto *input = layer("/Concat_15_output_0");
        auto *concat = layer("/Concat_" + std::to_string(25 + block) + "_output_0");
        if (grid->getType() != nvinfer1::LayerType::kGRID_SAMPLE || input->getNbInputs() != 2 ||
            concat->getNbInputs() != 6)
            throw std::runtime_error("Unexpected RIFE warp");
        // A half-pixel linear resize by even s reads exactly s*i+s/2-1
        // and s*i+s/2 on each axis. Keep these coordinates in pairs and
        // apply the same half-pixel resize by two. All border samples and
        // interpolation weights are preserved.
        auto *coords = grid->getInput(1);
        if (scale > 2) {
            coords = select_grid(coords, 1, height, scale);
            coords = select_grid(coords, 2, width, scale);
        }
        Tensor *fields[6]{};
        for (int i = 0; i < 2; ++i) {
            auto *sample = require(net.addGridSample(*input->getInput(i), *coords));
            if (!sample->setSampleMode(nvinfer1::SampleMode::kCLAMP))
                throw std::runtime_error("Cannot preserve RIFE border samples");
            sample->setAlignCorners(true);
            auto *pixels = sample->getOutput(0);
            if (scale > 1)
                pixels = resize(pixels, 2);
            auto *join = require(net.addShuffle(*pixels));
            join->setReshapeDimensions(Dims4{1, i == 0 ? 6 : 32, height / scale, width / scale});
            fields[i] = join->getOutput(0);
        }
        if (scale == 1) {
            concat->setInput(0, *fields[0]);
            concat->setInput(1, *fields[1]);
            return;
        }
        // Resize the remaining fields (time, mask, context and flow) at
        // the original scale before putting the channels back in order.
        for (int i = 2; i < 6; ++i)
            fields[i] = resize(concat->getInput(i), scale);
        auto *joined = require(net.addConcatenation(fields, 6));
        joined->setAxis(1);
        auto *first =
            layer("/block" + std::to_string(block) + "/conv0/conv0.0/conv0.0.0/Conv_output_0");
        first->setInput(0, *joined->getOutput(0));
    }
    // Block 4 is the final block. Its 8 context channels only feed a
    // hypothetical next block, so the model's output depends exclusively on
    // four flow channels and one mask. Keep their full 2x2 subpixel weights.
    void final_flow() {
        auto *last = layer("/block4/lastconv/lastconv.0/ConvTranspose_output_0");
        if (last->getType() != nvinfer1::LayerType::kDECONVOLUTION)
            throw std::runtime_error("Unexpected RIFE final layer");
        auto *head = static_cast<nvinfer1::IDeconvolutionLayer *>(last);
        auto kernel = head->getKernelWeights(), bias = head->getBiasWeights();
        constexpr int inputs = 32, output = 13 * 4, kept = 5 * 4, area = 4 * 4;
        if (kernel.type != nvinfer1::DataType::kFLOAT || bias.type != nvinfer1::DataType::kFLOAT ||
            kernel.count != inputs * output * area || bias.count != output)
            throw std::runtime_error("Unexpected RIFE final weights");
        const auto *src = static_cast<const float *>(kernel.values);
        for (int i = 0; i < inputs; ++i, src += output * area)
            final_weights.insert(final_weights.end(), src, src + kept * area);
        auto *conv = require(
            net.addDeconvolutionNd(*head->getInput(0), kept, nvinfer1::DimsHW{4, 4},
                                   {kernel.type, final_weights.data(), inputs * kept * area},
                                   {bias.type, bias.values, kept}));
        conv->setStrideNd(nvinfer1::DimsHW{2, 2});
        conv->setPaddingNd(nvinfer1::DimsHW{1, 1});
        // CRD depth-to-space as in the original final head.
        auto *shuffle = require(net.addShuffle(*conv->getOutput(0)));
        shuffle->setReshapeDimensions(nvinfer1::Dims{6, {1, 5, 2, 2, height / 2, width / 2}});
        shuffle->setSecondTranspose(nvinfer1::Permutation{0, 1, 4, 2, 5, 3});
        auto *reshape = require(net.addShuffle(*shuffle->getOutput(0)));
        reshape->setReshapeDimensions(Dims4{1, 5, height, width});
        auto &out = *reshape->getOutput(0);
        auto *flow = require(
            net.addSlice(out, Dims4{0, 0, 0, 0}, Dims4{1, 4, height, width}, Dims4{1, 1, 1, 1}));
        auto *mask = require(
            net.addSlice(out, Dims4{0, 4, 0, 0}, Dims4{1, 1, height, width}, Dims4{1, 1, 1, 1}));
        layer("/Add_7_output_0")->setInput(1, *flow->getOutput(0));
        layer("/Sigmoid_output_0")->setInput(0, *mask->getOutput(0));
    }

  public:
    RifeGraph(nvinfer1::INetworkDefinition &network, int w, int h)
        : net(network), height((h + 63) / 64 * 64), width((w + 63) / 64 * 64) {
        for (int i = 0; i < net.getNbLayers(); ++i) {
            auto *op = net.getLayer(i);
            for (int j = 0; j < op->getNbOutputs(); ++j)
                if (auto *t = op->getOutput(j); t && t->getName())
                    producers.emplace(t->getName(), op);
        }
        final_flow();
        for (int block = 1; block <= 4; ++block)
            warp(block);
    }
};
} // namespace
extern "C" cudaError_t modeld_pack_input(const uint8_t *, const uint8_t *, float *, int, float,
                                         cudaStream_t);
extern "C" cudaError_t modeld_pack_nv12(const float *, uint8_t *, uint8_t *, int, int, int, int,
                                        cudaStream_t);
extern "C" cudaError_t modeld_rgb_to_nv12(const uint8_t *, uint8_t *, uint8_t *, int, int, int, int,
                                          cudaStream_t);
namespace modeld {
// The GPU worker completes one whole segment before the next. Unlike model
// weights, activation memory and input/output bindings may therefore be shared
// by profiles. Never share storage between overlapping inference streams.
struct Rife::Workspace {
    struct Block {
        // GPU graphs capture addresses. Reserve address space once, then
        // map physical memory only as larger profiles need it.
        uint8_t *data = nullptr;
        CUdeviceptr base = 0;
        size_t capacity = 0;
        static constexpr size_t reserve_bytes = 8ULL << 30;
        std::vector<std::pair<CUdeviceptr, size_t>> mappings;
        Block() = default;
        Block(const Block &) = delete;
        Block &operator=(const Block &) = delete;
        static void check(CUresult result) {
            if (result == CUDA_SUCCESS)
                return;
            const char *msg = nullptr;
            cuGetErrorString(result, &msg);
            throw std::runtime_error(std::string("CUDA VMM: ") + (msg ? msg : "unknown error"));
        }
        ~Block() {
            if (!base && data)
                cudaFree(data);
            for (const auto &[pointer, length] : mappings)
                cuMemUnmap(pointer, length);
            if (base)
                cuMemAddressFree(base, reserve_bytes);
        }
        void trim(size_t bytes = 0) {
            while (!mappings.empty() && capacity > bytes) {
                const auto [ptr, n] = mappings.back();
                check(cuMemUnmap(ptr, n));
                capacity -= n;
                mappings.pop_back();
            }
        }
        void ensure(size_t bytes) {
            if (!base && data) {
                if (capacity < bytes)
                    throw std::runtime_error("CUDA workspace capacity changed");
                return;
            }
            // Only a profile switch changes the request. A switch is serialized
            // after all prior outputs. Release whole trailing mappings on a
            // large downshift, ignoring page rounding and small shape changes.
            if (capacity > bytes + (64ULL << 20))
                trim(bytes);
            if (bytes <= capacity)
                return;
            CUmemAllocationProp prop{};
            prop.type = CU_MEM_ALLOCATION_TYPE_PINNED;
            prop.location.type = CU_MEM_LOCATION_TYPE_DEVICE;
            check(cuCtxGetDevice(&prop.location.id));
            size_t granularity = 0;
            check(cuMemGetAllocationGranularity(&granularity, &prop,
                                                CU_MEM_ALLOC_GRANULARITY_MINIMUM));
            const size_t wanted = ((bytes + granularity - 1) / granularity) * granularity;
            if (wanted > reserve_bytes)
                throw std::runtime_error("TensorRT workspace exceeds reserved address range");
            if (!base) {
                check(cuMemAddressReserve(&base, reserve_bytes, granularity, 0, 0));
                data = reinterpret_cast<uint8_t *>(base);
            }
            mappings.reserve(mappings.size() + 1);
            const auto start = base + capacity;
            const auto delta = wanted - capacity;
            CUmemGenericAllocationHandle handle{};
            check(cuMemCreate(&handle, delta, &prop, 0));
            const auto map = cuMemMap(start, delta, 0, handle, 0);
            cuMemRelease(handle);
            check(map);
            CUmemAccessDesc access{};
            access.location = prop.location;
            access.flags = CU_MEM_ACCESS_FLAGS_PROT_READWRITE;
            const auto result = cuMemSetAccess(start, delta, &access, 1);
            if (result != CUDA_SUCCESS) {
                cuMemUnmap(start, delta);
                check(result);
            }
            mappings.emplace_back(start, delta);
            capacity = wanted;
        }
    };
    static constexpr size_t streams = 2;
    std::array<std::shared_ptr<Block>, streams> blocks;
    std::optional<bool> vmm;
    std::shared_ptr<Block> acquire(size_t stream, size_t bytes) {
        auto &block = blocks.at(stream);
        if (!vmm.has_value()) {
            CUdevice device;
            int supported = 0;
            Block::check(cuCtxGetDevice(&device));
            Block::check(cuDeviceGetAttribute(
                &supported, CU_DEVICE_ATTRIBUTE_VIRTUAL_ADDRESS_MANAGEMENT_SUPPORTED, device));
            vmm = supported != 0;
        }
        if (!*vmm) {
            // Keep older devices functional. A CUDA graph pins its addresses,
            // so replace only the pool head on growth. Older profiles retain
            // their own fixed allocation until eviction.
            if (!block || block->capacity < bytes) {
                auto fixed = std::make_shared<Block>();
                cu(cudaMalloc(&fixed->data, bytes));
                fixed->capacity = bytes;
                block = std::move(fixed);
            }
            return block;
        }
        if (!block)
            block = std::make_shared<Block>();
        block->ensure(bytes);
        return block;
    }
};
std::shared_ptr<Rife::Workspace> Rife::make_workspace() {
    return std::make_shared<Workspace>();
}
struct Rife::Impl {
    // The TensorRT logger is shared by all cached resolution profiles.
    static Logger logger;
    int w, h;
    std::unique_ptr<nvinfer1::IRuntime> runtime;
    std::unique_ptr<nvinfer1::ICudaEngine> engine;

    std::shared_ptr<Workspace> workspace;
    struct Slot {
        std::shared_ptr<Workspace::Block> storage;
        size_t storage_size = 0;
        std::unique_ptr<nvinfer1::IRuntimeCache> cache;
        std::unique_ptr<nvinfer1::IRuntimeConfig> config;
        std::unique_ptr<nvinfer1::IExecutionContext> context;
        cudaStream_t stream = nullptr;
        cudaGraph_t graph = nullptr;
        cudaGraphExec_t exec = nullptr;
        float *input = nullptr, *output = nullptr;
        ~Slot() {
            if (exec)
                cudaGraphExecDestroy(exec);
            if (graph)
                cudaGraphDestroy(graph);
            context.reset();
            if (stream)
                cudaStreamDestroy(stream);
        }
    };
    static constexpr size_t streams = Workspace::streams;
    std::array<Slot, streams> slots;
    size_t next_slot = 0;
    cudaStream_t transfer = nullptr;
    std::array<cudaEvent_t, queue_depth> ready{};
    struct Upload {
        uint64_t id = 0, age = 0;
        uint8_t *host = nullptr, *device = nullptr;
        cudaEvent_t uploaded = nullptr;
        std::array<cudaEvent_t, streams> consumed{};
        ~Upload() {
            if (host)
                cudaFreeHost(host);
            cudaFree(device);
            if (uploaded)
                cudaEventDestroy(uploaded);
            for (auto event : consumed)
                if (event)
                    cudaEventDestroy(event);
        }
    };
    // Cache by source frame, independently of which inference stream uses it.
    static_assert(queue_depth >= 2); // Fetching B must never evict freshly fetched A.
    std::array<Upload, queue_depth> images;
    uint64_t age = 0;
    Upload &upload(const Image &image) {
        auto *oldest = &images.front();
        for (auto &entry : images) {
            if (entry.id == image.id) {
                entry.age = ++age;
                return entry;
            }
            if (entry.age < oldest->age)
                oldest = &entry;
        }
        // Recycle staging bytes only after DMA. Device storage can be reused
        // as soon as both input pack kernels have read it, before inference ends.
        auto &entry = *oldest;
        cu(cudaEventSynchronize(entry.uploaded));
        for (auto event : entry.consumed)
            cu(cudaStreamWaitEvent(transfer, event));
        std::memcpy(entry.host, image.rgb.data(), image.rgb.size());
        cu(cudaMemcpyAsync(entry.device, entry.host, image.rgb.size(), cudaMemcpyHostToDevice,
                           transfer));
        cu(cudaEventRecord(entry.uploaded, transfer));
        entry.id = image.id;
        entry.age = ++age;
        return entry;
    }
    Impl(int width, int height) : w(width), h(height) {}
    void drain() noexcept {
        if (transfer)
            cudaStreamSynchronize(transfer);
        for (auto &slot : slots)
            if (slot.stream)
                cudaStreamSynchronize(slot.stream);
        for (auto &image : images)
            image.id = 0;
    }
    ~Impl() {
        drain();
        for (auto event : ready)
            if (event)
                cudaEventDestroy(event);
        if (transfer)
            cudaStreamDestroy(transfer);
    }
};
Logger Rife::Impl::logger;
void Rife::activate_device() {
    const auto status = cudaSetDevice(first_visible_device);
    if (status != cudaSuccess)
        throw std::runtime_error(std::string("Cannot activate the first visible CUDA GPU "
                                             "(check CUDA_VISIBLE_DEVICES): ") +
                                 cudaGetErrorString(status));
}
Rife::Rife(const std::filesystem::path &model, const std::filesystem::path &directory, int w, int h,
           std::shared_ptr<Workspace> workspace)
    : impl(std::make_unique<Impl>(w, h)) {
    impl->workspace = workspace ? std::move(workspace) : make_workspace();
    if (!supported_dimensions(w, h))
        throw std::runtime_error(
            "Supported native dimensions: even sizes, long side <= 1920, short side <= 1080");
    activate_device();
    auto bytes = read(model);
    const auto fingerprint = hash(bytes);
    if (fingerprint != "990ceae958e3da49a112125fa2ba3d1bcc361e97012e609492e37f33527d7955")
        throw std::runtime_error(
            "Configured weights do not match the pinned RIFE 4.26 Heavy FP32 model");
    int driver = 0;
    cu(cudaDriverGetVersion(&driver));
    const auto &prop = gpu_properties();
    std::filesystem::create_directories(directory);
    auto key = fingerprint + "-" + std::to_string(w) + "x" + std::to_string(h) +
               "-fp32-no-tf32-sparse2-rtx171116-sm" + std::to_string(prop.major) +
               std::to_string(prop.minor) + "-driver" + std::to_string(driver);
    auto path = directory / (key + ".plan");
    auto plan = read_cache(path);
    impl->runtime.reset(nvinfer1::createInferRuntime(impl->logger));
    if (!impl->runtime)
        throw std::runtime_error("Cannot create TensorRT-RTX runtime");
    if (!plan.empty())
        impl->engine.reset(impl->runtime->deserializeCudaEngine(plan.data(), plan.size()));
    if (!impl->engine) {
        std::cerr << "[modeld] Building RIFE Heavy FP32 " << w << 'x' << h << " (TF32 disabled)\n";
        std::unique_ptr<nvinfer1::IBuilder> builder(nvinfer1::createInferBuilder(impl->logger));
        if (!builder)
            throw std::runtime_error("Cannot create RIFE builder");
        std::unique_ptr<nvinfer1::INetworkDefinition> network(builder->createNetworkV2(0));
        if (!network)
            throw std::runtime_error("Cannot create RIFE network");
        std::unique_ptr<nvonnxparser::IParser> parser(
            nvonnxparser::createParser(*network, impl->logger));
        if (!parser || !parser->parse(bytes.data(), bytes.size()))
            throw std::runtime_error("Cannot parse RIFE ONNX model");
        if (network->getNbInputs() != 1 ||
            network->getInput(0)->getType() != nvinfer1::DataType::kFLOAT)
            throw std::runtime_error("A single packed FP32 input ONNX is required");
        auto shape = network->getInput(0)->getDimensions();
        if (shape.nbDims != 4)
            throw std::runtime_error("Invalid RIFE input shape");
        shape.d[0] = 1;
        shape.d[1] = 7;
        shape.d[2] = h;
        shape.d[3] = w;
        network->getInput(0)->setDimensions(shape);
        RifeGraph graph(*network, w, h);
        std::unique_ptr<nvinfer1::IBuilderConfig> config(builder->createBuilderConfig());
        if (!config)
            throw std::runtime_error("Cannot create RIFE builder config");
        config->clearFlag(nvinfer1::BuilderFlag::kTF32);
        if (config->getFlag(nvinfer1::BuilderFlag::kTF32) || !config->setMaxAuxStreams(0))
            throw std::runtime_error("Cannot configure FP32 RIFE execution");
        config->setMemoryPoolLimit(nvinfer1::MemoryPoolType::kWORKSPACE, 4ULL << 30);
        std::unique_ptr<nvinfer1::IHostMemory> memory(
            builder->buildSerializedNetwork(*network, *config));
        if (!memory)
            throw std::runtime_error("RIFE engine build failed");
        plan.assign(static_cast<const char *>(memory->data()),
                    static_cast<const char *>(memory->data()) + memory->size());
        impl->engine.reset(impl->runtime->deserializeCudaEngine(plan.data(), plan.size()));
        if (!impl->engine)
            throw std::runtime_error("RIFE engine load failed");
        save_cache(path, plan);
    }
    std::string input, output;
    if (impl->engine->getNbIOTensors() != 2)
        throw std::runtime_error("Expected one RIFE input and one output");
    for (int i = 0; i < 2; ++i) {
        const char *name = impl->engine->getIOTensorName(i);
        if (!name || impl->engine->getTensorDataType(name) != nvinfer1::DataType::kFLOAT ||
            impl->engine->getTensorFormat(name) != nvinfer1::TensorFormat::kLINEAR)
            throw std::runtime_error("Expected linear FP32 RIFE tensors");
        const bool is_input = impl->engine->getTensorIOMode(name) == nvinfer1::TensorIOMode::kINPUT;
        auto shape = impl->engine->getTensorShape(name);
        if (shape.nbDims != 4 || shape.d[0] != 1 || shape.d[1] != (is_input ? 7 : 3) ||
            shape.d[2] != h || shape.d[3] != w)
            throw std::runtime_error("Unexpected RIFE tensor dimensions");
        (is_input ? input : output) = name;
    }
    if (input.empty() || output.empty())
        throw std::runtime_error("Missing RIFE input or output");
    auto jit = directory / (key + ".jit");
    auto compiled = read_cache(jit);
    const size_t pixels = static_cast<size_t>(w) * h;
    cu(cudaStreamCreateWithFlags(&impl->transfer, cudaStreamNonBlocking));
    for (auto &event : impl->ready)
        cu(cudaEventCreateWithFlags(&event, cudaEventDisableTiming));
    for (auto &image : impl->images) {
        cu(cudaMalloc(&image.device, pixels * 3));
        cu(cudaMallocHost(&image.host, pixels * 3));
        cu(cudaEventCreateWithFlags(&image.uploaded, cudaEventDisableTiming));
        for (auto &event : image.consumed)
            cu(cudaEventCreateWithFlags(&event, cudaEventDisableTiming));
    }
    size_t stream_index = 0;
    for (auto &s : impl->slots) {
        cu(cudaStreamCreateWithFlags(&s.stream, cudaStreamNonBlocking));
        s.config.reset(impl->engine->createRuntimeConfig());
        if (!s.config)
            throw std::runtime_error("Cannot create TensorRT-RTX runtime config");
        s.cache.reset(s.config->createRuntimeCache());
        const bool hit =
            s.cache && !compiled.empty() && s.cache->deserialize(compiled.data(), compiled.size());
        if (!s.cache || !s.config->setRuntimeCache(*s.cache))
            throw std::runtime_error("Cannot enable TensorRT-RTX runtime cache");
        s.config->setExecutionContextAllocationStrategy(
            nvinfer1::ExecutionContextAllocationStrategy::kUSER_MANAGED);
        s.context.reset(impl->engine->createExecutionContext(s.config.get()));
        if (!s.context)
            throw std::runtime_error("Cannot create RIFE execution context");
        const auto activation_bytes = impl->engine->getDeviceMemorySizeV2();
        if (activation_bytes <= 0)
            throw std::runtime_error("Invalid TensorRT-RTX activation size");
        constexpr auto aligned = [](size_t n) { return (n + 255) & ~size_t(255); };
        const size_t input_offset = aligned(activation_bytes);
        const size_t output_offset = input_offset + aligned(pixels * 7 * sizeof(float));
        s.storage_size = output_offset + pixels * 3 * sizeof(float);
        s.storage = impl->workspace->acquire(stream_index++, s.storage_size);
        s.context->setDeviceMemoryV2(s.storage->data, activation_bytes);
        s.input = reinterpret_cast<float *>(s.storage->data + input_offset);
        s.output = reinterpret_cast<float *>(s.storage->data + output_offset);
        cu(cudaMemsetAsync(s.input, 0, pixels * 7 * sizeof(float), s.stream));
        if (!s.context->setTensorAddress(input.c_str(), s.input) ||
            !s.context->setTensorAddress(output.c_str(), s.output))
            throw std::runtime_error("Cannot bind RIFE tensors");
        for (int i = 0; i < 4; i++)
            if (!s.context->enqueueV3(s.stream))
                throw std::runtime_error("RIFE warmup failed");
        cu(cudaStreamSynchronize(s.stream));
        cu(cudaStreamBeginCapture(s.stream, cudaStreamCaptureModeGlobal));
        const bool enqueued = s.context->enqueueV3(s.stream);
        cu(cudaStreamEndCapture(s.stream, &s.graph));
        if (!enqueued || !s.graph)
            throw std::runtime_error("RIFE graph capture failed");
        cu(cudaGraphInstantiateWithFlags(&s.exec, s.graph, 0));
        if (!hit) {
            // A second context can load the first one's compiled kernels
            // immediately. Reusing the config alone still JITs a second time.
            std::unique_ptr<nvinfer1::IHostMemory> data(s.cache->serialize());
            if (data && data->size()) {
                const auto *begin = static_cast<const char *>(data->data());
                compiled.assign(begin, begin + data->size());
                save_cache(jit, compiled);
            }
        }
    }
    std::cerr << "[modeld] Ready: RIFE 4.26 Heavy FP32, " << w << 'x' << h << ", CUDA Graph, "
              << Impl::streams << " streams, "
              << (impl->workspace->vmm.value_or(false) ? "shared VMM" : "fixed GPU storage")
              << '\n';
}
Rife::~Rife() = default;
int Rife::width() const {
    return impl->w;
}
int Rife::height() const {
    return impl->h;
}
void Rife::trim() {
    activate_device();
    for (auto &s : impl->slots)
        s.storage->trim();
}
void Rife::enqueue(int slot, const Image &a, const Image &b, float t, uint8_t *y, uint8_t *uv,
                   int yp, int uvp) {
    activate_device();
    if (a.width != impl->w || a.height != impl->h || b.width != impl->w || b.height != impl->h ||
        a.rgb.size() != static_cast<size_t>(impl->w) * impl->h * 3 || a.rgb.size() != b.rgb.size())
        throw std::runtime_error("RIFE image shape mismatch");
    if (!a.id || !b.id || !std::isfinite(t) || t < 0 || t > 1 || !y || !uv || yp < impl->w ||
        uvp < impl->w || yp > std::numeric_limits<int>::max() / impl->h ||
        uvp > std::numeric_limits<int>::max() / impl->h)
        throw std::runtime_error("Invalid RIFE sample or NV12 destination");
    auto ready = impl->ready.at(slot);
    try {
        if (t <= 1e-6f || t >= 1.f - 1e-6f) {
            // An original frame must not consume one of the inference streams.
            auto &image = impl->upload(t <= 1e-6f ? a : b);
            cu(modeld_rgb_to_nv12(image.device, y, uv, impl->w, impl->h, yp, uvp, impl->transfer));
            cu(cudaEventRecord(ready, impl->transfer));
            return;
        }
        const auto index = impl->next_slot++ % impl->slots.size();
        auto &s = impl->slots[index];
        s.storage->ensure(s.storage_size);
        auto &first = impl->upload(a);
        auto &last = impl->upload(b);
        cu(cudaStreamWaitEvent(s.stream, first.uploaded));
        cu(cudaStreamWaitEvent(s.stream, last.uploaded));
        cu(modeld_pack_input(first.device, last.device, s.input, impl->w * impl->h, t, s.stream));
        cu(cudaEventRecord(first.consumed[index], s.stream));
        cu(cudaEventRecord(last.consumed[index], s.stream));
        cu(cudaGraphLaunch(s.exec, s.stream));
        cu(modeld_pack_nv12(s.output, y, uv, impl->w, impl->h, yp, uvp, s.stream));
        cu(cudaEventRecord(ready, s.stream));
    } catch (...) {
        // An output kernel may have been submitted before event recording
        // failed. The caller owns its destination and can release it now.
        impl->drain();
        throw;
    }
}
void Rife::wait(int slot) {
    auto status = cudaEventSynchronize(impl->ready.at(slot));
    if (status != cudaSuccess) {
        impl->drain();
        cu(status);
    }
}
} // namespace modeld
