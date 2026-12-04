#!/bin/sh
# Woodpecker 部署入口：只允许通过 SSH_ORIGINAL_COMMAND 传入 "deploy <40位hex>"，
# 源码包从 stdin 传入，解包后交由 app/deploy/deploy.sh 构建和发布。
set -eu

DIR=/opt/docker/n-file-system
cmd="${SSH_ORIGINAL_COMMAND:-}"

case "$cmd" in
  "deploy "*) sha="${cmd#deploy }" ;;
  *) echo "forbidden" >&2; exit 2 ;;
esac

case "$sha" in
  *[!0-9a-f]*) echo "bad sha" >&2; exit 2 ;;
esac
[ "${#sha}" -eq 40 ] || { echo "bad sha" >&2; exit 2; }

tmp="$DIR/.incoming.$sha"
rm -rf "$tmp"
mkdir -p "$tmp"

# --no-same-owner：归档由 CI 容器内的 root 生成，解包后归属 ubuntu，避免权限问题。
tar -xzf - --no-same-owner -C "$tmp"

[ -f "$tmp/package.json" ] || { echo "invalid archive" >&2; rm -rf "$tmp"; exit 4; }
[ -f "$tmp/deploy/deploy.sh" ] || { echo "invalid archive" >&2; rm -rf "$tmp"; exit 4; }
chmod +x "$tmp/deploy/deploy.sh"

rm -rf "$DIR/app.prev"
[ -d "$DIR/app" ] && mv "$DIR/app" "$DIR/app.prev"
mv "$tmp" "$DIR/app"

exec "$DIR/app/deploy/deploy.sh" "$sha"
