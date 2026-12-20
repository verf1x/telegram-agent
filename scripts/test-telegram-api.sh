#!/bin/sh
# Run only a dedicated test instance. The server never needs TELEGRAM_BOT_TOKEN here.
set -eu
umask 077
: "${TELEGRAM_API_ID:?Set TELEGRAM_API_ID}"
: "${TELEGRAM_API_HASH:?Set TELEGRAM_API_HASH}"
root="$(pwd -P)/.cache/test-telegram"
mkdir -p "$root/state" "$root/files" "$root/tmp"
printf 'TELEGRAM_LOCAL_URL=http://127.0.0.1:8081\nTELEGRAM_FILES_DIR=%s/files\n' "$root"
exec telegram-bot-api --local --http-ip-address=127.0.0.1 --http-port=8081 \
  --dir="$root/state" --files-dir="$root/files" --temp-dir="$root/tmp"
