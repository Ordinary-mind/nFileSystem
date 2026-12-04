#!/bin/sh
# 由 entry.sh 调用：构建 n-file-system:<SHA>、重建容器、健康检查，失败自动回滚上一镜像。
set -eu

SHA="${1:-}"
case "$SHA" in
  ''|*[!0-9a-f]*) echo "usage: deploy.sh <40-hex-sha>" >&2; exit 2 ;;
esac
[ "${#SHA}" -eq 40 ] || { echo "usage: deploy.sh <40-hex-sha>" >&2; exit 2; }

DIR=/opt/docker/n-file-system
cd "$DIR"
export BUILD_CONTEXT=./app

PREV=$(docker inspect -f '{{.Config.Image}}' n-file-system 2>/dev/null || true)
PREV_TAG=""
case "$PREV" in
  n-file-system:*) PREV_TAG="${PREV#n-file-system:}" ;;
esac

echo "当前镜像: ${PREV:-<无>}"
echo "部署镜像: n-file-system:$SHA"

cp app/docker-compose.yml docker-compose.yml

if ! IMAGE_TAG="$SHA" docker compose build; then
  echo "镜像构建失败，线上容器保持不变" >&2
  exit 1
fi

rollback() {
  if [ -n "$PREV_TAG" ] && [ "$PREV_TAG" != "$SHA" ]; then
    echo "回滚到 n-file-system:$PREV_TAG" >&2
    IMAGE_TAG="$PREV_TAG" docker compose up -d || echo "回滚命令执行失败，请人工检查" >&2
  else
    echo "没有可回滚的上一版本" >&2
  fi
}

if ! IMAGE_TAG="$SHA" docker compose up -d; then
  echo "容器启动失败" >&2
  IMAGE_TAG="$SHA" docker compose logs --tail=100 n-file-system >&2 || true
  rollback
  exit 1
fi

status=""
i=0
while [ "$i" -lt 60 ]; do
  status=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}' n-file-system 2>/dev/null || echo missing)
  case "$status" in
    healthy) break ;;
    unhealthy) break ;;
  esac
  i=$((i + 1))
  sleep 2
done

if [ "$status" != "healthy" ]; then
  echo "健康检查失败（状态: $status）" >&2
  IMAGE_TAG="$SHA" docker compose logs --tail=100 n-file-system >&2 || true
  rollback
  exit 1
fi

echo "$SHA" > .release-tag
echo "部署成功: n-file-system:$SHA"
