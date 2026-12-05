"""Desktop playlist import: one local, short-lived Spotify authorization and background job."""
from __future__ import annotations

import base64
import hashlib
import logging
import os
import re
import secrets
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlencode

from fastapi import Body, FastAPI, HTTPException, Request, Response
from fastapi.responses import HTMLResponse

from . import playlist_sources as sources

log = logging.getLogger("mixr.spotify_import")
ROUTE = "/api/playlists/spotify"
CALLBACK = f"{ROUTE}/callback"
HEADERS = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}


def require_local(request: Request, check_origin: bool = True) -> None:
    if request.url.hostname not in ("127.0.0.1", "localhost"):
        raise HTTPException(403, "Spotify import is only available from MIXR on this computer.")
    if check_origin:
        origin = request.headers.get("origin")
        if request.headers.get("sec-fetch-site") == "cross-site" or (origin and not re.fullmatch(
            r"http://(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?", origin
        )):
            raise HTTPException(403, "Open MIXR directly to import a playlist.")


def mount(app: FastAPI, state, import_file) -> None:
    lock = threading.Lock()
    pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="spotify-import")
    job: dict | None = None
    pending: dict | None = None
    defaults = {
        "spotify_configured": bool(os.getenv("MIXR_SPOTIFY_CLIENT_ID", "").strip()),
        "jamendo_configured": bool(os.getenv("MIXR_JAMENDO_CLIENT_ID", "").strip()),
    }

    def snapshot() -> dict:
        return {"job": {**job, "items": list(job["items"])} if job else None, **defaults}

    def update(**fields) -> None:
        with lock:
            job.update(fields)

    def expire() -> None:
        nonlocal pending
        if pending and time.monotonic() >= pending["expires"]:
            pending = None
            job.update(status="failed", authorize_url=None, error="Spotify sign-in expired. Start the import again.")

    def local_library() -> dict[tuple[str, str], list[tuple[str, float, int]]]:
        with state.sync_lock:
            state.lib_sync.scan()
            rows = state.db.q("SELECT id, path, title, artist, album, duration FROM tracks WHERE duration > 0")
            by_recording: dict[tuple[str, str], list[tuple[str, float, int]]] = {}
            for row in rows:
                if Path(row["path"]).is_file():
                    key = (sources.normalized(row["title"] or ""), sources.normalized(row["artist"] or ""))
                    album = sources.normalized(row["album"] or "")
                    by_recording.setdefault(key, []).append((album, row["duration"], row["id"]))
            return by_recording

    def visible_name(name: str, source: str) -> str:
        # Keep provider names visible to the folder scanner and valid as Windows file names.
        name = state.lib_sync.safe_name(name.encode("utf-8")[:200].decode("utf-8", errors="ignore"))
        if name.startswith((".", "~", "$")) or re.match(
            r"(?i)^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)", name
        ):
            return f"{source} - {name}"
        return name

    def save_playlist(spotify_id: str, name: str, tracks: list[int]) -> tuple[int, list[int]]:
        with state.sync_lock:
            state.lib_sync.scan()
            rows = state.db.q("SELECT playlist_id FROM spotify_imports WHERE spotify_id=?", (spotify_id,))
            if rows:
                pid = rows[0]["playlist_id"]
            else:
                pid = state.lib_sync.create_playlist(visible_name(name, "Spotify"), [])
                state.db.x("INSERT INTO spotify_imports (spotify_id,playlist_id) VALUES (?,?)", (spotify_id, pid))
            existing = [r["track_id"] for r in state.db.q(
                "SELECT track_id FROM playlist_tracks WHERE playlist_id=? ORDER BY pos", (pid,)
            )]
            state.lib_sync.set_tracks(pid, list(dict.fromkeys(tracks + existing)))
            members = [r["track_id"] for r in state.db.q("SELECT track_id FROM playlist_tracks WHERE playlist_id=?", (pid,))]
            return pid, members

    def ingest_download(candidate: sources.Download, path: Path) -> dict:
        try:
            sources.download_mp3(candidate, path)
            song = candidate.recording
            filename = visible_name(f"{song.artist} - {song.title}", "Jamendo") + ".mp3"
            added = import_file(path, filename, move=True, metadata={
                "title": song.title, "artist": song.artist, "album": song.album, "duration": song.seconds,
                "source_url": candidate.source_url, "license_url": candidate.license_url,
            })
            return {"status": "library" if added.get("duplicate") else "downloaded", "track_id": added["id"],
                    "source_url": candidate.source_url, "license_url": candidate.license_url}
        except sources.SourceError as exc:
            return {"reason": str(exc)}
        finally:
            path.unlink(missing_ok=True)

    def run_import(pid: str, jamendo_id: str, auth: dict | None = None, code: str = "") -> None:
        try:
            if auth is None:
                name, tracks, truncated = sources.spotify_public_playlist(pid)
            else:
                token = sources.spotify_token(code, auth["verifier"], auth["client_id"], auth["redirect_uri"])
                name, tracks, truncated = sources.spotify_playlist(pid, token)
                del token
            update(name=name, total=len(tracks), truncated=truncated)
            library = local_library()
            catalog_error = None
            results: list[dict] = []
            seen: dict[sources.Recording, dict] = {}
            imported: list[int] = []
            with TemporaryDirectory(prefix=".spotify-import-", dir=state.data) as tmp:
                for track in tracks:
                    result = {"title": track.title if track else "Unavailable item", "artist": track.artist if track else "",
                              "status": "skipped"}
                    if track is None:
                        result["reason"] = "Unavailable, local-only Spotify item, or not a song."
                    elif track in seen:
                        previous = seen[track]
                        result.update(previous)
                        if "track_id" in previous:
                            result.update(status="repeated", reason="Already in this import.")
                    else:
                        key = (sources.normalized(track.title), sources.normalized(track.artist))
                        album = sources.normalized(track.album)
                        matches = [
                            tid for known_album, seconds, tid in library.get(key, [])
                            if (known_album == album if album else track.spotify_id is not None) and abs(seconds - track.seconds) <= 2
                        ]
                        if len(matches) == 1:
                            result.update(status="library", track_id=matches[0])
                        elif len(matches) > 1:
                            result["reason"] = "Multiple matching files in your library."
                        elif not jamendo_id:
                            result["reason"] = "No local match. Jamendo downloads weren't enabled."
                        elif catalog_error:
                            result["reason"] = "Jamendo search stopped after a service error."
                        else:
                            try:
                                candidate = sources.jamendo_match(track, jamendo_id)
                            except sources.SourceError as exc:
                                catalog_error = str(exc)
                                candidate = None
                                update(warning=catalog_error)
                            if candidate:
                                result.update(ingest_download(candidate, Path(tmp) / "audio.mp3"))
                            else:
                                result["reason"] = catalog_error or "Jamendo didn't have a clear match available to download and remix."
                        seen[track] = result
                    if "track_id" in result and result["track_id"] not in imported:
                        imported.append(result["track_id"])
                    results.append(result)
                    update(items=list(results))
            playlist_id = None
            if imported:
                playlist_id, members = save_playlist(pid, name, imported)
                results = [
                    {**item, "status": "skipped", "reason": "The file left your library during import."}
                    if "track_id" in item and item["track_id"] not in members else item for item in results
                ]
            update(status="complete", playlist_id=playlist_id, items=results)
        except sources.SourceError as exc:
            update(status="failed", error=str(exc))
        except Exception:
            log.exception("Spotify playlist import failed")
            update(status="failed", error="Couldn't finish the import. Downloaded files are still in your library.")

    @app.get(ROUTE)
    def status(request: Request, response: Response):
        require_local(request)
        response.headers.update(HEADERS)
        with lock:
            expire()
            return snapshot()

    @app.post(ROUTE)
    def start(request: Request, response: Response, body: dict = Body(...)):
        nonlocal job, pending
        require_local(request)
        response.headers.update(HEADERS)
        pid = sources.spotify_playlist_id(str(body.get("url") or "")[:2048])
        if not pid:
            raise HTTPException(400, "Paste a Spotify playlist link from open.spotify.com.")
        wants_sign_in = body.get("spotify_sign_in", bool(body.get("spotify_client_id"))) is True
        jamendo_id = str(body.get("jamendo_client_id") or os.getenv("MIXR_JAMENDO_CLIENT_ID", "")).strip()
        if jamendo_id and not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", jamendo_id):
            raise HTTPException(400, "Enter a valid Jamendo client ID or leave it blank.")
        playlist_url = f"https://open.spotify.com/playlist/{pid}"
        if not wants_sign_in:
            with lock:
                expire()
                if job and job["status"] == "running":
                    raise HTTPException(409, "A playlist import is already running.")
                pending = None
                job = {"status": "running", "spotify_url": playlist_url, "public": True, "items": [], "total": 0}
                pool.submit(run_import, pid, jamendo_id)
                return snapshot()

        client_id = str(body.get("spotify_client_id") or os.getenv("MIXR_SPOTIFY_CLIENT_ID", "")).strip()
        if not re.fullmatch(r"[A-Za-z0-9]{32}", client_id):
            raise HTTPException(400, "Enter the client ID from your Spotify Developer Dashboard.")
        redirect_uri = f"http://127.0.0.1:{request.url.port or 80}{CALLBACK}"
        verifier = secrets.token_urlsafe(48)
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
        csrf = secrets.token_urlsafe(32)
        authorize_url = "https://accounts.spotify.com/authorize?" + urlencode({
            "response_type": "code", "state": csrf, "redirect_uri": redirect_uri, "client_id": client_id,
            "scope": "playlist-read-private playlist-read-collaborative",
            "code_challenge": challenge, "code_challenge_method": "S256",
        })
        with lock:
            expire()
            if job and job["status"] == "running":
                raise HTTPException(409, "A playlist import is already running.")
            pending = {"csrf": csrf, "verifier": verifier, "expires": time.monotonic() + 600,
                       "playlist_id": pid, "client_id": client_id, "jamendo_id": jamendo_id, "redirect_uri": redirect_uri}
            job = {"status": "authorizing", "authorize_url": authorize_url, "spotify_url": playlist_url,
                   "items": [], "total": 0}
            return snapshot()

    @app.delete(ROUTE)
    def clear(request: Request, response: Response):
        nonlocal job, pending
        require_local(request)
        response.headers.update(HEADERS)
        with lock:
            if job and job["status"] == "running":
                raise HTTPException(409, "Wait for the current playlist import to finish.")
            job = pending = None
            return snapshot()

    @app.get(CALLBACK, response_class=HTMLResponse)
    def callback(request: Request, state: str = "", code: str = ""):
        nonlocal pending
        request.scope["query_string"] = b""  # Don't leave OAuth codes in the local access log.
        require_local(request, check_origin=False)
        with lock:
            expire()
            if not pending or not state.isascii() or not secrets.compare_digest(state, pending["csrf"]):
                return HTMLResponse("<h1>This sign-in link is no longer valid</h1><p>Return to MIXR AI and start the import again.</p>",
                                    status_code=400, headers=HEADERS)
            auth, pending = pending, None
            if not code:
                job.update(status="failed", authorize_url=None, error="Spotify sign-in was declined. Start again to give MIXR playlist access.")
                return HTMLResponse("<h1>Spotify sign-in declined</h1><p>Return to MIXR AI.</p>", headers=HEADERS)
            job.update(status="running", authorize_url=None)
            pool.submit(run_import, auth["playlist_id"], auth["jamendo_id"], auth, code)
        return HTMLResponse("<h1>Import started</h1><p>You can close this tab and return to MIXR AI.</p>", headers=HEADERS)
