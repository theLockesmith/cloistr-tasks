#!/bin/sh
# Runs INSIDE the built frontend image (pipeline job, or docker run locally).
# The private calendar feed's token is in its address, so no line nginx writes
# may contain it: not the access log, and not the error log, which quotes the
# whole request when the backend is down. A dead backend address makes nginx
# write both. nginx is left running; it ends with the container.
set -u
token=$(printf 'ab12%.0s' 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16)
base=http://127.0.0.1:8080
log=/tmp/access-log-test.log

export TASKS_BACKEND_HOST=127.0.0.1:9
/docker-entrypoint.sh nginx -g 'daemon off;' >"$log" 2>&1 &
up=
for i in $(seq 1 30); do wget -qO- "$base/config.js" >/dev/null 2>&1 && { up=1; break; }; sleep 1; done
[ -n "$up" ] || { echo "FAIL: nginx did not start"; cat "$log"; exit 1; }

for path in "/api/ical/$token.ics" "/api/ical/$token.ics?again=$token" "/api/ical/$token" \
            "//api/ical/$token.ics" "/api/%69cal/$token.ics" "/ical/$token.ics" \
            "/?feed=$token"; do
  wget -qO- --header "Referer: $base/?feed=$token" "$base$path" >/dev/null 2>&1
done
wget -qO- "$base/api/lists" >/dev/null 2>&1
sleep 1

fail=0
if grep "$token" "$log"; then
  echo "FAIL: the token is in the log lines above"; fail=1
fi
# The requests must still be logged, and other API failures still explained.
grep -q '"GET /api/ical/\* HTTP/1.1" 502' "$log" || { echo "FAIL: no access line for the feed"; fail=1; }
grep -q '"GET /api/lists HTTP/1.1" 502' "$log" || { echo "FAIL: no access line for /api/lists"; fail=1; }
grep -q '\[error\].*/api/lists' "$log" || { echo "FAIL: no error line for a failed /api/lists"; fail=1; }

[ "$fail" = 0 ] && echo "PASS: the token is in no log line"
exit "$fail"
