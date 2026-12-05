"""Exercise the Spotify callback, catalog checks and real library ingest without provider credentials."""
import hashlib
import io
import json
import sys
import time
from base64 import urlsafe_b64encode
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from mixr import main, playlist_sources as sources  # noqa: E402

PLAYLIST_ID = "Ab1" * 7 + "2"
URL = f"https://open.spotify.com/playlist/{PLAYLIST_ID}"
ROUTE = "/api/playlists/spotify"
FIRST = sources.Recording("Zebra", "First Artist", "First Album", 4)
SECOND = sources.Recording("Adder", "Second Artist", "Second Album", 4)
UNLICENSED = sources.Recording("No Remix", "Example Artist", "Example Album", 4)
SONG_ID = "a" * 22


def jamendo_item(track: sources.Recording, track_id=123, **fields):
    return {"id": str(track_id), "name": track.title, "artist_name": track.artist, "album_name": track.album,
            "duration": track.seconds, "audiodownload_allowed": True,
            "audiodownload": f"https://prod-1.storage.jamendo.com/download/track/{track_id}/mp32/",
            "license_ccurl": "http://creativecommons.org/licenses/by-sa/4.0/", **fields}


def mock_catalog(items):
    return {"headers": {"status": "success", "results_fullcount": len(items)}, "results": items}


@pytest.mark.parametrize("items", [
    [jamendo_item(FIRST, audiodownload_allowed=False)],
    [jamendo_item(FIRST, license_ccurl="https://creativecommons.org/licenses/by-nc/4.0/")],
    [jamendo_item(FIRST, license_ccurl="https://creativecommons.org/licenses/by-nd/4.0/")],
    [jamendo_item(FIRST, audiodownload="https://example.com/track.mp3")],
    [jamendo_item(FIRST, duration=10)],
    [jamendo_item(FIRST, name="Zebra - Remastered")],
    [jamendo_item(FIRST), jamendo_item(FIRST, 321)],
])
def test_jamendo_does_not_choose_unlicensed_or_different_recordings(monkeypatch, items):
    monkeypatch.setattr(sources, "_json", lambda *_: mock_catalog(items))
    assert sources.jamendo_match(FIRST, "test") is None


def test_jamendo_requires_the_album_for_public_tracks(monkeypatch):
    from dataclasses import replace

    track = replace(FIRST, album="", spotify_id=SONG_ID)
    monkeypatch.setattr(sources, "_json", lambda *_: mock_catalog([jamendo_item(FIRST)]))
    monkeypatch.setattr(sources, "_spotify_public_album", lambda _: "Different Album")
    assert sources.jamendo_match(track, "test") is None
    monkeypatch.setattr(sources, "_spotify_public_album", lambda _: FIRST.album)
    assert sources.jamendo_match(track, "test").recording == FIRST


def api_client(tmp_path, monkeypatch):
    monkeypatch.setenv("MIXR_WATCH_MUSIC", "0")
    monkeypatch.setenv("MIXR_MUSIC", str(tmp_path / "Music"))
    monkeypatch.delenv("MIXR_SPOTIFY_CLIENT_ID", raising=False)
    monkeypatch.delenv("MIXR_JAMENDO_CLIENT_ID", raising=False)
    monkeypatch.setattr(main.an, "analyze_file", lambda *_a, **_kw: {"duration": 4, "bpm": 123})
    return TestClient(main.create_app(tmp_path / "data"), base_url="http://127.0.0.1:8765")


def start(client):
    result = client.post(ROUTE, json={"url": URL + "?si=xyz", "spotify_client_id": "a" * 32})
    assert result.status_code == 200
    authorize = urlsplit(result.json()["job"]["authorize_url"])
    assert authorize.hostname == "accounts.spotify.com"
    return parse_qs(authorize.query)


def complete_import(client, params):
    callback = client.get(ROUTE + "/callback", params={"state": params["state"][0], "code": "sample-code"})
    assert callback.status_code == 200
    return wait_for_import(client)


def wait_for_import(client):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        status = client.get(ROUTE).json()["job"]
        if status["status"] != "running":
            assert status["status"] == "complete", status
            return status
        time.sleep(0.02)
    raise AssertionError("playlist import did not finish")


def test_public_playlist_import_needs_no_client_or_sign_in(tmp_path, monkeypatch):
    client = api_client(tmp_path, monkeypatch)
    wav = tmp_path / "local.wav"
    sf.write(wav, np.zeros(176400), 44100)
    local = client.post("/api/tracks", files={"files": ("local.wav", wav.read_bytes())}).json()[0]
    client.patch(f"/api/tracks/{local['id']}", json={"title": FIRST.title, "artist": FIRST.artist})
    item = {"uri": f"spotify:track:{SONG_ID}", "title": FIRST.title, "subtitle": FIRST.artist, "duration": 4000}
    playlist = {"uri": f"spotify:playlist:{PLAYLIST_ID}", "title": "Public Curator's Playlist",
                "trackList": [item, {"uri": "spotify:episode:xyz"}, *[item] * 98]}
    data = {"props": {"pageProps": {"state": {"data": {"entity": playlist}}}}}
    html = f'<script id="__NEXT_DATA__" type="application/json">{json.dumps(data)}</script>'.encode()

    class Opener:
        def open(self, request, **_):
            assert request.full_url == f"https://open.spotify.com/embed/playlist/{PLAYLIST_ID}"
            assert not request.has_header("Authorization")
            return io.BytesIO(html)

    monkeypatch.setattr(sources, "build_opener", lambda *_: Opener())
    response = client.post(ROUTE, json={"url": URL})
    assert response.status_code == 200
    assert response.json()["job"]["status"] == "running"
    job = wait_for_import(client)
    assert job["public"] is True and job["truncated"] is True and job["total"] == 100
    assert [item["status"] for item in job["items"][:3]] == ["library", "skipped", "repeated"]
    playlists = client.get("/api/playlists").json()
    assert playlists[0]["name"] == playlist["title"]
    assert playlists[0]["track_ids"] == [local["id"]]


def test_import_uses_local_and_downloaded_audio_and_keeps_order_on_retry(tmp_path, monkeypatch):
    client = api_client(tmp_path, monkeypatch)
    # Existing file and a separately licensed provider MP3 have different audio content.
    x = np.sin(np.arange(176400) / 8) * 0.2
    wav = tmp_path / "existing.wav"
    sf.write(wav, x, 44100)
    local = client.post("/api/tracks", files={"files": ("existing.wav", wav.read_bytes())}).json()[0]
    client.patch(f"/api/tracks/{local['id']}", json={"title": FIRST.title, "artist": FIRST.artist, "album": FIRST.album})
    mp3 = tmp_path / "provider.mp3"
    sf.write(mp3, -x, 44100)
    audio_bytes = mp3.read_bytes()
    params = start(client)
    calls = []

    def spotify_item(track):
        return {"item": {"type": "track", "name": track.title, "artists": [{"name": track.artist}],
                         "album": {"name": track.album}, "duration_ms": track.seconds * 1000}}

    def provider(request, provider):
        url = urlsplit(request.full_url)
        if url.hostname == "accounts.spotify.com":
            auth = parse_qs(request.data.decode())
            challenge = urlsafe_b64encode(hashlib.sha256(auth["code_verifier"][0].encode()).digest()).decode().rstrip("=")
            assert challenge == params["code_challenge"][0]
            assert auth["redirect_uri"] == params["redirect_uri"] == ["http://127.0.0.1:8765" + ROUTE + "/callback"]
            return {"access_token": "fixture-token"}
        if url.hostname == "api.spotify.com":
            assert request.headers["Authorization"] == "Bearer fixture-token"
            if url.path.endswith("/items"):
                return {"items": [spotify_item(FIRST), spotify_item(SECOND), spotify_item(UNLICENSED),
                                  spotify_item(FIRST), {**spotify_item(SECOND), "is_local": True}], "next": None}
            return {"name": "Dance Practice"}
        assert provider == "Jamendo"
        query = parse_qs(url.query)
        assert query["client_id"] == [main.spotify_import.DEFAULT_JAMENDO_CLIENT_ID]
        title = query["name"][0]
        calls.append(title)
        if title == SECOND.title:
            return mock_catalog([jamendo_item(SECOND)])
        return mock_catalog([jamendo_item(UNLICENSED, 321, license_ccurl="https://creativecommons.org/licenses/by-nd/4.0/")])

    class AudioStream(io.BytesIO):
        headers = {"Content-Length": str(len(audio_bytes))}

    class Opener:
        def open(self, url, **_):
            assert url == jamendo_item(SECOND)["audiodownload"]
            return AudioStream(audio_bytes)

    monkeypatch.setattr(sources, "_json", provider)
    monkeypatch.setattr(sources, "build_opener", lambda *_: Opener())
    job = complete_import(client, params)
    assert [x["status"] for x in job["items"]] == ["library", "downloaded", "skipped", "repeated", "skipped"]
    assert calls == [SECOND.title, UNLICENSED.title]
    assert "fixture-token" not in json.dumps(job)
    assert client.get(ROUTE + "/callback", params={"state": params["state"][0], "code": "replay"}).status_code == 400
    tracks = {t["title"]: t for t in client.get("/api/tracks").json()}
    downloaded = tracks[SECOND.title]
    assert downloaded["artist"] == SECOND.artist
    assert downloaded["source_url"] == "https://www.jamendo.com/track/123"
    assert downloaded["license_url"] == "https://creativecommons.org/licenses/by-sa/4.0/"
    assert client.get(f"/api/tracks/{downloaded['id']}/audio").content == audio_bytes
    expected = [{"id": job["playlist_id"], "name": "Dance Practice", "folder": "Dance Practice",
                 "track_ids": [local["id"], downloaded["id"]]}]
    assert client.get("/api/playlists").json() == expected
    assert (tmp_path / "Music" / "Dance Practice" / f"{SECOND.artist} - {SECOND.title}.mp3").exists()
    params = start(client)
    retry = complete_import(client, params)
    assert retry["playlist_id"] == job["playlist_id"]
    assert retry["items"][1]["status"] == "library"
    assert calls == [SECOND.title, UNLICENSED.title, UNLICENSED.title]
    assert client.get("/api/playlists").json() == expected


def test_validation_and_declined_oauth(tmp_path, monkeypatch):
    client = api_client(tmp_path, monkeypatch)
    assert client.get(ROUTE, headers={"origin": "https://unrelated.example"}).status_code == 403
    assert client.post(ROUTE, json={"url": "https://open.spotify.com@unrelated.example/playlist/" + PLAYLIST_ID}).status_code == 400
    assert client.post(ROUTE, json={"url": URL, "spotify_sign_in": True}).status_code == 400
    params = start(client)
    assert client.get(ROUTE + "/callback", params={"state": "wrong", "code": "sample-code"}).status_code == 400
    assert client.get(ROUTE).json()["job"]["status"] == "authorizing"
    client.get(ROUTE + "/callback", params={"state": params["state"][0], "error": "access_denied"})
    assert client.get(ROUTE).json()["job"]["status"] == "failed"
    assert client.get("/api/playlists").json() == []
