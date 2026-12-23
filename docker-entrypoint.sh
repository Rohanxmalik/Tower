#!/bin/sh
# Hosts mount a disk as root, and Tower doesn't run as root. So take the data folder over
# first, then drop to `node` for good. Started as another user, there is nothing to drop, and
# Tower itself says so when it can't write.
set -e

if [ "$(id -u)" = 0 ]; then
  data="${TOWER_DATA_DIR:-/app/.tower}"
  # Failing here is not the end: Tower tries to write, and explains.
  mkdir -p "$data" || true
  find "$data" ! -user node -exec chown -h node:node {} + || true
  export HOME=/home/node
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi

exec "$@"
