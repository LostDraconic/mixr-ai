"""Crowd song requests: guest server (LAN) vs DJ API (localhost), limits, matching, status flow."""
import sys
import time
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("MIXR_REQUESTS_HOST", "127.0.0.1")
    monkeypatch.setenv("MIXR_REQUESTS_AUTOSTART", "0")
    from mixr.main import create_app
    app = create_app(tmp_path / "data")
    dj = TestClient(app)
    R = app.state.requests
    db = R.db
    for i, (title, artist) in enumerate([("Blinding Lights", "The Weeknd"), ("One More Time", "Daft Punk"), ("Levels", "Avicii")]):
        db.add_track(f"sha{i}", f"/x/{i}.mp3", f"{i}.mp3", {"title": title, "artist": artist})
    guest = TestClient(R.guest_app(), client=("192.168.1.50", 5000))
    yield dj, guest, R
    R.stop()


def test_closed_until_the_dj_opens_requests(env):
    dj, guest, R = env
    assert guest.get("/api/info").json()["accepting"] is False
    assert guest.post("/api/request", json={"text": "Levels"}).status_code == 403
    assert guest.get("/api/search?q=lev").json() == []


def test_full_flow_search_request_status(env):
    dj, guest, R = env
    dj.put("/api/requests/settings", json={"accepting": True, "event": "Sam's 21st 🎉", "port": 8790})
    page = guest.get("/").text
    assert "Sam&#x27;s 21st" in page and "Request a song" in page
    hits = guest.get("/api/search?q=daft").json()
    assert hits == [{"id": 2, "title": "One More Time", "artist": "Daft Punk"}]
    r = guest.post("/api/request", json={"track_id": 2, "name": "Alex", "note": "pls!"}).json()
    free = guest.post("/api/request", json={"text": "blinding lights - weeknd"}).json()
    unknown = guest.post("/api/request", json={"text": "Some Song Not Here"}).json()
    listed = dj.get("/api/requests").json()
    reqs = {x["id"]: x for x in listed["requests"]}
    assert reqs[r["id"]]["track"]["title"] == "One More Time" and reqs[r["id"]]["guest"] == "Alex"
    assert reqs[free["id"]]["track"]["title"] == "Blinding Lights"  # free text matched to the library
    assert "track" not in reqs[unknown["id"]] or reqs[unknown["id"]]["track"] is None
    assert all("token" not in x and "ip_hash" not in x for x in listed["requests"])  # never leaked to the DJ UI
    assert listed["share"]["running"] and listed["share"]["urls"][0].startswith("http://")
    # the DJ marks it, the guest sees it
    dj.patch(f"/api/requests/{r['id']}", json={"status": "played"})
    mine = guest.get(f"/api/mine?tokens={r['token']},{free['token']}").json()
    assert {m["id"]: m["status"] for m in mine} == {r["id"]: "played", free["id"]: "new"}
    # a guest cannot read other guests' requests without their token
    assert guest.get("/api/mine?tokens=nope").json() == []


def test_the_real_lan_server_answers_over_http(env):
    dj, guest, R = env
    info = dj.put("/api/requests/settings", json={"accepting": True, "port": 8791}).json()
    port = info["share"]["port"]
    with httpx.Client(base_url=f"http://127.0.0.1:{port}") as c:
        assert c.get("/api/info").json()["accepting"] is True
        assert c.post("/api/request", json={"text": "Levels"}).status_code == 200
        # nothing else of MIXR is reachable on the guest port
        for path in ("/api/tracks", "/api/requests", "/api/health", "/api/tracks/1/audio", "/docs"):
            assert c.get(path).status_code == 404, path
    R.stop()
    with pytest.raises(httpx.HTTPError):
        httpx.get(f"http://127.0.0.1:{port}/api/info", timeout=1)


def test_rate_limit_duplicates_and_validation(env):
    dj, guest, R = env
    dj.put("/api/requests/settings", json={"accepting": True, "port": 8792})
    a = guest.post("/api/request", json={"text": "Levels"}).json()
    b = guest.post("/api/request", json={"text": "levels"}).json()
    assert b.get("duplicate") and b["id"] == a["id"]
    assert guest.post("/api/request", json={"text": "x"}).status_code == 400
    assert guest.post("/api/request", json={"track_id": 999}).status_code == 400
    long = guest.post("/api/request", json={"text": "a" * 500, "name": "n" * 200}).json()
    row = [x for x in dj.get("/api/requests").json()["requests"] if x["id"] == long["id"]][0]
    assert len(row["text"]) == 120 and len(row["guest"]) == 40
    codes = [guest.post("/api/request", json={"text": f"song number {i}"}).status_code for i in range(10)]
    assert 429 in codes
    other = TestClient(R.guest_app(), client=("192.168.1.77", 5000))
    assert other.post("/api/request", json={"text": "another guest song"}).status_code == 200


def test_settings_persist_and_clear(env):
    dj, guest, R = env
    dj.put("/api/requests/settings", json={"accepting": True, "event": "Rooftop", "port": 8793})
    x = guest.post("/api/request", json={"text": "Levels"}).json()
    dj.patch(f"/api/requests/{x['id']}", json={"status": "declined"})
    assert dj.patch(f"/api/requests/{x['id']}", json={"status": "hacked"}).status_code == 400
    dj.delete("/api/requests?done_only=true")
    assert dj.get("/api/requests").json()["requests"] == []
    dj.put("/api/requests/settings", json={"accepting": False})
    assert R.get("requests_event") == "Rooftop" and not R.accepting
