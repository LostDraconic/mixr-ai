"""Decode library audio, using the desktop build's bundled PyAV when needed."""
from __future__ import annotations

import numpy as np


def load_audio(path: str, sr: int | None = None) -> tuple[np.ndarray, int]:
    """Load float PCM in librosa's channel-first format."""
    import librosa
    import soundfile

    try:
        with soundfile.SoundFile(path) as source:
            return librosa.load(source, sr=sr, mono=False)
    except soundfile.SoundFileRuntimeError:
        # AAC and some other formats aren't supported by libsndfile. PyAV is
        # already shipped for Whisper; this fallback needs no ffmpeg executable.
        import av

        chunks = []
        resampler = None
        with av.open(path) as source:
            for frame in source.decode(audio=0):
                if resampler is None:
                    sr = sr or frame.sample_rate
                    resampler = av.AudioResampler(format="fltp", layout=frame.layout, rate=sr)
                chunks.extend(out.to_ndarray() for out in resampler.resample(frame))
            if resampler is not None:
                chunks.extend(out.to_ndarray() for out in resampler.resample(None))
        if not chunks or sr is None:
            raise ValueError("No audio samples found")
        pcm = np.concatenate(chunks, axis=1)
        return (pcm[0] if pcm.shape[0] == 1 else pcm), sr
