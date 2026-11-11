"""Lyrics intelligence: word-level transcription of a track's vocals, entirely on this computer.

Uses faster-whisper (CTranslate2 build of OpenAI Whisper) with word timestamps. The vocal stem is used
when one exists (Demucs or DSP stems), otherwise the full mix. Sung vocals are hard for speech models, so
every word keeps the recogniser's probability, and obvious hallucinations (text in silence, looping lines)
are dropped. Nothing is uploaded anywhere; the model is downloaded once into the MIXR data folder.
"""
from __future__ import annotations

import os
import threading
from pathlib import Path
from typing import Callable, Optional

DEFAULT_MODEL = os.environ.get("MIXR_WHISPER_MODEL", "small")
# Language detection on a music mix is unreliable (instrumental intros fool it), so default to English.
DEFAULT_LANG = os.environ.get("MIXR_LYRICS_LANG", "en") or None
# Whisper's well-known phantom outputs over silence or music
PHANTOM = {"you", "bye", "bye.", "thank you", "thank you.", "thanks for watching", "thanks for watching!", "you.", "so", "music", "[music]", "(music)"}
_models: dict[str, object] = {}
_lock = threading.Lock()


def available() -> bool:
    try:
        import faster_whisper  # noqa: F401
        return True
    except Exception:
        return False


def _model(name: str, root: Path):
    from faster_whisper import WhisperModel
    with _lock:
        if name not in _models:
            root.mkdir(parents=True, exist_ok=True)
            _models[name] = WhisperModel(name, device="cpu", compute_type="int8", download_root=str(root),
                                         cpu_threads=max(1, (os.cpu_count() or 2) - 1))
        return _models[name]


def vocal_source(stems_dir: Path) -> Optional[Path]:
    for ext in ("wav", "flac", "mp3", "ogg"):
        p = stems_dir / f"vocals.{ext}"
        if p.exists():
            return p
    return None


def transcribe(audio: Path, model_root: Path, model_name: str = DEFAULT_MODEL, vocals: Optional[Path] = None,
               progress: Optional[Callable[[float], None]] = None, duration: Optional[float] = None, language: Optional[str] = DEFAULT_LANG) -> dict:
    """Return {"words": [{w, start, end, p}], "model", "source", "language"}."""
    m = _model(model_name, model_root)
    src = vocals or audio
    segments, info = m.transcribe(
        # voice-activity filtering mistakes sung vocals over a beat for noise, so only use it on a vocal stem
        str(src), language=language, word_timestamps=True, vad_filter=bool(vocals), vad_parameters={"min_silence_duration_ms": 400, "speech_pad_ms": 300},
        beam_size=3, condition_on_previous_text=False, temperature=0.0, no_speech_threshold=0.6,
    )
    total = duration or getattr(info, "duration", None) or 1.0
    words: list[dict] = []
    last_texts: list[str] = []
    for seg in segments:
        if progress:
            progress(min(0.99, seg.end / total))
        text = (seg.text or "").strip().lower()
        # hallucination guards: speech the model itself doubts, or the same line looping
        if seg.no_speech_prob > 0.6 and seg.avg_logprob < -0.8:
            continue
        if seg.compression_ratio > 2.6:
            continue
        if text.strip(" .!?,") in {p.strip(" .!?,") for p in PHANTOM} and (seg.no_speech_prob > 0.3 or seg.end - seg.start < 0.6):
            continue
        last_texts.append(text)
        if len(last_texts) >= 4 and len(set(last_texts[-4:])) == 1:
            continue
        for w in seg.words or []:
            if w.probability < 0.2 or w.end <= w.start:
                continue
            words.append({"w": w.word.strip(), "start": round(float(w.start), 3), "end": round(float(w.end), 3), "p": round(float(w.probability), 3)})
    words.sort(key=lambda x: x["start"])
    return {"words": words, "model": f"faster-whisper {model_name}", "source": "vocals" if vocals else "mix", "language": getattr(info, "language", None)}
