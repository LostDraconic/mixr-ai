"""SQLite persistence: tracks + cached analysis, playlists, saved sets and transition presets."""
from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Optional

SCHEMA = """
CREATE TABLE IF NOT EXISTS tracks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sha1 TEXT UNIQUE NOT NULL,
  path TEXT NOT NULL,
  filename TEXT NOT NULL,
  title TEXT, artist TEXT, album TEXT, genre TEXT,
  duration REAL,
  added REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  progress REAL NOT NULL DEFAULT 0,
  stage TEXT,
  error TEXT,
  analysis TEXT,
  analysis_version INTEGER,
  stems_status TEXT NOT NULL DEFAULT 'none',
  stems_kind TEXT,
  stems_progress REAL NOT NULL DEFAULT 0,
  rating INTEGER NOT NULL DEFAULT 0,
  cues TEXT
);
CREATE TABLE IF NOT EXISTS playlists (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, created REAL NOT NULL);
CREATE TABLE IF NOT EXISTS playlist_tracks (playlist_id INTEGER NOT NULL, track_id INTEGER NOT NULL, pos INTEGER NOT NULL,
  PRIMARY KEY (playlist_id, pos), FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS spotify_imports (spotify_id TEXT PRIMARY KEY, playlist_id INTEGER NOT NULL
  REFERENCES playlists(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, sha1 TEXT NOT NULL, size INTEGER, mtime REAL);
CREATE INDEX IF NOT EXISTS files_sha1 ON files (sha1);
CREATE TABLE IF NOT EXISTS lyrics (track_id INTEGER PRIMARY KEY, status TEXT NOT NULL, progress REAL NOT NULL DEFAULT 0, error TEXT, data TEXT, updated REAL NOT NULL);
CREATE TABLE IF NOT EXISTS docs (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, name TEXT NOT NULL, data TEXT NOT NULL, created REAL NOT NULL);
"""

TRACK_COLS = ["id", "sha1", "filename", "title", "artist", "album", "genre", "duration", "added", "status", "progress", "stage", "error",
              "analysis_version", "stems_status", "stems_kind", "stems_progress", "rating", "cues", "source_url", "license_url"]


class DB:
    def __init__(self, path: Path):
        self.path = path
        self.lock = threading.RLock()
        self.conn = sqlite3.connect(str(path), check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute("PRAGMA foreign_keys=ON")
        self.conn.executescript(SCHEMA)
        cols = {r[1] for r in self.conn.execute("PRAGMA table_info(playlists)")}
        if "folder" not in cols:  # playlists are folders in the music folder (relative path)
            self.conn.execute("ALTER TABLE playlists ADD COLUMN folder TEXT")
        track_cols = {r[1] for r in self.conn.execute("PRAGMA table_info(tracks)")}
        for col in ("source_url", "license_url"):
            if col not in track_cols:
                self.conn.execute(f"ALTER TABLE tracks ADD COLUMN {col} TEXT")
        self.conn.commit()

    def q(self, sql: str, args: tuple = ()) -> list[sqlite3.Row]:
        with self.lock:
            return self.conn.execute(sql, args).fetchall()

    def x(self, sql: str, args: tuple = ()) -> int:
        with self.lock:
            cur = self.conn.execute(sql, args)
            self.conn.commit()
            return cur.lastrowid

    # ---- tracks
    def track_by_sha(self, sha1: str) -> Optional[sqlite3.Row]:
        r = self.q("SELECT * FROM tracks WHERE sha1=?", (sha1,))
        return r[0] if r else None

    def track(self, tid: int) -> Optional[sqlite3.Row]:
        r = self.q("SELECT * FROM tracks WHERE id=?", (tid,))
        return r[0] if r else None

    def add_track(self, sha1: str, path: str, filename: str, meta: dict) -> int:
        return self.x(
            "INSERT INTO tracks (sha1,path,filename,title,artist,album,genre,duration,added,source_url,license_url) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            (sha1, path, filename, meta.get("title"), meta.get("artist"), meta.get("album"), meta.get("genre"), meta.get("duration"),
             time.time(), meta.get("source_url"), meta.get("license_url")),
        )

    def update_track(self, tid: int, **fields: Any) -> None:
        if not fields:
            return
        keys = ", ".join(f"{k}=?" for k in fields)
        vals = tuple(json.dumps(v) if k in ("analysis", "cues") and v is not None and not isinstance(v, str) else v for k, v in fields.items())
        self.x(f"UPDATE tracks SET {keys} WHERE id=?", (*vals, tid))

    def track_json(self, row: sqlite3.Row, with_analysis: bool = True) -> dict:
        d = {k: row[k] for k in TRACK_COLS}
        d["cues"] = json.loads(row["cues"]) if row["cues"] else []
        d["analysis"] = json.loads(row["analysis"]) if with_analysis and row["analysis"] else None
        return d

    def all_tracks(self) -> list[dict]:
        return [self.track_json(r) for r in self.q("SELECT * FROM tracks ORDER BY added DESC, id DESC")]

    # ---- playlists
    def playlists(self) -> list[dict]:
        out = []
        for p in self.q("SELECT * FROM playlists ORDER BY name COLLATE NOCASE"):
            ids = [r["track_id"] for r in self.q("SELECT track_id FROM playlist_tracks WHERE playlist_id=? ORDER BY pos", (p["id"],))]
            out.append({"id": p["id"], "name": p["name"], "track_ids": ids, "folder": p["folder"]})
        return out

    def set_playlist_tracks(self, pid: int, ids: list[int]) -> None:
        with self.lock:
            self.conn.execute("DELETE FROM playlist_tracks WHERE playlist_id=?", (pid,))
            self.conn.executemany("INSERT INTO playlist_tracks (playlist_id, track_id, pos) VALUES (?,?,?)", [(pid, t, i) for i, t in enumerate(ids)])
            self.conn.commit()

    # ---- generic documents (saved sets, transition presets, style presets)
    def docs(self, kind: str) -> list[dict]:
        return [{"id": r["id"], "name": r["name"], "data": json.loads(r["data"]), "created": r["created"]} for r in self.q("SELECT * FROM docs WHERE kind=? ORDER BY created DESC", (kind,))]
