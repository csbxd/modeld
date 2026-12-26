# HTTP API 2

All paths below are relative to the configured API origin. JSON objects use the exact documented fields; unknown fields are errors. The service currently implements `rife-4.26-heavy-fp32`, 60 and 120 fps SDR output, even dimensions from 32×32 through 1920×1080 or 1080×1920.

## Routes

| Method | Path | Authentication | Result |
|---|---|---|---|
| GET | `/healthz` | none | Readiness, application version and protocol number |
| GET | `/api/v2/models` | Bearer | Implemented models and capabilities |
| GET | `/api/v2/status` | Bearer | Worker/queue counters and occupied session slots |
| GET | `/api/v2/sessions` | Bearer | Active session states |
| POST | `/api/v2/sessions` | Bearer | 201 with ID, lease interval and media manifest |
| GET | `/api/v2/sessions/{id}` | Bearer | Lease, pause state, progress, cache and media |
| PUT | `/api/v2/sessions/{id}/lease` | Bearer | Renew activity and report user pause state |
| DELETE | `/api/v2/sessions/{id}` | Bearer | Idempotent cancellation; 204 without a body |
| GET | `/api/v2/sessions/{id}/media` | session capability | JSON manifest |
| GET | `/api/v2/sessions/{id}/media/init` | session capability | Matroska initialization bytes |
| GET | `/api/v2/sessions/{id}/media/segments/{index}` | session capability | Matroska clusters for the zero-based segment |

A media URL's session ID is a private read capability. It does not authorize control operations. The daemon listens on the configured address; the deployment uses NetBird.

## Create

```json
{
  "model": "rife-4.26-heavy-fp32",
  "target_fps": 60,
  "video": {
    "urls": ["https://media.example/video.mp4"],
    "headers": {"Referer": "https://www.bilibili.com/"}
  },
  "audio": {
    "urls": ["https://media.example/audio.m4a", "https://backup.example/audio.m4a"],
    "headers": {}
  },
  "tracks": {"audio": true, "subtitles": true}
}
```

`model` and `video` are required. Omitting `audio` uses the video's embedded audio. `tracks` defaults to both true. An audio input cannot be supplied with `tracks.audio=false`.

Both create routes accept the optional integer `target_fps` (60 or 120). Input must be at most 60 fps and below the target. Existing requests without this field keep their fixed 60 fps timeline. Clients can discover valid targets in `output_fps_options` on the model and browser capabilities. The scalar `output_fps` on these endpoints denotes the default.

Each input has 1–9 URLs for the same encoded media, in preference order. Headers default to an empty object. Accepted names are Referer, User-Agent, Cookie, Origin, Authorization, Accept, Accept-Language and X-Forwarded-For; names are case insensitive and duplicates, newlines and transport-control headers are rejected. Limits are 16 headers and 16 KiB per input, and 64 KiB for the whole request. The daemon receives resolved media URLs, not webpage URLs.

A successful response has exactly:

```json
{
  "id": "0123456789abcdef0123456789abcdef",
  "lease_seconds": 120,
  "manifest": {
    "schema": 2,
    "media": {
      "width": 1920,
      "height": 1080,
      "duration_seconds": 120.0,
      "source_fps": 30.0,
      "output_fps": 60,
      "segment_seconds": 2,
      "segment_count": 60,
      "tracks": [
        {"id": 1, "kind": "video", "source": "video", "source_index": 0,
         "codec": "hevc", "language": "", "title": ""},
        {"id": 1, "kind": "audio", "source": "audio", "source_index": 0,
         "codec": "aac", "language": "und", "title": ""}
      ]
    },
    "init": "/api/v2/sessions/0123456789abcdef0123456789abcdef/media/init",
    "segment_template": "/api/v2/sessions/0123456789abcdef0123456789abcdef/media/segments/{index}"
  }
}
```

Track IDs are numbered within each kind. `kind` is video, audio, subtitle or attachment; `source` identifies the video or separate audio input. `source_index` is the original FFmpeg stream index within that input.

In a manifest, `media.output_fps` is the selected nominal rate. For explicit targets and compatible fractional inputs, `media.output_rate` supplies the exact rate, e.g. `{"numerator":120000,"denominator":1001}` for 60000/1001 → 120000/1001. The field is absent on integer timelines. This preserves the source cadence and duration.

For actual rate `r`, segment `i` starts at frame `ceil(i × segment_seconds × r)`. Use absolute frame numbers at both boundaries, as two-second 119.88 fps segments can contain 239 or 240 frames. The total frame count rounds up the duration times the actual rate, accounting for FFmpeg's half-microsecond duration rounding. Use the supplied `segment_count` even for a short last fragment. Each segment starts with an independently decodable video keyframe and retains absolute timestamps. Prefix each segment with initialization bytes when opening it independently. mpv uses its native EDL DASH prefix mechanism to expose one continuous main timeline.

## Lease and status

```json
{"paused": true}
```

Send this to the lease route periodically, within `lease_seconds`. Media reads also renew activity. `paused` suppresses unsolicited server prefetch; explicit reads still finish for mpv's paused forward caching and seeking. Status/list requests are observational.

A session state includes `progress.rendering`, `last_requested`, `last_completed`, `completed_segments`, `output_frames`, `interpolated_frames`, `render_seconds` and `last_error`, plus cached and pending segment indexes. Counters cover successful renders, including regeneration after eviction. A cache hit leaves them unchanged. Queue-full or session-limit errors return 429 and the client can retry later.

## Errors

```json
{
  "error": {
    "code": "queue_full",
    "message": "GPU queue is full",
    "retryable": true
  }
}
```

Codes include `invalid_request`, `unauthorized`, `not_found`, `unknown_model`, `session_limit`, `queue_full`, `source_timeout`, `source_failed`, `unsupported_media`, `session_closed`, `scheduler_stopped` and `backend_failed`. A failed segment can be requested again. Source I/O is bounded and cancellation is cooperative; loading a new GPU resolution profile can add startup time.

Successful segment headers include `X-Modeld-Frames` (total output frames), `X-Modeld-Interpolated` (frames generated by RIFE) and `X-Modeld-Render-Seconds` (server processing time before HTTP transfer, including profile preparation on first use). Audio and subtitle packets are copied. Unsupported formats fail explicitly.

## Browser playback profile (2.2)

`GET /api/v2/browser/capabilities` and `POST /api/v2/browser/sessions` require the control Bearer token.

The browser create body contains `model`, `video` and optional `audio`, `target_fps` and `video_codec`. The capabilities response lists codecs in `video_codecs`, H.264 limits in `qp_min` and `qp_max`, and AV1 defaults and limits in `av1_vbr`.

| `video_codec` | Video profile | Rate control | Defaults |
| --- | --- | --- | --- |
| `h264` (when omitted) | H.264 High 4.2 at 60 fps, 5.1 at 120 fps | Optional integer `qp` in 0–40 | Server output QP |
| `av1` | AV1 Main, 8-bit, normally level 4.1 at 60 fps or 5.0 at 120 fps | Optional integers `target_bitrate_mbps` and `max_bitrate_mbps` in 1–20 | 12 Mbps target and 18 Mbps peak |

NVENC can reject a fixed AV1 level for a small picture with a high peak bitrate. The encoder then negotiates the level automatically while retaining both configured bitrates. The response's `mime_type` follows the encoded AV1 configuration record, including level index 31 when needed.

The AV1 target must be at or below the peak. A request with an explicit target returns the applied `av1_vbr` settings in `target_bps` and `max_bps`. A request that supplies only a peak uses two thirds of that peak as its target, as in 2.1.6. The encoder buffer holds half a second at the peak rate. Audio and container overhead contribute to the delivered bitrate. The Chrome extension defaults to AV1 for new installations.

Inputs use the same validated URL-list/header contract. Both codecs use fragmented MP4 and at most one copied AAC-LC track. AV1 requires an AV1-capable NVENC GPU and a browser that can decode AV1 through MediaSource. Subtitles and overlays are rendered by the website. Normal session requests use the server's Matroska profile.

The response has the normal `id`, `lease_seconds` and `manifest`, plus `mime_type` for MediaSource. The browser profile uses the existing capability media routes and the standard lease/close lifecycle. The fMP4 initialization segment declares the recording duration in the movie extends header so the browser selects its recorded playback path. Every fragment contains absolute tfdt timestamps, so clients append at their actual source timeline positions. The browser transport requires nonnegative source packet decode times.

The extension communicates through the local native host; no API token or server-control proxy is exposed to the website.

### Browser video windows

The authenticated `POST /api/v2/browser/fragments` accepts an independent, clear,
video-only MP4 or WebM keyframe range from the selected browser player. It uses
the same session quota, output parameters, media routes, lease and cancellation
as `/api/v2/browser/sessions`. The binary request body is limited to 16 MiB and
20 seconds of upload time. The `X-Modeld-Fragment` JSON header supplies
`duration_seconds` (0.01 through 16), `target_fps` (60 or 120), `video_codec`,
and the existing codec-specific options. No source URL or source HTTP headers
are accepted. The demuxer reads only the in-memory body. Output timestamps
start at zero for the selected range. The extension restores the absolute
media time via the MSE timestamp offset. Audio stays on the original site.
The `fragments` field on the browser capabilities route advertises support.
