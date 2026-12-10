# RTMP ingest in front of a video gateway (DECISIONS.md D66). MediaMTX's own RTMP server decides a
# stream's tracks from its first packets, and DJI Fly sends audio before the video's setup -- MediaMTX
# then drops it ("received a packet for video track 0, but track is not set up"; bluenviron/mediamtx
# #3802, #4002). nginx-rtmp takes any order; ffmpeg reads it back, waits until it has seen both
# tracks, and publishes them to MediaMTX over RTSP (tracks declared up front). Same address as before:
# rtmp://{gateway}:1935/pub/{camera}-{key} (DJI Fly) or pub/{camera}?token=... (DJI Pilot 2).
FROM alpine:3.20
RUN apk add --no-cache nginx nginx-mod-rtmp ffmpeg
COPY nginx.conf.template /etc/nginx/nginx.conf.template
COPY relay.sh /usr/local/bin/relay.sh
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/relay.sh /usr/local/bin/entrypoint.sh
# runs as nginx (uid 100): it can read /var/lib/nginx (the rtmp module) and 1935 needs no root
USER nginx
EXPOSE 1935
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
