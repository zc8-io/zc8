#!/bin/sh
# D89: one-shot, idempotent -- make a fresh Lakekeeper usable: accept its terms (bootstrap) and create the warehouse
# on the S3 bucket. Used by infra/docker and deploy/node (profile lake) and the Helm chart's lake-init Job.
# Env: LAKEKEEPER_URL (http://lakekeeper:8181), LAKE_WAREHOUSE (zc8), LAKE_S3_ENDPOINT (http://garage:3900),
#      LAKE_S3_REGION (garage), LAKE_S3_BUCKET (lake), LAKE_S3_PREFIX (warehouse), LAKE_S3_PATH_STYLE (true),
#      LAKE_S3_KEY_ID / LAKE_S3_SECRET -- the WRITER's key (read+write on the bucket); never printed.
set -eu
URL="${LAKEKEEPER_URL:-http://lakekeeper:8181}"
WH="${LAKE_WAREHOUSE:-zc8}"
: "${LAKE_S3_KEY_ID:?LAKE_S3_KEY_ID is required}" "${LAKE_S3_SECRET:?LAKE_S3_SECRET is required}"

echo "lake-init: waiting for Lakekeeper at $URL"
i=0
until curl -fsS "$URL/health" >/dev/null 2>&1; do
  i=$((i + 1)); [ $i -gt 60 ] && { echo "lake-init: Lakekeeper didn't come up" >&2; exit 1; }
  sleep 2
done

code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$URL/management/v1/bootstrap" -H 'content-type: application/json' -d '{"accept-terms-of-use": true}')
case "$code" in 2*) echo "lake-init: bootstrapped" ;; *) echo "lake-init: already bootstrapped ($code)" ;; esac

if curl -fsS "$URL/management/v1/warehouse" | grep -q "\"name\":\"$WH\""; then
  echo "lake-init: warehouse $WH exists"
  exit 0
fi
body=$(cat <<JSON
{"warehouse-name":"$WH","project-id":"00000000-0000-0000-0000-000000000000",
 "storage-profile":{"type":"s3","bucket":"${LAKE_S3_BUCKET:-lake}","key-prefix":"${LAKE_S3_PREFIX:-warehouse}","region":"${LAKE_S3_REGION:-garage}",
   "endpoint":"${LAKE_S3_ENDPOINT:-http://garage:3900}","path-style-access":${LAKE_S3_PATH_STYLE:-true},"flavor":"s3-compat","sts-enabled":false},
 "storage-credential":{"type":"s3","credential-type":"access-key","aws-access-key-id":"$LAKE_S3_KEY_ID","aws-secret-access-key":"$LAKE_S3_SECRET"}}
JSON
)
code=$(curl -s -o /tmp/lake-init.out -w '%{http_code}' -X POST "$URL/management/v1/warehouse" -H 'content-type: application/json' -d "$body")
case "$code" in
  2*) echo "lake-init: warehouse $WH created" ;;
  *) echo "lake-init: creating warehouse $WH failed ($code): $(head -c 400 /tmp/lake-init.out)" >&2; exit 1 ;;
esac
