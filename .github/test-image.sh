#!/usr/bin/env bash
# What a host does to the image: mounts a disk that belongs to root, replaces the container on
# every deploy, and expects Tower's data to be there afterwards.
#
#   docker build -t tower:test . && bash .github/test-image.sh tower:test
set -euo pipefail

image="${1:?Which image? e.g. tower:test}"
name="tower-image-test-$$"
token="image-test-0123456789abcdef"
port=43190

clean() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker volume rm -f "$name" >/dev/null 2>&1 || true
}
trap clean EXIT

fail() {
  echo "::error::$1"
  docker logs "$name" 2>&1 | tail -20 || true
  exit 1
}

start() {
  docker run -d --name "$name" -p "127.0.0.1:$port:4319" -e "TOWER_TOKEN=$token" \
    -v "$name:/app/.tower" "$image" >/dev/null
  for _ in $(seq 60); do
    curl -fsS "http://127.0.0.1:$port/health" >/dev/null 2>&1 && return
    sleep 0.5
  done
  fail "Tower did not start on a disk that belongs to root"
}

tower() {
  docker exec --user node -e TOWER_URL=http://127.0.0.1:4319/mcp -e "TOWER_TOKEN=$token" "$name" \
    node packages/cli/dist/index.js "$@"
}

# While a volume is empty, Docker gives it the owner that the folder has in the image at every
# mount. Hosts' disks aren't empty: they belong to root, and have a lost+found.
docker volume create "$name" >/dev/null
docker run --rm --entrypoint sh -v "$name:/app/.tower" "$image" -c \
  'mkdir -p /app/.tower/lost+found && chown root:root /app/.tower && chmod 755 /app/.tower'

start
uid=$(docker exec "$name" sh -c "awk '/^Uid:/ { print \$2 }' /proc/1/status")
[ "$uid" = 1000 ] || fail "Tower runs as uid $uid; it must drop root"

code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/api/board")
[ "$code" = 401 ] || fail "without the token the answer was $code, not 401"

tower send --from alice/claude --to bob/claude --task --body "survive a deploy" >/dev/null
docker rm -f "$name" >/dev/null
start
tower nudge --agent bob/claude | grep -q "1 delegated task" || fail "the task was gone after a deploy"

# Another user than root can't take the disk over. Then it has to say what is wrong.
docker rm -f "$name" >/dev/null
out=$(timeout 60 docker run --rm --name "$name" --user 12345:12345 -v "$name:/app/.tower" "$image" 2>&1) &&
  fail "it started without being able to write"
grep -q "TOWER_DATA_DIR" <<<"$out" || fail "it didn't say what to do: $out"

echo "The image keeps its data across deploys, and doesn't run as root."
