#!/bin/sh
# Regenerates the README/docs screenshots from fictional data.
# Runs a second daemon on its own HOME and port; yours is not touched.
# Usage: npx tsc && (cd dashboard && npx vite build) && scripts/demo/run.sh [out-dir]
set -eu
cd "$(dirname "$0")/../.."
OUT="${1:-assets/screenshots}"
PORT=7447
DEMO=/tmp/demo   # short on purpose: the path is visible in the step list
export NODE_NO_WARNINGS=1

LIVE="$(node scripts/demo/seed.mjs "$DEMO" "$PORT")"
SESSION="${LIVE%% *}"; CWD="${LIVE#* }"
env -i HOME="$DEMO" PATH="$DEMO/bin:$PATH" CLAUDESTAT_DAEMON=1 node dist/index.js start > "$DEMO/daemon.log" 2>&1 &
DAEMON=$!
trap 'kill $DAEMON 2>/dev/null; sleep 1; rm -rf "$DEMO"' EXIT
until curl -sf -o /dev/null "http://localhost:$PORT/health"; do kill -0 $DAEMON; sleep 0.5; done
sleep 7   # first ingestion of the seeded transcripts

# OpenCode tool calls are imported on the poll after the session row exists
node -e "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('$DEMO/.local/share/opencode/opencode.db');d.exec('UPDATE session_v2 SET time_updated = '+Date.now()+' WHERE time_busy > time_idle')"
# A call that has started and not finished: the session shows as working
curl -s -o /dev/null -X POST "http://localhost:$PORT/event" -H 'Content-Type: application/json' \
  -d "{\"type\":\"PreToolUse\",\"session_id\":\"$SESSION\",\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"npm test\",\"description\":\"Run the full suite\"},\"tool_use_id\":\"toolu_live\",\"cwd\":\"$CWD\",\"ts\":$(node -p 'Date.now()')}"
sleep 4
node scripts/demo/capture.mjs "http://localhost:$PORT" "$OUT"
