#!/bin/sh
# Checks the /config.js a running frontend container serves.
#
#   config-js.sh bare <base-url>
#       The container was started with NO CLOISTR_* environment. /config.js
#       must name no Cloistr host at all: a deployment that sets nothing has
#       to fail visibly, never quietly reach production. It must also contain
#       no unsubstituted ${...} placeholder, which the app would take as a
#       literal (broken) address.
#
#   config-js.sh configured <base-url>
#       The container was started with CLOISTR_* values in its environment.
#       /config.js must serve each of them. The expected values are passed to
#       this script as EXPECT_* (EXPECT_RELAY_URL, ...), never as CLOISTR_*,
#       so they cannot leak into the container meant to have none.
set -eu

mode=$1
url=${2%/}/config.js

body=$(wget -qO- "$url") || { echo "FAIL: could not fetch $url"; exit 1; }
echo "$url -> $body"

fail=0
case "$mode" in
  bare)
    if printf '%s' "$body" | grep -q 'cloistr\.xyz'; then
      echo "FAIL: config.js names a Cloistr host with no deployment config set"; fail=1
    fi
    if printf '%s' "$body" | grep -q '\${'; then
      echo "FAIL: config.js has an unsubstituted placeholder"; fail=1
    fi
    ;;
  configured)
    for pair in \
      "relayUrl=$EXPECT_RELAY_URL" \
      "signerUrl=$EXPECT_SIGNER_URL" \
      "blossomUrl=$EXPECT_BLOSSOM_URL" \
      "discoveryUrl=$EXPECT_DISCOVERY_URL" \
      "appUrl=$EXPECT_APP_URL" \
      "environment=$EXPECT_ENVIRONMENT" \
      "baseDomain=$EXPECT_BASE_DOMAIN"; do
      want="\"${pair%%=*}\":\"${pair#*=}\""
      printf '%s' "$body" | grep -qF "$want" || { echo "FAIL: missing $want"; fail=1; }
    done
    ;;
  *) echo "usage: $0 bare|configured <base-url>"; exit 2 ;;
esac

[ "$fail" = 0 ] && echo "PASS ($mode)"
exit "$fail"
