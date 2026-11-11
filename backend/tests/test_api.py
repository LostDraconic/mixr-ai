"""API + persistence: upload, analysis caching by content hash, corrections, playlists, stems fallback."""
import shutil
import sys
import time
from pathlib import Path

import numpy as np
import soundfile as sf
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tools"))
from make_demo_tracks import Section, Song, render  # noqa: E402


def small_song(path: Path, bpm=122.0, seed=5):
    s = Song("api", "test", "house", bpm, "A", "minor", [Section("intro", 4, bass=0), Section("drop", 8)], seed=seed)
    x, _ = render(s)
    sf.write(path, x, 44100)


def wait_ready(c, tid, timeout=120):
    t0 = time.time()
    while time.time() - t0 < timeout:
        r = c.get(f"/api/tracks/{tid}").json()
        if r["status"] in ("ready", "partial", "failed"):
            return r
        time.sleep(0.3)
    raise AssertionError("analysis timed out")


def make_client(tmp_path):
    from mixr.main import create_app
    return TestClient(create_app(tmp_path / "data"))


def test_upload_analyze_cache_and_reload(tmp_path):
    wav = tmp_path / "song.wav"
    small_song(wav)
    c = make_client(tmp_path)
    r = c.post("/api/tracks", files=[("files", ("song.wav", wav.read_bytes(), "audio/wav"))]).json()
    tid = r[0]["id"]
    t = wait_ready(c, tid)
    assert t["status"] == "ready" and abs(t["analysis"]["bpm"] - 122) < 0.05
    # identical bytes -> duplicate, no second analysis
    again = c.post("/api/tracks", files=[("files", ("copy.wav", wav.read_bytes(), "audio/wav"))]).json()[0]
    assert again["duplicate"] and again["id"] == tid
    # a new app instance on the same data dir reads the cached analysis from SQLite
    c2 = make_client(tmp_path)
    t2 = c2.get(f"/api/tracks/{tid}").json()
    assert t2["analysis"]["bpm"] == t["analysis"]["bpm"] and t2["status"] == "ready"
    # audio is served for the browser decoder
    assert c2.get(f"/api/tracks/{tid}/audio").content[:4] == b"RIFF"


def test_file_deleted_outside_app_leaves_library(tmp_path):
    wav = tmp_path / "song.wav"
    small_song(wav)
    c = make_client(tmp_path)
    tid = c.post("/api/tracks", files=[("files", ("song.wav", wav.read_bytes(), "audio/wav"))]).json()[0]["id"]
    wait_ready(c, tid)
    assert [t["id"] for t in c.get("/api/tracks").json()] == [tid]
    for f in (tmp_path / "data" / "library").iterdir():
        f.unlink()  # the user deletes the file in File Explorer
    assert c.get("/api/tracks").json() == []


def test_rejects_non_audio(tmp_path):
    c = make_client(tmp_path)
    r = c.post("/api/tracks", files=[("files", ("notes.txt", b"hello", "text/plain"))]).json()
    assert r[0]["error"]


def test_corrections_playlists_and_docs(tmp_path):
    wav = tmp_path / "s.wav"
    small_song(wav, 124.0, 9)
    c = make_client(tmp_path)
    tid = c.post("/api/tracks", files=[("files", ("s.wav", wav.read_bytes(), "audio/wav"))]).json()[0]["id"]
    wait_ready(c, tid)
    fixed = c.patch(f"/api/tracks/{tid}/analysis", json={"bpm": 62.0, "key": "8A"}).json()["analysis"]
    assert fixed["bpm"] == 62.0 and fixed["key"]["name"] == "A minor" and fixed["user_corrected"]
    pid = c.post("/api/playlists", json={"name": "Warmup", "track_ids": [tid]}).json()["id"]
    assert c.get("/api/playlists").json()[0]["track_ids"] == [tid]
    c.put(f"/api/playlists/{pid}", json={"track_ids": []})
    assert c.get("/api/playlists").json()[0]["track_ids"] == []
    c.post("/api/docs/preset", json={"name": "My echo", "data": {"technique": "echo"}})
    assert c.get("/api/docs/preset").json()[0]["data"]["technique"] == "echo"


def test_dsp_stems_sum_back_to_the_mix(tmp_path):
    from mixr import stems
    wav = tmp_path / "m.wav"
    small_song(wav)
    out = tmp_path / "stems"
    kind = stems.separate(str(wav), out, prefer="dsp")
    assert kind == "dsp"
    mix, _ = sf.read(wav)
    total = sum(sf.read(out / f"{n}.flac")[0] for n in stems.STEMS)
    n = min(len(mix), len(total))
    err = np.sqrt(np.mean((mix[:n] - total[:n]) ** 2)) / np.sqrt(np.mean(mix[:n] ** 2))
    assert err < 0.02  # masks partition the spectrum; residual is 16-bit quantisation only


def test_lyrics_endpoints_store_and_correct(tmp_path):
    """Lyrics state machine and user corrections (transcription itself is covered by the e2e suite)."""
    wav = tmp_path / "song.wav"
    small_song(wav)
    c = make_client(tmp_path)
    tid = c.post("/api/tracks", files=[("files", ("song.wav", wav.read_bytes(), "audio/wav"))]).json()[0]["id"]
    wait_ready(c, tid)
    assert c.get(f"/api/tracks/{tid}/lyrics").json()["status"] == "none"
    words = [{"w": "tonight", "start": 1.0, "end": 1.4, "p": 0.6}, {"w": "we", "start": 0.5, "end": 0.7}]
    r = c.put(f"/api/tracks/{tid}/lyrics", json={"words": words}).json()
    assert r["status"] == "ready" and r["data"]["edited"] is True
    assert [w["w"] for w in r["data"]["words"]] == ["we", "tonight"]  # sorted by time
    assert r["data"]["words"][0]["p"] == 1.0  # missing confidence = user-verified
    assert c.get("/api/lyrics/status").json()["available"] in (True, False)
    # deleting the track removes its lyrics
    c.delete(f"/api/tracks/{tid}")
    assert c.get("/api/tracks").json() == []
