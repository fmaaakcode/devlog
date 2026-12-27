#!/bin/bash
# DevLog background SessionStart/Stop hook (`asyncRewake`): waits for mail from another project,
# or for the result of a release this session asked for, and wakes it. Exit 2 = wake Claude with what is on
# stderr; exit 0 = nothing to say. Claude Code kills it when the session closes.
#
# It holds one short request at a time and asks again, so a restarted server is
# picked up on its own. All decisions (the user's setting, once per message, the
# hourly limit) are the server's — see src/mail-wait.ts:
#   200 + text → wake · 202 → ask again · anything else → leave

# `claude -p` answers once and exits, but not before its background hooks do:
# waiting here kept it from ever ending. Nobody is there to wake anyway.
[ "${CLAUDE_CODE_ENTRYPOINT:-}" = "sdk-cli" ] && exit 0

PORT="${DEVLOG_PORT:-7777}"
PAYLOAD="$(cat)"
SID="$(printf '%s' "$PAYLOAD" | sed -n 's/^[^}]*"session_id" *: *"\([A-Za-z0-9_-]*\)".*/\1/p' | head -n 1)"
[ -n "$SID" ] || exit 0
AGAIN=0
MISSED=0
while :; do
  OUT="$(curl -s -m 40 -w '\n%{http_code}' -G "http://127.0.0.1:$PORT/api/inbox/wait" \
    -H "X-DevLog-Project-Dir: ${CLAUDE_PROJECT_DIR:-$PWD}" \
    --data-urlencode "session_id=$SID" --data-urlencode "watch=$$-$PPID" --data-urlencode "again=$AGAIN")"
  case "${OUT##*$'\n'}" in
    200) printf '%s\n' "${OUT%$'\n'*}" >&2; exit 2 ;;
    202) AGAIN=1; MISSED=0 ;;
    # No reply: the server is restarting, or gone. Give it two minutes.
    000) MISSED=$((MISSED + 1)); [ "$MISSED" -ge 24 ] && exit 0; sleep 5 ;;
    *) exit 0 ;;
  esac
done
