#!/bin/sh
# CC hook shim: forward the hook's stdin JSON to the local slack-gateway. MUST be silent and
# near-instant whether or not the gateway is running — a hook must never slow or break a session.
curl -s --max-time 1 -X POST -H 'content-type: application/json' --data-binary @- \
  "http://127.0.0.1:${SLACK_GATEWAY_PORT:-4321}/hook" >/dev/null 2>&1 || true
