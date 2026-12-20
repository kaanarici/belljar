#!/bin/sh
# Pinned local MinIO for Q04. up | down | info
# Image: locally built tsa-minio:RELEASE.2025-10-15T17-29-55Z (sha256:9c21f0e8...), binary github.com/minio/minio
# v0.0.0-20251015172955-9e49d5e7a648, go1.24.8, linux/arm64. Official minio/minio and quay.io images are no longer pullable.
set -eu
IMG=${Q04_IMAGE:-tsa-minio:RELEASE.2025-10-15T17-29-55Z}
NAME=q04-minio
PORT=${Q04_PORT:-19400}
case "$1" in
up)
  docker run -d --name "$NAME" -p "127.0.0.1:$PORT:9000" -v /data \
    -e MINIO_ROOT_USER=q04probe -e MINIO_ROOT_PASSWORD=q04probe-local-only \
    -e MINIO_FS_OSYNC=on -e MINIO_BROWSER=off \
    "$IMG" server /data
  for _ in $(seq 1 50); do curl -sf "http://127.0.0.1:$PORT/minio/health/ready" >/dev/null && exit 0; sleep 0.2; done
  echo "minio not ready" >&2; exit 1 ;;
down) docker rm -f -v "$NAME" ;;
info)
  docker inspect "$NAME" --format '{{.Image}} {{json .Config.Env}} {{json .Args}}'
  docker info --format 'engine={{.ServerVersion}} kernel={{.KernelVersion}} os={{.OperatingSystem}} cpus={{.NCPU}} mem={{.MemTotal}}'
  docker exec "$NAME" sh -c 'df -T /data | tail -1; mount | grep " /data "' ;;
esac
