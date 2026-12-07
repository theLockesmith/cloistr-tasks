#!/bin/sh
# Checks the /version.json a running frontend container serves.
#
#   version-json.sh <base-url> <expected-commit>
#
# It must be the build-identity file written by @cloistr/vite-config's
# buildVersionPlugin (not the SPA's index.html, which nginx would otherwise
# hand back for any unknown path), name exactly the expected commit, and be
# sent with Cache-Control no-store, so a rollout is never hidden behind a
# cached copy of the previous build's file.
set -eu

url=${1%/}/version.json
want=$2

headers=$(wget -S -qO /tmp/version-json.body "$url" 2>&1) || { echo "FAIL: could not fetch $url"; exit 1; }
body=$(cat /tmp/version-json.body)
echo "$url -> $body"

fail=0
printf '%s' "$headers" | grep -i '^ *cache-control:' | grep -qi 'no-store' \
  || { echo "FAIL: no Cache-Control no-store on $url"; fail=1; }
for key in commit ref pipeline builtAt; do
  printf '%s' "$body" | grep -q "\"$key\": *\"" || { echo "FAIL: no \"$key\" field"; fail=1; }
done
printf '%s' "$body" | grep -q "\"commit\": *\"$want\"" \
  || { echo "FAIL: commit is not $want"; fail=1; }

[ "$fail" = 0 ] && echo "PASS"
exit "$fail"
