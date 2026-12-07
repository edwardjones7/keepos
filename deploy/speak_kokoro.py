#!/usr/bin/env python3
"""Text to speech with Kokoro: text on stdin, Telegram-ready OGG/Opus at argv[1].

Kokoro (82M params, Apache-2.0) sounds far more human than Piper and still runs on
the server's CPU for free. Set in .env:
  SPEAK_CMD=~/rook-voice/bin/python ~/rook/deploy/speak_kokoro.py "{output}"
KOKORO_VOICE picks the voice (e.g. bm_george, bm_lewis, am_michael) or a blend of several
("bm_george:0.7+bm_lewis:0.3"), KOKORO_SPEED the pace. Rook sets it per agent (src/call.ts voiceFor).
"""
import os
import subprocess
import sys
import tempfile

import soundfile as sf
from kokoro_onnx import Kokoro

MODEL_DIR = os.path.expanduser(os.environ.get("KOKORO_DIR", "~/rook-voice/kokoro"))
VOICE = os.environ.get("KOKORO_VOICE", "bm_george")
SPEED = float(os.environ.get("KOKORO_SPEED", "1.05"))
# Voice ids starting with "b" are British English, "a" American.
LANG = "en-gb" if VOICE.startswith("b") else "en-us"

text = sys.stdin.read().strip()
if not text:
    sys.exit("no text")

kokoro = Kokoro(os.path.join(MODEL_DIR, "kokoro-v1.0.onnx"), os.path.join(MODEL_DIR, "voices-v1.0.bin"))
parts = [(p.split(":")[0].strip(), float(p.split(":")[1]) if ":" in p else 1.0) for p in VOICE.split("+") if p.strip()]
if len(parts) == 1:
    style = parts[0][0]
else:
    total = sum(w for _, w in parts)
    style = sum(kokoro.get_voice_style(n) * (w / total) for n, w in parts)
samples, rate = kokoro.create(text, voice=style, speed=SPEED, lang=LANG)

with tempfile.NamedTemporaryFile(suffix=".wav") as wav:
    sf.write(wav.name, samples, rate)
    subprocess.run(
        ["ffmpeg", "-loglevel", "error", "-y", "-i", wav.name, "-c:a", "libopus", "-b:a", "48k", "-ar", "48000", "-ac", "1", sys.argv[1]],
        check=True,
    )
