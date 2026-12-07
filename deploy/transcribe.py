#!/usr/bin/env python3
"""Speech to text for Telegram voice notes. Prints the transcript to stdout.

Runs locally on the server with faster-whisper (no API, no cost). Set in .env:
  TRANSCRIBE_CMD=~/rook-voice/bin/python ~/rook/deploy/transcribe.py "{input}"
WHISPER_MODEL picks the size: small.en (default) is the accuracy/speed sweet spot on CPU.
"""
import os
import subprocess
import sys

import numpy as np
from faster_whisper import WhisperModel

# Decode with the system ffmpeg rather than faster-whisper's bundled PyAV, whose API
# drifts between releases; 16 kHz mono float32 is exactly what Whisper wants.
pcm = subprocess.run(
    ["ffmpeg", "-loglevel", "error", "-i", sys.argv[1], "-f", "f32le", "-ac", "1", "-ar", "16000", "-"],
    check=True,
    capture_output=True,
).stdout
audio = np.frombuffer(pcm, dtype=np.float32)

model = WhisperModel(os.environ.get("WHISPER_MODEL", "small.en"), device="cpu", compute_type="int8")
segments, _ = model.transcribe(audio, beam_size=5, vad_filter=True)
print(" ".join(s.text.strip() for s in segments).strip())
