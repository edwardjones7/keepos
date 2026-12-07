#!/usr/bin/env bash
# Text to speech for Rook's voice replies: text on stdin, Telegram-ready OGG/Opus at $1.
# Runs locally with Piper (no API, no cost). Set in .env:
#   SPEAK_CMD=bash ~/rook/deploy/speak.sh "{output}"
# PIPER_VOICE picks the voice (any .onnx in ~/rook-voice/voices; download more with
# `~/rook-voice/bin/python -m piper.download_voices <name>` inside that folder).
set -euo pipefail
OUT="$1"
VOICE_DIR="${ROOK_VOICE_DIR:-$HOME/rook-voice}"
VOICE="${PIPER_VOICE:-en_GB-alan-medium}"
WAV="$(mktemp --suffix=.wav)"
trap 'rm -f "$WAV"' EXIT
"$VOICE_DIR/bin/python" -m piper -m "$VOICE_DIR/voices/$VOICE.onnx" -f "$WAV" >/dev/null 2>&1
ffmpeg -loglevel error -y -i "$WAV" -c:a libopus -b:a 32k -ar 48000 -ac 1 "$OUT"
