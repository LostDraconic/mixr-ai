"""Two-way sync between the music folder and MIXR's library and playlists.

    Music\\MIXR AI\\                 <- every song in here (any depth) is in the library
        Song - Artist.mp3          <- not in any playlist
        HOUSE\\                     <- a folder is a playlist ("HOUSE")
            Lady - Modjo.mp3
        Gym\\
            Lady - Modjo.mp3       <- the same song in a second playlist (a hard link: no extra disk space)

A song is identified by its audio content (SHA-1), so the same song in several folders is ONE song in
several playlists. Explorer and MIXR do the same things in the same way:

    Explorer                                  MIXR
    make a folder                             new playlist           -> a folder is created
    copy a song into a folder                 add a song to a playlist -> a hard link is created there
    delete a song from a folder               remove from playlist   -> that file goes; if it was the song's
                                                                       last copy it moves to the top folder
    rename a folder                           rename the playlist    -> the folder is renamed
    delete a folder                           delete the playlist    -> songs only in it move to the top folder
    delete every copy of a song               delete the song        -> its files go to the Recycle Bin
"""
from __future__ import annotations

import logging
import os
import shutil
import threading
import time
from pathlib import Path
from typing import Callable, Optional

log = logging.getLogger("mixr.folders")

SKIP_DIRS = {"$recycle.bin", "system volume information"}


class FolderLibrary:
    def __init__(self, db, music: Path, audio_ext: set[str], sha1_of: Callable[[Path], str], unique_path: Callable[[Path, str, str], Path],
                 safe_name: Callable[[str], str], recycle: Callable[[Path], None], new_track: Callable[[Path, str], int]):
        self.db = db
        self.music = music
        self.ext = audio_ext
        self.sha1_of = sha1_of
        self.unique_path = unique_path
        self.safe_name = safe_name
        self.recycle = recycle
        self.new_track = new_track  # (path, sha) -> track id (reads tags, queues analysis)
        self.lock = threading.RLock()

    # ------------------------------------------------------------------ helpers
    def _norm(self, p: Path | str) -> str:
        return os.path.normcase(os.path.abspath(str(p)))

    def managed(self, p: Path | str) -> bool:
        return self._norm(p).startswith(self._norm(self.music) + os.sep)

    def rel_dir(self, p: Path) -> str:
        """Folder of a file relative to the music folder ('' = top level), with forward slashes."""
        r = os.path.relpath(os.path.abspath(p.parent), os.path.abspath(self.music))
        return "" if r == "." else r.replace(os.sep, "/")

    @staticmethod
    def playlist_name(rel: str) -> str:
        return rel.replace("/", " / ")

    def _dirs_and_files(self) -> tuple[set[str], list[Path]]:
        dirs: set[str] = set(); files: list[Path] = []
        for root, dnames, fnames in os.walk(self.music):
            dnames[:] = [d for d in dnames if not d.startswith((".", "~", "$")) and d.lower() not in SKIP_DIRS]
            rel = os.path.relpath(root, self.music)
            if rel != ".":
                dirs.add(rel.replace(os.sep, "/"))
            for f in fnames:
                if Path(f).suffix.lower() in self.ext and not f.startswith(("~", ".")):
                    files.append(Path(root) / f)
        return dirs, files

    def locations(self, sha: str) -> list[Path]:
        return [Path(r["path"]) for r in self.db.q("SELECT path FROM files WHERE sha1=?", (sha,)) if Path(r["path"]).exists()]

    def _preferred(self, paths: list[Path]) -> Path:
        # top-level copy first, then the shortest path: stable and predictable
        return sorted(paths, key=lambda p: (self.rel_dir(p) != "", len(str(p)), str(p).lower()))[0]

    def snapshot(self) -> int:
        """Cheap fingerprint of the folder tree (names, sizes, times) to know when to rescan."""
        h = 0
        try:
            for root, dnames, fnames in os.walk(self.music):
                h = hash((h, root, len(dnames)))
                for f in fnames:
                    if Path(f).suffix.lower() in self.ext:
                        st = os.stat(os.path.join(root, f))
                        h = hash((h, f, st.st_size, int(st.st_mtime)))
        except OSError:
            pass
        return h

    # ------------------------------------------------------------------ Explorer -> MIXR
    def scan(self) -> dict:
        with self.lock:
            dirs, found = self._dirs_and_files()
            cache = {self._norm(r["path"]): r for r in self.db.q("SELECT * FROM files")}
            now = time.time()
            seen: dict[str, tuple[Path, str]] = {}
            pending = 0
            for p in found:
                try:
                    st = p.stat()
                except OSError:
                    continue
                key = self._norm(p)
                c = cache.get(key)
                if c and c["size"] == st.st_size and abs(c["mtime"] - st.st_mtime) < 1e-3:
                    seen[key] = (p, c["sha1"]); continue
                if now - st.st_mtime < 2 or st.st_size == 0:  # still being copied in: look again next round
                    pending += 1
                    if c:
                        seen[key] = (p, c["sha1"])
                    continue
                try:
                    sha = self.sha1_of(p)
                except OSError:
                    continue
                seen[key] = (p, sha)
                self.db.x("INSERT OR REPLACE INTO files (path, sha1, size, mtime) VALUES (?,?,?,?)", (str(p), sha, st.st_size, st.st_mtime))
            for key, r in cache.items():
                if key not in seen:
                    self.db.x("DELETE FROM files WHERE path=?", (r["path"],))

            by_sha: dict[str, list[Path]] = {}
            for p, sha in seen.values():
                by_sha.setdefault(sha, []).append(p)

            added = removed = moved = 0
            tracks = {r["sha1"]: r for r in self.db.q("SELECT id, sha1, path FROM tracks")}
            for sha, paths in by_sha.items():
                if sha not in tracks:
                    self.new_track(self._preferred(paths), sha); added += 1
            for sha, r in tracks.items():
                if not r["path"] or not self.managed(r["path"]):
                    continue  # demo tracks and other files outside the music folder
                paths = by_sha.get(sha)
                if paths:
                    if self._norm(r["path"]) not in {self._norm(p) for p in paths}:
                        best = self._preferred(paths)
                        self.db.update_track(r["id"], path=str(best), filename=best.name); moved += 1
                elif not Path(r["path"]).exists() and not any(p for p in [r["path"]] if os.path.exists(p)):
                    self._forget_track(r["id"], sha); removed += 1

            # folders are playlists
            tid_of = {r["sha1"]: r["id"] for r in self.db.q("SELECT id, sha1 FROM tracks")}
            members: dict[str, list[tuple[str, int]]] = {d: [] for d in dirs}
            for p, sha in seen.values():
                d = self.rel_dir(p)
                if d and d in members and sha in tid_of:
                    members[d].append((p.name.lower(), tid_of[sha]))
            existing = {r["folder"]: r for r in self.db.q("SELECT * FROM playlists WHERE folder IS NOT NULL")}
            for d in dirs:
                if d not in existing:
                    pid = self.db.x("INSERT INTO playlists (name, created, folder) VALUES (?,?,?)", (self.playlist_name(d), time.time(), d))
                    existing[d] = {"id": pid, "folder": d, "name": self.playlist_name(d)}
            for d, r in existing.items():
                if d not in dirs:
                    self.db.x("DELETE FROM playlist_tracks WHERE playlist_id=?", (r["id"],))
                    self.db.x("DELETE FROM playlists WHERE id=?", (r["id"],))
                    continue
                want = list(dict.fromkeys(t for _, t in sorted(members.get(d, []))))
                cur = [x["track_id"] for x in self.db.q("SELECT track_id FROM playlist_tracks WHERE playlist_id=? ORDER BY pos", (r["id"],))]
                order = [t for t in cur if t in want] + [t for t in want if t not in cur]  # keep the user's order, append new songs
                if order != cur:
                    self.db.set_playlist_tracks(r["id"], order)
        return {"added": added, "removed": removed, "renamed": moved, "pending": pending}

    def _forget_track(self, tid: int, sha: str) -> None:
        self.db.x("DELETE FROM playlist_tracks WHERE track_id=?", (tid,))
        self.db.x("DELETE FROM tracks WHERE id=?", (tid,))
        self.db.x("DELETE FROM lyrics WHERE track_id=?", (tid,))
        self.db.x("DELETE FROM files WHERE sha1=?", (sha,))

    # ------------------------------------------------------------------ MIXR -> Explorer
    def _folder_of(self, pid: int) -> Optional[str]:
        r = self.db.q("SELECT folder FROM playlists WHERE id=?", (pid,))
        return r[0]["folder"] if r else None

    def _track(self, tid: int):
        r = self.db.q("SELECT id, sha1, path, filename FROM tracks WHERE id=?", (tid,))
        return r[0] if r else None

    def _files_in(self, sha: str, rel: str) -> list[Path]:
        return [p for p in self.locations(sha) if self.rel_dir(p) == rel]

    def link_into(self, tid: int, rel: str) -> Optional[Path]:
        """Put a song into a folder: a hard link (same file, no extra space); a copy if linking is impossible."""
        t = self._track(tid)
        if not t:
            return None
        if self._files_in(t["sha1"], rel):
            return None  # already there
        src = next(iter(self.locations(t["sha1"])), None) or (Path(t["path"]) if t["path"] and Path(t["path"]).exists() else None)
        if src is None:
            return None
        folder = self.music / rel if rel else self.music
        folder.mkdir(parents=True, exist_ok=True)
        dst = self.unique_path(folder, src.stem, src.suffix.lower())
        try:
            os.link(src, dst)
        except OSError:
            shutil.copy2(src, dst)
        st = dst.stat()
        self.db.x("INSERT OR REPLACE INTO files (path, sha1, size, mtime) VALUES (?,?,?,?)", (str(dst), t["sha1"], st.st_size, st.st_mtime))
        return dst

    def remove_from(self, tid: int, rel: str) -> None:
        """Take a song out of a folder. If that was its last copy, it moves to the top folder (stays in the library)."""
        t = self._track(tid)
        if not t:
            return
        here = self._files_in(t["sha1"], rel)
        elsewhere = [p for p in self.locations(t["sha1"]) if self.rel_dir(p) != rel]
        for i, p in enumerate(here):
            if elsewhere or i < len(here) - 1:
                p.unlink(missing_ok=True)  # another name for the same file remains
            else:
                dst = self.unique_path(self.music, p.stem, p.suffix.lower())
                shutil.move(str(p), dst)
            self.db.x("DELETE FROM files WHERE path=?", (str(p),))

    def create_playlist(self, name: str, track_ids: list[int]) -> int:
        with self.lock:
            base = self.safe_name(name or "New playlist")
            rel = base; k = 2
            while (self.music / rel).exists():
                rel = f"{base} ({k})"; k += 1
            (self.music / rel).mkdir(parents=True)
            for tid in track_ids:
                self.link_into(tid, rel)
            self.scan()
            pid = self.db.q("SELECT id FROM playlists WHERE folder=?", (rel,))[0]["id"]
            if track_ids:
                self.set_order(pid, track_ids)
            return pid

    def set_order(self, pid: int, track_ids: list[int]) -> None:
        cur = {x["track_id"] for x in self.db.q("SELECT track_id FROM playlist_tracks WHERE playlist_id=?", (pid,))}
        order = [t for t in dict.fromkeys(track_ids) if t in cur]
        self.db.set_playlist_tracks(pid, order + [t for t in cur if t not in order])

    def set_tracks(self, pid: int, track_ids: list[int]) -> None:
        """The playlist becomes exactly these songs in this order: links are added or removed on disk."""
        with self.lock:
            rel = self._folder_of(pid)
            if rel is None:
                self.db.set_playlist_tracks(pid, track_ids)
                return
            cur = [x["track_id"] for x in self.db.q("SELECT track_id FROM playlist_tracks WHERE playlist_id=? ORDER BY pos", (pid,))]
            want = list(dict.fromkeys(int(t) for t in track_ids))
            for t in want:
                if t not in cur:
                    self.link_into(t, rel)
            for t in cur:
                if t not in want:
                    self.remove_from(t, rel)
            self.scan()
            self.set_order(pid, want)

    def rename(self, pid: int, name: str) -> None:
        with self.lock:
            rel = self._folder_of(pid)
            if rel is None:
                self.db.x("UPDATE playlists SET name=? WHERE id=?", (name, pid))
                return
            parent = rel.rsplit("/", 1)[0] if "/" in rel else ""
            base = self.safe_name(name); new = f"{parent}/{base}" if parent else base; k = 2
            while (self.music / new).exists() and new.lower() != rel.lower():
                new = f"{parent}/{base} ({k})" if parent else f"{base} ({k})"; k += 1
            os.rename(self.music / rel, self.music / new)
            self.db.x("UPDATE playlists SET folder=?, name=? WHERE id=?", (new, self.playlist_name(new), pid))
            for r in self.db.q("SELECT id, folder FROM playlists WHERE folder LIKE ?", (rel + "/%",)):  # nested playlists move along
                nf = new + r["folder"][len(rel):]
                self.db.x("UPDATE playlists SET folder=?, name=? WHERE id=?", (nf, self.playlist_name(nf), r["id"]))
            self.db.x("DELETE FROM files")  # paths changed: rehash lazily on the next scan (cheap: size/mtime cache)
            self.scan()

    def delete_playlist(self, pid: int) -> None:
        """Delete a playlist folder. Songs that only lived in it move to the top folder; nothing leaves the library."""
        with self.lock:
            rel = self._folder_of(pid)
            if rel is None:
                self.db.x("DELETE FROM playlist_tracks WHERE playlist_id=?", (pid,))
                self.db.x("DELETE FROM playlists WHERE id=?", (pid,))
                return
            root = self.music / rel
            for r in self.db.q("SELECT path, sha1 FROM files"):
                p = Path(r["path"])
                if not self._norm(p).startswith(self._norm(root) + os.sep) or not p.exists():
                    continue
                others = [x for x in self.locations(r["sha1"]) if not self._norm(x).startswith(self._norm(root) + os.sep)]
                if others:
                    p.unlink(missing_ok=True)
                else:
                    shutil.move(str(p), self.unique_path(self.music, p.stem, p.suffix.lower()))
                self.db.x("DELETE FROM files WHERE path=?", (str(p),))
            if root.exists():
                leftovers = any(root.rglob("*"))
                if leftovers:
                    self.recycle(root)  # only non-audio files are left (cover art, notes): Recycle Bin, not gone
                else:
                    shutil.rmtree(root, ignore_errors=True)
            self.scan()

    def delete_track_files(self, sha: str) -> None:
        """Delete a song everywhere it appears (Recycle Bin)."""
        for p in self.locations(sha):
            self.recycle(p)
        self.db.x("DELETE FROM files WHERE sha1=?", (sha,))

    def adopt_legacy_playlists(self) -> int:
        """Playlists made before folders existed become folders (songs hard-linked in)."""
        n = 0
        for r in self.db.q("SELECT * FROM playlists WHERE folder IS NULL"):
            ids = [x["track_id"] for x in self.db.q("SELECT track_id FROM playlist_tracks WHERE playlist_id=? ORDER BY pos", (r["id"],))]
            base = self.safe_name(r["name"] or "Playlist"); rel = base; k = 2
            while (self.music / rel).exists():
                rel = f"{base} ({k})"; k += 1
            (self.music / rel).mkdir(parents=True)
            self.db.x("UPDATE playlists SET folder=?, name=? WHERE id=?", (rel, self.playlist_name(rel), r["id"]))
            for t in ids:
                tr = self._track(t)
                if tr and tr["path"] and self.managed(tr["path"]):
                    self.link_into(t, rel)
            n += 1
        return n
