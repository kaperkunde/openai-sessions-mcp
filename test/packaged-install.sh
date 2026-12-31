#!/usr/bin/env bash
# Installs a built image as PCP does, on an empty named volume, with the real
# Codex CLI: it asks for the sign-in, a refused one can be retried, and a new
# container on the volume carries on. No account, credential or Cloud call.
# Usage: test/packaged-install.sh IMAGE [more docker run options]
set -euo pipefail
image="$1"; shift
token=synthetic-fixture-token-not-a-real-credential
volume="openai-sessions-install-$$"
cid=
stop() { [ -z "$cid" ] || docker rm -f "$cid" >/dev/null; cid=; }
trap 'stop; docker volume rm -f "$volume" >/dev/null' EXIT
launch() {
  cid="$(docker run -d -e "MCP_AUTH_TOKEN=$token" -e SESSIONS_ENVIRONMENTS_JSON= -v "$volume:/data" -p 127.0.0.1::8080 "$@" "$image")"
  endpoint="http://$(docker port "$cid" 8080/tcp)"
  for _ in {1..30}; do curl -fsS "$endpoint/health" >/dev/null 2>&1 && return; sleep 1; done
  docker logs "$cid"; return 1
}
# The tool's whole result; an answer comes as JSON or as one server-sent event.
call() {
  curl -fsS -X POST "$endpoint/mcp" -H "Authorization: Bearer $token" -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" -H "MCP-Protocol-Version: 2025-06-18" \
    -d "$(jq -nc --arg name "$1" --argjson arguments "${2:-{\}}" '{jsonrpc:"2.0",id:1,method:"tools/call",params:{$name,$arguments}}')" |
    sed -n 's/^data: //;/^{/p' | jq -c .result
}
launch "$@"
call setup_status | jq -e '.structuredContent | .state == "setup_required" and .saved_environments == 0'
for _ in 1 2; do
  state="$(call login_start | jq -er '.structuredContent.url | select(startswith("https://auth.openai.com/")) | capture("[?&]state=(?<s>[^&]+)").s')"
  call login_status | jq -e '.structuredContent.login_pending'
  call login_finish "$(jq -nc --arg code "http://127.0.0.1:1455/auth/callback?error=access_denied&state=$state" '{$code}')" |
    jq -e '.isError and (.content[0].text | contains("access_denied"))'
done
docker exec "$cid" sh -c 'test "$(stat -c %a /data/codex)" = 700 && ! ls -d /data/codex/signin-* 2>/dev/null'
before="$(docker exec "$cid" cat /data/config.json)"
stop
launch "$@"
test "$(docker exec "$cid" cat /data/config.json)" = "$before"
call setup_status | jq -e '.structuredContent.state == "setup_required"'
echo "Packaged install verified"
