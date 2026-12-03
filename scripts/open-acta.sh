#!/bin/zsh
# Open Acta in the browser, starting the server first if it isn't running.
# Used by the desktop app made with scripts/make-desktop-app.sh.

ROOT="${0:A:h:h}"
PORT="${ACTA_PORT:-4317}"
URL="http://localhost:$PORT"
LOG="$HOME/Library/Logs/Acta.log"

# Apps launched from Finder don't get the shell's PATH, so load node.
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
[ -s "$NVM_DIR/nvm.sh" ] && source "$NVM_DIR/nvm.sh" >/dev/null
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

running() { curl -fs -o /dev/null "$URL/api/health" || curl -fs -o /dev/null "$URL"; }

if ! running; then
  cd "$ROOT" || exit 1
  nohup npm start >>"$LOG" 2>&1 &
  for _ in {1..120}; do
    running && break
    sleep 0.5
  done
  if ! running; then
    osascript -e "display alert \"Acta didn't start\" message \"See $LOG\""
    exit 1
  fi
fi

open "$URL"
