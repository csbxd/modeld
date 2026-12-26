#!/usr/bin/env bash
# Small deterministic inputs for tests/seek-timeline.mjs. No GPU required.
set -euo pipefail
umask 077
destination=${1:?Usage: create-seek-fixtures.sh NEW_DIRECTORY}
mkdir -p -- "$destination"
video() {
    local rate=$1 frames=$2 gop=$3 file=$4
    shift 4
    ffmpeg -v error -n -f lavfi -i "color=size=320x180:rate=$rate" -frames:v "$frames" \
        -c:v libx264 -pix_fmt yuv420p -threads 2 -preset ultrafast -bf 0 -g "$gop" \
        -an -movflags +faststart "$@" "$destination/$file.mp4"
}
# At 119.88 fps, segment 157 begins only 25 us after a 48 kHz AAC packet.
video 60000/1001 19181 120 seek-video
ffmpeg -v error -n -f lavfi -i 'sine=frequency=751:sample_rate=48000:duration=320' \
    -c:a aac -b:a 96k -use_editlist 0 -movflags +faststart "$destination/seek-audio.m4a"
ffmpeg -v error -n -i "$destination/seek-video.mp4" -i "$destination/seek-audio.m4a" \
    -map 0:v -map 1:a -c copy -use_editlist 0 -movflags +faststart "$destination/seek-both.mp4"

# A keyframe at exactly 20 seconds is the only source picture left after a seek.
for rate in 30 60; do
    video "$rate" "$((rate * 20 + 1))" "$((rate * 2))" "seek-tail-$rate"
done
# Use 901 frames so the rounded total duration changes the average frame rate.
# Both 16 kHz sample ticks and millisecond DASH timestamps describe the same CFR.
for rate in 60 60000/1001; do
    key=${rate%/*}
    video "$rate" 901 120 "seek-ticks-$key" -video_track_timescale 16000
    ffmpeg -v error -n -i "$destination/seek-ticks-$key.mp4" -map 0:v:0 -c copy \
        -bsf:v 'setts=pts=round(PTS*TB*1000)*16:dts=round(DTS*TB*1000)*16:time_base=1/16000:duration=round((DTS+DURATION)*TB*1000)*16-round(DTS*TB*1000)*16' \
        -video_track_timescale 16000 -movflags +faststart "$destination/seek-ms-$key.mp4"
done
