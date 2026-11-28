#!/usr/bin/env bash
set -euo pipefail

if [[ -n "${UGOITE_S3_TEST_ENDPOINT:-}" ]]; then
  echo "Using the configured S3 acceptance service at $UGOITE_S3_TEST_ENDPOINT"
  exec mise run test:s3-storage
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "S3 acceptance requires Docker or UGOITE_S3_TEST_ENDPOINT" >&2
  exit 1
fi
if ! command -v aws >/dev/null 2>&1; then
  echo "S3 acceptance requires AWS CLI or UGOITE_S3_TEST_ENDPOINT" >&2
  exit 1
fi

container="ugoite-s3-acceptance-$$"
MINIO_IMAGE="${MINIO_IMAGE:-pgsty/minio@sha256:2b36182f3479c58b5cba920f20479738ee85ce218de0596a244f9a1368268db9}"
export AWS_ACCESS_KEY_ID="${AWS_ACCESS_KEY_ID:-minioadmin}"
export AWS_SECRET_ACCESS_KEY="${AWS_SECRET_ACCESS_KEY:-minioadmin}"
export AWS_REGION="${AWS_REGION:-us-east-1}"
export AWS_EC2_METADATA_DISABLED="true"
export MINIO_ROOT_USER="${MINIO_ROOT_USER:-$AWS_ACCESS_KEY_ID}"
export MINIO_ROOT_PASSWORD="${MINIO_ROOT_PASSWORD:-$AWS_SECRET_ACCESS_KEY}"

cleanup() {
  docker rm --force "$container" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker run --detach --rm --name "$container" \
  --publish 127.0.0.1::9000 \
  --env MINIO_ROOT_USER --env MINIO_ROOT_PASSWORD \
  "$MINIO_IMAGE" server /data --address 0.0.0.0:9000 >/dev/null

host_port="$(docker port "$container" 9000/tcp | sed 's/.*://')"
export UGOITE_S3_TEST_ENDPOINT="http://127.0.0.1:$host_port"
export UGOITE_S3_TEST_BUCKET="ugoite-test-$$"

for attempt in $(seq 1 30); do
  if curl --fail --silent "$UGOITE_S3_TEST_ENDPOINT/minio/health/live" >/dev/null; then
    break
  fi
  if [[ "$attempt" == 30 ]]; then
    echo "Pinned Silo S3 service did not become healthy" >&2
    exit 1
  fi
  sleep 1
done

aws --endpoint-url "$UGOITE_S3_TEST_ENDPOINT" s3 mb "s3://$UGOITE_S3_TEST_BUCKET"
mise run test:s3-storage
