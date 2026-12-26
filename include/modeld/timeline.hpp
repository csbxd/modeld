#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>

namespace modeld {
// Segment boundaries are in seconds, but video PTS are integer frame numbers.
// At 120000/1001 fps a two second segment may have 239 or 240 frames.
struct FrameRate {
    int numerator = 60, denominator = 1;
    double time(int64_t index) const {
        return static_cast<double>(index) * denominator / numerator;
    }
    int64_t boundary(int64_t sequence, int seconds) const {
        return (sequence * seconds * numerator + denominator - 1) / denominator;
    }
    int64_t frames(double duration) const {
        // FFmpeg rounds AVFormatContext::duration to the nearest microsecond.
        return std::max<int64_t>(
            1, static_cast<int64_t>(std::ceil((duration - 0.5e-6) * numerator / denominator)));
    }
    int64_t segments(double duration, int seconds) const {
        return 1 + (frames(duration) - 1) * denominator / (seconds * numerator);
    }
};
inline constexpr bool supported_fps(int target) {
    return target == 60 || target == 120;
}
// Use the same half-open boundary for reading, assigning and retiring copied
// audio packets. The tolerance only absorbs floating-point timestamp noise.
inline constexpr bool before_audio_boundary(double pts, double boundary) {
    return pts < boundary - 1e-7;
}
// Matroska may express 60000/1001 as 24995/417. Use the same exact
// clock for both frame pairing and the output PTS when the rates match.
inline double canonical_fps(double fps) {
    for (const int nominal : {24, 30, 48, 60}) {
        const double ntsc = nominal * 1000.0 / 1001;
        if (std::abs(fps - ntsc) < 0.0001)
            return ntsc;
    }
    return fps;
}
inline FrameRate output_rate(int target, double source_fps) {
    source_fps = canonical_fps(source_fps);
    for (const int nominal : {24, 30, 48, 60}) {
        if (nominal < target && source_fps == nominal * 1000.0 / 1001)
            return {target * 1000, 1001};
    }
    return {target, 1};
}
inline bool consistent_rate(double fps, double average, double duration) {
    // Rounding the first and last timestamps affects the average rate most
    // on short clips. Allow up to 2 ms of aggregate boundary rounding.
    const double delta = std::abs(average - fps);
    return std::isfinite(average) && average > 0 &&
           (delta < 0.001 || delta * duration <= 0.002 * fps);
}
// Some DASH tracks use a 16 kHz timescale but carry already-rounded millisecond
// PTS (0, 33, 67, 100, ...). Admit only the specific tick or millisecond value
// that a nominal frame would round to. A blanket tolerance would hide VFR.
inline double source_time(double observed, double fps, double tick) {
    if (fps <= 0 || tick <= 0 || tick >= 0.5 / fps)
        return observed;
    const double nominal = std::round(observed * fps) / fps;
    constexpr double origin_rounding = 0.5e-6;
    const double delta = std::abs(nominal - observed);
    // The source may have rounded to 16 kHz ticks before converting to
    // milliseconds. Never extend this allowance to non-millisecond PTS.
    const double ms_error = std::abs(observed - std::round(observed * 1000) / 1000);
    const double rounding = 0.0005 + std::min(tick, 1.0 / 16000) * 0.5;
    if (delta <= tick * 0.5 + origin_rounding ||
        (ms_error <= origin_rounding && delta <= rounding + origin_rounding))
        return nominal;
    return observed;
}
// A WebM window can start on a rounded millisecond. Two independently
// rounded timestamps may differ from the true delta by almost a full tick.
// Snap only when both absolute timestamps match their own cadence, otherwise
// preserve the existing relative-time rule (edit offsets and VFR).
inline double fragment_time(double pts, double origin, double fps, double tick) {
    const double base = source_time(origin, fps, tick);
    const double absolute = source_time(pts, fps, tick);
    const auto on_grid = [fps](double t) { return std::abs(t * fps - std::round(t * fps)) < 1e-7; };
    if (fps > 0 && on_grid(base) && on_grid(absolute))
        return absolute - base;
    return source_time(pts - origin, fps, tick);
}
} // namespace modeld
