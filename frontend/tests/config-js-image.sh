#!/bin/sh
# Runs INSIDE the built frontend image (pipeline job, or docker run locally)
# and checks /config.js twice: nginx started with no deployment config, then
# with CLOISTR_* values set. Both runs use the image's own entrypoint, so the
# same envsubst step that runs in a real pod produces what is checked.
#
# One container, two nginx starts, because the GitLab Kubernetes executor puts
# every service of a job in one pod: two copies of the image as services would
# both bind 8080 on the same address, and the second check would read the first.
set -u
here=$(dirname "$0")

start_nginx() {
  /docker-entrypoint.sh nginx -g 'daemon off;' >/tmp/nginx-start.log 2>&1 &
  pid=$!
  for i in $(seq 1 30); do wget -qO- http://127.0.0.1:8080/config.js >/dev/null 2>&1 && return 0; sleep 1; done
  echo "nginx did not start:"; cat /tmp/nginx-start.log; return 1
}

fail=0

# 1. Bare: whatever the image itself carries, nothing added.
start_nginx || exit 1
sh "$here/config-js.sh" bare http://127.0.0.1:8080 || fail=1
kill "$pid"; wait "$pid" 2>/dev/null

# 2. Configured: the deployment sets every value.
export EXPECT_RELAY_URL=wss://relay.example.test \
       EXPECT_SIGNER_URL=https://signer.example.test \
       EXPECT_BLOSSOM_URL=https://files.example.test \
       EXPECT_DISCOVERY_URL=https://discover.example.test \
       EXPECT_APP_URL=https://tasks.example.test \
       EXPECT_ENVIRONMENT=ci \
       EXPECT_BASE_DOMAIN=example.test
export CLOISTR_RELAY_URL=$EXPECT_RELAY_URL \
       CLOISTR_SIGNER_URL=$EXPECT_SIGNER_URL \
       CLOISTR_BLOSSOM_URL=$EXPECT_BLOSSOM_URL \
       CLOISTR_DISCOVERY_URL=$EXPECT_DISCOVERY_URL \
       CLOISTR_APP_URL=$EXPECT_APP_URL \
       CLOISTR_ENVIRONMENT=$EXPECT_ENVIRONMENT \
       CLOISTR_BASE_DOMAIN=$EXPECT_BASE_DOMAIN
start_nginx || exit 1
sh "$here/config-js.sh" configured http://127.0.0.1:8080 || fail=1
kill "$pid"; wait "$pid" 2>/dev/null

exit "$fail"
