#!/usr/bin/env python3
"""Speech in and out for live calls, with the models kept loaded between turns.

transcribe.py and speak.sh start Python and load a model on every call, which is most of the
~3s each takes. This worker loads Whisper and Piper once and answers requests over stdin/stdout,
one JSON object per line:

  {"id": 1, "op": "stt", "path": "/tmp/turn.webm"}   ->  {"id": 1, "text": "..."}
  {"id": 2, "op": "tts", "text": "...", "out": "/tmp/reply.wav", "voice": "bm_george"}  ->  {"id": 2, "ok": true}
  {"id": 3, "op": "warm"}  loads both models now        ->  {"id": 3, "ok": true}
  any failure                                         ->  {"id": n, "error": "..."}

Rook starts it on the first call and stops it after a while idle (src/call.ts). Set in .env:
  VOICE_WORKER=~/rook-voice/bin/python ~/rook/deploy/voice_worker.py
WHISPER_MODEL, PIPER_VOICE and ROOK_VOICE_DIR work as they do for transcribe.py and speak.sh.

Speech comes from Kokoro when it's installed (KOKORO_DIR, as for speak_kokoro.py), since it sounds
human where Piper sounds read out, and from Piper otherwise. A tts request's "voice" picks the Kokoro
voice, so each agent can sound like itself: a name ("bm_george") or a blend ("bm_george:0.7+bm_lewis:0.3").
"""
import json
import os
import subprocess
import sys
import wave

import numpy as np

whisper = None
voice = None
kokoro = None
KOKORO_DIR = os.path.expanduser(os.environ.get("KOKORO_DIR", "~/rook-voice/kokoro"))
KOKORO_SPEED = float(os.environ.get("KOKORO_SPEED", "1.05"))


def load_whisper():
    global whisper
    if whisper is None:
        from faster_whisper import WhisperModel

        whisper = WhisperModel(os.environ.get("WHISPER_MODEL", "small.en"), device="cpu", compute_type="int8")


def load_voice():
    global voice, kokoro
    if kokoro is None and os.path.exists(os.path.join(KOKORO_DIR, "kokoro-v1.0.onnx")):
        from kokoro_onnx import Kokoro

        kokoro = Kokoro(os.path.join(KOKORO_DIR, "kokoro-v1.0.onnx"), os.path.join(KOKORO_DIR, "voices-v1.0.bin"))
    if kokoro is None and voice is None:
        from piper import PiperVoice

        folder = os.path.expanduser(os.environ.get("ROOK_VOICE_DIR", "~/rook-voice"))
        voice = PiperVoice.load(os.path.join(folder, "voices", os.environ.get("PIPER_VOICE", "en_GB-alan-medium") + ".onnx"))


def stt(path):
    load_whisper()
    # The system ffmpeg decodes whatever the phone recorded (webm from Chrome, mp4 from Safari).
    pcm = subprocess.run(
        ["ffmpeg", "-loglevel", "error", "-i", path, "-f", "f32le", "-ac", "1", "-ar", "16000", "-"],
        check=True,
        capture_output=True,
    ).stdout
    segments, _ = whisper.transcribe(np.frombuffer(pcm, dtype=np.float32), beam_size=5, vad_filter=True)
    return " ".join(s.text.strip() for s in segments).strip()


def kokoro_style(spec):
    """A voice name, or a weighted blend of several, which makes a voice none of the stock ones have."""
    parts = [(p.split(":")[0].strip(), float(p.split(":")[1]) if ":" in p else 1.0) for p in spec.split("+") if p.strip()]
    if len(parts) == 1:
        return parts[0][0]
    total = sum(w for _, w in parts)
    return sum(kokoro.get_voice_style(n) * (w / total) for n, w in parts)


def tts(text, out, spec=None, speed=None):
    load_voice()
    if kokoro is not None:
        import soundfile as sf

        spec = spec or os.environ.get("KOKORO_VOICE", "bm_george")
        # Voice ids starting with "b" are British English, "a" American; a blend speaks as its first voice.
        lang = "en-gb" if spec.strip().startswith("b") else "en-us"
        samples, rate = kokoro.create(text, voice=kokoro_style(spec), speed=float(speed or KOKORO_SPEED), lang=lang)
        sf.write(out, samples, rate)
        return
    with wave.open(out, "wb") as f:
        voice.synthesize_wav(text, f)


def reply(msg):
    sys.stdout.write(json.dumps(msg) + "\n")
    sys.stdout.flush()


for line in sys.stdin:
    try:
        req = json.loads(line)
    except ValueError:
        continue
    rid = req.get("id")
    try:
        if req.get("op") == "stt":
            reply({"id": rid, "text": stt(req["path"])})
        elif req.get("op") == "warm":
            # Sent when a call starts, so the first turn doesn't pay for loading the models.
            load_whisper()
            load_voice()
            reply({"id": rid, "ok": True})
        elif req.get("op") == "tts":
            tts(req["text"], req["out"], req.get("voice"), req.get("speed"))
            reply({"id": rid, "ok": True})
        else:
            reply({"id": rid, "error": f"unknown op {req.get('op')}"})
    except Exception as e:  # one bad request must not take the worker down
        reply({"id": rid, "error": f"{type(e).__name__}: {e}"})
