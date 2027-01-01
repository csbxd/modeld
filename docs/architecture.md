# modeld 2.2 architecture

The v2 API serves a continuous media timeline. mpv uses Matroska clusters with copied audio, subtitles and attachments. Chrome appends fragmented MP4 and optional AAC-LC to a MediaSource on the site's existing video element. Both clients use the same GPU worker and session lifecycle.

The mpv adapter constructs an EDL timeline with a shared initialization prefix. All A/V belongs to the main demuxer. Native cache waiting controls the clock and the adapter preserves the user's pause state.

## Boundaries

| Module | Responsibility |
|---|---|
| `protocol/` | Strict request/response types, validation, capabilities and timeline arithmetic; builds without CUDA |
| `server/src/api.rs` | HTTP routing, authentication, extraction and responses |
| `server/src/session.rs` | Session slots, activity leases, cancellation, progress and per-session LRU cache |
| `server/src/scheduler.rs` | Bounded, deduplicated segment jobs on one GPU worker |
| `server/src/engine.rs` | Renderer interface; tests use an isolated in-memory renderer |
| `server/src/native.rs` | Owned FFI handles and conversion to protocol types; production always uses the native backend |
| `src/native_api.cpp` | C ABI boundary, cancellation tokens and resolution-profile ownership |
| `src/media.cpp` | HTTP sources, decoding, RIFE/NVENC and original audio/subtitle muxing |
| `src/rife.cpp`, `src/kernels.cu` | FP32 graph construction, runtime cache, GPU upload reuse and pixel processing |
| `include/modeld/timeline.hpp` | Frame counts, absolute PTS and fractional-rate segment boundaries |
| `browser/quality.js`, `browser/content.js` | Quality menu, stream preparation, MSE append, seek and recovery |
| `browser/page.js` | Selected DASH representations and reversible playback adapter |
| `browser/background.js`, `src/browser_host.cpp` | Document and session lifetime, bounded caching, native messaging and HTTP transport |
| `src/config.cpp`, `src/api.cpp` | Typed client configuration, transport, IP pinning and API errors |
| `src/protocol.cpp` | Client contract validation and EDL construction |
| `src/session.cpp` | Asynchronous opening, RAII closure and a background lease worker |
| `src/media_proxy.cpp` | Loopback stream, cancellable prefetch and byte-bounded cache |
| `src/mpv_state.cpp` | mpv values, source snapshot, track mapping, chapters and anonymous subtitle snapshots |
| `src/mpv_plugin.cpp` | Explicit original/opening/loading/processed/restoring/refreshing state machine |

## Invariants

- URL inputs are HTTP(S) address lists with their own validated headers. The browser fragment route instead accepts a bounded video-only MP4 or WebM byte range with no external resources. Separate audio can have independent credentials and backup URLs.
- A session slot remains occupied until native probing or rendering actually exits. Disconnecting a create request signals cancellation; it does not detach work outside the limit.
- The GPU worker serializes inference. Duplicate requests share one pending result. Pending work is bounded by the global queue; completed results use LRU eviction.
- Leases renew on explicit lease updates and media demand. Observability queries do not keep abandoned sessions alive.
- User-paused demand still completes. Only the server's extra one-segment prefetch is suppressed.
- The client cancels superseded pending transfers on distant seeks and keeps completed segments. Cache size applies to retained bytes; active transfers and HTTP responses need additional temporary memory.
- Control requests require a Bearer token. Media URLs carry an unpredictable session capability, with no credentials embedded in their paths.
- Media paths are relative to the configured API origin. No signed-origin rewriting, public URL guessing or media-host DNS special cases are needed.
- Source failover preserves the exact Bilibili DASH encoding and uses the official returned URLs.
- Reloading the same playlist entry preserves its ID and surrounding entries. Track restoration occurs in `on_preloaded`, before playback begins.
- Temporary subtitle files are copied to anonymous descriptors before reload. Descriptor ownership follows the playback snapshot.
- Additional media models extend the engine/capability boundary. Text generation would have its own request/resource types; it is not represented as a video session.

## Rendering

An explicit request selects a nominal 60 or 120 fps. At 29.97→59.94 and 59.94→119.88 the frame times use the precise 1000/1001 clock. Each boundary is derived from the absolute segment time to avoid accumulated rounding. The source decoder preserves the source PTS and corrects quantization on coarse time bases only when a nominal frame time rounds to the observed timestamp. A video frame after the final available source picture shows that last picture.

Each render uses one bounded decode queue. Its producer advances the source demuxer, decoder, RGB conversion and source-frame pairing. Its consumer enqueues GPU work and submits completed NV12 frames to NVENC in PTS order. The producer joins before audio/subtitle collection and on every failure path. Canceled attempts fence outstanding GPU writes before releasing their target frames. The next retry reopens and seeks the source.

RIFE output at an original timestamp needs only an RGB-to-NV12 conversion. Intermediate samples alternate between two independent contexts, with a completion event for each outstanding output. A small cache tracks source images by ID. Replacing an entry waits for both input packing kernels, allowing the transfer stream to reuse storage while inference continues. CUDA Graph, engine and runtime cache keys distinguish the optimized graph, resolution, precision, hardware and driver version.

The optimized graph is specific to the checked model fingerprint. It evaluates only the coordinates actually consumed by half-pixel linear resampling, splits channel-independent warp operations and drops unused context outputs of the last prediction block. It keeps FP32 and disables TF32. See the [production-path benchmark](../benchmarks/rife/README.md) for a comparison with the original graph.

## Browser handoff

Bilibili keeps its native DASH player, MediaSource and audio track. The server supplies video-only fMP4 for the selected representation. The page bridge suspends only the video processor's requests and writes the new initialization and media segments to its existing SourceBuffer. A sequential cursor tracks the next segment independently of the audio clock, and explicit seeks invalidate pending reads. Browser decoding, waiting, playback rate and presentation all use the original media element.

The bridge saves the video adaptation setting and restores the native initialization at a DASH segment boundary where possible. It releases the video processor on exit. These integration points depend on Bilibili's player implementation.

YouTube and generic playback are separate optional grants. The site continues to feed its own MediaSource. A bounded in-page cache collects supported clear, single-video-track MP4 and WebM windows. Complete adjacent GOPs with matching initialization and verified timestamps may supply the next keyframe to interpolate the last interval. Public progressive MP4 files on generic sites use anonymous range reads and a video-only remux. All window requests use the authenticated browser fragment API. Output PTS are local to a window and mapped to the native player timeline when appended. No URL extractor or account integration is required.

The native host reuses the media HTTP connection and keeps control calls independent. Each binary chunk fits in the native messaging limit and ends on a base64 boundary except for the final chunk. The server cache and HTTP responses share immutable output bytes. Clients distinguish output frames, model-generated frames, render duration, download times, playback buffer and browser-reported drops.

## Configuration and deployment

Both configuration files reject unknown fields. A deployment migrates the operator's endpoint, credentials, bind address and limits once, then installs matching 2.0 client/server packages. Requests without a target keep the original v2 fixed 60 fps timeline. The browser checks target and VBR capabilities before opening a newer profile.

Portage owns programs, SDK/model dependencies, service definitions and examples. Credentials, NetBird addresses and resource limits remain deployment configuration; cached engines and media are runtime data. The mpv executable is unchanged.

## GPU workspace lifetime

Two CUDA streams execute inference in parallel. The GPU worker serializes complete segments, including lazy profile construction. Profiles reuse one set of activation and tensor buffers per stream. Each CUDA Graph retains a stable virtual address. On GPUs with CUDA virtual memory management, switching to a smaller shape can return excess physical pages when the difference exceeds 64 MiB. Graphics memory is unmapped after at least five seconds without a render, on the next five-second cleanup tick. A busy render skips cleanup. Warm graph addresses, model weights, pinned staging buffers and CPU plan caches remain available.

The engine allocates storage again on the first interpolated frame. Original frames bypass that storage. Devices without virtual memory management retain fixed CUDA allocations while the corresponding profiles are alive. The optional rife-workspace benchmark checks remapping, release, fallback allocation and output equality. The current engine remains RIFE 4.26 Heavy, full FP32, TF32 disabled.
