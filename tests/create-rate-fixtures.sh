#!/usr/bin/env bash
# Deterministic, moving full-resolution SDR sources. Keep AAC separate, as in DASH.
set -euo pipefail
umask 077
destination=${1:?Usage: create-rate-fixtures.sh NEW_DIRECTORY}
mkdir -p -- "$destination"
for rate in 60 60000/1001 30 30000/1001; do
    numerator=${rate%/*}
    frames=$((numerator > 1000 ? numerator / 1000 * 20 : numerator * 20))
    ffmpeg -v error -n -f lavfi -i "testsrc2=size=1920x1080:rate=$rate" -frames:v "$frames" \
        -pix_fmt yuv420p -c:v libx264 -threads 6 -preset veryfast -g 120 -crf 17 \
        -movflags +faststart "$destination/test$numerator.mp4"
done
# Reproduce the millisecond PTS carried inside 16 kHz Bilibili DASH streams.
# Remux exactly the same compressed video bytes as the 30 fps reference.
ffmpeg -v error -n -i "$destination/test30.mp4" -c copy -video_track_timescale 16000 \
    "$destination/scale16k.mp4"
ffmpeg -v error -n -i "$destination/scale16k.mp4" -map 0:v:0 -c copy \
    -bsf:v 'setts=pts=round(PTS*TB*1000)*16:dts=round(DTS*TB*1000)*16:time_base=1/16000:duration=round((DTS+DURATION)*TB*1000)*16-round(DTS*TB*1000)*16' \
    -video_track_timescale 16000 -movflags +faststart "$destination/testquant.mp4"
ffmpeg -v error -n -f lavfi -i 'sine=frequency=650:sample_rate=48000:duration=24' \
    -vn -c:a aac -b:a 192k -use_editlist 0 -movflags +faststart "$destination/audio.m4a"
