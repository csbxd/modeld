cmake_minimum_required(VERSION 3.25)
project(modeld_rife_bench LANGUAGES CXX CUDA)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CUDA_STANDARD 17)
find_package(CUDAToolkit REQUIRED)
find_package(OpenSSL REQUIRED)
find_package(nlohmann_json CONFIG REQUIRED)
set(MODELD_SOURCE "${CMAKE_CURRENT_SOURCE_DIR}/../.." CACHE PATH "modeld tree to benchmark")
set(SDK_ROOT "/opt/tensorrt-rtx" CACHE PATH "TensorRT-RTX SDK")
find_library(TRT_LIBRARY tensorrt_rtx PATHS "${SDK_ROOT}/lib" NO_DEFAULT_PATH REQUIRED)
find_library(ONNX_LIBRARY tensorrt_onnxparser_rtx PATHS "${SDK_ROOT}/lib" NO_DEFAULT_PATH REQUIRED)
add_library(rife-under-test STATIC "${MODELD_SOURCE}/src/rife.cpp" "${MODELD_SOURCE}/src/kernels.cu")
# Observe the real FP32 model output just before the NV12 conversion.
# Only this test target interposes the call, including when building modeld 2.1.
set_source_files_properties("${MODELD_SOURCE}/src/rife.cpp" PROPERTIES
    COMPILE_DEFINITIONS "modeld_pack_nv12=benchmark_pack_nv12")
target_include_directories(rife-under-test PUBLIC "${MODELD_SOURCE}/include")
target_include_directories(rife-under-test SYSTEM PRIVATE "${SDK_ROOT}/include")
target_link_libraries(rife-under-test PUBLIC CUDA::cudart CUDA::cuda_driver OpenSSL::Crypto
    PRIVATE ${TRT_LIBRARY} ${ONNX_LIBRARY})
add_executable(rife-bench bench.cpp)
target_link_libraries(rife-bench PRIVATE rife-under-test nlohmann_json::nlohmann_json)

# Linux-only development harness. Linker wrappers affect this binary alone.
add_executable(rife-faults EXCLUDE_FROM_ALL faults.cpp)
target_link_libraries(rife-faults PRIVATE rife-under-test)
target_link_options(rife-faults PRIVATE
    "LINKER:--wrap=cudaEventRecord" "LINKER:--wrap=cudaEventSynchronize"
    "LINKER:--wrap=cudaStreamSynchronize")

add_executable(rife-workspace EXCLUDE_FROM_ALL workspace.cpp)
target_link_libraries(rife-workspace PRIVATE rife-under-test)
target_link_options(rife-workspace PRIVATE
    "LINKER:--wrap=cuMemCreate" "LINKER:--wrap=cuMemMap" "LINKER:--wrap=cuMemSetAccess"
    "LINKER:--wrap=cuMemUnmap" "LINKER:--wrap=cuDeviceGetAttribute")
