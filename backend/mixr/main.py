"""MIXR AI backend: library, analysis jobs, stems, playlists, sets, presets. Run: uvicorn mixr.main:app --port 8765"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Optional

from fastapi import Body, FastAPI, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from . import analysis as an
from . import lyrics as ly
from . import spotify_import
from .folders import FolderLibrary
from . import song_requests
from . import stems as st
from .db import DB

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")
log = logging.getLogger("mixr")

AUDIO_EXT = {".mp3", ".wav", ".flac", ".ogg", ".oga", ".m4a", ".aac", ".aif", ".aiff", ".opus", ".wma"}


class State:
    def __init__(self, data_dir: Path):
        self.data = data_dir
        self.lib = data_dir / "library"  # old hash-named storage (migrated to the music folder)
        # the user's music folder: real file names, open it in File Explorer, add or delete songs there
        self.music = Path(os.environ.get("MIXR_MUSIC") or (data_dir / "music"))
        self.stems = data_dir / "stems"
        self.lib.mkdir(parents=True, exist_ok=True)
        self.music.mkdir(parents=True, exist_ok=True)
        self.stems.mkdir(parents=True, exist_ok=True)
        self.db = DB(data_dir / "mixr.db")
        self.analysis_pool = ThreadPoolExecutor(max_workers=max(1, min(3, (os.cpu_count() or 2) // 3)), thread_name_prefix="analysis")
        self.stem_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="stems")
        self.lyric_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="lyrics")


def read_tags(path: Path) -> dict:
    meta: dict[str, Any] = {"title": path.stem.replace("_", " ").title(), "artist": None, "album": None, "genre": None}
    try:
        import mutagen
        f = mutagen.File(str(path), easy=True)
        if f is not None:
            for k in ("title", "artist", "album", "genre"):
                v = f.get(k)
                if v:
                    meta[k] = str(v[0])
            if getattr(f, "info", None) and getattr(f.info, "length", None):
                meta["duration"] = float(f.info.length)
    except Exception:
        log.warning("tag read failed for %s", path.name)
    return meta


_BAD = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


def safe_name(name: str, limit: int = 120) -> str:
    """A Windows-safe file name (no reserved characters, no trailing dots/spaces)."""
    n = _BAD.sub("", name).strip().rstrip(". ")
    return (n[:limit].rstrip(". ") or "track")


def unique_path(folder: Path, stem: str, ext: str) -> Path:
    p = folder / f"{safe_name(stem)}{ext}"
    k = 2
    while p.exists():
        p = folder / f"{safe_name(stem)} ({k}){ext}"
        k += 1
    return p


def to_recycle_bin(path: Path) -> None:
    """Move a managed file to the system Trash or Recycle Bin on desktop."""
    if not path.exists():
        return
    if sys.platform == "darwin":
        from Foundation import NSFileManager, NSURL

        ok, _, error = NSFileManager.defaultManager().trashItemAtURL_resultingItemURL_error_(
            NSURL.fileURLWithPath_(str(path.absolute())), None, None
        )
        if not ok:
            raise OSError(str(error))
        return
    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes

        class SHFILEOPSTRUCTW(ctypes.Structure):
            _fields_ = [("hwnd", wintypes.HWND), ("wFunc", wintypes.UINT), ("pFrom", wintypes.LPCWSTR), ("pTo", wintypes.LPCWSTR),
                        ("fFlags", ctypes.c_ushort), ("fAnyOperationsAborted", wintypes.BOOL), ("hNameMappings", ctypes.c_void_p), ("lpszProgressTitle", wintypes.LPCWSTR)]
        FO_DELETE, FOF_SILENT, FOF_NOCONFIRMATION, FOF_ALLOWUNDO, FOF_NOERRORUI = 3, 0x4, 0x10, 0x40, 0x400
        op = SHFILEOPSTRUCTW(None, FO_DELETE, str(path.resolve()) + "\0", None, FOF_SILENT | FOF_NOCONFIRMATION | FOF_ALLOWUNDO | FOF_NOERRORUI, False, None, None)
        if ctypes.windll.shell32.SHFileOperationW(ctypes.byref(op)) == 0 and not path.exists():
            return
    path.unlink(missing_ok=True)


def sha1_of(path: Path) -> str:
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def create_app(data_dir: Optional[Path] = None) -> FastAPI:
    data = Path(data_dir or os.environ.get("MIXR_DATA") or Path(__file__).resolve().parent.parent / "data")
    S = State(data)
    app = FastAPI(title="MIXR AI")
    app.state.S = S
    app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])

    # Any track left 'analyzing' by a crash or restart gets requeued.
    def run_analysis(tid: int, force: bool = False) -> None:
        row = S.db.track(tid)
        if row is None:
            return
        if not force and row["analysis"] and row["analysis_version"] == an.ANALYSIS_VERSION:
            S.db.update_track(tid, status="ready", progress=1.0, stage="Cached")
            return
        S.db.update_track(tid, status="analyzing", progress=0.01, stage="Queued", error=None)

        def prog(f: float, stage: str) -> None:
            S.db.update_track(tid, progress=round(f, 3), stage=stage)

        try:
            vocal = S.stems / row["sha1"] / "vocals.flac"
            res = an.analyze_file(row["path"], tag_genre=row["genre"], progress=prog, vocal_stem_path=str(vocal) if vocal.exists() and row["stems_kind"] == "demucs" else None)
            old = json.loads(row["analysis"]) if row["analysis"] else None
            if old and old.get("user_corrected") and not force:
                res = an.regrid(res, bpm=old.get("bpm"), offset=(old.get("downbeats") or [None])[0])
            status = "ready" if not res.get("stages_failed") else ("partial" if res.get("bpm") else "failed")
            S.db.update_track(tid, analysis=res, analysis_version=an.ANALYSIS_VERSION, status=status, progress=1.0, stage="Done",
                              duration=res.get("duration"), genre=row["genre"] or res.get("genre"), error="; ".join(res.get("stages_failed") or []) or None)
        except Exception as e:
            log.exception("analysis failed for %s", tid)
            S.db.update_track(tid, status="failed", error=str(e)[:500], progress=1.0, stage="Failed")

    def queue_analysis(tid: int, force: bool = False) -> None:
        S.analysis_pool.submit(run_analysis, tid, force)

    for r in S.db.q("SELECT id FROM tracks WHERE status IN ('pending','analyzing')"):
        queue_analysis(r["id"])
    S.db.x("UPDATE tracks SET stems_status='none' WHERE stems_status='running'")

    def import_file(src: Path, filename: str, move: bool = False, folder: Optional[str] = None, metadata: Optional[dict] = None) -> dict:
        sha = sha1_of(src)
        meta = read_tags(src)
        if meta["title"] == src.stem.replace("_", " ").title():
            meta["title"] = Path(filename).stem.replace("_", " ").strip()
        if metadata:
            meta.update(metadata)
        with S.sync_lock:
            existing = S.db.track_by_sha(sha)
            if existing:  # identical audio: reuse the cached analysis
                if move:
                    src.unlink(missing_ok=True)
                if folder:  # added while viewing a playlist: put the existing song in it
                    S.lib_sync.link_into(existing["id"], folder)
                    S.lib_sync.scan()
                return {**S.db.track_json(existing, with_analysis=False), "duplicate": True}
            # Songs live in the music folder under their own names. Keep the scan out until the row exists.
            dest = unique_path(S.music / folder if folder else S.music, Path(filename).stem, Path(filename).suffix.lower())
            dest.parent.mkdir(parents=True, exist_ok=True)
            if move:
                shutil.move(str(src), dest)
            else:
                shutil.copyfile(src, dest)
            st_ = dest.stat()
            S.db.x("INSERT OR REPLACE INTO files (path, sha1, size, mtime) VALUES (?,?,?,?)", (str(dest), sha, st_.st_size, st_.st_mtime))
            tid = S.db.add_track(sha, str(dest), filename, meta)
            queue_analysis(tid)
            if folder:
                S.lib_sync.scan()
        return S.db.track_json(S.db.track(tid), with_analysis=False)

    # ---- music folder sync: File Explorer is a first-class way to manage the library
    S.sync_lock = threading.RLock()

    def prune_missing() -> int:
        n = 0
        for row in S.db.q("SELECT id, path, sha1 FROM tracks"):
            if row["path"] and not Path(row["path"]).exists():
                other = S.lib_sync.locations(row["sha1"]) if S.lib_sync.managed(row["path"]) else []
                if other:  # the song still lives in another folder: follow it
                    best = S.lib_sync._preferred(other)
                    S.db.update_track(row["id"], path=str(best), filename=best.name)
                    continue
                S.db.x("DELETE FROM playlist_tracks WHERE track_id=?", (row["id"],))
                S.db.x("DELETE FROM tracks WHERE id=?", (row["id"],))
                S.db.x("DELETE FROM lyrics WHERE track_id=?", (row["id"],))
                shutil.rmtree(S.stems / row["sha1"], ignore_errors=True)
                n += 1
        return n

    def migrate_to_music_folder() -> int:
        """Move songs from the old hash-named storage into the music folder as "Artist - Title.ext"."""
        n = 0
        # compare plain absolute paths: resolve() can follow redirections (junctions, app sandboxes) to another spelling
        lib = os.path.normcase(os.path.abspath(S.lib))
        for row in S.db.q("SELECT id, path, title, artist, filename FROM tracks"):
            p = Path(row["path"])
            try:
                if not p.exists() or os.path.normcase(os.path.abspath(p.parent)) != lib:
                    continue
            except OSError:
                continue
            title = (row["title"] or Path(row["filename"] or p.name).stem).strip()
            stem = f"{row['artist']} - {title}" if row["artist"] and row["artist"].lower() not in title.lower() else title
            dest = unique_path(S.music, stem, p.suffix.lower())
            try:
                shutil.move(str(p), dest)
                S.db.update_track(row["id"], path=str(dest), filename=dest.name)
                n += 1
            except OSError:
                log.exception("could not move %s to the music folder", p)
        return n

    def new_track(p: Path, sha: str) -> int:
        meta = read_tags(p)
        if meta.get("title") == p.stem.replace("_", " ").title():
            meta["title"] = p.stem.replace("_", " ").strip()
        tid = S.db.add_track(sha, str(p), p.name, meta)
        queue_analysis(tid)
        return tid

    # folders inside the music folder are playlists; see folders.py
    S.lib_sync = FolderLibrary(S.db, S.music, AUDIO_EXT, sha1_of, unique_path, safe_name, to_recycle_bin, new_track)
    S.lib_sync.lock = S.sync_lock

    def scan_music_folder() -> dict:
        """Follow File Explorer: new songs, removed songs, moved/renamed files, folders = playlists."""
        return S.lib_sync.scan()

    try:
        migrate_to_music_folder()
    except Exception:
        log.exception("music folder migration failed")
    try:
        S.lib_sync.adopt_legacy_playlists()  # playlists from before folders became folders
    except Exception:
        log.exception("playlist folder migration failed")

    def _snapshot() -> int:
        return S.lib_sync.snapshot()

    def _watch():
        last = None
        while True:
            try:
                snap = _snapshot()
                if snap != last:
                    r = scan_music_folder()
                    if r["added"] or r["removed"] or r["renamed"]:
                        log.info("music folder sync: %s", r)
                    # files still being copied are skipped this round; look again until the folder settles
                    if not r["pending"]:
                        last = snap
                time.sleep(3)
            except Exception:
                log.exception("music folder watcher")
                time.sleep(10)

    if os.environ.get("MIXR_WATCH_MUSIC", "1") == "1":
        threading.Thread(target=_watch, name="music-watch", daemon=True).start()

    @app.get("/api/library/folder")
    def library_folder():
        return {"path": str(S.music)}

    @app.post("/api/library/scan")
    def library_scan():
        return scan_music_folder()

    @app.post("/api/library/open")
    def library_open():
        """Open the music folder in the desktop file manager."""
        if sys.platform == "darwin":
            subprocess.run(["/usr/bin/open", str(S.music.absolute())], check=True)
        elif sys.platform == "win32":
            os.startfile(str(S.music))  # noqa: S606 - opens Explorer on the user's own folder
        else:
            raise HTTPException(501, "only on macOS and Windows")
        return {"ok": True, "path": str(S.music)}

    @app.post("/api/tracks/{tid}/reveal")
    def reveal(tid: int):
        """Show one song's file in Finder or Explorer."""
        row = get_row(tid)
        if sys.platform == "darwin":
            subprocess.run(["/usr/bin/open", "-R", str(Path(row["path"]).absolute())], check=True)
        elif sys.platform == "win32":
            subprocess.Popen(["explorer", "/select,", str(Path(row["path"]))])
        else:
            raise HTTPException(501, "only on macOS and Windows")
        return {"ok": True}

    @app.get("/api/health")
    def health():
        return {"ok": True, "demucs": st.demucs_available(), "ffmpeg": shutil.which("ffmpeg") is not None, "analysis_version": an.ANALYSIS_VERSION, "python": sys.version.split()[0]}

    @app.get("/api/tracks")
    def tracks():
        # a song whose file was deleted outside MIXR (e.g. in File Explorer) leaves the library too
        prune_missing()
        return S.db.all_tracks()

    @app.post("/api/tracks")
    async def upload(files: list[UploadFile], playlist_id: Optional[int] = None):
        folder = S.lib_sync._folder_of(playlist_id) if playlist_id else None
        out = []
        tmp = S.data / "incoming"
        tmp.mkdir(exist_ok=True)
        for uf in files:
            name = Path(uf.filename or "track").name
            if Path(name).suffix.lower() not in AUDIO_EXT:
                out.append({"filename": name, "error": "unsupported file type"})
                continue
            t = tmp / f"{time.time_ns()}_{name}"
            with open(t, "wb") as f:
                while chunk := await uf.read(1 << 20):
                    f.write(chunk)
            out.append(import_file(t, name, move=True, folder=folder))
        return out

    @app.post("/api/demo")
    def demo():
        from .demo import write_all
        paths = write_all(S.data / "demo_tracks")
        res = []
        for p in paths:
            r = import_file(p, p.name)
            truth = json.loads(Path(str(p).replace(".wav", ".truth.json")).read_text())
            S.db.update_track(r["id"], title=truth.get("name"), artist="MIXR Demo", genre=truth.get("genre"))
            res.append(r)
        return res

    def get_row(tid: int):
        row = S.db.track(tid)
        if row is None:
            raise HTTPException(404, "track not found")
        return row

    @app.get("/api/tracks/{tid}")
    def track(tid: int):
        return S.db.track_json(get_row(tid))

    @app.patch("/api/tracks/{tid}")
    def edit_track(tid: int, body: dict = Body(...)):
        get_row(tid)
        allowed = {k: v for k, v in body.items() if k in ("title", "artist", "album", "genre", "rating", "cues")}
        S.db.update_track(tid, **allowed)
        return S.db.track_json(get_row(tid))

    @app.delete("/api/tracks/{tid}")
    def delete_track(tid: int):
        row = get_row(tid)
        p = Path(row["path"])
        # Move every managed copy to the Trash before removing the track record.
        with S.sync_lock:
            if S.lib_sync.managed(p):
                S.lib_sync.delete_track_files(row["sha1"])
                to_recycle_bin(p)
            else:
                p.unlink(missing_ok=True)
            S.db.x("DELETE FROM playlist_tracks WHERE track_id=?", (tid,))
            S.db.x("DELETE FROM tracks WHERE id=?", (tid,))
            S.db.x("DELETE FROM lyrics WHERE track_id=?", (tid,))
        shutil.rmtree(S.stems / row["sha1"], ignore_errors=True)
        return {"ok": True}

    @app.get("/api/tracks/{tid}/audio")
    def audio(tid: int):
        row = get_row(tid)
        return FileResponse(row["path"], headers={"Cache-Control": "max-age=31536000, immutable"})

    @app.post("/api/tracks/{tid}/analyze")
    def analyze(tid: int, force: bool = True):
        get_row(tid)
        S.db.update_track(tid, status="pending", progress=0, stage="Queued")
        queue_analysis(tid, force)
        return {"queued": True}

    @app.patch("/api/tracks/{tid}/analysis")
    def correct(tid: int, body: dict = Body(...)):
        """Manual corrections: bpm, first downbeat time, downbeat shift (beats), meter, key (camelot or name)."""
        row = get_row(tid)
        a = json.loads(row["analysis"]) if row["analysis"] else None
        if not a:
            raise HTTPException(409, "track has no analysis yet")
        if any(k in body for k in ("bpm", "offset", "downbeat_shift", "time_signature")):
            a = an.regrid(a, bpm=body.get("bpm"), offset=body.get("offset"), downbeat_shift=body.get("downbeat_shift"), time_signature=body.get("time_signature"))
        if "key" in body and body["key"]:
            k = str(body["key"]).strip()
            rev = {v: (n, "major") for n, v in an.CAMELOT_MAJOR.items()} | {v: (n, "minor") for n, v in an.CAMELOT_MINOR.items()}
            if k.upper() in rev:
                note, mode = rev[k.upper()]
            else:
                parts = k.replace("m", " minor").split() if k.endswith("m") and " " not in k else k.split()
                note = parts[0][0].upper() + parts[0][1:]
                mode = "minor" if len(parts) > 1 and parts[1].lower().startswith("min") else "major"
                if note not in an.NOTES:
                    raise HTTPException(400, "unknown key")
            a["key"] = {"name": f"{note} {mode}", "note": note, "mode": mode, "camelot": an.camelot(note, mode), "confidence": 1.0}
            a["user_corrected"] = True
        S.db.update_track(tid, analysis=a)
        return S.db.track_json(get_row(tid))

    # ---- stems
    def run_stems(tid: int, prefer: str) -> None:
        row = S.db.track(tid)
        out = S.stems / row["sha1"]
        try:
            kind = st.separate(row["path"], out, lambda f: S.db.update_track(tid, stems_progress=round(f, 3)), prefer=prefer)
            S.db.update_track(tid, stems_status="ready", stems_kind=kind, stems_progress=1.0)
            if kind == "demucs" and row["analysis"]:
                a = json.loads(row["analysis"])
                import librosa
                vs, _ = librosa.load(str(out / "vocals.flac"), sr=an.SR, mono=True)
                a["vocal_curve"] = an.vocal_activity(None, None, __import__("numpy").array(a.get("downbeats") or []), a["duration"], vocal_stem=vs)  # type: ignore[arg-type]
                a["vocal_source"] = "stem"
                S.db.update_track(tid, analysis=a)
        except Exception as e:
            log.exception("stem separation failed")
            S.db.update_track(tid, stems_status="failed", error=f"stems: {e}"[:500])

    @app.post("/api/tracks/{tid}/stems")
    def make_stems(tid: int, prefer: str = "auto"):
        row = get_row(tid)
        if row["stems_status"] in ("running", "queued"):
            return {"status": row["stems_status"]}
        if row["stems_status"] == "ready" and prefer == "auto":
            return {"status": "ready", "kind": row["stems_kind"]}
        S.db.update_track(tid, stems_status="running", stems_progress=0.0)
        S.stem_pool.submit(run_stems, tid, prefer)
        return {"status": "running"}

    @app.get("/api/tracks/{tid}/stems/{name}")
    def stem(tid: int, name: str):
        row = get_row(tid)
        if name not in st.STEMS:
            raise HTTPException(404)
        p = S.stems / row["sha1"] / f"{name}.flac"
        if not p.exists():
            raise HTTPException(404, "stems not separated")
        return FileResponse(p)

    # ---- lyrics: word-level transcription on this computer (faster-whisper)
    def lyric_row(tid: int) -> dict:
        r = S.db.q("SELECT * FROM lyrics WHERE track_id=?", (tid,))
        if not r:
            return {"status": "none", "progress": 0}
        r = r[0]
        return {"status": r["status"], "progress": r["progress"], "error": r["error"], "data": json.loads(r["data"]) if r["data"] else None}

    def set_lyrics(tid: int, **kw):
        cur = S.db.q("SELECT track_id FROM lyrics WHERE track_id=?", (tid,))
        kw["updated"] = time.time()
        if cur:
            S.db.x("UPDATE lyrics SET " + ", ".join(f"{k}=?" for k in kw) + " WHERE track_id=?", (*kw.values(), tid))
        else:
            kw.setdefault("status", "queued"); kw.setdefault("progress", 0.0)
            S.db.x("INSERT INTO lyrics (track_id, " + ", ".join(kw) + ") VALUES (?, " + ", ".join("?" for _ in kw) + ")", (tid, *kw.values()))

    def run_lyrics(tid: int, model: str):
        try:
            row = get_row(tid)
            set_lyrics(tid, status="running", progress=0.0, error=None)
            last = [0.0]
            def prog(x: float):
                if x - last[0] > 0.03:
                    last[0] = x; set_lyrics(tid, progress=round(x, 3))
            data = ly.transcribe(Path(row["path"]), Path(os.environ.get("MIXR_MODELS") or (S.data / "models")), model, vocals=ly.vocal_source(S.stems / row["sha1"]), progress=prog, duration=row["duration"])
            set_lyrics(tid, status="ready", progress=1.0, data=json.dumps(data))
        except Exception as e:  # noqa: BLE001
            log.exception("lyrics failed")
            set_lyrics(tid, status="failed", error=str(e))

    # transcriptions cut off by closing the app pick up again on the next start
    for r in S.db.q("SELECT track_id FROM lyrics WHERE status IN ('queued', 'running')"):
        if ly.available() and S.db.track(r["track_id"]):
            set_lyrics(r["track_id"], status="queued", progress=0.0)
            S.lyric_pool.submit(run_lyrics, r["track_id"], ly.DEFAULT_MODEL)
        else:
            S.db.x("DELETE FROM lyrics WHERE track_id=?", (r["track_id"],))

    @app.get("/api/lyrics/status")
    def lyrics_status():
        return {"available": ly.available(), "model": ly.DEFAULT_MODEL}

    @app.get("/api/tracks/{tid}/lyrics")
    def get_lyrics(tid: int):
        get_row(tid)
        return lyric_row(tid)

    @app.post("/api/tracks/{tid}/lyrics")
    def make_lyrics(tid: int, model: str = ly.DEFAULT_MODEL, force: bool = False):
        get_row(tid)
        if not ly.available():
            raise HTTPException(501, "lyrics transcription is not installed")
        cur = lyric_row(tid)
        if cur["status"] in ("queued", "running") or (cur["status"] == "ready" and not force):
            return cur
        set_lyrics(tid, status="queued", progress=0.0, error=None)
        S.lyric_pool.submit(run_lyrics, tid, model)
        return lyric_row(tid)

    @app.put("/api/tracks/{tid}/lyrics")
    def put_lyrics(tid: int, body: dict = Body(...)):
        """User corrections: replace words (each {w, start, end, p})."""
        get_row(tid)
        words = [{"w": str(w["w"]), "start": float(w["start"]), "end": float(w["end"]), "p": float(w.get("p", 1.0))} for w in body.get("words", [])]
        prev = lyric_row(tid).get("data") or {}
        set_lyrics(tid, status="ready", progress=1.0, error=None, data=json.dumps({**prev, "words": sorted(words, key=lambda x: x["start"]), "edited": True}))
        return lyric_row(tid)

    # ---- crowd song requests (guest page runs on its own LAN-facing server)
    R = song_requests.Requests(S.db)
    R.host = os.environ.get("MIXR_REQUESTS_HOST", "0.0.0.0")
    app.state.requests = R
    song_requests.mount_dj_api(app, R)
    if R.accepting and os.environ.get("MIXR_REQUESTS_AUTOSTART", "1") == "1":
        try:  # keep the same link working after a restart
            R.start()
        except Exception:
            log.exception("could not start the request page")

    # ---- playlists
    spotify_import.mount(app, S, import_file)

    @app.get("/api/playlists")
    def playlists():
        return S.db.playlists()

    @app.post("/api/playlists")
    def new_playlist(body: dict = Body(...)):
        """A new playlist is a new folder in the music folder; its songs are hard-linked in."""
        pid = S.lib_sync.create_playlist(body.get("name") or "New playlist", [int(t) for t in body.get("track_ids") or []])
        return {"id": pid}

    @app.put("/api/playlists/{pid}")
    def put_playlist(pid: int, body: dict = Body(...)):
        if "name" in body and body["name"]:
            S.lib_sync.rename(pid, body["name"])
        if "track_ids" in body:
            S.lib_sync.set_tracks(pid, [int(t) for t in body["track_ids"]])
        # add / remove apply to the CURRENT order on the server, so they never undo a reorder made a moment ago
        if body.get("add") or body.get("remove"):
            with S.sync_lock:
                cur = [r["track_id"] for r in S.db.q("SELECT track_id FROM playlist_tracks WHERE playlist_id=? ORDER BY pos", (pid,))]
                rm = {int(t) for t in body.get("remove") or []}
                new = [t for t in cur if t not in rm] + [int(t) for t in body.get("add") or [] if int(t) not in cur]
                S.lib_sync.set_tracks(pid, new)
        return {"ok": True}

    @app.delete("/api/playlists/{pid}")
    def del_playlist(pid: int):
        """Deletes the playlist's folder. Songs only in it move to the top of the music folder."""
        S.lib_sync.delete_playlist(pid)
        return {"ok": True}

    # ---- saved sets / transition presets / style presets
    @app.get("/api/docs/{kind}")
    def docs(kind: str):
        return S.db.docs(kind)

    @app.post("/api/docs/{kind}")
    def new_doc(kind: str, body: dict = Body(...)):
        did = S.db.x("INSERT INTO docs (kind,name,data,created) VALUES (?,?,?,?)", (kind, body.get("name") or kind, json.dumps(body.get("data")), time.time()))
        return {"id": did}

    @app.delete("/api/docs/{kind}/{did}")
    def del_doc(kind: str, did: int):
        S.db.x("DELETE FROM docs WHERE id=? AND kind=?", (did, kind))
        return {"ok": True}

    dist = Path(os.environ["MIXR_UI_DIR"]) if os.environ.get("MIXR_UI_DIR") else Path(__file__).resolve().parent.parent.parent / "frontend" / "dist"
    if dist.exists():
        app.mount("/", StaticFiles(directory=dist, html=True), name="ui")
    else:
        @app.get("/")
        def root():
            return JSONResponse({"mixr": "backend running", "ui": "start the frontend dev server (npm run dev) or build it"})

    return app


def __getattr__(name: str):
    # `uvicorn mixr.main:app` builds the app lazily, so importing this module (desktop entry point,
    # tests) does not create a data folder or start analysis workers as a side effect.
    if name == "app":
        global app
        app = create_app()
        return app
    raise AttributeError(name)
