"""Read Spotify song and playlist metadata and find separately licensed Jamendo recordings."""
from __future__ import annotations

import json
import logging
import re
import ssl
import time
import unicodedata
from base64 import b64decode
from dataclasses import dataclass, replace
from http.client import HTTPException as NetworkError
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, HTTPSHandler, Request, build_opener

import certifi
import mutagen

log = logging.getLogger("mixr.playlist_sources")
MAX_ITEMS = 200
MAX_AUDIO_BYTES = 50 * 1024 * 1024
PAGE_SIZE = 50
PUBLIC_ITEMS = 100


class SourceError(Exception):
    """A provider failure safe to show in the import dialog."""


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None  # credentials and downloads stay on the explicitly selected hosts


def _provider_opener():
    # The frozen desktop backend cannot assume that a system OpenSSL CA file exists.
    context = ssl.create_default_context()
    context.load_verify_locations(cafile=certifi.where())
    return build_opener(NoRedirect(), HTTPSHandler(context=context))


def spotify_link_id(url: str, kind: str) -> str | None:
    try:
        parsed = urlsplit(url.strip())
    except ValueError:
        return None
    if parsed.scheme != "https" or parsed.netloc.lower() != "open.spotify.com":
        return None
    match = re.fullmatch(r"/(?:intl-[a-zA-Z-]+/)?(playlist|track)/([A-Za-z0-9]{22})/?", parsed.path)
    return match[2] if match and match[1] == kind else None


def _json(request: Request, provider: str) -> dict:
    try:
        with _provider_opener().open(request, timeout=12) as response:
            size = 2 * 1024 * 1024
            data = response.read(size + 1)
            if len(data) <= size:
                body = json.loads(data)
                if isinstance(body, dict):
                    return body
    except HTTPError as err:
        status = err.code
        err.close()
        if status == 429:
            raise SourceError(f"{provider} is limiting requests. Try again later.") from None
        if provider == "Spotify" and status in (403, 404):
            raise SourceError("Spotify couldn't open this playlist. Sign in as its owner or collaborator.") from None
        if status in (400, 401):
            raise SourceError(f"{provider} rejected the sign-in or client ID. Check your setup and try again.") from None
    except (OSError, NetworkError, ValueError):
        pass
    raise SourceError(f"Couldn't read a response from {provider}. Try again later.") from None


def spotify_token(code: str, verifier: str, client_id: str, redirect_uri: str) -> str:
    params = urlencode({"grant_type": "authorization_code", "code": code, "code_verifier": verifier,
                        "client_id": client_id, "redirect_uri": redirect_uri})
    body = _json(Request("https://accounts.spotify.com/api/token", data=params.encode(),
                         headers={"Content-Type": "application/x-www-form-urlencoded"}), "Spotify")
    token = body.get("access_token")
    if not isinstance(token, str) or not token:
        raise SourceError("Spotify didn't return a sign-in token. Try again.")
    return token


@dataclass(frozen=True)
class Recording:
    title: str
    artist: str
    album: str
    seconds: float
    spotify_id: str | None = None


@dataclass(frozen=True)
class Download:
    recording: Recording
    audio_url: str
    source_url: str
    license_url: str


def spotify_playlist(pid: str, token: str) -> tuple[str, list[Recording | None], bool]:
    base = f"https://api.spotify.com/v1/playlists/{pid}"
    headers = {"Authorization": f"Bearer {token}"}
    info = _json(Request(f"{base}?fields=name", headers=headers), "Spotify")
    title = str(info.get("name") or "Spotify playlist")
    recordings: list[Recording | None] = []
    for offset in range(0, MAX_ITEMS, PAGE_SIZE):
        query = urlencode({"limit": PAGE_SIZE, "offset": offset, "additional_types": "track,episode",
                           "fields": "next,items(is_local,item(type,is_local,name,artists(name),album(name),duration_ms))"})
        page = _json(Request(f"{base}/items?{query}", headers=headers), "Spotify")
        items = page.get("items")
        if not isinstance(items, list):
            raise SourceError("Spotify didn't provide the tracks in this playlist.")
        for entry in items[:PAGE_SIZE]:
            item = (entry.get("item") or entry.get("track")) if isinstance(entry, dict) else None
            recording = None
            if isinstance(item, dict) and item.get("type") == "track" and not (entry.get("is_local") or item.get("is_local")):
                artist = ", ".join(a["name"] for a in (item.get("artists") or []) if a.get("name"))
                seconds = item.get("duration_ms")
                if item.get("name") and artist and type(seconds) in (int, float) and seconds > 0:
                    recording = Recording(item["name"], artist, (item.get("album") or {}).get("name") or "", seconds / 1000)
            recordings.append(recording)
        if not page.get("next"):
            return title, recordings, False
        if not items:
            raise SourceError("Spotify returned an incomplete playlist. Try again.")
    return title, recordings, True


def _spotify_page_data(path: str, script_id: str, *, encoded: bool = False) -> dict:
    """Read only the metadata included in an ordinary, signed-out Spotify page."""
    try:
        request = Request(f"https://open.spotify.com/{path}", headers={"Accept": "text/html"})
        with _provider_opener().open(request, timeout=12) as response:
            limit = 2 * 1024 * 1024
            html = response.read(limit + 1)
        if len(html) <= limit:
            pattern = rb'<script\b[^>]*\sid="' + script_id.encode() + rb'"[^>]*>(.*?)</script>'
            match = re.search(pattern, html, re.DOTALL)
            if match:
                payload = b64decode(match[1], validate=True) if encoded else match[1]
                data = json.loads(payload)
                if isinstance(data, dict):
                    return data
    except HTTPError as err:
        err.close()
        if err.code == 429:
            raise SourceError("Spotify is limiting requests. Try again later.") from None
        raise SourceError(f"Spotify returned HTTP {err.code} for this public page.") from None
    except (OSError, NetworkError) as err:
        if isinstance(getattr(err, "reason", err), ssl.SSLCertVerificationError):
            raise SourceError("MIXR couldn't verify Spotify's HTTPS certificate.") from None
        raise SourceError("MIXR couldn't connect to Spotify.") from None
    except ValueError:
        pass
    raise SourceError("Spotify didn't include readable music details on this page.") from None


def spotify_public_playlist(pid: str) -> tuple[str, list[Recording | None], bool]:
    try:
        return _spotify_embed_playlist(pid)
    except SourceError as error:
        log.info("Spotify embed unavailable; trying the standard playlist page: %s", error)
    try:
        return _spotify_web_playlist(pid)
    except SourceError as error:
        raise SourceError(f"Couldn't read the public playlist. {error}") from None


def _spotify_embed_playlist(pid: str) -> tuple[str, list[Recording | None], bool]:
    data = _spotify_page_data(f"embed/playlist/{pid}", "__NEXT_DATA__")
    try:
        playlist = data["props"]["pageProps"]["state"]["data"]["entity"]
        name, items = playlist["title"], playlist["trackList"]
        if playlist["uri"] != f"spotify:playlist:{pid}" or not isinstance(items, list) or not isinstance(name, str):
            raise ValueError("unexpected playlist data")
    except (KeyError, TypeError, ValueError):
        raise SourceError("Spotify didn't expose tracks for this public link. Check that it's a public playlist.") from None

    recordings: list[Recording | None] = []
    for item in items[:PUBLIC_ITEMS]:
        recording = None
        if isinstance(item, dict):
            song = re.fullmatch(r"spotify:track:([A-Za-z0-9]{22})", str(item.get("uri", "")))
            title, artist, duration = item.get("title"), item.get("subtitle"), item.get("duration")
            if song and isinstance(title, str) and title and isinstance(artist, str) and artist and type(duration) in (int, float) and duration > 0:
                recording = Recording(title, artist, "", duration / 1000, song.group(1))
        recordings.append(recording)
    # The public embed doesn't say whether there are more tracks when it hits its cap.
    return name, recordings, len(items) >= PUBLIC_ITEMS


def _spotify_web_playlist(pid: str) -> tuple[str, list[Recording | None], bool]:
    data = _spotify_page_data(f"playlist/{pid}", "initialState", encoded=True)
    try:
        playlist = data["entities"]["items"][f"spotify:playlist:{pid}"]
        name = playlist["name"]
        content = playlist["content"]
        items, total = content["items"], content["totalCount"]
        if not isinstance(name, str) or not isinstance(items, list) or type(total) is not int or (not items and total):
            raise ValueError("unexpected playlist metadata")
    except (KeyError, TypeError, ValueError):
        raise SourceError("Spotify didn't expose the track list on its standard public page.") from None

    recordings: list[Recording | None] = []
    for item in items[:PUBLIC_ITEMS]:
        try:
            track = item["itemV3"]["data"]
            spotify_id = re.fullmatch(r"spotify:track:([A-Za-z0-9]{22})", track["uri"])[1]
            identity = track["identityTrait"]
            title = identity["name"]
            artists = ", ".join(entry["name"] for entry in identity["contributors"]["items"])
            album = (identity.get("contentHierarchyParent") or {}).get("identityTrait", {}).get("name", "")
            seconds = track["consumptionExperienceTrait"]["duration"]["seconds"]
            if not isinstance(title, str) or not title or not artists or type(seconds) not in (int, float) or seconds <= 0:
                raise ValueError("unexpected song metadata")
            recordings.append(Recording(title, artists, album if isinstance(album, str) else "", seconds, spotify_id))
        except (KeyError, AttributeError, TypeError, ValueError):
            recordings.append(None)
    return name, recordings, total > len(recordings)


def _spotify_track_page(track_id: str) -> dict:
    data = _spotify_page_data(f"track/{track_id}", "initialState", encoded=True)
    return data["entities"]["items"][f"spotify:track:{track_id}"]


def spotify_public_track(track_id: str) -> Recording:
    try:
        track = _spotify_track_page(track_id)
        title = track["name"]
        album = track["albumOfTrack"]["name"]
        duration = track["duration"]["totalMilliseconds"]
        artists = [entry["profile"]["name"] for section in ("firstArtist", "otherArtists")
                   for entry in (track.get(section) or {}).get("items", [])]
        if (not isinstance(title, str) or not title or not isinstance(album, str)
                or not artists or not all(isinstance(name, str) and name.strip() for name in artists)
                or type(duration) not in (int, float) or duration <= 0):
            raise ValueError("unexpected track metadata")
    except (KeyError, AttributeError, TypeError, ValueError):
        raise SourceError("Couldn't read this Spotify song. Check that the song link opens without signing in.") from None
    return Recording(title, ", ".join(name.strip() for name in artists), album, duration / 1000, track_id)


def _spotify_public_album(track_id: str) -> str:
    try:
        album = _spotify_track_page(track_id)["albumOfTrack"]["name"]
        return album if isinstance(album, str) else ""
    except (SourceError, KeyError, TypeError):
        return ""


def normalized(text: str) -> str:
    return " ".join(unicodedata.normalize("NFC", text).casefold().split())


def matching_track(a: Recording, b: Recording) -> bool:
    return (normalized(a.title) == normalized(b.title) and normalized(a.artist) == normalized(b.artist)
            and abs(a.seconds - b.seconds) <= 2)


def _jamendo_audio_url(url: str, track_id: str) -> bool:
    return bool(re.fullmatch(
        rf"https://(?:prod-[0-9]+\.)?storage\.jamendo\.com/download/track/{track_id}/mp32/?", url
    ))


def jamendo_match(track: Recording, client_id: str) -> Download | None:
    if not track.album and not track.spotify_id:
        return None
    query = urlencode({"client_id": client_id, "name": track.title, "artist_name": track.artist,
                       "type": "single albumtrack", "audiodlformat": "mp32", "limit": 20, "format": "json", "fullcount": "true"})
    body = _json(Request(f"https://api.jamendo.com/v3.0/tracks/?{query}"), "Jamendo")
    results = body.get("results")
    headers = body.get("headers") or {}
    if headers.get("status") != "success" or not isinstance(results, list):
        raise SourceError("Jamendo rejected the search. Check your Jamendo client ID and try again.")
    if headers.get("results_fullcount", len(results)) != len(results):
        return None  # can't rule out another exact recording beyond these results
    matches = []
    for item in results:
        length = item.get("duration")
        if type(length) not in (int, float):
            continue
        recording = Recording(item.get("name") or "", item.get("artist_name") or "", item.get("album_name") or "", length)
        if matching_track(track, recording) and recording.album:
            matches.append((recording, item))
    if not matches:
        return None
    if not track.album and track.spotify_id:
        # An embed has no album. Verify only plausible downloads against the public song page.
        track = replace(track, album=_spotify_public_album(track.spotify_id))
    if not track.album:
        return None
    matches = [(recording, item) for recording, item in matches if normalized(recording.album) == normalized(track.album)]
    if len(matches) != 1:
        return None
    recording, match = matches[0]
    track_id = str(match.get("id", ""))
    audio_url = match.get("audiodownload") or ""
    license_url = match.get("license_ccurl") or ""
    license_path = re.fullmatch(
        r"https?://creativecommons\.org(/(?:licenses/by(?:-sa)?/(?:[1-4]\.0|2\.5)|publicdomain/zero/1\.0)/?)", license_url
    )
    if (match.get("audiodownload_allowed") is not True or not license_path or not re.fullmatch(r"[0-9]+", track_id)
            or not _jamendo_audio_url(audio_url, track_id)):
        return None
    return Download(recording, audio_url, f"https://www.jamendo.com/track/{track_id}", "https://creativecommons.org" + license_path.group(1))


def download_mp3(candidate: Download, path: Path) -> None:
    try:
        deadline = time.monotonic() + 60
        size = 0
        with _provider_opener().open(candidate.audio_url, timeout=12) as response, path.open("wb") as output:
            while chunk := response.read(64 * 1024):
                size += len(chunk)
                if size > MAX_AUDIO_BYTES or time.monotonic() > deadline:
                    raise SourceError("The Jamendo download took too long or was too large.")
                output.write(chunk)
            declared = response.headers.get("Content-Length")
            if declared and size != int(declared):
                raise SourceError("Jamendo returned an incomplete audio file.")
        audio = mutagen.File(path, easy=True)
        if audio is None or "audio/mp3" not in audio.mime or abs(audio.info.length - candidate.recording.seconds) > 2:
            raise SourceError("The Jamendo download didn't match the expected MP3 recording.")
    except HTTPError as err:
        err.close()
        raise SourceError("Jamendo couldn't deliver this authorized download.") from None
    except (URLError, OSError, NetworkError, ValueError, mutagen.MutagenError):
        raise SourceError("Couldn't download or verify the Jamendo audio.") from None
