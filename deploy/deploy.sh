#!/usr/bin/env bash
# Ship what's committed on main: typecheck, push, pull on the server, and restart Rook only when
# the running service's code changed. Every agent runs this (`npm run deploy`) as soon as its work
# is committed and checked; changes go live without waiting on anyone.
#
# The restart goes through deploy/ship.sh, the same path /ship uses: it runs outside the service,
# waits for the bot to come back, and reverts on its own if the new code doesn't start.
set -euo pipefail
HOST="${DEPLOY_HOST:-you@your-server}"
cd "$(dirname "$0")/.."

[ "$(git rev-parse --abbrev-ref HEAD)" = "main" ] || { echo "Not on main. Deploy only ships main."; exit 1; }
git pull --ff-only --quiet
npm run --silent typecheck
git push --quiet origin main
echo "Pushed $(git rev-parse --short HEAD)."

ssh "$HOST" 'bash -s' <<'REMOTE'
set -euo pipefail
cd ~/rook
PULLED_FROM="$(git rev-parse HEAD)"
git pull --ff-only --quiet
NOW="$(git rev-parse HEAD)"
[ "$PULLED_FROM" != "$NOW" ] && echo "Server pulled $(git rev-parse --short "$PULLED_FROM")..$(git rev-parse --short "$NOW")."

# Compare against the code the service is actually running, not just what this pull changed:
# something else (another deploy, /ship, a hand pull) can pull new code without restarting, and
# then "already on the latest commit" left the old code running (2026-11-12, the Dictionary tab).
# The running commit is where HEAD pointed when the service started, from git's reflog.
STARTED="$(date -d "$(systemctl show rook -p ActiveEnterTimestamp --value)" +%s 2>/dev/null || echo 0)"
PREV="$(git reflog --date=unix --format='%H %gd' | while read -r hash ref; do
  t="${ref##*@\{}"; t="${t%\}}"
  if [ "$t" -le "$STARTED" ]; then echo "$hash"; break; fi
done || true)"
PREV="${PREV:-$PULLED_FROM}"
if [ "$PREV" = "$NOW" ]; then echo "Server already running $(git rev-parse --short "$NOW")."; exit 0; fi
[ "$PREV" != "$PULLED_FROM" ] && echo "The service is still running $(git rev-parse --short "$PREV"), older than the code on disk."

# Live without a restart: the dashboard page is read from disk on every request, the MCP tool
# servers start fresh on every run, and tests and notes never run in the service.
CHANGED="$(git diff --name-only "$PREV" "$NOW")"
NEEDS="$(printf '%s\n' "$CHANGED" | grep -Ev '^src/dashboard/|^src/[^/]*-mcp\.mjs$|\.test\.ts$|\.md$|^\.claude/|^docs/' | grep -E '^src/|^package(-lock)?\.json$|^deploy/|^jobs/' || true)"
JOBS="$(printf '%s\n' "$CHANGED" | grep -E '^jobs/.*\.md$' || true)"
[ -n "$JOBS" ] && NEEDS="$NEEDS $JOBS" # jobs are scheduled at startup
if [ -z "$NEEDS" ]; then echo "No restart needed: it's live."; exit 0; fi

# A restart cuts off any reply in progress, so wait for Rook to go quiet (up to 30 minutes).
for i in $(seq 1 180); do
  pgrep -f "^$HOME/.local/bin/claude -p" >/dev/null || break
  [ "$i" = 1 ] && echo "Rook is mid-run; waiting for it to finish before restarting."
  sleep 10
done

SINCE="$(date '+%Y-%m-%d %H:%M:%S')"
sudo -n systemd-run --unit="rook-ship-$(date +%s)" --collect --quiet --uid="$(id -u)" --gid="$(id -g)" \
  --setenv=HOME="$HOME" --setenv=PATH="$PATH" /bin/bash "$PWD/deploy/ship.sh" "$PWD" "$PREV"
for _ in $(seq 1 90); do
  sleep 2
  if journalctl -u rook --since "$SINCE" --no-pager -o cat 2>/dev/null | grep -E -q "Telegram bot .* online|Rook online"; then
    echo "Restarted on $(git rev-parse --short HEAD) and back online."; exit 0
  fi
done
echo "Rook didn't come back within 3 minutes. ship.sh rolls back on its own and tells the owner; check: journalctl -u rook -n 50"
exit 1
REMOTE

# The open-source copy: export this commit, scrubbed and checked, as a pull request on the public
# repo (KEEPOS_REPO_DIR in .env). Never fatal: the deploy above already shipped.
if [ -f src/keepos-export.ts ]; then
  npm run --silent keepos -- --publish || echo "The KeepOS sync PR wasn't updated (see above); the deploy itself is fine."
fi
