#!/bin/sh
# Renders nginx.conf from its template (nginx-rtmp can't read env vars), then runs nginx.
#   ON_PUBLISH_URL  where zc8 decides whether a stream key may publish (apps/api POST /api/tv/rtmp/on-publish);
#                   compose: http://edge/api/... (default), Kubernetes: http://zc8-api:3333/api/...
#   MEDIAMTX_HOST   the MediaMTX the relay publishes to (relay.sh); compose: mediamtx, Kubernetes: 127.0.0.1 (same pod)
set -e
: "${ON_PUBLISH_URL:=http://edge/api/tv/rtmp/on-publish}"
mkdir -p /tmp/nginx
sed "s|\${ON_PUBLISH_URL}|${ON_PUBLISH_URL}|" /etc/nginx/nginx.conf.template > /tmp/nginx/nginx.conf
exec nginx -c /tmp/nginx/nginx.conf -g "daemon off;"
