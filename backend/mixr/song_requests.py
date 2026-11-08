"""Song requests from the crowd (module: song_requests).

Guests on the same Wi-Fi open a small web page served by a *separate* HTTP server on the LAN.
That server exposes only: the request page, a library search, sending a request and checking
its status. Everything else in MIXR (library editing, files, settings) stays on 127.0.0.1.
"""
from __future__ import annotations

import hashlib
import html
import re
import secrets
import socket
import threading
import time
from collections import defaultdict, deque
from pathlib import Path
from typing import Any, Optional

from fastapi import Body, FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse

from .db import DB

SCHEMA = """
CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created REAL NOT NULL,
  guest TEXT, text TEXT NOT NULL, note TEXT,
  track_id INTEGER, match_id INTEGER,
  status TEXT NOT NULL DEFAULT 'new',
  token TEXT NOT NULL, ip_hash TEXT
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""

STATUSES = {"new", "seen", "queued", "played", "declined"}
MAX_PER_WINDOW = 6
WINDOW_SEC = 600
CTRL = re.compile(r"[\x00-\x1f\x7f]")


def clean(s: Any, n: int) -> str:
    return CTRL.sub(" ", str(s or "")).strip()[:n]


def norm(s: str) -> list[str]:
    s = re.sub(r"\(.*?\)|\[.*?\]|feat\.?.*$|ft\.?.*$", " ", s.lower())
    return [w for w in re.findall(r"[a-z0-9']+", s) if len(w) > 1]


def best_match(db: DB, text: str) -> Optional[int]:
    """Match a free-text request ("Song - Artist") to a library track by word overlap."""
    want = set(norm(text))
    if not want:
        return None
    best, score = None, 0.0
    for r in db.q("SELECT id, title, artist FROM tracks"):
        have = set(norm(f"{r['title'] or ''} {r['artist'] or ''}"))
        title = set(norm(r["title"] or ""))
        if not title:
            continue
        overlap = len(want & have) / max(1, len(want | have))
        title_hit = len(title & want) / len(title)
        s = 0.5 * overlap + 0.5 * title_hit
        if s > score:
            best, score = r["id"], s
    return best if score >= 0.55 else None


def lan_addresses() -> list[str]:
    """IPv4 addresses guests on the same network can reach, primary first."""
    ips: list[str] = []
    try:  # the interface used for the default route (no packet is actually sent)
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ips.append(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip not in ips and not ip.startswith("127."):
                ips.append(ip)
    except OSError:
        pass
    return [ip for ip in ips if not ip.startswith("169.254.")] or ["127.0.0.1"]


class Requests:
    def __init__(self, db: DB):
        self.db = db
        with db.lock:
            db.conn.executescript(SCHEMA)
            db.conn.commit()
        self.server = None
        self.thread: Optional[threading.Thread] = None
        self.port: Optional[int] = None
        self.host = "0.0.0.0"
        self.hits: dict[str, deque] = defaultdict(deque)
        self.salt = secrets.token_hex(8)

    # ---- settings
    def get(self, key: str, default: str = "") -> str:
        r = self.db.q("SELECT value FROM settings WHERE key=?", (key,))
        return r[0]["value"] if r else default

    def put(self, key: str, value: str) -> None:
        self.db.x("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, value))

    @property
    def accepting(self) -> bool:
        return self.get("requests_accepting", "0") == "1"

    def event_name(self) -> str:
        return self.get("requests_event", "") or "Tonight's set"

    # ---- data
    def row(self, r) -> dict:
        d = {k: r[k] for k in r.keys() if k not in ("token", "ip_hash")}
        tid = r["track_id"] or r["match_id"]
        if tid:
            t = self.db.track(tid)
            d["track"] = {"id": t["id"], "title": t["title"], "artist": t["artist"]} if t else None
        return d

    def list(self) -> list[dict]:
        return [self.row(r) for r in self.db.q("SELECT * FROM requests ORDER BY created DESC LIMIT 300")]

    def create(self, body: dict, ip: str) -> dict:
        if not self.accepting:
            raise HTTPException(403, "The DJ is not taking requests right now")
        ip_hash = hashlib.sha256((self.salt + ip).encode()).hexdigest()[:16]
        q = self.hits[ip_hash]
        now = time.time()
        while q and now - q[0] > WINDOW_SEC:
            q.popleft()
        if len(q) >= MAX_PER_WINDOW:
            raise HTTPException(429, "Easy there! You've sent a lot of requests — try again in a few minutes.")
        guest = clean(body.get("name"), 40)
        note = clean(body.get("note"), 140)
        track_id = body.get("track_id")
        text = clean(body.get("text"), 120)
        if track_id is not None:
            try:
                t = self.db.track(int(track_id))
            except (TypeError, ValueError):
                t = None
            if not t:
                raise HTTPException(400, "Unknown track")
            track_id = t["id"]
            text = text or f"{t['title']}{' — ' + t['artist'] if t['artist'] else ''}"
        if len(text) < 2:
            raise HTTPException(400, "Tell the DJ which song you want")
        # the same guest asking for the same song again just bumps it
        dup = self.db.q("SELECT id FROM requests WHERE ip_hash=? AND lower(text)=lower(?) AND status IN ('new','seen') AND created > ?", (ip_hash, text, now - 3600))
        if dup:
            return {"id": dup[0]["id"], "token": self.db.q("SELECT token FROM requests WHERE id=?", (dup[0]["id"],))[0]["token"], "duplicate": True}
        match = track_id or best_match(self.db, text)
        token = secrets.token_urlsafe(12)
        rid = self.db.x(
            "INSERT INTO requests (created, guest, text, note, track_id, match_id, status, token, ip_hash) VALUES (?,?,?,?,?,?,?,?,?)",
            (now, guest or None, text, note or None, track_id, None if track_id else match, "new", token, ip_hash),
        )
        q.append(now)
        return {"id": rid, "token": token}

    # ---- the guest-facing LAN server
    def guest_app(self) -> FastAPI:
        app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
        page = (Path(__file__).parent / "request_page.html").read_text(encoding="utf-8")

        @app.middleware("http")
        async def headers(request: Request, call_next):
            resp = await call_next(request)
            resp.headers["X-Content-Type-Options"] = "nosniff"
            resp.headers["Referrer-Policy"] = "no-referrer"
            resp.headers["Cache-Control"] = "no-store"
            return resp

        @app.get("/", response_class=HTMLResponse)
        def index():
            return page.replace("{{EVENT}}", html.escape(self.event_name()))

        @app.get("/api/info")
        def info():
            return {"event": self.event_name(), "accepting": self.accepting}

        @app.get("/api/search")
        def search(q: str = ""):
            q = clean(q, 60).lower()
            if len(q) < 2 or not self.accepting:
                return []
            like = f"%{q}%"
            rows = self.db.q("SELECT id, title, artist FROM tracks WHERE status!='failed' AND (lower(title) LIKE ? OR lower(artist) LIKE ?) ORDER BY title LIMIT 12", (like, like))
            return [{"id": r["id"], "title": r["title"], "artist": r["artist"]} for r in rows]

        @app.post("/api/request")
        def send(request: Request, body: dict = Body(...)):
            ip = request.client.host if request.client else "?"
            return self.create(body, ip)

        @app.get("/api/mine")
        def mine(tokens: str = ""):
            toks = [t for t in tokens.split(",") if t][:20]
            if not toks:
                return []
            marks = ",".join("?" * len(toks))
            rows = self.db.q(f"SELECT id, text, status, created FROM requests WHERE token IN ({marks}) ORDER BY created DESC", tuple(toks))
            return [{"id": r["id"], "text": r["text"], "status": r["status"]} for r in rows]

        @app.exception_handler(404)
        async def nf(_r, _e):
            return JSONResponse({"detail": "not found"}, status_code=404)

        return app

    def start(self, port: int = 8780) -> int:
        if self.server is not None:
            return self.port  # type: ignore[return-value]
        import uvicorn

        app = self.guest_app()
        last: Optional[Exception] = None
        for p in range(port, port + 12):
            try:  # make sure the port is free before handing it to uvicorn
                probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                probe.bind((self.host, p))
                probe.close()
            except OSError as e:
                last = e
                continue
            cfg = uvicorn.Config(app, host=self.host, port=p, log_level="warning", log_config=None, access_log=False)
            server = uvicorn.Server(cfg)
            t = threading.Thread(target=server.run, daemon=True, name="mixr-requests")
            t.start()
            for _ in range(100):
                if server.started:
                    break
                time.sleep(0.05)
            self.server, self.thread, self.port = server, t, p
            return p
        raise RuntimeError(f"No free port for the request page: {last}")

    def stop(self) -> None:
        if self.server is not None:
            self.server.should_exit = True
            if self.thread:
                self.thread.join(timeout=3)
        self.server, self.thread, self.port = None, None, None


def mount_dj_api(app: FastAPI, R: Requests) -> None:
    """Routes the DJ's own app uses (localhost only, like the rest of the MIXR API)."""

    @app.get("/api/requests")
    def list_requests():
        return {"requests": R.list(), "accepting": R.accepting, "event": R.event_name(), "share": share()}

    def share() -> dict:
        if R.port is None:
            return {"running": False, "urls": []}
        return {"running": True, "port": R.port, "urls": [f"http://{ip}:{R.port}/" for ip in lan_addresses()]}

    @app.put("/api/requests/settings")
    def settings(body: dict = Body(...)):
        if "event" in body:
            R.put("requests_event", clean(body["event"], 60))
        if "accepting" in body:
            on = bool(body["accepting"])
            R.put("requests_accepting", "1" if on else "0")
            if on:
                R.start(int(body.get("port") or 8780))
        return {"accepting": R.accepting, "event": R.event_name(), "share": share()}

    @app.patch("/api/requests/{rid}")
    def update(rid: int, body: dict = Body(...)):
        st = body.get("status")
        if st not in STATUSES:
            raise HTTPException(400, "bad status")
        R.db.x("UPDATE requests SET status=? WHERE id=?", (st, rid))
        return {"ok": True}

    @app.post("/api/requests/seen")
    def seen_all():
        R.db.x("UPDATE requests SET status='seen' WHERE status='new'")
        return {"ok": True}

    @app.delete("/api/requests/{rid}")
    def delete(rid: int):
        R.db.x("DELETE FROM requests WHERE id=?", (rid,))
        return {"ok": True}

    @app.delete("/api/requests")
    def clear(done_only: bool = True):
        R.db.x("DELETE FROM requests WHERE status IN ('played','declined')" if done_only else "DELETE FROM requests")
        return {"ok": True}
