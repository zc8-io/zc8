#!/bin/sh
# One stream: read it back from this nginx and publish it to MediaMTX over RTSP (D66).
#   $1 = stream name ({camera}-{key} or {camera}), $2 = the publish URL's query (Pilot 2's token=...)
name="$1"
args="$2"
case "$args" in '$args') args="" ;; esac
target="rtsp://${MEDIAMTX_HOST:-mediamtx}:8554/pub/${name}"
[ -n "$args" ] && target="${target}?${args}"
exec ffmpeg -hide_banner -loglevel warning \
  -analyzeduration 5000000 -probesize 10000000 -fflags +genpts \
  -i "rtmp://127.0.0.1:1935/pub/${name}" \
  -c copy -f rtsp -rtsp_transport tcp "$target"
