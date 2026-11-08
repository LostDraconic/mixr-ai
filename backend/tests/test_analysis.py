"""Analysis accuracy against synthesized songs with exact ground truth (8 genres/tempi/meters)."""
import json
import sys
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tools"))

from make_demo_tracks import Section, Song, render, write_all  # noqa: E402
from mixr import analysis as an  # noqa: E402

DEMO = ROOT / "demo_tracks"
_cache: dict = {}


def analyzed(name: str):
    if name not in _cache:
        write_all(DEMO)
        wav = DEMO / f"{name}.wav"
        _cache[name] = (an.analyze_file(str(wav)), json.loads((DEMO / f"{name}.truth.json").read_text()))
    return _cache[name]


ALL = ["glass_horizon", "neon_runner", "afterglow_drive", "cold_current", "paper_crowns", "tin_roof_stomp", "slow_tide", "carousel_3_4"]


@pytest.mark.parametrize("name", ALL)
def test_bpm_exact(name):
    a, t = analyzed(name)
    assert abs(a["bpm"] - t["bpm"]) < 0.05, (a["bpm"], t["bpm"])


@pytest.mark.parametrize("name", ALL)
def test_beat_grid_stays_on_the_beat_for_the_whole_song(name):
    a, t = analyzed(name)
    period = 60 / t["bpm"]
    truth_beats = np.arange(0, t["duration"] - 3, period)
    beats = np.array(a["beats"])
    errs = [np.min(np.abs(beats - b)) for b in truth_beats]
    assert np.percentile(errs, 95) < 0.012  # 12 ms, tighter than audible flamming


@pytest.mark.parametrize("name", ALL)
def test_downbeats_align(name):
    a, t = analyzed(name)
    db = np.array(a["downbeats"])
    truth = np.array(t["downbeats"])
    errs = [np.min(np.abs(truth - d)) for d in db if d < truth[-1] + 0.05]
    assert np.max(errs) < 0.015
    assert a["time_signature"] == t["time_signature"]


@pytest.mark.parametrize("name", ALL)
def test_phrases_fall_on_downbeats_8_bars_apart(name):
    a, t = analyzed(name)
    ph = np.array(a["phrases"])
    bar = t["time_signature"] * 60 / t["bpm"]
    assert len(ph) >= 3
    assert np.allclose(np.diff(ph), 8 * bar, atol=0.02)
    db = np.array(a["downbeats"])
    assert all(np.min(np.abs(db - p)) < 1e-3 for p in ph)


@pytest.mark.parametrize("name", ["glass_horizon", "neon_runner", "afterglow_drive", "cold_current"])
def test_drops_found_on_the_right_downbeat(name):
    a, t = analyzed(name)
    for d in t["drops"]:
        assert min(abs(x - d) for x in a["drops"]) < 0.02, (a["drops"], t["drops"])
    labels = {round(s["start"], 1): s["label"] for s in a["sections"]}
    assert any(lbl == "drop" for lbl in labels.values())
    assert a["sections"][0]["label"] == "intro"


def test_key_detection_mostly_exact_and_always_harmonically_close():
    from_name = {f"{n} {m}": an.camelot(n, m) for n in an.NOTES for m in ("major", "minor")}
    exact = 0
    for name in ALL:
        a, t = analyzed(name)
        want, got = from_name[t["key"]], a["key"]["camelot"]
        exact += want == got
        wn, wl = int(want[:-1]), want[-1]
        gn, gl = int(got[:-1]), got[-1]
        dist = min((wn - gn) % 12, (gn - wn) % 12)
        assert (dist <= 1 and wl == gl) or (dist == 0), (name, want, got)  # compatible on the Camelot wheel
    assert exact >= 6


@pytest.mark.parametrize("name", ["paper_crowns", "tin_roof_stomp", "afterglow_drive"])
def test_vocal_bars_score_higher_than_instrumental_bars(name):
    a, t = analyzed(name)
    vc = np.array(a["vocal_curve"])
    bars = np.array(a["downbeats"])
    inside = np.zeros(len(bars), bool)
    for s, e in t["vocal_regions"]:
        inside |= (bars >= s) & (bars < e - 0.1)
    assert vc[inside].mean() > vc[~inside].mean() + 0.2


def test_instrumental_track_has_little_vocal_activity():
    a, _ = analyzed("cold_current")
    assert np.mean(a["vocal_curve"]) < 0.15


def test_loudness_matches_bs1770_reference_tone():
    # EBU Tech 3341 reference: a 997 Hz sine at -20 dBFS peak on both channels measures -20 LUFS
    sr = 48000
    t = np.arange(sr * 10) / sr
    x = 0.1 * np.sin(2 * np.pi * 997 * t)
    lufs = an.integrated_loudness(np.stack([x, x]), sr)
    assert abs(lufs - (-20.0)) < 0.1


def test_tempo_drift_is_detected_and_beats_follow_it(tmp_path):
    """A live-drummer style tempo ramp (100 -> 108 BPM) must not be forced onto a constant grid."""
    sr = 44100
    times = [0.0]
    while times[-1] < 90:
        bpm = 100 + 8 * times[-1] / 90
        times.append(times[-1] + 60 / bpm)
    y = np.zeros(int(92 * sr))
    k = np.sin(2 * np.pi * np.cumsum(46 + 100 * np.exp(-np.arange(6000) / sr * 30)) / sr) * np.exp(-np.arange(6000) / sr * 8)
    for i, tm in enumerate(times):
        s = int(tm * sr)
        y[s:s + 6000] += k[: len(y[s:s + 6000])] * (1.0 if i % 4 == 0 else 0.8)
    p = tmp_path / "drift.wav"
    sf.write(p, np.stack([y, y], 1) * 0.5, sr)
    a = an.analyze_file(str(p))
    assert a["tempo_stable"] is False
    beats = np.array(a["beats"])
    errs = [np.min(np.abs(beats - tm)) for tm in times[8:-8]]
    assert np.median(errs) < 0.03


def test_failed_stage_does_not_break_the_track(tmp_path, monkeypatch):
    s = Song("t", "a", "house", 120, "A", "minor", [Section("x", 16)], seed=3)
    x, _ = render(s)
    p = tmp_path / "t.wav"
    sf.write(p, x, 44100)
    monkeypatch.setattr(an, "detect_key", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("boom")))
    a = an.analyze_file(str(p))
    assert a["key"] is None and any("key" in f for f in a["stages_failed"])
    assert abs(a["bpm"] - 120) < 0.05 and len(a["beats"]) > 10


def test_manual_regrid():
    a, t = analyzed("neon_runner")
    fixed = an.regrid(a, bpm=125.0, offset=0.25)
    assert fixed["bpm"] == 125.0 and fixed["user_corrected"]
    assert abs(fixed["downbeats"][0] - 0.25) < 1e-6
    assert np.allclose(np.diff(fixed["beats"]), 60 / 125, atol=1e-3)
    shifted = an.regrid(a, downbeat_shift=1)
    bar = 4 * 60 / 126
    assert abs(((shifted["downbeats"][3] - a["downbeats"][3]) % bar) - 60 / 126) < 0.01
