#!/usr/bin/env bash
# Restart Rook on new code, and roll back by itself if the bot does not come back.
# Launched by /ship through `systemd-run`, so it lives outside the rook service and
# survives the restart it triggers. Talks to the owner without going through the service, because
# that may be the thing that is broken: Telegram with curl when it's on, else a phone notification
# from deploy/say.ts (which also leaves the line for Rook's chat).
#
# Usage: ship.sh <repo dir> <previous commit>
set -u
REPO="$1"
PREV="$2"
cd "$REPO" || exit 1

env_get() { grep -m1 "^$1=" .env | cut -d= -f2-; }
TOKEN="$(env_get TELEGRAM_BOT_TOKEN)"
OWNER="$(env_get TELEGRAM_OWNER_ID)"
say() {
  if [ "$(env_get TELEGRAM_ENABLED)" != "false" ] && [ -n "$TOKEN" ]; then
    curl -s -o /dev/null "https://api.telegram.org/bot${TOKEN}/sendMessage" \
      --data-urlencode "chat_id=${OWNER}" --data-urlencode "text=$1" || true
  else
    timeout 60 node --env-file=.env --import tsx deploy/say.ts "$1" >/dev/null 2>&1 || true
  fi
}

# Reinstall when the lockfile changed, and also whenever the install is missing or broken
# (a stray link once replaced node_modules), so a restart never dies on "Cannot find package".
deps_if_changed() {
  if [ -L node_modules ] || [ ! -e node_modules/.bin/tsx ]; then
    rm -f node_modules 2>/dev/null || true
    npm ci --silent
  elif ! git diff --quiet "$1" HEAD -- package-lock.json; then
    npm ci --silent
  fi
}

# Restart and wait up to 60s for the "online" log line from this boot (index.ts).
restart_and_wait() {
  local since
  since="$(date '+%Y-%m-%d %H:%M:%S')"
  sudo -n systemctl restart rook
  for _ in $(seq 1 60); do
    sleep 1
    if journalctl -u rook --since "$since" --no-pager -o cat 2>/dev/null | grep -E -q "Telegram bot .* online|Rook online"; then
      return 0
    fi
  done
  return 1
}

HEAD_SHORT="$(git rev-parse --short HEAD)"
deps_if_changed "$PREV"

if restart_and_wait; then
  say "✅ Shipped ${HEAD_SHORT}. I'm back online on the new code."
  exit 0
fi

# Failed: capture why, revert (a new commit, so GitHub and every clone stay consistent), restart.
LOGS="$(journalctl -u rook -n 25 --no-pager -o cat 2>/dev/null | tail -c 2500)"
BAD="$(git rev-parse HEAD)"
git revert --no-edit "${PREV}..${BAD}" >/dev/null 2>&1 || git reset --hard "$PREV"
git push --quiet origin HEAD 2>/dev/null || true
deps_if_changed "$BAD"

if restart_and_wait; then
  say "⚠️ ${HEAD_SHORT} didn't come up, so I reverted it and I'm running the previous version. The failed change is still in git history (${BAD:0:7}); /dev can bring it back and fix it.

Last logs:
${LOGS}"
else
  say "🚨 ${HEAD_SHORT} failed AND the rollback didn't come up either. I'm offline. SSH in: journalctl -u rook -n 50

Last logs:
${LOGS}"
fi
