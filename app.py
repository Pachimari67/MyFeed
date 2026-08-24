from __future__ import annotations

import asyncio
import base64
import binascii
import json
import mimetypes
import re
import sqlite3
import subprocess
import time
from contextlib import asynccontextmanager, closing
from datetime import datetime, timezone
from html import escape
from pathlib import Path
from typing import Any
from urllib.parse import quote, urljoin, urlparse

import httpx
from bs4 import BeautifulSoup, NavigableString
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from telethon import TelegramClient
from telethon.extensions import html as telethon_html
from telethon.errors import (
    ApiIdInvalidError,
    FloodWaitError,
    PhoneCodeExpiredError,
    PhoneCodeInvalidError,
    PhoneNumberInvalidError,
    SessionPasswordNeededError,
)
from telethon.tl.functions.help import GetPeerColorsRequest
from telethon.tl.functions.messages import (
    GetDiscussionMessageRequest,
    SendReactionRequest,
    SendVoteRequest,
)
from telethon.tl.types import (
    DocumentAttributeAudio,
    DocumentAttributeVideo,
    ReactionCustomEmoji,
    ReactionEmoji,
)


class PriorityAsyncLock:
    """Serialize one Telegram session while letting user actions skip media work."""

    def __init__(self) -> None:
        self._locked = False
        self._priority_waiters: list[asyncio.Future[bool]] = []
        self._waiters: list[asyncio.Future[bool]] = []

    async def acquire(self, *, priority: bool = False) -> bool:
        if not self._locked:
            self._locked = True
            return True
        waiter = asyncio.get_running_loop().create_future()
        queue = self._priority_waiters if priority else self._waiters
        queue.append(waiter)
        try:
            await waiter
            return True
        except BaseException:
            if waiter.done() and not waiter.cancelled():
                self.release()
            else:
                waiter.cancel()
            raise

    def release(self) -> None:
        if not self._locked:
            raise RuntimeError("Telegram session lock is not acquired")
        for queue in (self._priority_waiters, self._waiters):
            while queue:
                waiter = queue.pop(0)
                if waiter.done():
                    continue
                waiter.set_result(True)
                return
        self._locked = False

    def locked(self) -> bool:
        return self._locked

    def has_priority_waiters(self) -> bool:
        return any(not waiter.done() for waiter in self._priority_waiters)

    async def __aenter__(self) -> PriorityAsyncLock:
        await self.acquire()
        return self

    async def __aexit__(self, *_: Any) -> None:
        self.release()


BASE_DIR = Path(__file__).resolve().parent
DB_PATH = BASE_DIR / "feed.db"
STATIC_DIR = BASE_DIR / "static"
TELEGRAM_API_CONFIG_PATH = BASE_DIR / "telegram_api.json"
TELEGRAM_SESSION_PATH = BASE_DIR / "telegram-feed"
LEGACY_TELEGRAM_MEDIA_CACHE_DIR = BASE_DIR / "telegram-media-cache"
CACHE_DIR = BASE_DIR / "cache"
CACHE_VIDEO_DIR = CACHE_DIR / "videos"
CACHE_MUSIC_DIR = CACHE_DIR / "music"
CACHE_VOICE_DIR = CACHE_DIR / "voice"
CACHE_FILES_DIR = CACHE_DIR / "files"
CACHE_IMAGES_DIR = CACHE_DIR / "images"
CACHE_COMMENTS_DIR = CACHE_DIR / "comments"
CACHE_COMMENT_PAGES_DIR = CACHE_COMMENTS_DIR / "pages"
CACHE_COMMENT_MEDIA_DIR = CACHE_COMMENTS_DIR / "media"
CHANNELS_FILE = CACHE_DIR / "channels.txt"
HIDDEN_POSTS_FILE = CACHE_DIR / "hidden-posts.json"
UI_LANGUAGE_FILE = CACHE_DIR / "ui-language.txt"
UI_THEME_FILE = CACHE_DIR / "ui-theme.txt"
CACHE_CATEGORY_DIRS = {
    "videos": CACHE_VIDEO_DIR,
    "music": CACHE_MUSIC_DIR,
    "voice": CACHE_VOICE_DIR,
    "files": CACHE_FILES_DIR,
    "images": CACHE_IMAGES_DIR,
    "comments": CACHE_COMMENTS_DIR,
}
TELEGRAM_MEDIA_CACHE_LIMIT_BYTES = 1_000_000_000
# Keep the first open-ended browser range to one native Telegram fragment. A
# larger first response blocks the follow-up request for an MP4's tail metadata
# and makes Play look frozen. Once metadata is known, serve a larger window so
# long videos do not reconnect to Telegram every 512 KiB while playing.
TELEGRAM_MEDIA_STREAM_CHUNK_BYTES = 512 * 1024
TELEGRAM_MEDIA_PLAYBACK_WINDOW_BYTES = 4 * 1024 * 1024
TELEGRAM_VIDEO_DOWNLOAD_MIN_BYTES = 12 * 1024 * 1024
COMMENT_MAX_LENGTH = 4_096
COMMENT_MAX_ATTACHMENTS = 10
COMMENT_MAX_ATTACHMENT_BYTES = 40 * 1024 * 1024
COMMENT_MAX_TOTAL_ATTACHMENT_BYTES = 80 * 1024 * 1024
SYNC_INTERVAL_SECONDS = 180
TELEGRAM_IDENTITY_CACHE_SECONDS = 6 * 60 * 60
TELEGRAM_IDENTITY_CACHE_VERSION = 3
TELEGRAM_HOSTS = {"t.me", "www.t.me", "telegram.me", "www.telegram.me"}
RESERVED_PATHS = {
    "s",
    "c",
    "joinchat",
    "share",
    "addstickers",
    "addemoji",
    "proxy",
    "socks",
    "login",
}
USERNAME_RE = re.compile(r"^[A-Za-z0-9_]{3,64}$")
PHOTO_URL_RE = re.compile(r"background-image\s*:\s*url\(['\"]?(.*?)['\"]?\)", re.I)
COMMENTS_COUNT_RE = re.compile(
    r'TWidgetDiscussion\.init\(\s*\{\s*"comments_cnt"\s*:\s*(\d+)',
    re.I,
)
COMMENTS_API_URL_RE = re.compile(r'"api_url":"([^"]+)')
REACTION_VALUE_RE = re.compile(r"(\d+(?:[.,]\d+)?)([kmbкм])?$", re.I)
MEDIA_FILTER_TYPES = {
    "photo": ("photo",),
    "video": ("video", "round_video", "telegram_video"),
    "gif": ("animation",),
    "music": ("audio",),
    "voice": ("voice",),
    "file": ("document",),
    "poll": ("poll",),
}
AUDIO_DOCUMENT_EXTENSIONS = {"mp3", "m4a", "aac", "flac", "wav", "ogg", "opus"}
IMAGE_DOCUMENT_EXTENSIONS = {"avif", "bmp", "jpeg", "jpg", "png", "webp"}
VIDEO_DOCUMENT_EXTENSIONS = {"avi", "m4v", "mkv", "mov", "mp4", "webm"}
MEDIA_PROXY_HOSTS = {
    "t.me",
    "www.t.me",
    "telegram.me",
    "www.telegram.me",
    "telegram.org",
    "www.telegram.org",
    "telegra.ph",
}
telegram_login_challenges: dict[str, str] = {}
telegram_media_access_enabled = False
telegram_media_download_locks: dict[str, asyncio.Lock] = {}
telegram_video_buffer_jobs: dict[str, dict[str, Any]] = {}
telegram_video_metadata_locks: dict[str, asyncio.Lock] = {}
public_comments_page_cache: dict[tuple[str, int], dict[str, Any]] = {}
public_comments_page_locks: dict[tuple[str, int], asyncio.Lock] = {}
channel_sync_jobs: dict[int, asyncio.Task[dict[str, Any]]] = {}
channels_file_lock = asyncio.Lock()
hidden_posts_lock = asyncio.Lock()
hidden_posts: dict[int, dict[str, Any]] = {}
PUBLIC_COMMENTS_PAGE_CACHE_SECONDS = 300
PUBLIC_COMMENTS_CACHE_FORMAT_VERSION = 2
# Telethon stores an SQLite session locally. Opening two clients against the
# same session at once makes Windows report "database is locked".
telegram_session_lock = PriorityAsyncLock()
TELEGRAM_DEFAULT_REPLY_PALETTE = {
    "accent_color": "#e6a05e",
    "background_color": "#e6a05e1f",
    "line_gradient": "linear-gradient(45deg, #e6a05e, #e6a05e)",
}
# Telegram only places the numeric id of newer peer colors in public comment
# HTML. Keep the current palettes locally so replies retain their real accent
# even when the public page does not include the matching CSS variables.
telegram_peer_color_palettes: dict[str, dict[str, str]] = {
    "10": {
        "accent_color": "#a7eb6e",
        "background_color": "#a7eb6e1f",
        "line_gradient": "repeating-linear-gradient(-45deg, #a7eb6e 0px, #a7eb6e 5px, #167e2d 5px, #167e2d 10px)",
    },
    "12": {
        "accent_color": "#52bfff",
        "background_color": "#52bfff1f",
        "line_gradient": "repeating-linear-gradient(-45deg, #52bfff 0px, #52bfff 5px, #0b5494 5px, #0b5494 10px)",
    },
}
telegram_peer_colors_refreshed_at = 0
DIRECT_TELEGRAM_MEDIA_TYPES = {
    "photo",
    "sticker",
    "video",
    "round_video",
    "animation",
    "telegram_video",
    "voice",
    "audio",
    "document",
}


def normalize_telegram_phone(value: str) -> str:
    phone = re.sub(r"[^0-9+]", "", value.strip())
    if phone.startswith("00"):
        phone = f"+{phone[2:]}"
    if not phone.startswith("+"):
        phone = f"+{phone}"
    if not re.fullmatch(r"\+\d{7,15}", phone):
        raise ValueError("Введите номер в международном формате, например +380...")
    return phone


def telegram_api_credentials() -> tuple[int, str]:
    try:
        raw = json.loads(TELEGRAM_API_CONFIG_PATH.read_text(encoding="utf-8"))
        api_id = int(raw.get("api_id"))
        api_hash = str(raw.get("api_hash") or "").strip()
    except (OSError, ValueError, TypeError, json.JSONDecodeError) as exc:
        raise RuntimeError("Не найдены локальные настройки Telegram API") from exc
    if api_id <= 0 or not re.fullmatch(r"[0-9a-f]{32}", api_hash, re.I):
        raise RuntimeError("Некорректные локальные настройки Telegram API")
    return api_id, api_hash


async def open_telegram_client() -> TelegramClient:
    api_id, api_hash = telegram_api_credentials()
    client = TelegramClient(
        str(TELEGRAM_SESSION_PATH),
        api_id,
        api_hash,
        device_model="Local Telegram Feed",
        system_version="Windows",
        app_version="1.0",
        flood_sleep_threshold=0,
    )
    await client.connect()
    return client


async def close_telegram_session(
    client: TelegramClient | None,
    lock_acquired: bool,
) -> None:
    """Always release the session lock, including on a cancelled HTTP request."""
    try:
        if client:
            try:
                await asyncio.wait_for(client.disconnect(), timeout=2)
            except Exception:
                pass
    finally:
        if lock_acquired and telegram_session_lock.locked():
            telegram_session_lock.release()


def telegram_peer_color_palette(values: Any) -> dict[str, str] | None:
    """Turn Telegram's dark peer-color set into the CSS used by replies."""

    colors: list[str] = []
    for value in values or []:
        try:
            colors.append(f"#{int(value) & 0xFFFFFF:06x}")
        except (TypeError, ValueError):
            continue
    if not colors:
        return None
    accent = colors[0]
    if len(colors) > 1:
        line_gradient = (
            f"repeating-linear-gradient(-45deg, {accent} 0px, {accent} 5px, "
            f"{colors[1]} 5px, {colors[1]} 10px)"
        )
    else:
        line_gradient = f"linear-gradient(45deg, {accent}, {accent})"
    return {
        "accent_color": accent,
        "background_color": f"{accent}1f",
        "line_gradient": line_gradient,
    }


async def refresh_telegram_peer_colors(client: TelegramClient) -> int:
    """Refresh Telegram's current custom peer-color definitions at most hourly."""

    global telegram_peer_colors_refreshed_at
    now = int(time.time())
    if now - telegram_peer_colors_refreshed_at < 60 * 60:
        return len(telegram_peer_color_palettes)
    try:
        response = await client(GetPeerColorsRequest(hash=0))
    except Exception:
        return len(telegram_peer_color_palettes)
    parsed: dict[str, dict[str, str]] = {}
    for option in getattr(response, "colors", []) or []:
        color_set = getattr(option, "dark_colors", None) or getattr(option, "colors", None)
        palette = telegram_peer_color_palette(getattr(color_set, "colors", None))
        if palette:
            parsed[str(getattr(option, "color_id", ""))] = palette
    if parsed:
        telegram_peer_color_palettes.update(parsed)
        telegram_peer_colors_refreshed_at = now
    return len(telegram_peer_color_palettes)


def telegram_entity_identity(entity: Any) -> dict[str, Any]:
    """Return Telegram's current badges, peer color, and background pattern."""

    emoji_status = getattr(entity, "emoji_status", None)
    emoji_status_id = str(getattr(emoji_status, "document_id", "") or "")
    expires_at = getattr(emoji_status, "until", None)
    if expires_at:
        try:
            if isinstance(expires_at, datetime):
                expiry = expires_at
                if expiry.tzinfo is None:
                    expiry = expiry.replace(tzinfo=timezone.utc)
                expired = expiry <= datetime.now(timezone.utc)
            else:
                expired = int(expires_at) <= int(time.time())
            if expired:
                emoji_status_id = ""
        except (TypeError, ValueError, OverflowError):
            emoji_status_id = ""
    if not re.fullmatch(r"\d{10,24}", emoji_status_id):
        emoji_status_id = ""
    identity: dict[str, Any] = {
        "is_verified": bool(getattr(entity, "verified", False)),
        "is_premium": bool(getattr(entity, "premium", False)),
        "emoji_status_id": emoji_status_id or None,
    }
    peer_color = getattr(entity, "color", None)
    color_id = getattr(peer_color, "color", None)
    if isinstance(color_id, int):
        identity["peer_color_id"] = color_id
        if palette := telegram_peer_color_palettes.get(str(color_id)):
            identity.update(palette)
    background_emoji_id = str(getattr(peer_color, "background_emoji_id", "") or "")
    if re.fullmatch(r"\d{10,24}", background_emoji_id):
        identity["background_emoji_id"] = background_emoji_id
    return identity


def normalize_default_telegram_reply_palette(reply: dict[str, Any]) -> None:
    """Replace Telegram's old blue default with the site's warm default."""

    if (
        not reply.get("peer_color_id")
        and str(reply.get("accent_color") or "").lower() == "#64b5ef"
    ):
        reply.update(TELEGRAM_DEFAULT_REPLY_PALETTE)


async def telegram_auth_status() -> dict[str, Any]:
    global telegram_media_access_enabled
    try:
        client = await open_telegram_client()
    except RuntimeError as exc:
        telegram_media_access_enabled = False
        return {"configured": False, "authorized": False, "detail": str(exc)}

    try:
        if not await client.is_user_authorized():
            telegram_media_access_enabled = False
            return {"configured": True, "authorized": False}
        account = await client.get_me()
        telegram_media_access_enabled = True
        display_name = " ".join(
            part for part in [account.first_name, account.last_name] if part
        ).strip() or account.username or "Telegram"
        return {
            "configured": True,
            "authorized": True,
            "account": {
                "name": display_name,
                "username": account.username or "",
                "avatar_url": f"/api/telegram/avatar/{account.id}",
            },
        }
    finally:
        await client.disconnect()


def declared_media_extension(item: dict[str, Any]) -> str:
    extension = str(item.get("extension") or "").lower()
    if not re.fullmatch(r"[a-z0-9]{1,8}", extension):
        extension = Path(str(item.get("name") or "")).suffix.lstrip(".").lower()
    if not re.fullmatch(r"[a-z0-9]{1,8}", extension):
        extension = Path(urlparse(str(item.get("url") or "")).path).suffix.lstrip(".").lower()
    return extension if re.fullmatch(r"[a-z0-9]{1,8}", extension) else ""


def media_file_extension(item: dict[str, Any]) -> str:
    media_type = str(item.get("type") or "")
    extension = declared_media_extension(item)
    if not re.fullmatch(r"[a-z0-9]{1,8}", extension):
        if media_type in {"voice", "audio"}:
            extension = "ogg"
        elif media_type == "sticker":
            extension = "webp"
        else:
            extension = "mp4"
    return extension


def telegram_media_source_post_id(item: dict[str, Any], fallback_post_id: int) -> int:
    """Return the message that owns a grouped-media item, if it is known."""
    for key in ("source_post_id", "telegram_post_id"):
        try:
            source_post_id = int(item.get(key) or 0)
        except (TypeError, ValueError):
            source_post_id = 0
        if source_post_id > 0:
            return source_post_id
    source = str(item.get("url") or "")
    parsed = urlparse(source)
    host = parsed.netloc.casefold()
    parts = [part for part in parsed.path.split("/") if part]
    if host in TELEGRAM_HOSTS and len(parts) >= 2 and parts[0] != "c":
        try:
            return int(parts[1])
        except (TypeError, ValueError):
            pass
    return fallback_post_id


def repair_document_media_item(item: dict[str, Any]) -> str:
    """Restore the real type of old Telegram document attachments in place."""
    media_type = str(item.get("type") or "")
    if media_type != "document":
        return media_type
    extension = declared_media_extension(item)
    if extension in IMAGE_DOCUMENT_EXTENSIONS:
        item["type"] = "photo"
        item["telegram_file"] = True
        return "photo"
    if extension == "gif":
        item["type"] = "animation"
        item["animated_image"] = True
        item["telegram_file"] = True
        return "animation"
    if extension in VIDEO_DOCUMENT_EXTENSIONS:
        item["type"] = "video"
        item["telegram_file"] = True
        item["format"] = extension.upper()
        return "video"
    if (
        extension in AUDIO_DOCUMENT_EXTENSIONS
        or str(item.get("name") or "").strip().casefold()
        in {"audio", "music", "аудио", "музыка"}
    ):
        item["type"] = "audio"
        item["extension"] = extension or "mp3"
        item["format"] = item["extension"].upper()
        item["playable"] = False
        return "audio"
    return media_type


def cache_directory_for_media(item: dict[str, Any]) -> Path:
    media_type = str(item.get("type") or "")
    if media_type in {"video", "round_video", "telegram_video", "animation"}:
        return CACHE_VIDEO_DIR
    if media_type == "audio":
        return CACHE_MUSIC_DIR
    if media_type == "voice":
        return CACHE_VOICE_DIR
    if media_type in {"photo", "sticker"}:
        return CACHE_IMAGES_DIR
    return CACHE_FILES_DIR


def ensure_cache_layout() -> None:
    for directory in CACHE_CATEGORY_DIRS.values():
        directory.mkdir(parents=True, exist_ok=True)
    CACHE_COMMENT_PAGES_DIR.mkdir(parents=True, exist_ok=True)
    CACHE_COMMENT_MEDIA_DIR.mkdir(parents=True, exist_ok=True)
    readme = CACHE_DIR / "README.txt"
    if not readme.exists():
        readme.write_text(
            "Local Telegram Feed cache\n\n"
            "videos  - video, GIF and their previews\n"
            "music   - music files\n"
            "voice   - voice messages\n"
            "files   - other downloaded files\n"
            "images  - images and avatars\n"
            "comments - cached comment pages and attachments\n\n"
            "hidden-posts.json - posts hidden from the feed\n\n"
            "Add public Telegram links to channels.txt, one per line.\n"
            "The Telegram login session is stored separately and is never removed by cache cleanup.\n",
            encoding="utf-8",
        )


def persist_hidden_posts() -> None:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    temporary = HIDDEN_POSTS_FILE.with_suffix(".tmp")
    payload = {
        "version": 1,
        "posts": [hidden_posts[post_id] for post_id in sorted(hidden_posts)],
    }
    temporary.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    temporary.replace(HIDDEN_POSTS_FILE)


def load_hidden_posts() -> None:
    ensure_cache_layout()
    hidden_posts.clear()
    try:
        payload = json.loads(HIDDEN_POSTS_FILE.read_text(encoding="utf-8"))
        records = payload.get("posts", []) if isinstance(payload, dict) else payload
        for record in records if isinstance(records, list) else []:
            if not isinstance(record, dict):
                continue
            post_id = int(record.get("id") or 0)
            if post_id > 0:
                hidden_posts[post_id] = {**record, "id": post_id}
    except (OSError, ValueError, TypeError, json.JSONDecodeError):
        pass
    if not HIDDEN_POSTS_FILE.exists():
        persist_hidden_posts()


def legacy_cache_destination(path: Path) -> Path:
    name = path.name
    if name.startswith("account-"):
        return CACHE_IMAGES_DIR / name
    if "-comment-" in name:
        return CACHE_COMMENT_MEDIA_DIR / name

    match = re.match(r"^(\d+)-(\d+)(?:-|\.)", name)
    if match:
        post_id, media_index = map(int, match.groups())
        try:
            with closing(db_connect()) as db:
                row = db.execute(
                    "SELECT media_json FROM posts WHERE id = ?",
                    (post_id,),
                ).fetchone()
            media = json.loads(row["media_json"] or "[]") if row else []
            if 0 <= media_index < len(media):
                item = media[media_index]
                repair_document_media_item(item)
                return cache_directory_for_media(item) / name
        except (OSError, ValueError, TypeError, json.JSONDecodeError, sqlite3.Error):
            pass

    suffix = path.suffix.casefold()
    if "cover" in name or suffix in {".jpg", ".jpeg", ".png", ".webp", ".avif"}:
        return CACHE_IMAGES_DIR / name
    if suffix in {".mp4", ".m4v", ".mov", ".webm", ".json"}:
        return CACHE_VIDEO_DIR / name
    if suffix in {f".{extension}" for extension in AUDIO_DOCUMENT_EXTENSIONS}:
        return CACHE_MUSIC_DIR / name
    return CACHE_FILES_DIR / name


def migrate_legacy_cache() -> None:
    ensure_cache_layout()
    if not LEGACY_TELEGRAM_MEDIA_CACHE_DIR.exists():
        return
    try:
        sources = [path for path in LEGACY_TELEGRAM_MEDIA_CACHE_DIR.iterdir() if path.is_file()]
    except OSError:
        return
    for source in sources:
        destination = legacy_cache_destination(source)
        destination.parent.mkdir(parents=True, exist_ok=True)
        if destination.exists():
            destination = destination.with_name(f"legacy-{source.name}")
        try:
            source.replace(destination)
        except OSError:
            continue
    try:
        LEGACY_TELEGRAM_MEDIA_CACHE_DIR.rmdir()
    except OSError:
        pass


def cached_telegram_media_path(post_id: int, media_index: int, item: dict[str, Any]) -> Path:
    # Include the originating Telegram message in the cache key.  A grouped
    # post has multiple media items, each from a different message; the old
    # key could preserve a wrong first-album image under every index forever.
    source_post_id = telegram_media_source_post_id(item, post_id)
    cache_source = "album-v2" if item.get("_album_v2") else str(source_post_id)
    return cache_directory_for_media(item) / (
        f"{post_id}-{media_index}-{cache_source}.{media_file_extension(item)}"
    )


def is_public_direct_media_url(item: dict[str, Any]) -> bool:
    """Return whether media bytes can be cached without a Telegram login."""

    source = str(item.get("url") or "").strip()
    parsed = urlparse(source)
    host = (parsed.hostname or "").casefold()
    return bool(
        parsed.scheme == "https"
        and host
        and host not in {"t.me", "www.t.me", "telegram.me", "www.telegram.me"}
        and not item.get("telegram_file")
    )


def media_duration_seconds(value: Any) -> int:
    parts = str(value or "").strip().split(":")
    if not parts or len(parts) > 3 or not all(part.isdigit() for part in parts):
        return 0
    total = 0
    for part in parts:
        total = total * 60 + int(part)
    return max(0, total)


def cached_media_matches_declared_type(path: Path, item: dict[str, Any]) -> bool:
    """Reject an album video accidentally stored under an image cache key."""
    if str(item.get("type") or "") not in {"photo", "sticker"}:
        return True
    try:
        with path.open("rb") as cached_file:
            header = cached_file.read(16)
    except OSError:
        return False
    return bool(
        header.startswith(b"\xff\xd8\xff")
        or header.startswith(b"\x89PNG\r\n\x1a\n")
        or header.startswith((b"GIF87a", b"GIF89a"))
        or (header.startswith(b"RIFF") and header[8:12] == b"WEBP")
        or (len(header) >= 12 and header[4:8] == b"ftyp" and header[8:12] in {b"avif", b"avis"})
        or header.startswith(b"BM")
    )


def discard_invalid_cached_media(path: Path, item: dict[str, Any]) -> None:
    if not path.exists() or cached_media_matches_declared_type(path, item):
        return
    try:
        path.unlink()
    except OSError:
        pass


def telegram_video_buffer_paths(cache_file: Path) -> tuple[Path, Path]:
    partial = cache_file.with_name(f"{cache_file.stem}.buffer.part{cache_file.suffix}")
    metadata = cache_file.with_name(f"{cache_file.stem}.buffer.json")
    return partial, metadata


def read_telegram_video_buffer_metadata(metadata: Path) -> dict[str, int]:
    try:
        payload = json.loads(metadata.read_text(encoding="utf-8"))
        return {
            "total_bytes": max(0, int(payload.get("total_bytes") or 0)),
            "duration_seconds": max(0, int(payload.get("duration_seconds") or 0)),
        }
    except (OSError, ValueError, TypeError, json.JSONDecodeError):
        return {"total_bytes": 0, "duration_seconds": 0}


def read_telegram_video_buffer_total(metadata: Path) -> int:
    return read_telegram_video_buffer_metadata(metadata)["total_bytes"]


def store_telegram_video_buffer_metadata(
    metadata: Path,
    total_bytes: int,
    duration_seconds: int = 0,
) -> None:
    if total_bytes <= 0 and duration_seconds <= 0:
        return
    try:
        current = read_telegram_video_buffer_metadata(metadata)
        if total_bytes > 0:
            current["total_bytes"] = total_bytes
        if duration_seconds > 0:
            current["duration_seconds"] = duration_seconds
        metadata.parent.mkdir(parents=True, exist_ok=True)
        metadata.write_text(
            json.dumps(current, separators=(",", ":")),
            encoding="utf-8",
        )
    except OSError:
        pass


def store_telegram_video_buffer_total(metadata: Path, total_bytes: int) -> None:
    store_telegram_video_buffer_metadata(metadata, total_bytes)


def telegram_video_buffer_snapshot(cache_file: Path) -> dict[str, Any]:
    partial, metadata = telegram_video_buffer_paths(cache_file)
    stored_metadata = read_telegram_video_buffer_metadata(metadata)
    completed = cache_file.exists() and cache_file.stat().st_size > 0
    total_bytes = cache_file.stat().st_size if completed else stored_metadata["total_bytes"]
    downloaded_bytes = total_bytes if completed else (
        partial.stat().st_size if partial.exists() else 0
    )
    job = telegram_video_buffer_jobs.get(str(cache_file), {})
    task = job.get("task")
    is_running = bool(task and not task.done() and not job.get("pause_requested"))
    status = "complete" if completed else ("downloading" if is_running or job.get("streaming") else "paused")
    progress = min(1.0, downloaded_bytes / total_bytes) if total_bytes > 0 else 0.0
    return {
        "status": status,
        "downloaded_bytes": downloaded_bytes,
        "total_bytes": total_bytes,
        "progress": progress,
        "visible": total_bytes > 0 and not completed,
        "duration": (
            format_media_duration(stored_metadata["duration_seconds"])
            if stored_metadata["duration_seconds"] > 0
            else ""
        ),
    }


def legacy_cached_audio_path(
    post_id: int,
    media_index: int,
    item: dict[str, Any],
) -> Path | None:
    """Find audio downloaded before the Telegram source id joined the cache key."""
    if str(item.get("type") or "") not in {"audio", "voice"}:
        return None
    prefix = f"{post_id}-{media_index}."
    try:
        candidates = [
            path
            for path in cache_directory_for_media(item).iterdir()
            if path.is_file()
            and path.name.startswith(prefix)
            and ".part" not in path.name
            and not path.name.endswith(".buffer.json")
            and path.stat().st_size > 0
        ]
    except OSError:
        return None
    return max(candidates, key=lambda path: path.stat().st_mtime) if candidates else None


def telegram_media_content_type(path: Path, item: dict[str, Any]) -> str:
    """Prefer the declared audio format when a legacy cache suffix was wrong."""
    if str(item.get("type") or "") in {"audio", "voice"}:
        extension = declared_media_extension(item)
        if extension:
            declared_type = mimetypes.guess_type(f"media.{extension}")[0]
            if declared_type:
                return declared_type
    return mimetypes.guess_type(path.name)[0] or "application/octet-stream"


def cached_telegram_thumbnail_path(post_id: int, media_index: int) -> Path:
    return CACHE_VIDEO_DIR / f"{post_id}-{media_index}-cover.jpg"


async def create_public_video_thumbnail(source: str, destination: Path) -> bool:
    """Extract and cache a poster from a public video without Telegram login."""
    if not source.startswith("https://"):
        return False
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_name(f"{destination.stem}.public.part.jpg")
    creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    process: asyncio.subprocess.Process | None = None
    try:
        temporary.unlink(missing_ok=True)
        process = await asyncio.create_subprocess_exec(
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-ss",
            "0.05",
            "-i",
            source,
            "-map",
            "0:v:0",
            "-frames:v",
            "1",
            "-q:v",
            "4",
            str(temporary),
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
            creationflags=creation_flags,
        )
        await asyncio.wait_for(process.communicate(), timeout=40)
        if process.returncode != 0 or not temporary.exists() or temporary.stat().st_size <= 0:
            return False
        temporary.replace(destination)
        return True
    except asyncio.TimeoutError:
        if process and process.returncode is None:
            process.kill()
            try:
                await process.wait()
            except Exception:
                pass
        return False
    except (OSError, RuntimeError):
        return False
    finally:
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass


def is_browser_video_item(item: dict[str, Any]) -> bool:
    return str(item.get("type") or "") in {
        "video",
        "telegram_video",
        "round_video",
        "animation",
    } and media_file_extension(item) in {"mp4", "m4v", "mov"}


async def ensure_browser_compatible_video(
    path: Path,
    item: dict[str, Any],
) -> Path:
    """Convert Telegram HEVC/etc. MP4 files to browser-friendly H.264 once."""
    if not is_browser_video_item(item) or not path.exists() or path.stat().st_size <= 0:
        return path

    creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        probe = await asyncio.create_subprocess_exec(
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=codec_name",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            str(path),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            creationflags=creation_flags,
        )
        stdout, _ = await probe.communicate()
        codec = stdout.decode("utf-8", errors="ignore").strip().casefold()
    except (OSError, RuntimeError):
        return path
    if probe.returncode != 0 or codec == "h264":
        return path

    converted = path.with_name(f"{path.stem}.browser.part.mp4")
    try:
        converted.unlink(missing_ok=True)
        transcode = await asyncio.create_subprocess_exec(
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-i",
            str(path),
            "-map",
            "0:v:0",
            "-map",
            "0:a?",
            "-vf",
            "scale='min(1280,iw)':-2",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "24",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-movflags",
            "+faststart",
            str(converted),
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
            creationflags=creation_flags,
        )
        await transcode.communicate()
        if transcode.returncode == 0 and converted.exists() and converted.stat().st_size > 0:
            converted.replace(path)
    except (OSError, RuntimeError):
        pass
    finally:
        try:
            converted.unlink(missing_ok=True)
        except OSError:
            pass
    return path


def cached_telegram_comment_media_path(
    post_id: int,
    comment_id: int,
    media_index: int,
    item: dict[str, Any],
) -> Path:
    return CACHE_COMMENT_MEDIA_DIR / (
        f"{post_id}-comment-{comment_id}-{media_index}.{media_file_extension(item)}"
    )


def cached_telegram_comment_thumbnail_path(
    post_id: int,
    comment_id: int,
    media_index: int,
) -> Path:
    return CACHE_COMMENT_MEDIA_DIR / f"{post_id}-comment-{comment_id}-{media_index}-cover.jpg"


def format_media_size(size: int) -> str:
    if size <= 0:
        return ""
    units = ("B", "KB", "MB", "GB")
    value = float(size)
    for index, unit in enumerate(units):
        if value < 1024 or index == len(units) - 1:
            precision = 0 if unit == "B" else 1
            return f"{value:.{precision}f} {unit}"
        value /= 1024
    return ""


def format_media_duration(seconds: int | float | None) -> str:
    total = max(0, int(seconds or 0))
    return f"{total // 60:02d}:{total % 60:02d}"


async def get_telegram_discussion(
    client: TelegramClient,
    username: str,
    telegram_post_id: int,
) -> tuple[Any, Any]:
    source = await client.get_input_entity(username)
    discussion = await client(
        GetDiscussionMessageRequest(peer=source, msg_id=telegram_post_id)
    )
    if not discussion.messages:
        raise LookupError("Telegram не нашёл обсуждение этого поста")
    root = discussion.messages[0]
    channel_id = getattr(getattr(root, "peer_id", None), "channel_id", None)
    entity = next(
        (chat for chat in discussion.chats if getattr(chat, "id", None) == channel_id),
        None,
    )
    if not entity:
        raise LookupError("Telegram не нашёл чат комментариев")
    return entity, root


async def get_telegram_discussion_entity(
    client: TelegramClient,
    username: str,
    telegram_post_id: int,
) -> Any:
    entity, _ = await get_telegram_discussion(client, username, telegram_post_id)
    return entity


async def resolve_telegram_album_message(
    client: TelegramClient,
    username: str,
    message: Any,
    album_position: int | None,
) -> Any:
    """Resolve the exact Telegram message behind one public album tile."""
    if album_position is None:
        return message
    grouped_id = getattr(message, "grouped_id", None)
    if not grouped_id:
        return message
    base_id = int(getattr(message, "id", 0) or 0)
    if base_id <= 0:
        return message
    nearby_ids = list(range(max(1, base_id - 12), base_id + 13))
    nearby = await client.get_messages(username, ids=nearby_ids)
    if not isinstance(nearby, list):
        nearby = [nearby]
    album = sorted(
        (
            candidate
            for candidate in nearby
            if candidate
            and getattr(candidate, "grouped_id", None) == grouped_id
            and getattr(candidate, "media", None)
        ),
        key=lambda candidate: int(candidate.id),
    )
    if 0 <= album_position < len(album):
        return album[album_position]
    return message


async def get_telegram_comment_message(
    client: TelegramClient,
    username: str,
    telegram_post_id: int,
    comment_id: int,
) -> Any:
    entity = await get_telegram_discussion_entity(client, username, telegram_post_id)
    message = await client.get_messages(entity, ids=comment_id)
    if not message or not message.media:
        raise LookupError("Telegram не нашёл медиафайл в этом комментарии")
    return message


async def enrich_public_comment_telegram_data(
    post_id: int,
    username: str,
    telegram_post_id: int,
    result: dict[str, Any],
    include_reactions: bool = True,
) -> None:
    """Add Telegram identity badges and authenticated reaction/media details."""
    global telegram_media_access_enabled
    identity_cutoff = int(time.time()) - TELEGRAM_IDENTITY_CACHE_SECONDS

    def identity_needs_refresh(item: dict[str, Any]) -> bool:
        try:
            return (
                int(item.get("telegram_identity_version") or 0) < TELEGRAM_IDENTITY_CACHE_VERSION
                or int(item.get("telegram_identity_cached_at") or 0) < identity_cutoff
            )
        except (TypeError, ValueError):
            return True

    # Normalize a reply before any authenticated work. This also fixes an old
    # disk cache when Telegram is temporarily unavailable or logged out.
    for comment in result.get("items", []):
        reply = comment.get("reply")
        if isinstance(reply, dict):
            normalize_default_telegram_reply_palette(reply)

    targets = [
        (comment, media_index)
        for comment in result.get("items", [])
        for media_index, item in enumerate(comment.get("media", []))
        if (
            (item.get("type") == "audio" and not item.get("direct_media"))
            or bool(item.get("telegram_file"))
        )
    ]
    # Only comments which already show a reaction need authenticated reaction
    # data. Fetching every message in a 500-comment thread makes the drawer
    # visibly slow for no benefit.
    reaction_comment_ids = (
        {
            int(comment["id"])
            for comment in result.get("items", [])
            if str(comment.get("id") or "").isdigit() and comment.get("reactions")
        }
        if include_reactions
        else set()
    )
    media_comment_ids = {int(comment["id"]) for comment, _ in targets}
    visual_media_comment_ids = {
        int(comment["id"])
        for comment in result.get("items", [])
        if str(comment.get("id") or "").isdigit()
        and any(
            isinstance(item, dict)
            and item.get("type") in {"photo", "video", "round_video", "animation"}
            for item in comment.get("media", [])
        )
    }
    identity_comment_ids = {
        int(comment["id"])
        for comment in result.get("items", [])
        if str(comment.get("id") or "").isdigit()
        and identity_needs_refresh(comment)
    }
    reply_comment_ids = {
        int(comment["reply"]["comment_id"])
        for comment in result.get("items", [])
        if isinstance(comment.get("reply"), dict)
        and str(comment["reply"].get("comment_id") or "").isdigit()
        and identity_needs_refresh(comment["reply"])
    }
    comment_ids = list(
        reaction_comment_ids
        | media_comment_ids
        | visual_media_comment_ids
        | identity_comment_ids
        | reply_comment_ids
    )
    if not comment_ids:
        return

    client: TelegramClient | None = None
    session_lock_acquired = False
    try:
        await telegram_session_lock.acquire()
        session_lock_acquired = True
        client = await open_telegram_client()
        if not await client.is_user_authorized():
            telegram_media_access_enabled = False
            return
        telegram_media_access_enabled = True
        await refresh_telegram_peer_colors(client)
        entity = await get_telegram_discussion_entity(client, username, telegram_post_id)
        by_id: dict[int, Any] = {}
        # Telegram accepts batches here, but keeping them moderate prevents a
        # long comment thread from making the initial comments view stall.
        for offset in range(0, len(comment_ids), 100):
            messages = await client.get_messages(
                entity,
                ids=comment_ids[offset : offset + 100],
            )
            if not isinstance(messages, list):
                messages = [messages]
            by_id.update(
                {
                    int(message.id): message
                    for message in messages
                    if message
                }
            )

        identities = {
            message_id: telegram_entity_identity(message.sender)
            for message_id, message in by_id.items()
            if getattr(message, "sender", None) is not None
        }
        identity_cached_at = int(time.time())
        for comment in result.get("items", []):
            raw_comment_id = str(comment.get("id") or "")
            comment_id = int(raw_comment_id) if raw_comment_id.isdigit() else 0
            if identity := identities.get(comment_id):
                comment.update(identity)
                comment["telegram_identity_cached_at"] = identity_cached_at
                comment["telegram_identity_version"] = TELEGRAM_IDENTITY_CACHE_VERSION
            reply = comment.get("reply")
            if not isinstance(reply, dict):
                continue
            raw_reply_id = str(reply.get("comment_id") or "")
            reply_id = int(raw_reply_id) if raw_reply_id.isdigit() else 0
            if reply_identity := identities.get(reply_id):
                reply.update(reply_identity)
                reply["telegram_identity_cached_at"] = identity_cached_at
                reply["telegram_identity_version"] = TELEGRAM_IDENTITY_CACHE_VERSION
            normalize_default_telegram_reply_palette(reply)

        # The public embed cannot tell which reaction belongs to the signed-in
        # account. The authenticated message does, so comments open with the
        # correct selection and exact current totals.
        for comment in result.get("items", []):
            if int(comment["id"]) not in reaction_comment_ids:
                continue
            message = by_id.get(int(comment["id"]))
            if message:
                comment["reactions"] = parse_telegram_reactions(message)

        # Public Telegram HTML exposes the blur marker for some videos, but
        # not for spoilered photos. The authenticated message contains the
        # authoritative flag, so use it for both posts and comments.
        for comment in result.get("items", []):
            raw_comment_id = str(comment.get("id") or "")
            if not raw_comment_id.isdigit():
                continue
            message = by_id.get(int(raw_comment_id))
            if not bool(getattr(getattr(message, "media", None), "spoiler", False)):
                continue
            for item in comment.get("media", []):
                if isinstance(item, dict) and item.get("type") in {
                    "photo", "video", "round_video", "animation"
                }:
                    item["spoiler"] = True

        for comment, media_index in targets:
            message = by_id.get(int(comment["id"]))
            document = getattr(message, "document", None) if message else None
            if not document:
                continue
            attribute = next(
                (
                    value
                    for value in getattr(document, "attributes", [])
                    if isinstance(value, DocumentAttributeAudio) and not value.voice
                ),
                None,
            )
            item = comment["media"][media_index]
            mime_type = str(getattr(message.file, "mime_type", "") or "")
            is_image_file = bool(item.get("telegram_file")) and mime_type.startswith("image/")
            if not attribute and not is_image_file:
                continue
            extension = Path(str(getattr(message.file, "name", "") or "")).suffix.lstrip(".").lower()
            if re.fullmatch(r"[a-z0-9]{1,8}", extension or ""):
                item["extension"] = extension
                item["format"] = extension.upper()
            if attribute:
                title_parts = [part for part in (attribute.performer, attribute.title) if part]
                if title_parts:
                    item["title"] = " – ".join(title_parts)
                duration = format_media_duration(attribute.duration)
                size = format_media_size(int(getattr(message.file, "size", 0) or 0))
                item["duration"] = ", ".join(part for part in (duration, size) if part)
                item["playable"] = True
            item["direct_media"] = True
            item["url"] = (
                f"/api/posts/{post_id}/comments/{comment['id']}/media/{media_index}/file"
            )
            if getattr(document, "thumbs", None):
                item["poster"] = (
                    f"/api/posts/{post_id}/comments/{comment['id']}/media/{media_index}/thumbnail"
                )
        await persist_public_comment_identity_cache(username, telegram_post_id)
    except Exception:
        # Public comments must continue to work even if Telegram temporarily
        # refuses the private API request. The original public card remains.
        return
    finally:
        await close_telegram_session(client, session_lock_acquired)


def prune_telegram_media_cache() -> None:
    files = [
        path
        for category, directory in CACHE_CATEGORY_DIRS.items()
        if category != "comments" and directory.exists()
        for path in directory.rglob("*")
        if path.is_file()
    ]
    total_size = sum(path.stat().st_size for path in files)
    if total_size <= TELEGRAM_MEDIA_CACHE_LIMIT_BYTES:
        return
    for path in sorted(files, key=lambda item: item.stat().st_mtime):
        if total_size <= TELEGRAM_MEDIA_CACHE_LIMIT_BYTES:
            break
        try:
            size = path.stat().st_size
            path.unlink()
            total_size -= size
        except OSError:
            continue


async def download_telegram_media(
    post_id: int,
    media_index: int,
    username: str,
    telegram_post_id: int,
    item: dict[str, Any],
) -> Path:
    global telegram_media_access_enabled
    if not telegram_media_access_enabled:
        raise PermissionError("Войдите в Telegram через кнопку в окне плюса")

    destination = cached_telegram_media_path(post_id, media_index, item)
    lock_key = str(destination)
    lock = telegram_media_download_locks.setdefault(lock_key, asyncio.Lock())
    async with lock:
        discard_invalid_cached_media(destination, item)
        if destination.exists() and destination.stat().st_size > 0:
            return await ensure_browser_compatible_video(destination, item)

        destination.parent.mkdir(parents=True, exist_ok=True)
        prune_telegram_media_cache()
        temporary = destination.with_name(f"{destination.stem}.part{destination.suffix}")
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass

        try:
            # Одна сессия Telethon используется для всех резервных
            # загрузок. Без очереди две картинки из одного коллажа могли
            # одновременно открыть sqlite-сессию Telethon и одна из них оставалась пустой.
            async with telegram_session_lock:
                client = await open_telegram_client()
                try:
                    if not await client.is_user_authorized():
                        telegram_media_access_enabled = False
                        raise PermissionError("Войдите в Telegram через кнопку в окне плюса")
                    message = await client.get_messages(username, ids=telegram_post_id)
                    message = await resolve_telegram_album_message(
                        client,
                        username,
                        message,
                        item.get("_album_position"),
                    )
                    if not message or not message.media:
                        raise LookupError("Telegram не нашёл медиафайл в этом посте")
                    # Telethon's convenience downloader picks very small
                    # chunks for document media. Use its range downloader at
                    # the largest safe Telegram fragment size instead.
                    bytes_written = 0
                    with temporary.open("wb") as output:
                        async for chunk in client.iter_download(
                            message.media,
                            request_size=512 * 1024,
                            chunk_size=512 * 1024,
                        ):
                            payload = bytes(chunk)
                            if not payload:
                                continue
                            output.write(payload)
                            bytes_written += len(payload)
                    if bytes_written <= 0:
                        raise LookupError("Telegram не смог отдать этот медиафайл")
                    if not cached_media_matches_declared_type(temporary, item):
                        raise LookupError("Telegram вернул видео вместо изображения из альбома")
                    temporary.replace(destination)
                finally:
                    await client.disconnect()
        except PermissionError:
            raise
        except LookupError:
            raise
        except Exception as exc:
            raise RuntimeError("Не удалось скачать медиа из Telegram") from exc
        finally:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass

        if not destination.exists() or destination.stat().st_size == 0:
            raise RuntimeError("Telegram не отдал медиафайл")
        return await ensure_browser_compatible_video(destination, item)


def parse_media_range(value: str | None, size: int) -> tuple[int, int, bool]:
    if not value:
        return 0, size - 1, False
    match = re.fullmatch(r"bytes=(\d*)-(\d*)", value.strip())
    if not match:
        raise ValueError("Некорректный диапазон медиа")
    start_text, end_text = match.groups()
    if not start_text and not end_text:
        raise ValueError("Некорректный диапазон медиа")
    if start_text:
        start = int(start_text)
        end = int(end_text) if end_text else size - 1
    else:
        suffix_size = int(end_text)
        start = max(0, size - suffix_size)
        end = size - 1
    if start < 0 or end < start or start >= size:
        raise ValueError("Запрошенный диапазон вне файла")
    return start, min(end, size - 1), True


def limit_open_ended_media_range(
    header: str | None,
    start: int,
    end: int,
    is_range: bool,
) -> int:
    """Bound open ranges so the browser can promptly request MP4 metadata."""
    if not is_range or not header or not re.fullmatch(r"bytes=\d+-", header.strip()):
        return end
    window = (
        TELEGRAM_MEDIA_STREAM_CHUNK_BYTES
        if start == 0
        else TELEGRAM_MEDIA_PLAYBACK_WINDOW_BYTES
    )
    return min(end, start + window - 1)


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def was_published_after_added(published_at: str | None, channel_created_at: str) -> bool:
    if not published_at:
        return False
    try:
        published = datetime.fromisoformat(published_at.replace("Z", "+00:00"))
        added = datetime.fromisoformat(channel_created_at.replace("Z", "+00:00"))
        if published.tzinfo is None:
            published = published.replace(tzinfo=timezone.utc)
        if added.tzinfo is None:
            added = added.replace(tzinfo=timezone.utc)
        return published > added
    except ValueError:
        # An unknown or malformed timestamp must never inflate the new counter.
        return False


def db_connect() -> sqlite3.Connection:
    connection = sqlite3.connect(DB_PATH, timeout=30)
    connection.row_factory = sqlite3.Row
    connection.create_function(
        "CASEFOLD_CONTAINS",
        2,
        lambda value, query: int(
            str(query or "").casefold() in str(value or "").casefold()
        ),
        deterministic=True,
    )
    connection.create_function(
        "IS_HIDDEN_POST",
        1,
        lambda value: int(int(value or 0) in hidden_posts),
    )
    connection.execute("PRAGMA foreign_keys = ON")
    return connection


def init_db() -> None:
    with closing(db_connect()) as db:
        db.executescript(
            """
            PRAGMA journal_mode = WAL;

            CREATE TABLE IF NOT EXISTS channels (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                title TEXT NOT NULL,
                url TEXT NOT NULL,
                avatar_url TEXT,
                created_at TEXT NOT NULL,
                last_checked_at TEXT,
                last_error TEXT,
                enabled INTEGER NOT NULL DEFAULT 1,
                is_favorite INTEGER NOT NULL DEFAULT 0,
                is_ignored INTEGER NOT NULL DEFAULT 0,
                is_verified INTEGER NOT NULL DEFAULT 0,
                emoji_status_id TEXT
            );

            CREATE TABLE IF NOT EXISTS posts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
                telegram_post_id INTEGER NOT NULL,
                text TEXT NOT NULL DEFAULT '',
                text_html TEXT NOT NULL DEFAULT '',
                media_json TEXT NOT NULL DEFAULT '[]',
                media_above_text INTEGER NOT NULL DEFAULT 1,
                context_json TEXT NOT NULL DEFAULT '{}',
                reactions_json TEXT NOT NULL DEFAULT '[]',
                published_at TEXT,
                fetched_at TEXT NOT NULL,
                views TEXT,
                original_url TEXT NOT NULL,
                viewed_at TEXT,
                display_session TEXT,
                is_baseline INTEGER NOT NULL DEFAULT 0,
                is_favorite INTEGER NOT NULL DEFAULT 0,
                is_deleted INTEGER NOT NULL DEFAULT 0,
                UNIQUE(channel_id, telegram_post_id)
            );

            CREATE INDEX IF NOT EXISTS idx_posts_status
            ON posts(viewed_at, published_at DESC, id DESC);

            CREATE TABLE IF NOT EXISTS app_meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            """
        )
        # Restore posts that the previous page-session algorithm marked as read
        # before the user had actually scrolled to them. New versions no longer
        # use display_session, so this one-time cleanup is safe on every start.
        db.execute(
            """
            UPDATE posts
            SET viewed_at = NULL, display_session = NULL
            WHERE display_session IS NOT NULL
            """
        )
        post_columns = {
            row["name"] for row in db.execute("PRAGMA table_info(posts)").fetchall()
        }
        channel_columns = {
            row["name"] for row in db.execute("PRAGMA table_info(channels)").fetchall()
        }
        if "is_favorite" not in channel_columns:
            db.execute(
                "ALTER TABLE channels ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0"
            )
        if "is_ignored" not in channel_columns:
            db.execute(
                "ALTER TABLE channels ADD COLUMN is_ignored INTEGER NOT NULL DEFAULT 0"
            )
        if "is_verified" not in channel_columns:
            db.execute(
                "ALTER TABLE channels ADD COLUMN is_verified INTEGER NOT NULL DEFAULT 0"
            )
        if "emoji_status_id" not in channel_columns:
            db.execute("ALTER TABLE channels ADD COLUMN emoji_status_id TEXT")
        if "is_baseline" not in post_columns:
            db.execute(
                "ALTER TABLE posts ADD COLUMN is_baseline INTEGER NOT NULL DEFAULT 0"
            )
        if "is_favorite" not in post_columns:
            db.execute(
                "ALTER TABLE posts ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0"
            )
        if "is_deleted" not in post_columns:
            db.execute(
                "ALTER TABLE posts ADD COLUMN is_deleted INTEGER NOT NULL DEFAULT 0"
            )
        if "context_json" not in post_columns:
            db.execute(
                "ALTER TABLE posts ADD COLUMN context_json TEXT NOT NULL DEFAULT '{}'"
            )
        if "text_html" not in post_columns:
            db.execute(
                "ALTER TABLE posts ADD COLUMN text_html TEXT NOT NULL DEFAULT ''"
            )
        if "reactions_json" not in post_columns:
            db.execute(
                "ALTER TABLE posts ADD COLUMN reactions_json TEXT NOT NULL DEFAULT '[]'"
            )
        if "media_above_text" not in post_columns:
            # Telegram normally places the caption below its media. Existing
            # cached posts therefore get the common layout immediately; each
            # subsequent channel refresh replaces it with the exact per-post
            # value parsed from Telegram.
            db.execute(
                "ALTER TABLE posts ADD COLUMN media_above_text INTEGER NOT NULL DEFAULT 1"
            )
        baseline_migration = db.execute(
            "SELECT value FROM app_meta WHERE key = 'new_counts_from_addition_v1'"
        ).fetchone()
        if not baseline_migration:
            db.execute(
                "UPDATE posts SET viewed_at = COALESCE(viewed_at, ?), display_session = NULL",
                (utc_now(),),
            )
            db.execute(
                "INSERT INTO app_meta (key, value) VALUES ('new_counts_from_addition_v1', ?)",
                (utc_now(),),
            )
        separate_baseline_migration = db.execute(
            "SELECT value FROM app_meta WHERE key = 'separate_baseline_v1'"
        ).fetchone()
        if not separate_baseline_migration:
            existing_posts = db.execute(
                """
                SELECT p.id, p.published_at, c.created_at AS channel_created_at
                FROM posts p
                JOIN channels c ON c.id = p.channel_id
                """
            ).fetchall()
            for post in existing_posts:
                if not was_published_after_added(
                    post["published_at"], post["channel_created_at"]
                ):
                    db.execute(
                        "UPDATE posts SET is_baseline = 1, viewed_at = NULL WHERE id = ?",
                        (post["id"],),
                    )
            db.execute(
                "INSERT INTO app_meta (key, value) VALUES ('separate_baseline_v1', ?)",
                (utc_now(),),
            )
        db.commit()


def normalize_channel_link(value: str) -> tuple[str, str]:
    raw = value.strip()
    if not raw:
        raise ValueError("Вставьте ссылку на публичный канал")

    if USERNAME_RE.fullmatch(raw):
        username = raw
    elif raw.startswith("@"):
        username = raw[1:]
    else:
        if "://" not in raw:
            raw = "https://" + raw
        parsed = urlparse(raw)
        if parsed.hostname and parsed.hostname.lower() not in TELEGRAM_HOSTS:
            raise ValueError("Нужна ссылка вида https://t.me/channel_name")
        parts = [part for part in parsed.path.split("/") if part]
        if parts and parts[0].lower() == "s":
            parts = parts[1:]
        if not parts or parts[0].lower() in RESERVED_PATHS or parts[0].startswith("+"):
            raise ValueError("Это не ссылка на публичный канал")
        username = parts[0]

    if not USERNAME_RE.fullmatch(username):
        raise ValueError("Не удалось определить имя публичного канала")
    return username, f"https://t.me/{username}"


def write_channels_file(*, excluded_usernames: set[str] | None = None) -> None:
    """Keep an editable additive channel list next to the cache folders."""
    excluded = {item.casefold() for item in (excluded_usernames or set())}
    links: dict[str, str] = {}
    if CHANNELS_FILE.exists():
        try:
            for line in CHANNELS_FILE.read_text(encoding="utf-8-sig").splitlines():
                value = line.split("#", 1)[0].strip()
                if not value:
                    continue
                try:
                    username, url = normalize_channel_link(value)
                except ValueError:
                    continue
                if username.casefold() not in excluded:
                    links[username.casefold()] = url
        except OSError:
            pass
    with closing(db_connect()) as db:
        rows = db.execute("SELECT username, url FROM channels ORDER BY username COLLATE NOCASE").fetchall()
    for row in rows:
        username = str(row["username"])
        if username.casefold() not in excluded:
            links[username.casefold()] = str(row["url"] or f"https://t.me/{username}")
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    content = (
        "# Public Telegram channels, one link or username per line.\n"
        "# Add a new line here and refresh the site; the plus button is optional.\n\n"
        + "\n".join(links[key] for key in sorted(links))
        + ("\n" if links else "")
    )
    temporary = CHANNELS_FILE.with_suffix(".tmp")
    temporary.write_text(content, encoding="utf-8")
    temporary.replace(CHANNELS_FILE)


async def import_channels_file() -> int:
    if not CHANNELS_FILE.exists():
        write_channels_file()
        return 0
    async with channels_file_lock:
        try:
            lines = CHANNELS_FILE.read_text(encoding="utf-8-sig").splitlines()
        except OSError:
            return 0
        candidates: dict[str, tuple[str, str]] = {}
        for line in lines:
            value = line.split("#", 1)[0].strip()
            if not value:
                continue
            try:
                username, url = normalize_channel_link(value)
            except ValueError:
                continue
            candidates[username.casefold()] = (username, url)
        if not candidates:
            return 0
        with closing(db_connect()) as db:
            rows = db.execute("SELECT username FROM channels").fetchall()
        existing = {str(row["username"]).casefold() for row in rows}
        added = 0
        added_channel_ids: list[int] = []
        for key, (username, canonical_url) in candidates.items():
            if key in existing:
                continue
            try:
                scraped = await fetch_public_channel(username)
            except Exception:
                continue
            try:
                with closing(db_connect()) as db:
                    now = utc_now()
                    cursor = db.execute(
                        """
                        INSERT INTO channels (username, title, url, avatar_url, created_at, last_checked_at)
                        VALUES (?, ?, ?, ?, ?, ?)
                        """,
                        (username, scraped["title"], canonical_url, scraped["avatar_url"], now, now),
                    )
                    channel_id = int(cursor.lastrowid)
                    db.commit()
            except sqlite3.IntegrityError:
                continue
            save_scraped_channel(channel_id, scraped, initial=True)
            existing.add(key)
            added_channel_ids.append(channel_id)
            added += 1
        if added_channel_ids:
            await hydrate_channel_identities(added_channel_ids)
        return added


def style_photo_url(style: str | None) -> str | None:
    if not style:
        return None
    match = PHOTO_URL_RE.search(style)
    return match.group(1).replace("&amp;", "&") if match else None


def telegram_standard_emoji_url(node: Any) -> str | None:
    source = style_photo_url(node.get("style"))
    if not source:
        return None
    url = urljoin("https://telegram.org", source)
    parsed = urlparse(url)
    if (
        parsed.scheme == "https"
        and parsed.hostname in {"telegram.org", "www.telegram.org"}
        and parsed.path.startswith("/img/emoji/")
    ):
        return url
    return None


def parse_link_previews(message: Any, seen: set[str]) -> list[dict[str, Any]]:
    """Preserve Telegram's native external-link cards for posts and comments."""

    previews: list[dict[str, Any]] = []
    for preview in message.select(".tgme_widget_message_link_preview[href]"):
        url = str(preview.get("href") or "").strip()
        parsed = urlparse(url)
        if (
            not url
            or url in seen
            or parsed.scheme.lower() not in {"http", "https"}
            or not parsed.hostname
        ):
            continue
        site_node = preview.select_one(".link_preview_site_name")
        title_node = preview.select_one(".link_preview_title")
        description_node = preview.select_one(".link_preview_description")
        image_node = preview.select_one(
            ".link_preview_right_image, .link_preview_image, .link_preview_image_wrap"
        )
        poster = (
            style_photo_url(image_node.get("style")) if image_node else None
        )
        site_name = site_node.get_text(" ", strip=True) if site_node else parsed.hostname
        title = title_node.get_text(" ", strip=True) if title_node else ""
        description = (
            description_node.get_text(" ", strip=True) if description_node else ""
        )
        item: dict[str, Any] = {
            "type": "link_preview",
            "url": url,
            "site_name": site_name,
            "title": title,
            "description": description,
        }
        if poster:
            item["poster"] = poster
        previews.append(item)
        seen.add(url)
    return previews


def telegram_media_has_spoiler(element: Any) -> bool:
    """Read Telegram's public blur marker without leaking from post text."""

    current = element
    while current is not None:
        classes = " ".join(current.get("class", [])).casefold()
        if any(marker in classes for marker in ("blured", "blurred", "spoiler")):
            return True
        current = current.parent
        if current is not None and "tgme_widget_message" in set(current.get("class", [])):
            break
    return False


def telegram_unsupported_video_player(unsupported: Any) -> Any | None:
    if unsupported is None:
        return None
    return unsupported.find_parent(
        class_=lambda value: value
        and "video_player" in " ".join(value if isinstance(value, list) else [value])
    )


def telegram_hidden_unsupported_fallback(unsupported: Any) -> bool:
    """Return whether Telegram already supplied a normal visible alternative.

    Text-only posts can contain both ``media_supported_cont`` and a hidden
    ``media_not_supported_cont`` for obsolete embedding clients. The latter
    is not post media and must never become a downloadable placeholder.
    """

    if unsupported is None:
        return False
    return unsupported.find_parent(
        class_=lambda value: value
        and "media_not_supported_cont" in (
            value if isinstance(value, list) else str(value).split()
        )
    ) is not None


def parse_media(message: Any) -> list[dict[str, Any]]:
    media: list[dict[str, Any]] = []
    seen: set[str] = set()

    for sticker in message.select(".tgme_widget_message_sticker"):
        url = sticker.get("data-webm") or sticker.get("data-webp")
        if not url or url in seen:
            continue
        extension = Path(urlparse(url).path).suffix.lstrip(".").lower()
        if extension not in {"webp", "webm", "mp4"}:
            extension = "webp"
        item: dict[str, Any] = {
            "type": "sticker",
            "url": url,
            "format": extension.upper(),
            "extension": extension,
        }
        if extension in {"webm", "mp4"}:
            item["animated"] = True
        media.append(item)
        seen.add(url)

    # Telegram's current public comment widget keeps vector stickers in a
    # separate <picture> instead of the older data-webm/data-webp wrapper.
    # Treat the TGS source as real media so it does not fall through to the
    # misleading "media unavailable" placeholder.
    for tgs_sticker in message.select(".tgme_widget_message_tgsticker"):
        source = tgs_sticker.select_one(
            'source[type="application/x-tgsticker"][srcset]'
        )
        url = source.get("srcset") if source else None
        if not url or url in seen:
            continue
        media.append(
            {
                "type": "sticker",
                "url": url,
                "format": "TGS",
                "extension": "tgs",
                "animated": True,
            }
        )
        seen.add(url)

    for video_sticker in message.select(".tgme_widget_message_videosticker"):
        video = video_sticker.select_one("video[src]")
        url = video.get("src") if video else None
        if not url or url in seen:
            continue
        extension = Path(urlparse(url).path).suffix.lstrip(".").lower()
        if extension not in {"webm", "mp4"}:
            extension = "webm"
        item: dict[str, Any] = {
            "type": "sticker",
            "url": url,
            "format": extension.upper(),
            "extension": extension,
            "animated": True,
        }
        poster = video.get("poster") if video else None
        if not poster and video:
            poster_image = video.select_one("img[src]")
            poster = poster_image.get("src") if poster_image else None
        if poster:
            item["poster"] = poster
        media.append(item)
        seen.add(url)

    for element in message.select(".tgme_widget_message_photo_wrap"):
        url = style_photo_url(element.get("style"))
        if url and url not in seen:
            item = {"type": "photo", "url": url}
            if telegram_media_has_spoiler(element):
                item["spoiler"] = True
            media.append(item)
            seen.add(url)

    for audio in message.select("audio"):
        source = audio.select_one("source[src]")
        url = audio.get("src") or (source.get("src") if source else None)
        if not url or url in seen:
            continue
        extension = Path(urlparse(url).path).suffix.lstrip(".").lower()
        if not re.fullmatch(r"[a-z0-9]{1,8}", extension):
            extension = "ogg"
        classes = set(audio.get("class", []))
        audio_container = audio.find_parent()
        title_node = audio_container.select_one(
            ".tgme_widget_message_document_title, .tgme_widget_message_audio_title, .tgme_widget_message_music_title"
        )
        # Telegram uses a voice-player class for some music documents as well.
        media_type = "audio" if title_node else (
            "voice" if any("voice" in name for name in classes) else "audio"
        )
        item = {
            "type": media_type,
            "url": url,
            "format": extension.upper(),
            "extension": extension,
        }
        duration = audio.find_parent().select_one(
            ".tgme_widget_message_voice_duration"
        )
        if duration:
            item["duration"] = duration.get_text(" ", strip=True)
        waveform = audio.get("data-waveform", "")
        if waveform:
            # Telegram includes the original 0..31 voice waveform directly in
            # its public discussion embed.  Preserve it for the UI instead of
            # drawing a generic, uniform stripe.
            values: list[int] = []
            for value in waveform.split(","):
                try:
                    values.append(max(0, min(31, int(value))))
                except ValueError:
                    continue
            if values:
                item["waveform"] = values
        if media_type == "audio":
            if title_node:
                title = title_node.get_text(" ", strip=True)
                artist_node = audio_container.select_one(
                    ".tgme_widget_message_document_extra, .tgme_widget_message_audio_performer, .tgme_widget_message_music_performer"
                )
                artist = artist_node.get_text(" ", strip=True) if artist_node else ""
                is_size = re.search(r"\b\d+(?:[.,]\d+)?\s*(?:KB|MB|GB|КБ|МБ|ГБ)\b", artist, re.I)
                item["title"] = f"{artist} – {title}" if artist and not is_size else title
            thumb = audio_container.select_one(
                ".tgme_widget_message_document_thumb, .tgme_widget_message_audio_thumb, img[src]"
            )
            if thumb:
                poster = thumb.get("src") or style_photo_url(thumb.get("style"))
                if poster:
                    item["poster"] = poster
        media.append(item)
        seen.add(url)

    for video in message.select("video"):
        url = video.get("src")
        poster = video.get("poster")
        if url and url not in seen:
            extension = Path(urlparse(url).path).suffix.lstrip(".").lower()
            if not re.fullmatch(r"[a-z0-9]{1,8}", extension):
                extension = "mp4"
            class_names = " ".join(video.get("class", [])).lower()
            if "roundvideo" in class_names:
                media_type = "round_video"
            elif (
                "animation" in class_names
                or "gif" in class_names
                or (video.has_attr("autoplay") and video.has_attr("loop"))
            ):
                media_type = "animation"
            else:
                media_type = "video"
            if not poster:
                player = video.find_parent(
                    class_=lambda value: value and "video_player" in " ".join(value if isinstance(value, list) else [value])
                )
                thumb = player.select_one(".tgme_widget_message_video_thumb") if player else None
                poster = style_photo_url(thumb.get("style")) if thumb else None
            item = {
                "type": media_type,
                "url": url,
                "format": extension.upper(),
                "extension": extension,
            }
            if poster:
                item["poster"] = poster
            player = video.find_parent(
                class_=lambda value: value and "video_player" in " ".join(value if isinstance(value, list) else [value])
            )
            duration_node = player.select_one(
                ".tgme_widget_message_video_duration, .message_video_duration"
            ) if player else None
            if duration_node:
                item["duration"] = duration_node.get_text(" ", strip=True)
            if telegram_media_has_spoiler(player or video):
                item["spoiler"] = True
            media.append(item)
            seen.add(url)

    # Telegram does not expose a direct file URL for oversized public videos.
    # Preserve the real Telegram media block instead of replacing it with an
    # unrelated external link from the post text.
    unavailable_player = message.select_one(
        ".tgme_widget_message_video_player.not_supported"
    )
    if unavailable_player is None:
        unavailable_player = telegram_unsupported_video_player(
            message.select_one(
                ".tgme_widget_message_video_player .message_media_not_supported_wrap"
            )
        )
    has_direct_video = any(
        item.get("type") in {"video", "round_video", "animation"}
        for item in media
    )
    if unavailable_player and not has_direct_video:
        telegram_url = unavailable_player.get("href")
        thumb = unavailable_player.select_one(
            ".tgme_widget_message_video_thumb"
        )
        duration_node = unavailable_player.select_one(
            ".tgme_widget_message_video_duration, .message_video_duration"
        )
        item = {
            "type": "telegram_video",
            "url": urljoin("https://t.me", telegram_url or ""),
            "format": "TELEGRAM",
        }
        poster = style_photo_url(thumb.get("style")) if thumb else None
        if poster:
            item["poster"] = poster
        if duration_node:
            item["duration"] = duration_node.get_text(" ", strip=True)
        if telegram_media_has_spoiler(unavailable_player):
            item["spoiler"] = True
        media.append(item)

    for document in message.select(".tgme_widget_message_document_wrap"):
        url = document.get("href")
        title_node = document.select_one(".tgme_widget_message_document_title")
        extra_node = document.select_one(".tgme_widget_message_document_extra")
        if not url or not title_node:
            continue
        title = title_node.get_text(" ", strip=True)
        has_audio_icon = document.select_one(
            ".tgme_widget_message_document_icon.audio"
        ) is not None
        extension = Path(title).suffix.lstrip(".").lower()
        extra = extra_node.get_text(" ", strip=True) if extra_node else ""
        if not extension:
            extension_match = re.search(
                r"\b(mp3|m4a|aac|flac|wav|ogg|opus)\b", extra, re.I
            )
            extension = extension_match.group(1).lower() if extension_match else ""
        looks_like_file_size = bool(
            re.search(r"\b\d+(?:[.,]\d+)?\s*(?:KB|MB|GB|TB|КБ|МБ|ГБ)\b", extra, re.I)
        )
        # Public Telegram embeds often omit the extension for music documents.
        # In that layout the second line is the performer, unlike a normal
        # document which has a size such as "1.4 MB".
        # Telegram can use an audio-looking icon for an arbitrary attachment.
        # The extension is authoritative: .ptc/.zip/etc. are normal files.
        is_audio = extension in AUDIO_DOCUMENT_EXTENSIONS or (
            not extension
            and (
                has_audio_icon
                or (bool(extra) and not looks_like_file_size)
                or title.strip().casefold() in {"audio", "music", "аудио", "музыка"}
            )
        )
        is_image = extension in IMAGE_DOCUMENT_EXTENSIONS
        is_video = extension in VIDEO_DOCUMENT_EXTENSIONS
        item = {
            "type": (
                "audio" if is_audio else "photo" if is_image else "video" if is_video else "document"
            ),
            "url": url,
            "name": title,
        }
        if is_image or is_video:
            # Public embeds only expose the Telegram post URL for attached
            # image/video file. serialize_post replaces it with the authenticated
            # local media endpoint when an account is signed in.
            item["telegram_file"] = True
        if is_audio:
            if not extension:
                extension = "mp3"
            item["title"] = f"{extra} – {title}" if extra and not looks_like_file_size else title
            # The public discussion widget exposes no file URL for this music
            # card. Keep its Telegram link instead of trying to play its HTML.
            item["playable"] = False
        if re.fullmatch(r"[a-z0-9]{1,8}", extension or "", re.I):
            item["format"] = extension.upper()
            item["extension"] = extension
        if extra_node:
            item["size"] = extra
        if is_audio:
            duration_match = re.search(r"\b\d{1,2}:\d{2}\b", extra)
            if duration_match:
                item["duration"] = duration_match.group(0)
            thumb = document.select_one(
                ".tgme_widget_message_document_thumb, .tgme_widget_message_audio_thumb, img[src]"
            )
            if thumb:
                poster = thumb.get("src") or style_photo_url(thumb.get("style"))
                if poster:
                    item["poster"] = poster
        media.append(item)

    media.extend(parse_link_previews(message, seen))

    # Telegram replaces a few kinds of public media (polls, paid/unsupported
    # attachments and some removed embeds) with an otherwise invisible block.
    # Keep an honest, clickable placeholder so a text-light post never turns
    # into a blank card when no Telegram account is connected. An authorised
    # hydration pass replaces this item with the real poll/service below.
    unsupported = message.select_one(".message_media_not_supported_wrap")
    if (
        unsupported
        and not telegram_unsupported_video_player(unsupported)
        and not telegram_hidden_unsupported_fallback(unsupported)
        and not media
    ):
        open_link = unsupported.select_one("a[href]")
        target = urljoin("https://t.me", open_link.get("href") or "") if open_link else ""
        media.append(
            {
                "type": "service",
                "service": "telegram_unavailable",
                "icon": "↗",
                "title": "Медиа доступно только в Telegram",
                "description": "Открыть публикацию в Telegram",
                "url": target,
            }
        )

    return media


TELEGRAM_LAYOUT_MEDIA_SELECTOR = ", ".join(
    (
        ".tgme_widget_message_grouped_wrap",
        ".tgme_widget_message_photo_wrap",
        ".tgme_widget_message_video_player",
        ".tgme_widget_message_document_wrap",
        ".tgme_widget_message_sticker",
        ".tgme_widget_message_tgsticker",
        ".tgme_widget_message_videosticker",
        ".tgme_widget_message_poll",
        ".message_media_not_supported_wrap",
        "audio",
        "video",
    )
)


def parse_media_above_text(
    message: Any,
    text_node: Any,
    media: list[dict[str, Any]],
) -> bool:
    """Read Telegram's per-post choice of caption above or below media."""

    if text_node is None or not any(
        isinstance(item, dict) and item.get("type") != "link_preview"
        for item in media
    ):
        return True
    media_node = message.select_one(TELEGRAM_LAYOUT_MEDIA_SELECTOR)
    if media_node is None or text_node.find(media_node) is not None:
        return True
    positions = {
        id(node): index
        for index, node in enumerate(message.descendants)
        if getattr(node, "name", None)
    }
    return positions.get(id(media_node), 10**9) < positions.get(id(text_node), 10**9)


def telegram_text_plain(value: Any) -> str:
    """Return text from Telethon's TextWithEntities without its repr."""

    return str(getattr(value, "text", value) or "")


def telegram_poll_option_key(value: Any) -> str:
    try:
        return bytes(value or b"").hex()
    except (TypeError, ValueError):
        return str(value or "")


def parse_telegram_poll(message: Any) -> dict[str, Any] | None:
    """Turn a private Telegram MessageMediaPoll into a renderable feed item."""

    media = getattr(message, "media", None)
    poll = getattr(media, "poll", None)
    if poll is None or not hasattr(poll, "answers"):
        return None

    poll_results = getattr(media, "results", None)
    result_by_option: dict[str, Any] = {
        telegram_poll_option_key(getattr(result, "option", b"")): result
        for result in (getattr(poll_results, "results", None) or [])
    }
    answers: list[dict[str, Any]] = []
    for answer in getattr(poll, "answers", []) or []:
        option_key = telegram_poll_option_key(getattr(answer, "option", b""))
        result = result_by_option.get(option_key)
        voters = getattr(result, "voters", None) if result is not None else None
        answers.append(
            {
                "text": telegram_text_plain(getattr(answer, "text", "")),
                "option": option_key,
                "voters": int(voters) if isinstance(voters, int) else None,
                "chosen": bool(getattr(result, "chosen", False)) if result else False,
                "correct": bool(getattr(result, "correct", False)) if result else False,
            }
        )
    if not answers:
        return None

    total_voters = getattr(poll_results, "total_voters", 0)
    return {
        "type": "poll",
        "question": telegram_text_plain(getattr(poll, "question", "")),
        "answers": answers,
        "total_voters": int(total_voters) if isinstance(total_voters, int) else 0,
        "closed": bool(getattr(poll, "closed", False)),
        "multiple_choice": bool(getattr(poll, "multiple_choice", False)),
        "quiz": bool(getattr(poll, "quiz", False)),
    }


def parse_telegram_service_action(message: Any) -> dict[str, Any] | None:
    """Return a presentable card for Telegram service messages we can identify."""

    action = getattr(message, "action", None)
    action_name = type(action).__name__ if action is not None else ""
    media = getattr(message, "media", None)
    media_name = type(media).__name__ if media is not None else ""

    # Giveaway announcements are regular messages with a special media
    # payload, not MessageService actions. Public Telegram embeds render
    # them as an empty unsupported-media block, so obtain the card details
    # from the authorised session.
    if media_name == "MessageMediaGiveaway":
        stars = getattr(media, "stars", None)
        quantity = int(getattr(media, "quantity", 0) or 0)
        months = int(getattr(media, "months", 0) or 0)
        only_new = bool(getattr(media, "only_new_subscribers", False))
        prize_description = str(getattr(media, "prize_description", "") or "").strip()
        if stars is not None:
            prize = f"{quantity or 1} Telegram Stars"
            title = "Розыгрыш звёзд"
            icon = "✦"
        else:
            subscription = "подписка Telegram Premium"
            if quantity > 1:
                subscription = f"{quantity} подписки Telegram Premium"
            if months:
                subscription += f" на {months} мес"
            prize = subscription
            title = "Розыгрыш Telegram Premium"
            icon = "🎁"
        details = [f"Разыгрывается: {prize}."]
        if only_new:
            details.append("Только для новых подписчиков.")
        if prize_description:
            details.append(prize_description)
        return {
            "type": "service",
            "service": "giveaway",
            "icon": icon,
            "title": title,
            "description": " ".join(details),
        }

    if media_name == "MessageMediaGiveawayResults":
        is_stars_giveaway = getattr(media, "stars", None) is not None
        winners = int(getattr(media, "winners_count", 0) or 0)
        months = int(getattr(media, "months", 0) or 0)
        prize_description = str(getattr(media, "prize_description", "") or "").strip()
        title = "Результаты розыгрыша звёзд" if is_stars_giveaway else "Результаты розыгрыша Telegram Premium"
        details: list[str] = []
        if winners:
            details.append(f"Победителей: {winners}.")
        if not is_stars_giveaway and months:
            details.append(f"Подписка Telegram Premium на {months} мес.")
        if prize_description:
            details.append(prize_description)
        if not details:
            details.append("Telegram опубликовал результаты розыгрыша.")
        winner_ids: list[int] = []
        for winner in getattr(media, "winners", None) or []:
            try:
                winner_id = int(getattr(winner, "user_id", winner) or 0)
            except (TypeError, ValueError):
                winner_id = 0
            if winner_id:
                winner_ids.append(winner_id)
        return {
            "type": "service",
            "service": "giveaway_results",
            "icon": "✦" if is_stars_giveaway else "🎁",
            "title": title,
            "description": " ".join(details),
            "winner_ids": winner_ids,
        }

    if action_name == "MessageActionGiveawayLaunch":
        is_stars_giveaway = getattr(action, "stars", None) is not None
        return {
            "type": "service",
            "service": "giveaway_launch",
            "icon": "✦" if is_stars_giveaway else "🎁",
            "title": "Розыгрыш звёзд запущен" if is_stars_giveaway else "Розыгрыш запущен",
            "description": (
                "В этом канале начался розыгрыш Telegram Stars."
                if is_stars_giveaway
                else "В этом канале начался розыгрыш Telegram."
            ),
        }
    if action_name == "MessageActionGiveawayResults":
        winners = int(getattr(action, "winners_count", 0) or 0)
        description = "Telegram опубликовал результаты розыгрыша."
        if winners:
            description = f"Telegram объявил победителей: {winners}."
        return {
            "type": "service",
            "service": "giveaway_results",
            "icon": "🏆",
            "title": "Результаты розыгрыша",
            "description": description,
        }
    return None


async def hydrate_giveaway_winner_names(
    client: TelegramClient,
    service: dict[str, Any] | None,
) -> dict[str, Any] | None:
    """Add visible Telegram names to giveaway result cards when available."""

    if not service or service.get("service") != "giveaway_results":
        return service
    raw_ids = service.pop("winner_ids", [])
    if not isinstance(raw_ids, list):
        return service

    names: list[str] = []
    for raw_id in raw_ids:
        try:
            entity = await client.get_entity(int(raw_id))
        except Exception:
            continue
        username = str(getattr(entity, "username", "") or "").strip()
        if username:
            names.append(f"@{username}")
            continue
        display_name = " ".join(
            part
            for part in [
                str(getattr(entity, "first_name", "") or "").strip(),
                str(getattr(entity, "last_name", "") or "").strip(),
            ]
            if part
        ).strip()
        if display_name:
            names.append(display_name)

    if names:
        label = "Победитель" if len(names) == 1 else "Победители"
        description = str(service.get("description") or "").strip()
        service["description"] = f"{description} {label}: {', '.join(names)}.".strip()
    return service


def parse_telegram_rich_message(message: Any) -> dict[str, str] | None:
    """Convert Telegram's RichMessage blocks into feed text and safe HTML."""

    rich_message = getattr(message, "rich_message", None)
    if rich_message is None or not hasattr(rich_message, "to_dict"):
        return None
    try:
        payload = rich_message.to_dict()
    except Exception:
        return None
    blocks = payload.get("blocks") if isinstance(payload, dict) else None
    if not isinstance(blocks, list) or not blocks:
        return None

    def rich_text(value: Any) -> str:
        if value is None:
            return ""
        if isinstance(value, str):
            return escape(value)
        if not isinstance(value, dict):
            return escape(str(value))
        kind = str(value.get("_") or "")
        if kind == "TextEmpty":
            return ""
        if kind == "TextPlain":
            return escape(str(value.get("text") or ""))
        if kind == "TextConcat":
            return "".join(rich_text(item) for item in value.get("texts", []))
        content = rich_text(value.get("text"))
        if kind == "TextBold":
            return f"<strong>{content}</strong>"
        if kind == "TextItalic":
            return f"<em>{content}</em>"
        if kind == "TextUnderline":
            return f"<u>{content}</u>"
        if kind == "TextStrike":
            return f"<s>{content}</s>"
        if kind == "TextFixed":
            return f"<code>{content}</code>"
        if kind in {"TextSubscript", "TextSuperscript"}:
            tag = "sub" if kind == "TextSubscript" else "sup"
            return f"<{tag}>{content}</{tag}>"
        if kind == "TextMarked":
            return f"<mark>{content}</mark>"
        if kind == "TextUrl":
            url = str(value.get("url") or "").strip()
            if url.startswith(("https://", "http://", "tg://")):
                return f'<a href="{escape(url, quote=True)}">{content}</a>'
            return content
        if kind == "TextEmail":
            email = str(value.get("email") or value.get("text") or "").strip()
            return f'<a href="mailto:{escape(email, quote=True)}">{content}</a>' if email else content
        if kind == "TextPhone":
            phone = str(value.get("phone") or value.get("text") or "").strip()
            return f'<a href="tel:{escape(phone, quote=True)}">{content}</a>' if phone else content
        # Other wrappers still carry the useful nested text field.
        return content

    def render_block(block: Any) -> str:
        if not isinstance(block, dict):
            return ""
        kind = str(block.get("_") or "")
        text = rich_text(block.get("text"))
        if kind in {"PageBlockTitle", "PageBlockHeader"}:
            return f"<h3>{text}</h3>" if text else ""
        if kind == "PageBlockSubheader":
            return f"<h4>{text}</h4>" if text else ""
        if kind == "PageBlockParagraph":
            return f"<p>{text}</p>" if text else "<br>"
        if kind == "PageBlockQuote":
            caption = rich_text(block.get("caption"))
            return f"<blockquote>{text}{caption}</blockquote>" if (text or caption) else ""
        if kind == "PageBlockPreformatted":
            return f"<pre>{text}</pre>" if text else ""
        if kind == "PageBlockDivider":
            return "<hr>"
        if kind in {"PageBlockOrderedList", "PageBlockList"}:
            tag = "ol" if kind == "PageBlockOrderedList" else "ul"
            items_html: list[str] = []
            for item in block.get("items", []):
                if not isinstance(item, dict):
                    continue
                item_kind = str(item.get("_") or "")
                if item_kind in {"PageListOrderedItemText", "PageListItemText"}:
                    item_html = rich_text(item.get("text"))
                else:
                    item_html = "".join(render_block(part) for part in item.get("blocks", []))
                if item_html:
                    items_html.append(f"<li>{item_html}</li>")
            return f"<{tag}>{''.join(items_html)}</{tag}>" if items_html else ""
        return ""

    html = "".join(render_block(block) for block in blocks)
    plain = BeautifulSoup(html, "html.parser").get_text("\n", strip=True)
    if not plain:
        return None
    return {"text": plain, "html": html}


def parse_telegram_entity_message(
    message: Any,
    username: str,
) -> dict[str, str] | None:
    """Render entity markup hidden by Telegram's public post widget."""

    text = telegram_text_plain(getattr(message, "message", ""))
    entities = getattr(message, "entities", None) or []
    supported_entity_types = {"MessageEntityCustomEmoji", "MessageEntitySpoiler"}
    if not text or not any(
        type(entity).__name__ in supported_entity_types for entity in entities
    ):
        return None
    try:
        raw_html = telethon_html.unparse(text, entities)
        wrapper = BeautifulSoup(f"<div>{raw_html}</div>", "html.parser").div
        safe_html = sanitize_telegram_text_html(wrapper, username) if wrapper else ""
    except Exception:
        return None
    return {"text": text, "html": safe_html} if safe_html else None


def parse_telegram_user_colors(soup: Any) -> dict[str, dict[str, str]]:
    """Read Telegram's own reply palette, preferring its dark-theme values."""

    telegram_dark_default = dict(TELEGRAM_DEFAULT_REPLY_PALETTE)
    light: dict[str, dict[str, str]] = {}
    dark: dict[str, dict[str, str]] = {}
    for style in soup.select("style"):
        css = style.get_text(" ", strip=False)
        for rule in re.finditer(r"([^{}]+)\{([^{}]*)\}", css):
            selectors, declarations = rule.groups()
            color_ids = set(re.findall(r"\.user-color-(\d+)\b", selectors))
            if not color_ids:
                continue
            accent_match = re.search(
                r"--user-accent-color\s*:\s*(#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?)\s*;",
                declarations,
            )
            background_match = re.search(
                r"--user-background\s*:\s*(#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?)\s*;",
                declarations,
            )
            line_gradient_match = re.search(
                r"--user-line-gradient\s*:\s*((?:repeating-)?linear-gradient\([^;]+\))\s*;",
                declarations,
            )
            if not accent_match or not background_match:
                continue
            palette = {
                "accent_color": accent_match.group(1).lower(),
                "background_color": background_match.group(1).lower(),
            }
            if line_gradient_match and re.fullmatch(
                r"(?:repeating-)?linear-gradient\([a-zA-Z#0-9.,%()\s-]+\)",
                line_gradient_match.group(1),
            ):
                palette["line_gradient"] = line_gradient_match.group(1)
            is_dark = "body.dark" in selectors or "html.theme_dark" in selectors
            target = dark if is_dark else light
            for color_id in color_ids:
                target[color_id] = palette
    colors = {str(color_id): telegram_dark_default for color_id in range(7)}
    colors["default"] = telegram_dark_default
    colors.update(light)
    colors.update(dark)
    return colors


def add_telegram_reply_appearance(
    reply_node: Any,
    reply_context: dict[str, Any],
    user_colors: dict[str, dict[str, str]],
) -> None:
    color_id = next(
        (
            match.group(1)
            for class_name in reply_node.get("class", [])
            if (match := re.fullmatch(r"user-color-(\d+|default)", str(class_name)))
        ),
        None,
    )
    if color_id and color_id in user_colors:
        reply_context.update(user_colors[color_id])
    background_emoji_id = str(reply_node.get("data-bg-emoji") or "")
    if re.fullmatch(r"\d{10,24}", background_emoji_id):
        reply_context["background_emoji_id"] = background_emoji_id


def parse_post_context(
    message: Any,
    user_colors: dict[str, dict[str, str]] | None = None,
) -> dict[str, Any]:
    context: dict[str, Any] = {}

    signature_node = message.select_one(".tgme_widget_message_from_author")
    if signature_node:
        signature = signature_node.get_text(" ", strip=True)
        if signature:
            context["signature"] = signature

    forwarded = message.select_one(".tgme_widget_message_forwarded_from")
    if forwarded:
        name_node = forwarded.select_one(
            ".tgme_widget_message_forwarded_from_name"
        )
        author_node = forwarded.select_one(
            ".tgme_widget_message_forwarded_from_author"
        )
        if name_node:
            forwarded_context: dict[str, str] = {
                "name": name_node.get_text(" ", strip=True),
            }
            if name_node.name == "a" and name_node.get("href"):
                forwarded_context["url"] = name_node["href"]
            if author_node:
                forwarded_context["author"] = author_node.get_text(
                    " ", strip=True
                )
            context["forwarded"] = forwarded_context

    reply = message.select_one("a.tgme_widget_message_reply")
    if reply:
        author_node = reply.select_one(".tgme_widget_message_author_name")
        text_node = reply.select_one(".js-message_reply_text")
        thumb_node = reply.select_one(".tgme_widget_message_reply_thumb")
        reply_context: dict[str, str] = {}
        if reply.get("href"):
            reply_context["url"] = reply["href"]
        if author_node:
            reply_context["author"] = author_node.get_text(" ", strip=True)
        if text_node:
            reply_context["text"] = text_node.get_text(" ", strip=True)
        if thumb_node:
            thumbnail_url = style_photo_url(thumb_node.get("style"))
            if thumbnail_url:
                reply_context["thumbnail_url"] = thumbnail_url
        add_telegram_reply_appearance(reply, reply_context, user_colors or {})
        if reply_context:
            context["reply"] = reply_context

    return context


def parse_reactions(message: Any) -> list[dict[str, str]]:
    reactions: list[dict[str, str]] = []
    for reaction in message.select(
        ".tgme_widget_message_reactions > .tgme_reaction"
    ):
        value = reaction.get_text("", strip=True)
        count_match = re.search(
            r"(\d+(?:[.,]\d+)?\s*[KMBÐšÐœ]?)$",
            value,
            re.I,
        )
        count = count_match.group(1).replace(" ", "") if count_match else value
        emoji_text = value[: count_match.start()].strip() if count_match else ""
        custom_emoji = reaction.select_one("tg-emoji[emoji-id]")
        item = {"count": count}
        if custom_emoji:
            emoji_id = str(custom_emoji.get("emoji-id") or "")
            if emoji_id.isdigit():
                item["emoji_id"] = emoji_id
            fallback = custom_emoji.get_text("", strip=True)
            if fallback:
                item["emoji"] = fallback
        elif emoji_text:
            item["emoji"] = emoji_text
            standard_emoji = reaction.select_one("i.emoji")
            image_url = telegram_standard_emoji_url(standard_emoji) if standard_emoji else None
            if image_url:
                item["emoji_image"] = image_url
        if item.get("emoji_id") or item.get("emoji"):
            reactions.append(item)
    return reactions


def reaction_identity(value: dict[str, Any]) -> str:
    emoji_id = str(value.get("emoji_id") or "")
    if emoji_id:
        return f"custom:{emoji_id}"
    emoji = str(value.get("emoji") or "").replace("\ufe0f", "")
    return f"emoji:{emoji}" if emoji else ""


def telegram_reaction_image_url(emoji: str) -> str | None:
    try:
        encoded = emoji.encode("utf-8").hex().upper()
    except UnicodeEncodeError:
        return None
    return f"https://telegram.org/img/emoji/40/{encoded}.png" if encoded else None


def parse_telegram_reaction_results(message_reactions: Any) -> list[dict[str, Any]]:
    """Read exact reaction totals and the current account's selection."""

    reactions: list[dict[str, Any]] = []
    for result in getattr(message_reactions, "results", None) or []:
        reaction = getattr(result, "reaction", None)
        emoji = str(getattr(reaction, "emoticon", "") or "")
        emoji_id = str(getattr(reaction, "document_id", "") or "")
        if not emoji and not emoji_id:
            # Paid reactions are intentionally not exposed as a clickable
            # action: they are not a normal account reaction.
            continue
        item: dict[str, Any] = {
            "count": str(int(getattr(result, "count", 0) or 0)),
            # Current Telegram layers expose the account selection as
            # ``chosen_order`` (zero is the first selected reaction), while
            # older layers used a boolean ``chosen`` field.
            "chosen": (
                getattr(result, "chosen_order", None) is not None
                or bool(getattr(result, "chosen", False))
            ),
        }
        if emoji_id:
            item["emoji_id"] = emoji_id
        else:
            item["emoji"] = emoji
            image_url = telegram_reaction_image_url(emoji)
            if image_url:
                item["emoji_image"] = image_url
        reactions.append(item)
    return reactions


def parse_telegram_reactions(message: Any) -> list[dict[str, Any]]:
    return parse_telegram_reaction_results(getattr(message, "reactions", None))


def parse_telegram_reactions_update(
    updates: Any,
    message_id: int,
) -> list[dict[str, Any]] | None:
    """Use the immediately returned reaction state, when Telegram provides it."""

    for update in getattr(updates, "updates", None) or []:
        if int(getattr(update, "msg_id", 0) or 0) != message_id:
            continue
        message_reactions = getattr(update, "reactions", None)
        if message_reactions is not None:
            return parse_telegram_reaction_results(message_reactions)
    return None


def sanitize_telegram_text_html(text_node: Any, username: str) -> str:
    """Keep Telegram text entities while discarding executable markup."""

    simple_tags = {
        "b": "strong",
        "strong": "strong",
        "i": "em",
        "em": "em",
        "u": "u",
        "ins": "u",
        "s": "s",
        "strike": "s",
        "del": "s",
        "code": "code",
        "pre": "pre",
    }

    def render(node: Any) -> str:
        if isinstance(node, NavigableString):
            return escape(str(node), quote=False)
        if not getattr(node, "name", None):
            return ""

        name = node.name.lower()
        classes = set(node.get("class", []))
        contents = "".join(render(child) for child in node.children)

        if name == "br":
            return "<br>"
        if name == "i" and "emoji" in classes:
            image_url = telegram_standard_emoji_url(node)
            if image_url:
                alt = escape(node.get_text("", strip=True), quote=True)
                return (
                    f'<img class="tg-standard-emoji" src="{escape(image_url, quote=True)}" '
                    f'alt="{alt}" referrerpolicy="no-referrer">'
                )
            return contents
        if name == "tg-emoji":
            emoji_id = str(node.get("emoji-id") or "")
            if emoji_id.isdigit():
                return (
                    f'<span class="tg-custom-emoji" '
                    f'data-emoji-id="{emoji_id}">{contents}</span>'
                )
            return contents
        if name in {"div", "span", "tg-spoiler"}:
            if name == "tg-spoiler" or "tg-spoiler" in classes or "spoiler" in classes:
                return f'<span class="tg-spoiler">{contents}</span>'
            return contents
        if name == "a":
            raw_href = str(node.get("href") or "").strip()
            href = urljoin(f"https://t.me/s/{username}", raw_href)
            if urlparse(href).scheme.lower() not in {"http", "https", "tg", "mailto"}:
                return contents
            return f'<a href="{escape(href, quote=True)}">{contents}</a>'
        if name == "blockquote":
            expandable = " data-expandable=\"true\"" if node.has_attr("expandable") else ""
            return f"<blockquote{expandable}>{contents}</blockquote>"
        if name == "p":
            return f"<p>{contents}</p>"
        safe_name = simple_tags.get(name)
        if safe_name:
            return f"<{safe_name}>{contents}</{safe_name}>"
        return contents

    return "".join(render(child) for child in text_node.children).strip()


def parse_public_page(html: str, username: str) -> dict[str, Any]:
    soup = BeautifulSoup(html, "html.parser")
    user_colors = parse_telegram_user_colors(soup)
    title_node = soup.select_one(".tgme_channel_info_header_title")
    title = title_node.get_text(" ", strip=True) if title_node else username
    avatar_node = soup.select_one(".tgme_page_photo_image")
    avatar_url = None
    if avatar_node:
        avatar_url = avatar_node.get("src") or style_photo_url(avatar_node.get("style"))
    if not avatar_url:
        # Telegram currently renders the channel avatar as a CSS-backed <i>,
        # while exposing the actual image URL through Open Graph metadata.
        avatar_meta = soup.select_one('meta[property="og:image"]')
        avatar_url = avatar_meta.get("content") if avatar_meta else None
    posts: list[dict[str, Any]] = []

    for message in soup.select(".tgme_widget_message[data-post]"):
        data_post = message.get("data-post", "")
        try:
            post_id = int(data_post.rsplit("/", 1)[1])
        except (IndexError, ValueError):
            continue

        text_node = message.select_one(
            ".tgme_widget_message_text.js-message_text"
        )
        text = text_node.get_text("\n", strip=True) if text_node else ""
        text_html = sanitize_telegram_text_html(text_node, username) if text_node else ""
        time_node = message.select_one("time[datetime]")
        published_at = time_node.get("datetime") if time_node else None
        views_node = message.select_one(".tgme_widget_message_views")
        views = views_node.get_text(" ", strip=True) if views_node else None
        media = parse_media(message)
        posts.append(
            {
                "telegram_post_id": post_id,
                "text": text,
                "text_html": text_html,
                "media": media,
                "media_above_text": parse_media_above_text(message, text_node, media),
                "context": parse_post_context(message, user_colors),
                "reactions": parse_reactions(message),
                # Telegram's public embed intentionally hides poll content.
                # Keep a marker so it can be filled from the locally
                # authorised Telegram session without probing every post.
                "requires_poll_hydration": bool(
                    message.select_one(".message_media_not_supported_wrap")
                    and not telegram_unsupported_video_player(
                        message.select_one(".message_media_not_supported_wrap")
                    )
                    and not telegram_hidden_unsupported_fallback(
                        message.select_one(".message_media_not_supported_wrap")
                    )
                ),
                "published_at": published_at,
                "views": views,
                "original_url": f"https://t.me/{username}/{post_id}",
            }
        )

    page_text = soup.get_text(" ", strip=True).lower()
    if not posts and not title_node:
        if "channel is private" in page_text or "private channel" in page_text:
            raise ValueError("Канал приватный — его нельзя читать без входа")
        raise ValueError("Не удалось открыть публичную ленту канала")

    return {"title": title, "avatar_url": avatar_url, "posts": posts}


def parse_public_comments(
    html: str,
    username: str,
    telegram_post_id: int,
) -> dict[str, Any]:
    soup = BeautifulSoup(html, "html.parser")
    user_colors = parse_telegram_user_colors(soup)
    count_match = COMMENTS_COUNT_RE.search(html)
    total = int(count_match.group(1)) if count_match else 0
    # `comments_cnt` is rendered by Telegram even for a linked discussion with
    # zero replies.  Its absence means this post has no comments thread at all.
    comments_available = count_match is not None
    comments: list[dict[str, Any]] = []
    seen_ids: set[int] = set()

    for message in soup.select(".tgme_widget_message[data-post-id]"):
        try:
            comment_id = int(message.get("data-post-id", ""))
        except ValueError:
            continue
        if comment_id in seen_ids:
            continue
        seen_ids.add(comment_id)

        bubble = message.find(
            "div",
            class_="tgme_widget_message_bubble",
            recursive=False,
        )
        if not bubble:
            continue
        author_block = bubble.find(
            "div",
            class_="tgme_widget_message_author",
            recursive=False,
        )
        author_node = (
            author_block.select_one(".tgme_widget_message_author_name")
            if author_block
            else None
        )
        author = author_node.get_text(" ", strip=True) if author_node else "Telegram"
        author_url = author_node.get("href") if author_node and author_node.name == "a" else None

        user_node = message.find(
            "div",
            class_="tgme_widget_message_user",
            recursive=False,
        )
        avatar_url = None
        if user_node:
            avatar_image = user_node.select_one("img[src]")
            avatar_video = user_node.select_one("video[poster]")
            if avatar_image:
                avatar_url = avatar_image.get("src")
            elif avatar_video:
                avatar_url = avatar_video.get("poster")
            if not author_url:
                profile_link = user_node.select_one("a[href]")
                author_url = profile_link.get("href") if profile_link else None

        if not author_url:
            for node in (author_node, author_block, user_node, message):
                profile_username = str(node.get("data-username") or "").lstrip("@") if node else ""
                if USERNAME_RE.fullmatch(profile_username):
                    author_url = f"https://t.me/{profile_username}"
                    break

        text_node = next(
            (
                child
                for child in bubble.find_all("div", recursive=False)
                if {
                    "tgme_widget_message_text",
                    "js-message_text",
                }.issubset(set(child.get("class", [])))
            ),
            None,
        )
        if text_node is None:
            supported_content = next(
                (
                    child
                    for child in bubble.find_all("div", recursive=False)
                    if "media_supported_cont" in set(child.get("class", []))
                ),
                None,
            )
            if supported_content:
                text_node = supported_content.select_one(
                    ".tgme_widget_message_text.js-message_text"
                )
        text = text_node.get_text("\n", strip=True) if text_node else ""
        text_html = sanitize_telegram_text_html(text_node, username) if text_node else ""
        time_node = bubble.select_one("time[datetime]")
        published_at = time_node.get("datetime") if time_node else None
        date_link = bubble.select_one("a.tgme_widget_message_date[href]")
        original_url = (
            date_link.get("href")
            if date_link
            else f"https://t.me/{username}/{telegram_post_id}?comment={comment_id}"
        )

        reply_context: dict[str, Any] = {}
        reply_node = bubble.select_one(".tgme_widget_message_reply.js-reply_to")
        if reply_node:
            reply_author = reply_node.select_one(".tgme_widget_message_author_name")
            reply_text = reply_node.select_one(".js-message_reply_text")
            if reply_node.get("data-reply-to"):
                reply_context["comment_id"] = reply_node.get("data-reply-to")
            if reply_author:
                reply_context["author"] = reply_author.get_text(" ", strip=True)
            if reply_text:
                reply_context["text"] = reply_text.get_text(" ", strip=True)
            add_telegram_reply_appearance(reply_node, reply_context, user_colors)

        reactions = parse_reactions(bubble)
        comments.append(
            {
                "id": comment_id,
                "author": author,
                "author_url": author_url,
                "avatar_url": avatar_url,
                "is_verified": bool(author_block and author_block.select_one(".verified-icon")),
                "is_premium": bool(author_block and author_block.select_one(".premium-icon")),
                "text": text,
                "text_html": text_html,
                "media": parse_media(bubble),
                "reply": reply_context,
                "reactions": reactions,
                "published_at": published_at,
                "original_url": original_url,
                "edited": "edited" in bubble.get_text(" ", strip=True).lower(),
            }
        )

    return {
        "items": comments,
        "total": total,
        "loaded": len(comments),
        "has_more": total > len(comments),
        "available": comments_available,
    }


def comment_reaction_total(comment: dict[str, Any]) -> float:
    total = 0.0
    multipliers = {"k": 1_000, "к": 1_000, "m": 1_000_000, "м": 1_000_000, "b": 1_000_000_000}
    for reaction in comment.get("reactions", []):
        value = reaction.get("count", "") if isinstance(reaction, dict) else reaction
        normalized = re.sub(r"\s+", "", str(value or ""))
        match = REACTION_VALUE_RE.search(normalized)
        if not match:
            total += 1 if normalized else 0
            continue
        total += float(match.group(1).replace(",", ".")) * multipliers.get(
            (match.group(2) or "").lower(),
            1,
        )
    return total


def most_popular_comment(items: list[dict[str, Any]]) -> dict[str, Any] | None:
    if not items:
        return None
    return max(
        items,
        key=lambda item: (
            comment_reaction_total(item),
            item.get("published_at") or "",
            int(item.get("id") or 0),
        ),
    )


def recent_commenters(items: list[dict[str, Any]], limit: int = 3) -> list[dict[str, Any]]:
    commenters: list[dict[str, Any]] = []
    seen: set[str] = set()
    ordered = sorted(
        items,
        key=lambda item: (item.get("published_at") or "", int(item.get("id") or 0)),
        reverse=True,
    )
    for item in ordered:
        author = item.get("author") or "Telegram"
        avatar_url = item.get("avatar_url")
        key = avatar_url or author.casefold()
        if key in seen:
            continue
        seen.add(key)
        commenters.append({"author": author, "avatar_url": avatar_url})
        if len(commenters) >= limit:
            break
    return commenters


async def fetch_public_channel(
    username: str,
    before: int | None = None,
) -> dict[str, Any]:
    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 Chrome/124.0 Safari/537.36"
        ),
        "Accept-Language": "ru,en;q=0.8",
    }
    try:
        # Old public channel pages can take noticeably longer than the latest
        # feed, especially for channels with media-heavy history.
        async with httpx.AsyncClient(headers=headers, follow_redirects=True, timeout=60) as client:
            parameters = {"before": before} if before is not None else None
            response = await client.get(
                f"https://t.me/s/{username}",
                params=parameters,
            )
            response.raise_for_status()
            result = parse_public_page(response.text, username)

            # Channel list pages omit a voice's waveform completely, while an
            # individual public embed includes Telegram's original
            # data-waveform values.  Hydrate only those few voice posts so the
            # feed can render the same diagram Telegram renders.
            for post in result["posts"]:
                target_voices = [
                    item
                    for item in post.get("media", [])
                    if item.get("type") == "voice" and not item.get("waveform")
                ]
                if not target_voices:
                    continue
                try:
                    embed_response = await client.get(
                        f"https://t.me/{username}/{post['telegram_post_id']}",
                        params={"embed": "1"},
                    )
                    embed_response.raise_for_status()
                except httpx.HTTPError:
                    continue
                embed_media = parse_media(
                    BeautifulSoup(embed_response.text, "html.parser")
                )
                source_voices = [
                    item for item in embed_media if item.get("type") == "voice"
                ]
                sources_by_url = {
                    str(item.get("url")): item for item in source_voices
                }
                for index, target in enumerate(target_voices):
                    source = sources_by_url.get(str(target.get("url")))
                    if source is None and index < len(source_voices):
                        source = source_voices[index]
                    if not source or not source.get("waveform"):
                        continue
                    target["waveform"] = source["waveform"]
                    if source.get("duration"):
                        target["duration"] = source["duration"]
    except httpx.HTTPError as exc:
        raise ValueError("Telegram сейчас не отвечает. Попробуйте ещё раз") from exc
    await hydrate_public_polls(username, result["posts"])
    return result


async def hydrate_public_polls(username: str, posts: list[dict[str, Any]]) -> int:
    """Fill polls and supported service messages hidden by public embeds."""

    global telegram_media_access_enabled
    candidates = [
        post
        for post in posts
        if (
            post.get("requires_poll_hydration")
            or any(
                isinstance(item, dict)
                and item.get("type") in {"photo", "video", "round_video", "animation"}
                for item in post.get("media", [])
            )
            or (
                not str(post.get("text") or "").strip()
                and not post.get("media")
            )
        )
    ]
    if not candidates:
        return 0

    client: TelegramClient | None = None
    lock_acquired = False
    try:
        await telegram_session_lock.acquire()
        lock_acquired = True
        client = await open_telegram_client()
        if not await client.is_user_authorized():
            telegram_media_access_enabled = False
            return 0
        telegram_media_access_enabled = True
        ids = [int(post["telegram_post_id"]) for post in candidates]
        messages = await client.get_messages(username, ids=ids)
        if not isinstance(messages, list):
            messages = [messages]
        by_id = {int(message.id): message for message in messages if message}
        hydrated = 0
        for post in candidates:
            message = by_id.get(int(post["telegram_post_id"]))
            changed = False
            rich_message = parse_telegram_rich_message(message)
            entity_message = parse_telegram_entity_message(message, username)
            hydrated_text = rich_message or entity_message
            if hydrated_text:
                post["text"] = hydrated_text["text"]
                post["text_html"] = hydrated_text["html"]
                changed = True
            if bool(getattr(getattr(message, "media", None), "spoiler", False)):
                for item in post.get("media", []):
                    if isinstance(item, dict) and item.get("type") in {
                        "photo", "video", "round_video", "animation"
                    }:
                        item["spoiler"] = True
                        changed = True
            poll = parse_telegram_poll(message)
            if poll:
                post["media"].append(poll)
                changed = True
            service = await hydrate_giveaway_winner_names(
                client,
                parse_telegram_service_action(message),
            )
            if hydrated_text or poll or service:
                post["media"] = [
                    item
                    for item in post.get("media", [])
                    if not (
                        isinstance(item, dict)
                        and item.get("service") == "telegram_unavailable"
                    )
                ]
            if service:
                post["media"].append(service)
                changed = True
            if changed:
                hydrated += 1
        return hydrated
    except Exception:
        # Public channels remain readable if the account is unavailable.
        return 0
    finally:
        await close_telegram_session(client, lock_acquired)


async def fetch_public_comments(
    username: str,
    telegram_post_id: int,
    max_comments: int = 500,
) -> dict[str, Any]:
    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 Chrome/124.0 Safari/537.36"
        ),
        "Accept-Language": "ru,en;q=0.8",
    }
    try:
        async with httpx.AsyncClient(
            headers=headers,
            follow_redirects=True,
            timeout=30,
        ) as client:
            response = await client.get(
                f"https://t.me/{username}/{telegram_post_id}",
                params={
                    "embed": "1",
                    "discussion": "1",
                    "comments_limit": str(min(max_comments, 100)),
                },
            )
            response.raise_for_status()
            result = parse_public_comments(
                response.text,
                username,
                telegram_post_id,
            )
            if len(result["items"]) > max_comments:
                result["items"] = result["items"][:max_comments]
                result["loaded"] = len(result["items"])
                result["has_more"] = result["total"] > result["loaded"]
            if (
                len(result["items"]) >= max_comments
                or not result["has_more"]
                or not result["items"]
            ):
                return result

            soup = BeautifulSoup(response.text, "html.parser")
            form = soup.select_one(".js-new_message_form")
            api_match = COMMENTS_API_URL_RE.search(response.text)
            if not form or not api_match:
                return result
            form_values = {
                field.get("name"): field.get("value")
                for field in form.select("input[name]")
            }
            required_fields = {"peer", "top_msg_id", "discussion_hash"}
            if not required_fields.issubset(form_values):
                return result

            api_url = api_match.group(1).replace("\\/", "/")
            before_id = min(item["id"] for item in result["items"])
            seen_ids = {item["id"] for item in result["items"]}
            while before_id and len(result["items"]) < max_comments:
                older_response = await client.post(
                    api_url,
                    data={
                        "method": "loadComments",
                        "peer": form_values["peer"],
                        "top_msg_id": form_values["top_msg_id"],
                        "discussion_hash": form_values["discussion_hash"],
                        "before_id": before_id,
                    },
                    headers={
                        "Referer": str(response.url),
                        "X-Requested-With": "XMLHttpRequest",
                    },
                )
                older_response.raise_for_status()
                payload = older_response.json()
                comments_html = payload.get("comments_html", "")
                if not payload.get("ok") or not comments_html:
                    break
                older_result = parse_public_comments(
                    comments_html,
                    username,
                    telegram_post_id,
                )
                new_comments = [
                    item
                    for item in older_result["items"]
                    if item["id"] not in seen_ids
                ]
                if not new_comments:
                    break
                result["items"].extend(new_comments)
                if len(result["items"]) > max_comments:
                    result["items"] = result["items"][:max_comments]
                seen_ids.update(item["id"] for item in new_comments)

                older_soup = BeautifulSoup(comments_html, "html.parser")
                more = older_soup.select_one(
                    ".js-messages_more[data-before]"
                )
                next_before = more.get("data-before") if more else None
                if not next_before or str(next_before) == str(before_id):
                    break
                before_id = int(next_before)

            result["loaded"] = len(result["items"])
            result["has_more"] = result["total"] > result["loaded"]
            return result
    except httpx.HTTPError as exc:
        raise ValueError(
            "Telegram не ответил при загрузке комментариев"
        ) from exc


async def fetch_public_comments_page(
    username: str,
    telegram_post_id: int,
    before_id: int | None = None,
    page_size: int = 1,
) -> dict[str, Any]:
    """Load one small comments page instead of hydrating the whole thread."""
    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 Chrome/124.0 Safari/537.36"
        ),
        "Accept-Language": "ru,en;q=0.8",
    }
    page_size = max(1, min(int(page_size), 50))
    try:
        async with httpx.AsyncClient(
            headers=headers,
            follow_redirects=True,
            timeout=30,
        ) as client:
            response = await client.get(
                f"https://t.me/{username}/{telegram_post_id}",
                params={
                    "embed": "1",
                    "discussion": "1",
                    "comments_limit": str(page_size if before_id is None else 1),
                },
            )
            response.raise_for_status()
            initial = parse_public_comments(
                response.text,
                username,
                telegram_post_id,
            )
            total = int(initial.get("total") or 0)
            available = bool(initial.get("available", False))

            if before_id is None:
                items = sorted(
                    initial.get("items", []),
                    key=lambda item: int(item.get("id") or 0),
                    reverse=True,
                )[:page_size]
                has_more = total > len(items)
                return {
                    "items": items,
                    "total": total,
                    "loaded": len(items),
                    "has_more": has_more,
                    "next_cursor": min((int(item["id"]) for item in items), default=None)
                    if has_more
                    else None,
                    "available": available,
                }

            soup = BeautifulSoup(response.text, "html.parser")
            form = soup.select_one(".js-new_message_form")
            api_match = COMMENTS_API_URL_RE.search(response.text)
            if not form or not api_match:
                return {
                    "items": [],
                    "total": total,
                    "loaded": 0,
                    "has_more": False,
                    "next_cursor": None,
                    "available": available,
                }
            form_values = {
                field.get("name"): field.get("value")
                for field in form.select("input[name]")
            }
            required_fields = {"peer", "top_msg_id", "discussion_hash"}
            if not required_fields.issubset(form_values):
                return {
                    "items": [],
                    "total": total,
                    "loaded": 0,
                    "has_more": False,
                    "next_cursor": None,
                    "available": available,
                }

            api_url = api_match.group(1).replace("\\/", "/")
            older_response = await client.post(
                api_url,
                data={
                    "method": "loadComments",
                    "peer": form_values["peer"],
                    "top_msg_id": form_values["top_msg_id"],
                    "discussion_hash": form_values["discussion_hash"],
                    "before_id": int(before_id),
                },
                headers={
                    "Referer": str(response.url),
                    "X-Requested-With": "XMLHttpRequest",
                },
            )
            older_response.raise_for_status()
            payload = older_response.json()
            comments_html = payload.get("comments_html", "")
            if not payload.get("ok") or not comments_html:
                return {
                    "items": [],
                    "total": total,
                    "loaded": 0,
                    "has_more": False,
                    "next_cursor": None,
                    "available": available,
                }

            older = parse_public_comments(
                comments_html,
                username,
                telegram_post_id,
            )
            candidates = sorted(
                (
                    item
                    for item in older.get("items", [])
                    if int(item.get("id") or 0) < int(before_id)
                ),
                key=lambda item: int(item.get("id") or 0),
                reverse=True,
            )
            items = candidates[:page_size]
            older_soup = BeautifulSoup(comments_html, "html.parser")
            has_older_page = bool(
                older_soup.select_one(".js-messages_more[data-before]")
            )
            has_more = bool(items) and (
                len(candidates) > len(items)
                or has_older_page
                or len(items) >= page_size
            )
            return {
                "items": items,
                "total": total,
                "loaded": len(items),
                "has_more": has_more,
                "next_cursor": min((int(item["id"]) for item in items), default=None)
                if has_more
                else None,
                "available": available,
            }
    except (httpx.HTTPError, ValueError, TypeError) as exc:
        raise ValueError(
            "Telegram не ответил при загрузке комментариев"
        ) from exc


async def cached_public_comments_page(
    post_id: int,
    username: str,
    telegram_post_id: int,
    before_id: int | None = None,
    page_size: int = 1,
    refresh: bool = False,
    load_all: bool = False,
) -> dict[str, Any]:
    """Serve small UI pages from a locally buffered Telegram page."""
    key = (username.casefold(), int(telegram_post_id))
    lock = public_comments_page_locks.setdefault(key, asyncio.Lock())
    page_size = max(1, min(int(page_size), 50))
    async with lock:
        now = asyncio.get_running_loop().time()
        cached = public_comments_page_cache.get(key)
        disk_cache = CACHE_COMMENT_PAGES_DIR / f"{key[0]}-{key[1]}.json"
        loaded_all_now = False

        def persist_cached_comments() -> None:
            if not cached:
                return
            try:
                disk_cache.parent.mkdir(parents=True, exist_ok=True)
                disk_cache.write_text(
                    json.dumps(
                        {
                            **{key: value for key, value in cached.items() if key != "stored_at"},
                            "parser_version": PUBLIC_COMMENTS_CACHE_FORMAT_VERSION,
                        },
                        ensure_ascii=False,
                        separators=(",", ":"),
                    ),
                    encoding="utf-8",
                )
            except OSError:
                pass

        if not refresh and not cached and disk_cache.exists():
            try:
                age = max(0.0, time.time() - disk_cache.stat().st_mtime)
                stored = json.loads(disk_cache.read_text(encoding="utf-8"))
                if (
                    isinstance(stored, dict)
                    and stored.get("parser_version") == PUBLIC_COMMENTS_CACHE_FORMAT_VERSION
                    and isinstance(stored.get("items"), list)
                ):
                    cached = {
                        "items": stored["items"],
                        "total": int(stored.get("total") or 0),
                        "available": bool(stored.get("available", False)),
                        "has_remote_more": bool(stored.get("has_remote_more", False)),
                        # Missing in old cache files by design: they must be
                        # verified once before being trusted as complete.
                        "fully_loaded": bool(stored.get("fully_loaded", False)),
                        "stored_at": now - age,
                    }
                    public_comments_page_cache[key] = cached
            except (OSError, ValueError, TypeError, json.JSONDecodeError):
                cached = None
        if (
            refresh
            or not cached
            or now - float(cached.get("stored_at") or 0) > PUBLIC_COMMENTS_PAGE_CACHE_SECONDS
        ):
            # Once a complete thread is cached, refreshing only needs the
            # newest Telegram page. Keep its older tail and merge fresh or
            # edited replies into it instead of walking the whole discussion
            # again before the dialog can open.
            if load_all and cached and cached.get("fully_loaded", False):
                latest = await fetch_public_comments(
                    username,
                    telegram_post_id,
                    max_comments=100,
                )
                merged_by_id = {
                    int(item.get("id") or 0): item
                    for item in cached.get("items", [])
                }
                for item in latest.get("items", []):
                    item_id = int(item.get("id") or 0)
                    previous = merged_by_id.get(item_id)
                    if previous:
                        preserve_comment_identity(previous, item)
                    merged_by_id[item_id] = item
                merged_items = sorted(
                    merged_by_id.values(),
                    key=lambda item: int(item.get("id") or 0),
                    reverse=True,
                )
                merged_total = max(
                    len(merged_items),
                    int(latest.get("total") or 0),
                )
                # Older builds could mark a partial disk page as complete.
                # A fresh Telegram page exposes that mismatch through its
                # total/more marker; force one complete walk instead of
                # permanently treating the missing older tail as deleted.
                needs_complete_reload = bool(latest.get("has_more", False)) and (
                    len(merged_items) < merged_total
                )
                cached = {
                    "items": merged_items,
                    "total": merged_total,
                    "available": bool(latest.get("available", False)),
                    "has_remote_more": needs_complete_reload,
                    "fully_loaded": not needs_complete_reload,
                    "stored_at": now,
                }
                public_comments_page_cache[key] = cached
                persist_cached_comments()
                loaded_all_now = not needs_complete_reload
            else:
                initial = (
                    await fetch_public_comments(
                        username,
                        telegram_post_id,
                        max_comments=5000,
                    )
                    if load_all
                    else await fetch_public_comments_page(
                        username,
                        telegram_post_id,
                        page_size=30,
                    )
                )
                loaded_all_now = load_all
                initial_items = initial.get("items", [])
                cached = {
                    "items": sorted(
                        initial_items,
                        key=lambda item: int(item.get("id") or 0),
                        reverse=True,
                    ),
                    "total": int(initial.get("total") or 0),
                    "available": bool(initial.get("available", False)),
                    # A complete scrape can legitimately contain fewer comments
                    # than Telegram's headline count (removed/inaccessible replies
                    # are still included there). Only keep paging after reaching
                    # our explicit safety cap.
                    "has_remote_more": bool(initial.get("has_more", False))
                    and (not load_all or len(initial_items) >= 5000),
                    "fully_loaded": bool(load_all) and not (
                        bool(initial.get("has_more", False))
                        and len(initial_items) >= 5000
                    ),
                    "stored_at": now,
                }
                public_comments_page_cache[key] = cached
                persist_cached_comments()

        if load_all and not cached.get("fully_loaded", False) and not loaded_all_now:
            complete = await fetch_public_comments(
                username,
                telegram_post_id,
                max_comments=5000,
            )
            complete_items = complete.get("items", [])
            cached = {
                "items": sorted(
                    complete_items,
                    key=lambda item: int(item.get("id") or 0),
                    reverse=True,
                ),
                "total": int(complete.get("total") or 0),
                "available": bool(complete.get("available", False)),
                "has_remote_more": bool(complete.get("has_more", False))
                and len(complete_items) >= 5000,
                "fully_loaded": not (
                    bool(complete.get("has_more", False))
                    and len(complete_items) >= 5000
                ),
                "stored_at": now,
            }
            public_comments_page_cache[key] = cached
            persist_cached_comments()

        items = cached["items"]
        candidates = [
            item
            for item in items
            if before_id is None or int(item.get("id") or 0) < int(before_id)
        ]

        # Refill the local buffer only after its oldest cached comment is
        # actually reached. One Telegram request then supplies the next fifty
        # single-comment UI pages.
        if before_id is not None and not candidates and cached["has_remote_more"]:
            older = await fetch_public_comments_page(
                username,
                telegram_post_id,
                before_id=int(before_id),
                page_size=50,
            )
            existing_ids = {int(item.get("id") or 0) for item in items}
            new_older_items = [
                item
                for item in older.get("items", [])
                if int(item.get("id") or 0) not in existing_ids
            ]
            items.extend(new_older_items)
            items.sort(key=lambda item: int(item.get("id") or 0), reverse=True)
            cached["total"] = max(
                int(cached.get("total") or 0),
                int(older.get("total") or 0),
            )
            # Telegram occasionally omits its "more" marker on a partial
            # response even though its own total still exceeds the buffered
            # comments. Keep one verification request alive whenever this
            # page advanced; an actually empty next page then closes it.
            cached["has_remote_more"] = bool(older.get("has_more", False)) or bool(
                new_older_items and len(items) < int(cached.get("total") or 0)
            )
            cached["fully_loaded"] = not cached["has_remote_more"]
            cached["stored_at"] = now
            try:
                disk_cache.parent.mkdir(parents=True, exist_ok=True)
                disk_cache.write_text(
                    json.dumps(
                        {
                            **{key: value for key, value in cached.items() if key != "stored_at"},
                            "parser_version": PUBLIC_COMMENTS_CACHE_FORMAT_VERSION,
                        },
                        ensure_ascii=False,
                        separators=(",", ":"),
                    ),
                    encoding="utf-8",
                )
            except OSError:
                pass
            candidates = [
                item
                for item in items
                if int(item.get("id") or 0) < int(before_id)
            ]

        page_items = candidates if load_all else candidates[:page_size]
        has_more = bool(cached["has_remote_more"]) if load_all else (
            len(candidates) > len(page_items) or bool(cached["has_remote_more"])
        )
        next_cursor = (
            min((int(item["id"]) for item in page_items), default=None)
            if page_items and has_more
            else None
        )
        visible_total = int(cached["total"]) if has_more else len(items)
        return {
            "items": page_items,
            # Telegram's headline count may include deleted or otherwise
            # inaccessible replies. Once the last accessible page is proven,
            # report the exact number the UI can actually display.
            "total": visible_total,
            "loaded": len(page_items),
            "has_more": bool(next_cursor),
            "next_cursor": next_cursor,
            "available": cached["available"],
        }


COMMENT_IDENTITY_CACHE_FIELDS = (
    "is_verified",
    "is_premium",
    "emoji_status_id",
    "peer_color_id",
    "accent_color",
    "background_color",
    "line_gradient",
    "background_emoji_id",
    "telegram_identity_cached_at",
    "telegram_identity_version",
)


def preserve_comment_identity(previous: dict[str, Any], current: dict[str, Any]) -> None:
    """Keep Telegram-only name badges when public HTML refreshes a comment."""

    for field in COMMENT_IDENTITY_CACHE_FIELDS:
        if field in previous:
            current[field] = previous[field]
    previous_reply = previous.get("reply")
    current_reply = current.get("reply")
    if not isinstance(previous_reply, dict) or not isinstance(current_reply, dict):
        return
    if str(previous_reply.get("comment_id") or "") != str(current_reply.get("comment_id") or ""):
        return
    for field in COMMENT_IDENTITY_CACHE_FIELDS:
        if field in previous_reply:
            current_reply[field] = previous_reply[field]


async def persist_public_comment_identity_cache(
    username: str,
    telegram_post_id: int,
) -> None:
    """Persist badge fields already attached to the in-memory comment objects."""

    key = (username.casefold(), int(telegram_post_id))
    lock = public_comments_page_locks.setdefault(key, asyncio.Lock())
    async with lock:
        cached = public_comments_page_cache.get(key)
        if not cached:
            return
        disk_cache = CACHE_COMMENT_PAGES_DIR / f"{key[0]}-{key[1]}.json"
        temporary = disk_cache.with_suffix(".tmp")
        try:
            disk_cache.parent.mkdir(parents=True, exist_ok=True)
            temporary.write_text(
                json.dumps(
                    {name: value for name, value in cached.items() if name != "stored_at"},
                    ensure_ascii=False,
                    separators=(",", ":"),
                ),
                encoding="utf-8",
            )
            temporary.replace(disk_cache)
        except OSError:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass


def save_scraped_channel(
    channel_id: int,
    scraped: dict[str, Any],
    initial: bool = False,
    detect_deleted: bool = False,
) -> int:
    now = utc_now()
    added = 0
    with closing(db_connect()) as db:
        channel = db.execute(
            "SELECT created_at FROM channels WHERE id = ?", (channel_id,)
        ).fetchone()
        if not channel:
            return 0
        db.execute(
            """
            UPDATE channels
            SET title = ?, avatar_url = ?, last_checked_at = ?, last_error = NULL
            WHERE id = ?
            """,
            (scraped["title"], scraped["avatar_url"], now, channel_id),
        )
        scraped_post_ids = sorted(
            {
                int(post["telegram_post_id"])
                for post in scraped["posts"]
                if int(post.get("telegram_post_id") or 0) > 0
            }
        )
        for post in scraped["posts"]:
            # The public channel page updates totals but does not tell us
            # which reaction belongs to the signed-in account. Preserve that
            # local flag between background syncs.
            existing = db.execute(
                "SELECT reactions_json, media_json FROM posts WHERE channel_id = ? AND telegram_post_id = ?",
                (channel_id, post["telegram_post_id"]),
            ).fetchone()
            if existing:
                try:
                    previous_reactions = json.loads(existing["reactions_json"])
                except (json.JSONDecodeError, TypeError):
                    previous_reactions = []
                selected_reactions = {
                    reaction_identity(item): item
                    for item in previous_reactions
                    if isinstance(item, dict) and item.get("chosen") and reaction_identity(item)
                }
                if selected_reactions:
                    fresh_reactions = post.setdefault("reactions", [])
                    fresh_keys = {
                        reaction_identity(item)
                        for item in fresh_reactions
                        if isinstance(item, dict)
                    }
                    for item in fresh_reactions:
                        if reaction_identity(item) in selected_reactions:
                            item["chosen"] = True
                    for key, item in selected_reactions.items():
                        if key not in fresh_keys:
                            fresh_reactions.append(item)
                # Public photo embeds do not always expose Telegram's spoiler
                # bit. Once it has been learned from the authenticated API,
                # keep it through later public/background refreshes.
                try:
                    previous_media = json.loads(existing["media_json"] or "[]")
                except (json.JSONDecodeError, TypeError):
                    previous_media = []
                fresh_media = post.get("media", [])
                if isinstance(previous_media, list) and isinstance(fresh_media, list):
                    for index, fresh_item in enumerate(fresh_media):
                        if not isinstance(fresh_item, dict) or index >= len(previous_media):
                            continue
                        previous_item = previous_media[index]
                        if (
                            isinstance(previous_item, dict)
                            and previous_item.get("spoiler") is True
                            and previous_item.get("type") == fresh_item.get("type")
                        ):
                            fresh_item["spoiler"] = True
            is_newer_than_channel = was_published_after_added(
                post["published_at"], channel["created_at"]
            )
            is_baseline = initial or not is_newer_than_channel
            cursor = db.execute(
                """
                INSERT INTO posts (
                    channel_id, telegram_post_id, text, text_html, media_json, media_above_text,
                    context_json, reactions_json,
                    published_at, fetched_at, views, original_url, viewed_at,
                    is_baseline
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(channel_id, telegram_post_id) DO UPDATE SET
                    text = excluded.text,
                    text_html = excluded.text_html,
                    media_json = excluded.media_json,
                    media_above_text = excluded.media_above_text,
                    context_json = excluded.context_json,
                    reactions_json = excluded.reactions_json,
                    published_at = excluded.published_at,
                    views = excluded.views,
                    original_url = excluded.original_url,
                    is_deleted = 0
                """,
                (
                    channel_id,
                    post["telegram_post_id"],
                    post["text"],
                    post.get("text_html", ""),
                    json.dumps(post["media"], ensure_ascii=False),
                    1 if post.get("media_above_text", True) else 0,
                    json.dumps(post.get("context", {}), ensure_ascii=False),
                    json.dumps(post.get("reactions", []), ensure_ascii=False),
                    post["published_at"],
                    now,
                    post["views"],
                    post["original_url"],
                    None,
                    1 if is_baseline else 0,
                ),
            )
            if cursor.rowcount == 1 and db.execute("SELECT changes()").fetchone()[0] == 1:
                # SQLite also reports one changed row for an upsert update. Check creation time
                # through a second query is unnecessary for the UI; this count is informational.
                added += 1
        # Only the current head of a channel can be used for this heuristic.
        # Older-history pages are intentionally partial: treating their
        # missing IDs as deletions incorrectly labelled every newer stored
        # post as deleted.
        if detect_deleted and scraped_post_ids:
            known_latest = db.execute(
                "SELECT MAX(telegram_post_id) AS value FROM posts WHERE channel_id = ?",
                (channel_id,),
            ).fetchone()["value"]
            upper_bound = max(scraped_post_ids[-1], int(known_latest or 0))
            placeholders = ", ".join("?" for _ in scraped_post_ids)
            db.execute(
                f"""
                UPDATE posts
                SET is_deleted = 1
                WHERE channel_id = ?
                  AND telegram_post_id BETWEEN ? AND ?
                  AND telegram_post_id NOT IN ({placeholders})
                """,
                (
                    channel_id,
                    scraped_post_ids[0],
                    upper_bound,
                    *scraped_post_ids,
                ),
            )
        db.commit()
    return added


def record_channel_error(channel_id: int, message: str) -> None:
    with closing(db_connect()) as db:
        db.execute(
            "UPDATE channels SET last_checked_at = ?, last_error = ? WHERE id = ?",
            (utc_now(), message, channel_id),
        )
        db.commit()


async def sync_channel(channel_id: int, username: str) -> int:
    try:
        scraped = await fetch_public_channel(username)
        # A public channel page is only a partial window of messages. A post
        # missing from that window is not evidence that it was deleted.
        return save_scraped_channel(channel_id, scraped)
    except ValueError as exc:
        record_channel_error(channel_id, str(exc))
        return 0


async def fetch_older_channel_posts(channel_id: int) -> int:
    with closing(db_connect()) as db:
        channel = db.execute(
            """
            SELECT c.id, c.username, MIN(p.telegram_post_id) AS oldest_post_id
            FROM channels c
            LEFT JOIN posts p ON p.channel_id = c.id
            WHERE c.id = ? AND c.enabled = 1
            GROUP BY c.id
            """,
            (channel_id,),
        ).fetchone()
    if not channel or channel["oldest_post_id"] is None:
        return 0

    oldest_post_id = int(channel["oldest_post_id"])
    try:
        scraped = await fetch_public_channel(
            channel["username"],
            before=oldest_post_id,
        )
    except ValueError as exc:
        record_channel_error(channel_id, str(exc))
        return 0

    older_posts = [
        post
        for post in scraped["posts"]
        if post["telegram_post_id"] < oldest_post_id
    ]
    if not older_posts:
        return 0
    # Add history gradually.  Fetching and parsing a whole public Telegram
    # page before giving the browser anything made old-history scrolling look
    # frozen and often hit a request timeout.
    scraped["posts"] = [max(older_posts, key=lambda post: post["telegram_post_id"])]
    save_scraped_channel(channel_id, scraped)
    return 1


async def sync_all_channels() -> None:
    with closing(db_connect()) as db:
        channels = db.execute(
            "SELECT id, username FROM channels WHERE enabled = 1 ORDER BY id"
        ).fetchall()
    for channel in channels:
        await sync_channel(channel["id"], channel["username"])
    await hydrate_channel_identities()


async def hydrate_channel_identities(channel_ids: list[int] | None = None) -> int:
    """Refresh verification and emoji-status badges through one Telegram session."""

    conditions = " WHERE enabled = 1"
    parameters: list[Any] = []
    if channel_ids:
        normalized_ids = list(dict.fromkeys(int(value) for value in channel_ids if int(value) > 0))
        if not normalized_ids:
            return 0
        placeholders = ", ".join("?" for _ in normalized_ids)
        conditions = f" WHERE id IN ({placeholders})"
        parameters.extend(normalized_ids)
    with closing(db_connect()) as db:
        channels = db.execute(
            "SELECT id, username FROM channels" + conditions + " ORDER BY id",
            parameters,
        ).fetchall()
    if not channels:
        return 0

    client: TelegramClient | None = None
    lock_acquired = False
    identities: list[tuple[int, dict[str, Any]]] = []
    try:
        await telegram_session_lock.acquire()
        lock_acquired = True
        client = await open_telegram_client()
        if not await client.is_user_authorized():
            return 0
        await refresh_telegram_peer_colors(client)
        for channel in channels:
            try:
                entity = await client.get_entity(str(channel["username"]))
            except Exception:
                continue
            identities.append((int(channel["id"]), telegram_entity_identity(entity)))
    except Exception:
        return 0
    finally:
        await close_telegram_session(client, lock_acquired)

    if not identities:
        return 0
    with closing(db_connect()) as db:
        db.executemany(
            "UPDATE channels SET is_verified = ?, emoji_status_id = ? WHERE id = ?",
            [
                (
                    int(identity["is_verified"]),
                    identity["emoji_status_id"],
                    channel_id,
                )
                for channel_id, identity in identities
            ],
        )
        db.commit()
    return len(identities)


async def hydrate_stored_voice_waveforms() -> int:
    """Backfill the Telegram waveform for voice posts saved before this feature."""
    with closing(db_connect()) as db:
        rows = db.execute(
            """
            SELECT p.id, p.telegram_post_id, p.text, p.text_html, p.media_json, c.username
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE p.media_json LIKE '%\"type\": \"voice\"%'
            ORDER BY p.id DESC
            """
        ).fetchall()

    candidates: list[tuple[int, int, str, list[dict[str, Any]]]] = []
    for row in rows:
        try:
            media = json.loads(row["media_json"])
        except (json.JSONDecodeError, TypeError):
            continue
        if not isinstance(media, list):
            continue
        if any(
            isinstance(item, dict)
            and item.get("type") == "voice"
            and not item.get("waveform")
            for item in media
        ):
            candidates.append(
                (row["id"], row["telegram_post_id"], row["username"], media)
            )
    if not candidates:
        return 0

    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 Chrome/124.0 Safari/537.36"
        ),
        "Accept-Language": "ru,en;q=0.8",
    }
    updates: list[tuple[str, str, str, int]] = []
    async with httpx.AsyncClient(headers=headers, follow_redirects=True, timeout=20) as client:
        for post_id, telegram_post_id, username, media in candidates:
            try:
                response = await client.get(
                    f"https://t.me/{username}/{telegram_post_id}",
                    params={"embed": "1"},
                )
                response.raise_for_status()
            except httpx.HTTPError:
                continue
            source_voices = [
                item
                for item in parse_media(BeautifulSoup(response.text, "html.parser"))
                if item.get("type") == "voice" and item.get("waveform")
            ]
            targets = [
                item
                for item in media
                if isinstance(item, dict)
                and item.get("type") == "voice"
                and not item.get("waveform")
            ]
            source_by_url = {str(item.get("url")): item for item in source_voices}
            changed = False
            for index, target in enumerate(targets):
                source = source_by_url.get(str(target.get("url")))
                if source is None and index < len(source_voices):
                    source = source_voices[index]
                if not source:
                    continue
                target["waveform"] = source["waveform"]
                if source.get("duration"):
                    target["duration"] = source["duration"]
                changed = True
            if changed:
                updates.append((json.dumps(media, ensure_ascii=False), post_id))

    if updates:
        with closing(db_connect()) as db:
            db.executemany("UPDATE posts SET media_json = ? WHERE id = ?", updates)
            db.commit()
    return len(updates)


async def hydrate_stored_polls() -> int:
    """Backfill polls and supported service messages hidden in public embeds."""

    global telegram_media_access_enabled
    with closing(db_connect()) as db:
        rows = db.execute(
            """
            SELECT p.id, p.telegram_post_id, p.text, p.text_html,
                   p.media_json, c.username
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE (p.media_json = '[]' AND TRIM(p.text) = '')
               OR p.media_json LIKE '%"type": "poll"%'
               OR p.media_json LIKE '%"type": "service"%'
            ORDER BY p.id DESC
            """
        ).fetchall()
    if not rows:
        return 0

    grouped: dict[str, list[sqlite3.Row]] = {}
    for row in rows:
        grouped.setdefault(str(row["username"]), []).append(row)

    updates: list[tuple[str, int]] = []
    client: TelegramClient | None = None
    lock_acquired = False
    try:
        await telegram_session_lock.acquire()
        lock_acquired = True
        client = await open_telegram_client()
        if not await client.is_user_authorized():
            telegram_media_access_enabled = False
            return 0
        telegram_media_access_enabled = True
        for username, candidates in grouped.items():
            ids = [int(row["telegram_post_id"]) for row in candidates]
            messages = await client.get_messages(username, ids=ids)
            if not isinstance(messages, list):
                messages = [messages]
            by_id = {int(message.id): message for message in messages if message}
            for row in candidates:
                message = by_id.get(int(row["telegram_post_id"]))
                poll = parse_telegram_poll(message)
                service = await hydrate_giveaway_winner_names(
                    client,
                    parse_telegram_service_action(message),
                )
                rich_message = parse_telegram_rich_message(message)
                entity_message = parse_telegram_entity_message(message, username)
                hydrated_text = rich_message or entity_message
                if not poll and not service and not hydrated_text:
                    continue
                try:
                    media = json.loads(row["media_json"])
                except (json.JSONDecodeError, TypeError):
                    media = []
                if not isinstance(media, list):
                    media = []
                media = [
                    item
                    for item in media
                    if not (
                        isinstance(item, dict)
                        and item.get("service") == "telegram_unavailable"
                    )
                ]
                text = str(row["text"] or "")
                text_html = str(row["text_html"] or "")
                if hydrated_text:
                    text = hydrated_text["text"]
                    text_html = hydrated_text["html"]
                if poll:
                    poll_index = next(
                        (
                            index
                            for index, item in enumerate(media)
                            if isinstance(item, dict) and item.get("type") == "poll"
                        ),
                        None,
                    )
                    if poll_index is None:
                        media.append(poll)
                    else:
                        media[poll_index] = poll
                if service:
                    service_index = next(
                        (
                            index
                            for index, item in enumerate(media)
                            if isinstance(item, dict) and item.get("type") == "service"
                        ),
                        None,
                    )
                    if service_index is None:
                        media.append(service)
                    else:
                        media[service_index] = service
                updates.append(
                    (json.dumps(media, ensure_ascii=False), text, text_html, int(row["id"]))
                )
    except Exception:
        return 0
    finally:
        await close_telegram_session(client, lock_acquired)

    if updates:
        with closing(db_connect()) as db:
            db.executemany(
                "UPDATE posts SET media_json = ?, text = ?, text_html = ? WHERE id = ?",
                updates,
            )
            db.commit()
    return len(updates)


def save_post_poll(post_id: int, poll: dict[str, Any]) -> None:
    with closing(db_connect()) as db:
        row = db.execute("SELECT media_json FROM posts WHERE id = ?", (post_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Пост не найден")
        try:
            media = json.loads(row["media_json"])
        except (json.JSONDecodeError, TypeError):
            media = []
        if not isinstance(media, list):
            media = []
        poll_index = next(
            (
                index
                for index, item in enumerate(media)
                if isinstance(item, dict) and item.get("type") == "poll"
            ),
            None,
        )
        if poll_index is None:
            media.append(poll)
        else:
            media[poll_index] = poll
        db.execute(
            "UPDATE posts SET media_json = ? WHERE id = ?",
            (json.dumps(media, ensure_ascii=False), post_id),
        )
        db.commit()


async def fetch_authenticated_post_poll(
    post_id: int,
    option: bytes | None = None,
) -> dict[str, Any]:
    """Refresh a poll, optionally casting a vote through the signed-in account."""

    global telegram_media_access_enabled
    with closing(db_connect()) as db:
        row = db.execute(
            """
            SELECT p.telegram_post_id, c.username
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE p.id = ?
            """,
            (post_id,),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Пост не найден")

    client: TelegramClient | None = None
    lock_acquired = False
    poll: dict[str, Any] | None = None
    try:
        await telegram_session_lock.acquire(priority=True)
        lock_acquired = True
        client = await open_telegram_client()
        if not await client.is_user_authorized():
            telegram_media_access_enabled = False
            raise HTTPException(status_code=401, detail="Войдите в Telegram через кнопку в окне плюса")
        telegram_media_access_enabled = True
        message = await client.get_messages(row["username"], ids=row["telegram_post_id"])
        poll = parse_telegram_poll(message)
        if not poll:
            raise HTTPException(status_code=404, detail="Опрос в этом посте не найден")
        if option is not None:
            if poll.get("closed"):
                raise HTTPException(status_code=400, detail="Этот опрос уже завершён")
            valid_options = {
                str(answer.get("option") or "")
                for answer in poll.get("answers", [])
            }
            if option.hex() not in valid_options:
                raise HTTPException(status_code=400, detail="Такого варианта в опросе нет")
            peer = await client.get_input_entity(row["username"])
            await client(
                SendVoteRequest(
                    peer=peer,
                    msg_id=int(row["telegram_post_id"]),
                    options=[option],
                )
            )
            refreshed = await client.get_messages(row["username"], ids=row["telegram_post_id"])
            poll = parse_telegram_poll(refreshed)
            if not poll:
                raise HTTPException(status_code=502, detail="Telegram не вернул результаты опроса")
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=502, detail="Не удалось обновить опрос в Telegram") from exc
    finally:
        await close_telegram_session(client, lock_acquired)

    save_post_poll(post_id, poll)
    return poll


def save_post_reactions(post_id: int, reactions: list[dict[str, Any]]) -> None:
    with closing(db_connect()) as db:
        cursor = db.execute(
            "UPDATE posts SET reactions_json = ? WHERE id = ?",
            (json.dumps(reactions, ensure_ascii=False), post_id),
        )
        db.commit()
    if not cursor.rowcount:
        raise HTTPException(status_code=404, detail="Пост не найден")


async def fetch_authenticated_post_reactions(
    post_id: int,
    selected: dict[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], bool]:
    """Refresh reactions and, if requested, toggle one through Telegram."""

    global telegram_media_access_enabled
    with closing(db_connect()) as db:
        row = db.execute(
            """
            SELECT p.telegram_post_id, c.username
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE p.id = ?
            """,
            (post_id,),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Пост не найден")

    client: TelegramClient | None = None
    lock_acquired = False
    reactions: list[dict[str, Any]] = []
    removed = False
    try:
        await telegram_session_lock.acquire(priority=True)
        lock_acquired = True
        client = await open_telegram_client()
        if not await client.is_user_authorized():
            telegram_media_access_enabled = False
            raise HTTPException(status_code=401, detail="Войдите в Telegram через кнопку в окне плюса")
        telegram_media_access_enabled = True
        message = await client.get_messages(row["username"], ids=row["telegram_post_id"])
        if not message:
            raise HTTPException(status_code=404, detail="Пост не найден в Telegram")
        reactions = parse_telegram_reactions(message)
        if selected is not None:
            selected_key = reaction_identity(selected)
            available = next(
                (item for item in reactions if reaction_identity(item) == selected_key),
                None,
            )
            if not selected_key or available is None:
                raise HTTPException(status_code=400, detail="Эта реакция недоступна для поста")
            removed = bool(selected.get("remove") or available.get("chosen"))
            if removed:
                requested_reactions: list[Any] = []
            elif available.get("emoji_id"):
                requested_reactions = [
                    ReactionCustomEmoji(document_id=int(available["emoji_id"]))
                ]
            else:
                requested_reactions = [ReactionEmoji(emoticon=str(available["emoji"]))]
            peer = await client.get_input_entity(row["username"])
            reaction_update = await client(
                SendReactionRequest(
                    peer=peer,
                    msg_id=int(row["telegram_post_id"]),
                    big=False,
                    add_to_recent=False,
                    reaction=requested_reactions,
                )
            )
            reactions_from_update = parse_telegram_reactions_update(
                reaction_update,
                int(row["telegram_post_id"]),
            )
            if reactions_from_update is None:
                refreshed = await client.get_messages(
                    row["username"],
                    ids=row["telegram_post_id"],
                )
                reactions = parse_telegram_reactions(refreshed)
            else:
                reactions = reactions_from_update
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=502, detail="Не удалось обновить реакции в Telegram") from exc
    finally:
        await close_telegram_session(client, lock_acquired)

    save_post_reactions(post_id, reactions)
    return reactions, removed


async def fetch_authenticated_comment_reactions(
    post_id: int,
    comment_id: int,
    selected: dict[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], bool]:
    """Refresh or toggle one reaction in the discussion linked to a post."""

    global telegram_media_access_enabled
    with closing(db_connect()) as db:
        row = db.execute(
            """
            SELECT p.telegram_post_id, c.username
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE p.id = ?
            """,
            (post_id,),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Пост не найден")

    client: TelegramClient | None = None
    lock_acquired = False
    reactions: list[dict[str, Any]] = []
    removed = False
    try:
        await telegram_session_lock.acquire(priority=True)
        lock_acquired = True
        client = await open_telegram_client()
        if not await client.is_user_authorized():
            telegram_media_access_enabled = False
            raise HTTPException(
                status_code=401,
                detail="Войдите в Telegram через кнопку в окне плюса",
            )
        telegram_media_access_enabled = True
        entity = await get_telegram_discussion_entity(
            client,
            row["username"],
            int(row["telegram_post_id"]),
        )
        message = await client.get_messages(entity, ids=comment_id)
        if not message:
            raise HTTPException(status_code=404, detail="Комментарий не найден в Telegram")
        reactions = parse_telegram_reactions(message)
        if selected is not None:
            selected_key = reaction_identity(selected)
            available = next(
                (item for item in reactions if reaction_identity(item) == selected_key),
                None,
            )
            if not selected_key or available is None:
                raise HTTPException(
                    status_code=400,
                    detail="Эта реакция недоступна для комментария",
                )
            removed = bool(selected.get("remove") or available.get("chosen"))
            if removed:
                requested_reactions: list[Any] = []
            elif available.get("emoji_id"):
                requested_reactions = [
                    ReactionCustomEmoji(document_id=int(available["emoji_id"]))
                ]
            else:
                requested_reactions = [
                    ReactionEmoji(emoticon=str(available["emoji"]))
                ]
            peer = await client.get_input_entity(entity)
            reaction_update = await client(
                SendReactionRequest(
                    peer=peer,
                    msg_id=comment_id,
                    big=False,
                    add_to_recent=False,
                    reaction=requested_reactions,
                )
            )
            reactions_from_update = parse_telegram_reactions_update(
                reaction_update,
                comment_id,
            )
            if reactions_from_update is None:
                refreshed = await client.get_messages(entity, ids=comment_id)
                reactions = parse_telegram_reactions(refreshed)
            else:
                reactions = reactions_from_update
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail="Не удалось обновить реакции в Telegram",
        ) from exc
    finally:
        await close_telegram_session(client, lock_acquired)

    return reactions, removed


def comment_composer_permissions(entity: Any) -> dict[str, Any]:
    """Return only the controls Telegram currently permits for this account."""

    def forbidden(*names: str) -> bool:
        for rights in (
            getattr(entity, "banned_rights", None),
            getattr(entity, "default_banned_rights", None),
        ):
            if rights and any(bool(getattr(rights, name, False)) for name in names):
                return True
        return False

    # Leaving a public discussion does not necessarily prevent comments:
    # Telegram exposes that separately via ``join_to_send``. Never join a
    # group automatically, but keep the composer when the group itself allows
    # non-members to write.
    join_required = (
        bool(getattr(entity, "left", False))
        and bool(getattr(entity, "join_to_send", False))
    )
    unavailable = (
        bool(getattr(entity, "kicked", False))
        or bool(getattr(entity, "broadcast", False))
        or join_required
    )
    can_send_text = not unavailable and not forbidden("send_messages", "send_plain")
    can_send_media = can_send_text and not forbidden("send_media")
    can_send_photo = can_send_media and not forbidden("send_photos")
    can_send_video = can_send_media and not forbidden("send_videos")
    can_send_document = can_send_media and not forbidden("send_docs")
    return {
        "enabled": can_send_text,
        "reason": "" if can_send_text else ("join_required" if join_required else "closed"),
        "can_photo": can_send_photo,
        "can_video": can_send_video,
        "can_document": can_send_document,
    }


async def get_comment_composer_capabilities(post_id: int) -> dict[str, Any]:
    global telegram_media_access_enabled
    with closing(db_connect()) as db:
        row = db.execute(
            """
            SELECT p.telegram_post_id, c.username
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE p.id = ?
            """,
            (post_id,),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Пост не найден")

    client: TelegramClient | None = None
    lock_acquired = False
    try:
        await telegram_session_lock.acquire(priority=True)
        lock_acquired = True
        client = await open_telegram_client()
        if not await client.is_user_authorized():
            telegram_media_access_enabled = False
            return {
                "enabled": False,
                "reason": "login_required",
                "can_photo": False,
                "can_video": False,
                "can_document": False,
            }
        telegram_media_access_enabled = True
        entity = await get_telegram_discussion_entity(
            client,
            row["username"],
            int(row["telegram_post_id"]),
        )
        return comment_composer_permissions(entity)
    except HTTPException:
        raise
    except Exception:
        # Discussion could be absent/private. In both cases the safe UI is to
        # hide the composer rather than showing an unusable input.
        return {
            "enabled": False,
            "reason": "closed",
            "can_photo": False,
            "can_video": False,
            "can_document": False,
        }
    finally:
        await close_telegram_session(client, lock_acquired)


def decode_comment_attachments(
    attachments: list["CommentAttachmentBody"],
) -> list[dict[str, Any]]:
    if len(attachments) > COMMENT_MAX_ATTACHMENTS:
        raise HTTPException(status_code=400, detail="Слишком много файлов")
    decoded: list[dict[str, Any]] = []
    total_size = 0
    for attachment in attachments:
        filename = Path(str(attachment.name or "file")).name[:140] or "file"
        mime_type = str(attachment.mime or "").lower().split(";", 1)[0]
        kind = str(attachment.kind or "document").lower()
        if kind not in {"media", "document"}:
            raise HTTPException(status_code=400, detail="Некорректный тип файла")
        try:
            payload = base64.b64decode(attachment.data_base64, validate=True)
        except (ValueError, binascii.Error):
            raise HTTPException(status_code=400, detail="Не удалось прочитать файл")
        size = len(payload)
        if not size or size > COMMENT_MAX_ATTACHMENT_BYTES:
            raise HTTPException(status_code=400, detail="Файл слишком большой")
        total_size += size
        if total_size > COMMENT_MAX_TOTAL_ATTACHMENT_BYTES:
            raise HTTPException(status_code=400, detail="Слишком большой общий размер файлов")
        decoded.append(
            {
                "name": filename,
                "mime": mime_type,
                "kind": kind,
                "payload": payload,
            }
        )
    return decoded


async def send_comment_from_account(
    post_id: int,
    text: str,
    attachments: list[dict[str, Any]],
    reply_to: int | None = None,
) -> list[int]:
    global telegram_media_access_enabled
    with closing(db_connect()) as db:
        row = db.execute(
            """
            SELECT p.telegram_post_id, c.username
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE p.id = ?
            """,
            (post_id,),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Пост не найден")

    client: TelegramClient | None = None
    lock_acquired = False
    try:
        await telegram_session_lock.acquire(priority=True)
        lock_acquired = True
        client = await open_telegram_client()
        if not await client.is_user_authorized():
            telegram_media_access_enabled = False
            raise HTTPException(
                status_code=401,
                detail="Войдите в Telegram через кнопку в окне плюса",
            )
        telegram_media_access_enabled = True
        entity, root = await get_telegram_discussion(
            client,
            row["username"],
            int(row["telegram_post_id"]),
        )
        permissions = comment_composer_permissions(entity)
        if not permissions["enabled"]:
            raise HTTPException(status_code=403, detail="В этом обсуждении нельзя писать")

        reply_message_id = int(reply_to) if reply_to and int(reply_to) > 0 else int(root.id)
        if reply_to:
            reply_message = await client.get_messages(entity, ids=reply_message_id)
            if not reply_message:
                raise HTTPException(status_code=404, detail="Комментарий для ответа не найден")

        for attachment in attachments:
            is_photo = attachment["mime"].startswith("image/")
            is_video = attachment["mime"].startswith("video/")
            if attachment["kind"] == "media" and not (is_photo or is_video):
                raise HTTPException(status_code=400, detail="Можно прикрепить только фото или видео")
            if is_photo and not permissions["can_photo"]:
                raise HTTPException(status_code=403, detail="В этом обсуждении запрещены фото")
            if is_video and not permissions["can_video"]:
                raise HTTPException(status_code=403, detail="В этом обсуждении запрещены видео")
            if attachment["kind"] == "document" and not permissions["can_document"]:
                raise HTTPException(status_code=403, detail="В этом обсуждении запрещены документы")

        sent_ids: list[int] = []
        if attachments:
            for index, attachment in enumerate(attachments):
                sent = await client.send_file(
                    entity,
                    attachment["payload"],
                    caption=text if index == 0 else None,
                    file_name=attachment["name"],
                    force_document=attachment["kind"] == "document",
                    reply_to=reply_message_id,
                    parse_mode=None,
                )
                if isinstance(sent, list):
                    sent_ids.extend(int(item.id) for item in sent if item)
                elif sent:
                    sent_ids.append(int(sent.id))
        else:
            sent = await client.send_message(
                entity,
                text,
                reply_to=reply_message_id,
                parse_mode=None,
            )
            if sent:
                sent_ids.append(int(sent.id))
        return sent_ids
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status_code=403,
            detail="Не удалось отправить комментарий в Telegram",
        ) from exc
    finally:
        await close_telegram_session(client, lock_acquired)


async def delete_comment_from_account(post_id: int, comment_id: int) -> None:
    """Delete only an outgoing comment belonging to the signed-in account."""

    global telegram_media_access_enabled
    with closing(db_connect()) as db:
        row = db.execute(
            """
            SELECT p.telegram_post_id, c.username
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE p.id = ?
            """,
            (post_id,),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Пост не найден")

    client: TelegramClient | None = None
    lock_acquired = False
    try:
        await telegram_session_lock.acquire(priority=True)
        lock_acquired = True
        client = await open_telegram_client()
        if not await client.is_user_authorized():
            telegram_media_access_enabled = False
            raise HTTPException(
                status_code=401,
                detail="Войдите в Telegram через кнопку в окне плюса",
            )
        telegram_media_access_enabled = True
        entity = await get_telegram_discussion_entity(
            client,
            row["username"],
            int(row["telegram_post_id"]),
        )
        message = await client.get_messages(entity, ids=comment_id)
        if not message:
            raise HTTPException(status_code=404, detail="Комментарий не найден")
        if not bool(getattr(message, "out", False)):
            raise HTTPException(status_code=403, detail="Можно удалить только свой комментарий")
        await client.delete_messages(entity, [comment_id], revoke=True)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail="Не удалось удалить комментарий в Telegram",
        ) from exc
    finally:
        await close_telegram_session(client, lock_acquired)


async def get_comment_ownership(post_id: int, comment_id: int) -> bool:
    """Return whether a discussion comment belongs to the signed-in account."""

    global telegram_media_access_enabled
    with closing(db_connect()) as db:
        row = db.execute(
            """
            SELECT p.telegram_post_id, c.username
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE p.id = ?
            """,
            (post_id,),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Пост не найден")

    client: TelegramClient | None = None
    lock_acquired = False
    try:
        await telegram_session_lock.acquire(priority=True)
        lock_acquired = True
        client = await open_telegram_client()
        if not await client.is_user_authorized():
            telegram_media_access_enabled = False
            return False
        telegram_media_access_enabled = True
        entity = await get_telegram_discussion_entity(
            client,
            row["username"],
            int(row["telegram_post_id"]),
        )
        message = await client.get_messages(entity, ids=comment_id)
        if not message:
            raise HTTPException(status_code=404, detail="Комментарий не найден")
        return bool(getattr(message, "out", False))
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail="Не удалось проверить комментарий в Telegram",
        ) from exc
    finally:
        await close_telegram_session(client, lock_acquired)


async def edit_comment_from_account(post_id: int, comment_id: int, text: str) -> None:
    """Edit only an outgoing text or caption in the linked discussion."""

    global telegram_media_access_enabled
    with closing(db_connect()) as db:
        row = db.execute(
            """
            SELECT p.telegram_post_id, c.username
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE p.id = ?
            """,
            (post_id,),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Пост не найден")

    client: TelegramClient | None = None
    lock_acquired = False
    try:
        await telegram_session_lock.acquire(priority=True)
        lock_acquired = True
        client = await open_telegram_client()
        if not await client.is_user_authorized():
            telegram_media_access_enabled = False
            raise HTTPException(status_code=401, detail="Войдите в Telegram через кнопку в окне плюса")
        telegram_media_access_enabled = True
        entity = await get_telegram_discussion_entity(
            client,
            row["username"],
            int(row["telegram_post_id"]),
        )
        message = await client.get_messages(entity, ids=comment_id)
        if not message:
            raise HTTPException(status_code=404, detail="Комментарий не найден")
        if not bool(getattr(message, "out", False)):
            raise HTTPException(status_code=403, detail="Можно редактировать только свой комментарий")
        await client.edit_message(entity, comment_id, text, parse_mode=None)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail="Не удалось отредактировать комментарий в Telegram",
        ) from exc
    finally:
        await close_telegram_session(client, lock_acquired)


async def background_sync_loop() -> None:
    import asyncio

    while True:
        await asyncio.sleep(SYNC_INTERVAL_SECONDS)
        await import_channels_file()
        await sync_all_channels()


@asynccontextmanager
async def lifespan(_: FastAPI):
    import asyncio

    init_db()
    migrate_legacy_cache()
    load_hidden_posts()
    write_channels_file()
    try:
        await import_channels_file()
        await telegram_auth_status()
        await hydrate_channel_identities()
        await hydrate_stored_polls()
    except Exception:
        # The feed itself must still start if Telegram is temporarily offline.
        pass
    task = asyncio.create_task(background_sync_loop())
    yield
    task.cancel()
    active_channel_jobs = list(channel_sync_jobs.values())
    for channel_task in active_channel_jobs:
        channel_task.cancel()
    if active_channel_jobs:
        await asyncio.gather(*active_channel_jobs, return_exceptions=True)
    channel_sync_jobs.clear()
    try:
        await task
    except asyncio.CancelledError:
        pass


class VersionedStaticFiles(StaticFiles):
    """Cache versioned UI bundles so phones do not download them on every visit."""

    async def get_response(self, path: str, scope: dict[str, Any]) -> Response:
        response = await super().get_response(path, scope)
        if response.status_code == 200:
            query = scope.get("query_string", b"")
            response.headers["Cache-Control"] = (
                "public, max-age=31536000, immutable"
                if b"v=" in query
                else "public, max-age=3600"
            )
        return response


app = FastAPI(title="Локальная Telegram-лента", lifespan=lifespan)
app.add_middleware(GZipMiddleware, minimum_size=1_000, compresslevel=5)
app.mount("/static", VersionedStaticFiles(directory=STATIC_DIR), name="static")


class AddChannelBody(BaseModel):
    urls: str | None = None
    url: str | None = None


class UiLanguageBody(BaseModel):
    language: str


class UiThemeBody(BaseModel):
    theme: str


class TelegramPhoneBody(BaseModel):
    phone: str


class TelegramCodeBody(BaseModel):
    phone: str
    code: str
    password: str | None = None


class PollVoteBody(BaseModel):
    option: str


class ReactionSelectBody(BaseModel):
    emoji: str | None = None
    emoji_id: str | None = None
    remove: bool = False


class CommentAttachmentBody(BaseModel):
    name: str = "file"
    mime: str = ""
    data_base64: str
    kind: str = "document"


class CommentSendBody(BaseModel):
    text: str = ""
    attachments: list[CommentAttachmentBody] = []
    reply_to: int | None = None


class CommentEditBody(BaseModel):
    text: str = ""


class SharedClientStateBody(BaseModel):
    banned_words: list[str] = []
    comment_history: list[dict[str, Any]] = []
    own_comment_ids: dict[str, list[int]] = {}


class VideoBufferControlBody(BaseModel):
    action: str


class CacheClearBody(BaseModel):
    categories: list[str] = []


def read_shared_client_state() -> dict[str, Any]:
    defaults: dict[str, Any] = {
        "banned_words": [],
        "comment_history": [],
        "own_comment_ids": {},
    }
    with closing(db_connect()) as db:
        row = db.execute(
            "SELECT value FROM app_meta WHERE key = 'shared_client_state_v1'"
        ).fetchone()
    if not row:
        return defaults
    try:
        value = json.loads(row["value"])
    except (TypeError, ValueError, json.JSONDecodeError):
        return defaults
    if not isinstance(value, dict):
        return defaults
    return {
        "banned_words": value.get("banned_words") if isinstance(value.get("banned_words"), list) else [],
        "comment_history": value.get("comment_history") if isinstance(value.get("comment_history"), list) else [],
        "own_comment_ids": value.get("own_comment_ids") if isinstance(value.get("own_comment_ids"), dict) else {},
    }


def normalize_shared_client_state(body: SharedClientStateBody) -> dict[str, Any]:
    banned_words: list[str] = []
    known_words: set[str] = set()
    for source in body.banned_words:
        word = str(source or "").strip().casefold()
        if not word or len(word) > 80 or word in known_words:
            continue
        known_words.add(word)
        banned_words.append(word)
        if len(banned_words) >= 50:
            break

    comment_history = [
        record
        for record in body.comment_history
        if isinstance(record, dict)
        and isinstance(record.get("key"), str)
        and isinstance(record.get("post"), dict)
        and isinstance(record.get("comment"), dict)
    ][:300]

    own_comment_ids: dict[str, list[int]] = {}
    for post_id, source_ids in list(body.own_comment_ids.items())[:1000]:
        try:
            normalized_post_id = int(post_id)
        except (TypeError, ValueError):
            continue
        if normalized_post_id <= 0 or not isinstance(source_ids, list):
            continue
        ids: list[int] = []
        for source_id in source_ids:
            try:
                comment_id = int(source_id)
            except (TypeError, ValueError):
                continue
            if comment_id > 0 and comment_id not in ids:
                ids.append(comment_id)
            if len(ids) >= 200:
                break
        if ids:
            own_comment_ids[str(normalized_post_id)] = ids

    value = {
        "banned_words": banned_words,
        "comment_history": comment_history,
        "own_comment_ids": own_comment_ids,
    }
    encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if len(encoded.encode("utf-8")) > 5 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="История слишком большая")
    return value


@app.get("/api/shared-client-state")
async def get_shared_client_state() -> dict[str, Any]:
    return read_shared_client_state()


@app.put("/api/shared-client-state")
async def put_shared_client_state(body: SharedClientStateBody) -> dict[str, Any]:
    value = normalize_shared_client_state(body)
    with closing(db_connect()) as db:
        db.execute(
            """
            INSERT INTO app_meta (key, value)
            VALUES ('shared_client_state_v1', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
            """,
            (json.dumps(value, ensure_ascii=False, separators=(",", ":")),),
        )
        db.commit()
    return value


def cache_category_snapshot(category: str) -> dict[str, int]:
    directory = CACHE_CATEGORY_DIRS[category]
    file_count = 0
    total_bytes = 0
    if directory.exists():
        for path in directory.rglob("*"):
            if not path.is_file():
                continue
            try:
                total_bytes += path.stat().st_size
                file_count += 1
            except OSError:
                continue
    return {"files": file_count, "bytes": total_bytes}


def cache_storage_snapshot() -> dict[str, Any]:
    categories = {
        category: cache_category_snapshot(category)
        for category in CACHE_CATEGORY_DIRS
    }
    return {
        "categories": categories,
        "files": sum(item["files"] for item in categories.values()),
        "bytes": sum(item["bytes"] for item in categories.values()),
        "telegram_login_preserved": True,
    }


async def stop_video_cache_jobs() -> None:
    tasks: list[asyncio.Task] = []
    for job in telegram_video_buffer_jobs.values():
        job["desired_running"] = False
        job["pause_requested"] = True
        task = job.get("task")
        if task and not task.done():
            tasks.append(task)
    if tasks:
        done, pending = await asyncio.wait(tasks, timeout=3)
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)


@app.get("/api/cache")
async def get_cache_storage() -> dict[str, Any]:
    ensure_cache_layout()
    return cache_storage_snapshot()


@app.delete("/api/cache")
async def clear_cache_storage(body: CacheClearBody) -> dict[str, Any]:
    requested = list(dict.fromkeys(str(item).strip().casefold() for item in body.categories))
    invalid = [item for item in requested if item not in CACHE_CATEGORY_DIRS]
    if invalid or not requested:
        raise HTTPException(status_code=400, detail="Выберите разделы кэша для удаления")
    if "videos" in requested:
        await stop_video_cache_jobs()

    removed_files = 0
    removed_bytes = 0
    failed_files = 0
    for category in requested:
        directory = CACHE_CATEGORY_DIRS[category]
        if not directory.exists():
            continue
        files = [path for path in directory.rglob("*") if path.is_file()]
        for path in files:
            try:
                size = path.stat().st_size
                path.unlink()
                removed_files += 1
                removed_bytes += size
            except OSError:
                failed_files += 1
    if "comments" in requested:
        public_comments_page_cache.clear()
    if "videos" in requested:
        video_root = str(CACHE_VIDEO_DIR.resolve())
        telegram_video_buffer_jobs.clear()
        for mapping in (telegram_media_download_locks, telegram_video_metadata_locks):
            for key in list(mapping):
                try:
                    if str(Path(key).resolve()).startswith(video_root):
                        mapping.pop(key, None)
                except OSError:
                    continue
    ensure_cache_layout()
    return {
        "removed_files": removed_files,
        "removed_bytes": removed_bytes,
        "failed_files": failed_files,
        "telegram_login_preserved": True,
        "remaining": cache_storage_snapshot(),
    }


@app.get("/api/telegram/auth")
async def get_telegram_auth() -> dict[str, Any]:
    return await telegram_auth_status()


@app.get("/api/telegram/avatar/{account_id}")
async def get_telegram_account_avatar(account_id: int) -> FileResponse:
    """Serve the logged-in account's avatar for the comment composer."""
    destination = CACHE_IMAGES_DIR / f"account-{account_id}-avatar.jpg"
    if destination.exists() and destination.stat().st_size > 0:
        return FileResponse(
            destination,
            media_type="image/jpeg",
            headers={"Cache-Control": "private, max-age=3600"},
        )

    client: TelegramClient | None = None
    lock_acquired = False
    try:
        await telegram_session_lock.acquire()
        lock_acquired = True
        client = await open_telegram_client()
        if not await client.is_user_authorized():
            raise HTTPException(status_code=401, detail="Войдите в Telegram")
        account = await client.get_me()
        if int(account.id) != int(account_id):
            raise HTTPException(status_code=404, detail="Аватар Telegram не найден")

        CACHE_IMAGES_DIR.mkdir(parents=True, exist_ok=True)
        destination = CACHE_IMAGES_DIR / f"account-{account.id}-avatar.jpg"
        if not destination.exists() or destination.stat().st_size == 0:
            if getattr(account, "photo", None):
                downloaded = await client.download_profile_photo(account, file=str(destination))
            else:
                photos = await client.get_profile_photos(account, limit=1)
                downloaded = await client.download_media(photos[0], file=str(destination)) if photos else None
            if not downloaded or not destination.exists() or destination.stat().st_size == 0:
                raise HTTPException(status_code=404, detail="Не удалось загрузить аватар Telegram")
        return FileResponse(destination, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=3600"})
    except HTTPException:
        raise
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail="Не удалось получить аватар Telegram") from exc
    finally:
        await close_telegram_session(client, lock_acquired)


@app.post("/api/telegram/auth/send-code")
async def send_telegram_auth_code(body: TelegramPhoneBody) -> dict[str, Any]:
    try:
        phone = normalize_telegram_phone(body.phone)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    try:
        client = await open_telegram_client()
        try:
            sent = await client.send_code_request(phone)
            telegram_login_challenges[phone] = sent.phone_code_hash
        finally:
            await client.disconnect()
    except PhoneNumberInvalidError as exc:
        raise HTTPException(status_code=400, detail="Telegram не принял этот номер") from exc
    except ApiIdInvalidError as exc:
        raise HTTPException(status_code=500, detail="Telegram API ID или API hash не подошли") from exc
    except FloodWaitError as exc:
        raise HTTPException(
            status_code=429,
            detail=f"Слишком много попыток. Повторите через {exc.seconds} сек.",
        ) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail="Не удалось запросить код у Telegram") from exc

    return {"ok": True, "phone": phone}


@app.post("/api/telegram/auth/verify")
async def verify_telegram_auth_code(body: TelegramCodeBody) -> dict[str, Any]:
    try:
        phone = normalize_telegram_phone(body.phone)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    code = re.sub(r"\s+", "", body.code or "")
    if not re.fullmatch(r"\d{4,8}", code):
        raise HTTPException(status_code=400, detail="Введите код из Telegram")

    code_hash = telegram_login_challenges.get(phone)
    if not code_hash:
        raise HTTPException(status_code=400, detail="Сначала запросите новый код")

    try:
        client = await open_telegram_client()
        try:
            try:
                await client.sign_in(phone=phone, code=code, phone_code_hash=code_hash)
            except SessionPasswordNeededError:
                password = (body.password or "").strip()
                if not password:
                    return {"ok": False, "password_required": True}
                await client.sign_in(password=password)
            telegram_login_challenges.pop(phone, None)
        finally:
            await client.disconnect()
    except PhoneCodeInvalidError as exc:
        raise HTTPException(status_code=400, detail="Неверный код Telegram") from exc
    except PhoneCodeExpiredError as exc:
        telegram_login_challenges.pop(phone, None)
        raise HTTPException(status_code=400, detail="Код истёк — запросите новый") from exc
    except FloodWaitError as exc:
        raise HTTPException(
            status_code=429,
            detail=f"Слишком много попыток. Повторите через {exc.seconds} сек.",
        ) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail="Не удалось подтвердить вход в Telegram") from exc

    return await telegram_auth_status()


@app.post("/api/telegram/auth/logout")
async def logout_telegram_auth() -> dict[str, Any]:
    global telegram_media_access_enabled
    try:
        client = await open_telegram_client()
    except RuntimeError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    try:
        if await client.is_user_authorized():
            await client.log_out()
        telegram_login_challenges.clear()
        telegram_media_access_enabled = False
    finally:
        await client.disconnect()
    return {"configured": True, "authorized": False}


@app.get("/api/telegram-emoji/{emoji_id}")
async def telegram_emoji(emoji_id: str) -> JSONResponse:
    if not re.fullmatch(r"\d{10,24}", emoji_id):
        raise HTTPException(status_code=400, detail="Некорректный ID эмодзи")
    # Once an emoji has been cached, its metadata must no longer depend on
    # t.me being reachable.  Previously a transient Telegram failure returned
    # 502 before the already downloaded local TGS/WebM/WebP could be used.
    for cached_type in ("tgs", "webm", "webp"):
        cached_path = CACHE_IMAGES_DIR / f"emoji-{emoji_id}.{cached_type}"
        if cached_path.exists() and cached_path.stat().st_size > 0:
            cached_metadata = {
                "id": emoji_id,
                "type": cached_type,
                "emoji": f"/api/telegram-emoji/{emoji_id}/file?type={cached_type}",
            }
            cached_preview = CACHE_IMAGES_DIR / f"emoji-{emoji_id}.webp"
            if cached_type != "webp" and cached_preview.exists() and cached_preview.stat().st_size > 0:
                cached_metadata["thumb"] = f"/api/telegram-emoji/{emoji_id}/file?type=webp"
            return JSONResponse(
                content=cached_metadata,
                headers={"Cache-Control": "public, max-age=1800"},
            )
    try:
        async with httpx.AsyncClient(
            headers={
                "User-Agent": (
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                    "AppleWebKit/537.36 Chrome/124.0 Safari/537.36"
                ),
            },
            follow_redirects=True,
            timeout=15,
        ) as client:
            response = await client.get(f"https://t.me/i/emoji/{emoji_id}.json")
            response.raise_for_status()
            source = response.json()
    except (httpx.HTTPError, ValueError, json.JSONDecodeError) as exc:
        raise HTTPException(
            status_code=502,
            detail="Telegram не отдал кастомный эмодзи",
        ) from exc

    emoji_type = source.get("type")
    if emoji_type not in {"webm", "webp", "tgs"}:
        raise HTTPException(status_code=404, detail="Эмодзи не найден")
    result: dict[str, Any] = {"id": emoji_id, "type": emoji_type}
    for key in ("emoji", "thumb"):
        value = str(source.get(key) or "")
        if value and urlparse(value).scheme == "https":
            result[key] = value
    if not result.get("emoji") and not result.get("thumb"):
        raise HTTPException(status_code=404, detail="Эмодзи не найден")
    local_source = f"/api/telegram-emoji/{emoji_id}/file?type={emoji_type}"
    if emoji_type in {"webm", "webp", "tgs"} and result.get("emoji"):
        result["emoji"] = local_source
    elif result.get("thumb"):
        result["thumb"] = local_source
    return JSONResponse(
        content=result,
        headers={"Cache-Control": "public, max-age=1800"},
    )


@app.get("/api/telegram-emoji/{emoji_id}/file")
async def telegram_emoji_file(
    emoji_id: str,
    expected_type: str | None = Query(default=None, alias="type", pattern="^(?:webm|webp|tgs)$"),
) -> FileResponse:
    """Cache custom emoji locally so phones do not depend on Telegram CDN."""

    if not re.fullmatch(r"\d{10,24}", emoji_id):
        raise HTTPException(status_code=400, detail="Некорректный ID эмодзи")
    cached_extensions = (expected_type,) if expected_type else ("webm", "webp", "tgs")
    existing = next(
        (
            path
            for extension in cached_extensions
            if (path := CACHE_IMAGES_DIR / f"emoji-{emoji_id}.{extension}").exists()
            and path.stat().st_size > 0
        ),
        None,
    )
    if existing:
        return FileResponse(
            existing,
            media_type=(
                "application/gzip"
                if existing.suffix.lower() == ".tgs"
                else mimetypes.guess_type(existing.name)[0] or "application/octet-stream"
            ),
            headers={"Cache-Control": "public, max-age=604800, immutable"},
        )

    try:
        async with httpx.AsyncClient(
            headers={"User-Agent": "Mozilla/5.0 Chrome/124.0 Safari/537.36"},
            follow_redirects=True,
            timeout=30,
        ) as client:
            metadata_response = await client.get(f"https://t.me/i/emoji/{emoji_id}.json")
            metadata_response.raise_for_status()
            metadata = metadata_response.json()
            emoji_type = str(metadata.get("type") or "")
            if emoji_type not in {"webm", "webp", "tgs"}:
                raise ValueError("unsupported emoji type")
            source_url = str(
                metadata.get("emoji")
                if emoji_type in {"webm", "webp", "tgs"}
                else metadata.get("thumb")
                or ""
            )
            if urlparse(source_url).scheme != "https":
                raise ValueError("missing emoji source")
            extension = emoji_type
            media_response = await client.get(source_url)
            media_response.raise_for_status()
            payload = media_response.content
            if not payload or len(payload) > 8 * 1024 * 1024:
                raise ValueError("invalid emoji payload")
    except (httpx.HTTPError, ValueError, json.JSONDecodeError) as exc:
        raise HTTPException(status_code=502, detail="Telegram не отдал кастомный эмодзи") from exc

    destination = CACHE_IMAGES_DIR / f"emoji-{emoji_id}.{extension}"
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_suffix(f".part{destination.suffix}")
    try:
        temporary.write_bytes(payload)
        temporary.replace(destination)
    except OSError as exc:
        temporary.unlink(missing_ok=True)
        raise HTTPException(status_code=500, detail="Не удалось сохранить эмодзи в кеш") from exc
    return FileResponse(
        destination,
        media_type=(
            "application/gzip"
            if destination.suffix.lower() == ".tgs"
            else mimetypes.guess_type(destination.name)[0] or "application/octet-stream"
        ),
        headers={"Cache-Control": "public, max-age=604800, immutable"},
    )


@app.get("/api/telegram-reply-pattern/{emoji_id}")
async def telegram_reply_pattern(emoji_id: str) -> Response:
    """Proxy Telegram's static reply-pattern emoji so canvas can tint it."""

    if not re.fullmatch(r"\d{10,24}", emoji_id):
        raise HTTPException(status_code=400, detail="Некорректный ID узора")
    try:
        async with httpx.AsyncClient(
            headers={
                "User-Agent": (
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                    "AppleWebKit/537.36 Chrome/124.0 Safari/537.36"
                ),
            },
            follow_redirects=True,
            timeout=15,
        ) as client:
            response = await client.get(f"https://t.me/i/emoji/{emoji_id}.webp")
            response.raise_for_status()
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="Telegram не отдал узор ответа") from exc
    return Response(
        content=response.content,
        media_type="image/webp",
        headers={"Cache-Control": "public, max-age=604800, immutable"},
    )


def add_reply_thumbnail_fallback(context: dict[str, Any]) -> None:
    """Attach a local fallback for the thumbnail inside a reply preview.

    Telegram gives reply thumbnails a separate public CDN URL.  Those links
    expire just like normal post media, but the referenced post is often
    already in the local feed and can be fetched through the signed-in
    session instead.
    """
    reply = context.get("reply") if isinstance(context, dict) else None
    if not isinstance(reply, dict) or not reply.get("thumbnail_url"):
        return
    reply_url = str(reply.get("url") or "")
    parsed = urlparse(reply_url)
    path_parts = [part for part in parsed.path.split("/") if part]
    if len(path_parts) < 2 or path_parts[0] == "c":
        return
    username = path_parts[0].lstrip("@").casefold()
    try:
        telegram_post_id = int(path_parts[1])
    except (TypeError, ValueError):
        return
    # This public endpoint refreshes the short-lived Telegram CDN link on
    # demand and therefore works after filtering/re-rendering even when the
    # user has not connected a Telegram account.
    reply["thumbnail_fallback_url"] = (
        f"/api/reply-thumbnail?url={quote(reply_url, safe='')}"
    )
    if not telegram_media_access_enabled:
        return
    with closing(db_connect()) as db:
        referenced = db.execute(
            """
            SELECT p.id, p.media_json
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE c.username = ? COLLATE NOCASE
              AND p.telegram_post_id = ?
            """,
            (username, telegram_post_id),
        ).fetchone()
    if not referenced:
        return
    try:
        referenced_media = json.loads(referenced["media_json"] or "[]")
    except json.JSONDecodeError:
        return
    for media_index, item in enumerate(referenced_media):
        media_type = str(item.get("type") or "")
        if media_type in {"photo", "sticker"}:
            reply["thumbnail_authenticated_url"] = (
                f"/api/posts/{referenced['id']}/media/{media_index}/file"
            )
            return
        if media_type in {"video", "round_video", "animation"}:
            reply["thumbnail_authenticated_url"] = (
                f"/api/posts/{referenced['id']}/media/{media_index}/thumbnail"
            )
            return


def serialize_post(row: sqlite3.Row) -> dict[str, Any]:
    media = json.loads(row["media_json"])
    if not isinstance(media, list):
        media = []
    if telegram_media_access_enabled and str(row["text"] or "").strip():
        # Never keep the public-widget authorization placeholder after a real
        # Telegram session has been accepted. If entity hydration is briefly
        # unavailable, the Unicode fallback text is still more useful than a
        # false "sign in" card.
        media = [
            item
            for item in media
            if not (
                isinstance(item, dict)
                and item.get("service") == "telegram_unavailable"
            )
        ]
    if not str(row["text"] or "").strip() and not media:
        # A deleted or no-longer-public Telegram message used to render as a
        # completely invisible card. Preserve its place in the feed and make
        # the reason explicit instead.
        media.append(
            {
                "type": "service",
                "service": "post_unavailable",
                "icon": "!",
                "title": "Публикация недоступна",
                "description": "Telegram больше не показывает содержимое этого поста",
                "url": row["original_url"],
            }
        )
    context = json.loads(row["context_json"] or "{}")
    add_reply_thumbnail_fallback(context)
    reactions = json.loads(row["reactions_json"] or "[]")
    for media_index, item in enumerate(media):
        media_type = repair_document_media_item(item)
        extension = media_file_extension(item)

        # Repair cached posts that were previously misread from Telegram's
        # icon alone, so a refresh fixes them without re-adding the channel.
        if media_type == "audio" and extension not in AUDIO_DOCUMENT_EXTENSIONS:
            media_type = "document"
            item["type"] = "document"
            item["extension"] = extension
            item["format"] = extension.upper()
            item.pop("playable", None)
            item.pop("title", None)

        has_display_format = media_type in {
            "video",
            "round_video",
            "animation",
            "telegram_video",
            "voice",
            "audio",
            "sticker",
        }
        if has_display_format:
            item["extension"] = extension
            item["format"] = item.get("format") or extension.upper()

        # Keep the fast public CDN source for ordinary media. Downloading a
        # whole large file through MTProto before the browser can play it made
        # the scrolling feed feel frozen. The authenticated session is used
        # only when Telegram's public page gives us a post link instead of a
        # media URL (large/unsupported video and music cards).
        source_url = str(item.get("url") or "")
        source_host = (urlparse(source_url).hostname or "").casefold()
        needs_telegram_account = bool(item.get("telegram_file")) or source_host in TELEGRAM_HOSTS
        needs_authorized_media = (
            telegram_media_access_enabled
            and media_type in DIRECT_TELEGRAM_MEDIA_TYPES
            and (
                media_type in {
                    "video",
                    "round_video",
                    "telegram_video",
                    "voice",
                    "audio",
                }
                or needs_telegram_account
                or not str(item.get("url") or "").startswith("https://")
            )
        )
        if needs_authorized_media:
            item["url"] = f"/api/posts/{row['id']}/media/{media_index}/file"
            item["direct_media"] = True
            if media_type in {"voice", "audio"}:
                item["playable"] = True
            if media_type == "telegram_video":
                item["type"] = "video"
        elif media_type in {"photo", "video", "round_video", "animation", "sticker"} and needs_telegram_account:
            # Without a signed-in account Telegram exposes only a post page,
            # not the media bytes. Keep the honest authorization file card
            # instead of rendering a broken image/video element.
            item["type"] = "document"
            media_type = "document"
        elif media_type == "photo" and is_public_direct_media_url(item):
            # Feed cards use a stable same-origin URL. It transparently
            # refreshes Telegram's expiring CDN token and survives a filter
            # re-render without leaving a broken image icon.
            item["display_url"] = (
                f"/api/posts/{row['id']}/media/{media_index}/preview"
            )
        if needs_telegram_account:
            item["telegram_post_url"] = (
                source_url if source_host in TELEGRAM_HOSTS else str(row["original_url"] or "")
            )
            if not needs_authorized_media:
                item["auth_required"] = True
        if (
            telegram_media_access_enabled
            and media_type in {"photo", "video", "round_video", "animation", "sticker"}
            and str(item.get("url") or "").startswith("https://")
        ):
            # Old public CDN links can expire independently from the post.
            # Keep them as the lightweight first attempt, then use the signed-in
            # Telegram session only when the browser reports an error.
            item["telegram_fallback_url"] = (
                f"/api/posts/{row['id']}/media/{media_index}/file?v=album2"
            )
        if (telegram_media_access_enabled or is_public_direct_media_url(item)) and media_type in {
            "video",
            "round_video",
            "animation",
            "telegram_video",
        }:
            thumbnail_url = f"/api/posts/{row['id']}/media/{media_index}/thumbnail"
            if not item.get("poster"):
                item["poster"] = thumbnail_url
            elif str(item.get("poster") or "").startswith("https://"):
                item["telegram_thumbnail_fallback_url"] = thumbnail_url
        has_public_buffer_source = (
            media_type in {"video", "round_video", "voice", "audio"}
            and is_public_direct_media_url(item)
        )
        if (telegram_media_access_enabled or has_public_buffer_source) and media_type in {
            "video",
            "round_video",
            "telegram_video",
            "voice",
            "audio",
        }:
            item["buffer_status_url"] = (
                f"/api/posts/{row['id']}/media/{media_index}/buffer-status"
            )
            item["buffer_control_url"] = (
                f"/api/posts/{row['id']}/media/{media_index}/buffer-control"
            )
    return {
        "id": row["id"],
        "telegram_post_id": row["telegram_post_id"],
        "text": row["text"],
        "text_html": row["text_html"],
        "media": media,
        "media_above_text": bool(row["media_above_text"]),
        "context": context,
        "reactions": reactions,
        "published_at": row["published_at"],
        "views": row["views"],
        "original_url": row["original_url"],
        "viewed_at": row["viewed_at"],
        "is_favorite": bool(row["is_favorite"]),
        "is_deleted": bool(row["is_deleted"]),
        "channel": {
            "id": row["channel_id"],
            "username": row["username"],
            "title": row["channel_title"],
            "avatar_url": row["avatar_url"],
            "is_ignored": bool(row["channel_is_ignored"]),
            "is_verified": bool(row["channel_is_verified"]),
            "emoji_status_id": row["channel_emoji_status_id"],
        },
    }


POST_SELECT = """
    SELECT p.*, c.username, c.title AS channel_title, c.avatar_url,
           c.is_ignored AS channel_is_ignored,
           c.is_verified AS channel_is_verified,
           c.emoji_status_id AS channel_emoji_status_id,
           COALESCE(p.published_at, p.fetched_at) AS sort_at,
           p.viewed_at AS viewed_sort_at
    FROM posts p
    JOIN channels c ON c.id = p.channel_id
"""


def encode_post_cursor(row: sqlite3.Row, sort_key: str) -> str:
    payload = json.dumps([row[sort_key], row["id"]], separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(payload).decode().rstrip("=")


def decode_post_cursor(cursor: str) -> tuple[str, int]:
    try:
        padding = "=" * (-len(cursor) % 4)
        sort_at, post_id = json.loads(base64.urlsafe_b64decode(cursor + padding))
        if not isinstance(sort_at, str) or not isinstance(post_id, int):
            raise ValueError
        return sort_at, post_id
    except (ValueError, TypeError, json.JSONDecodeError, UnicodeDecodeError, binascii.Error) as exc:
        raise HTTPException(status_code=400, detail="Некорректный курсор ленты") from exc


def normalize_channel_filters(
    channel_id: int | None,
    channel_ids: list[int] | None,
) -> list[int]:
    values = ([channel_id] if channel_id is not None else []) + (channel_ids or [])
    if any(value < 1 for value in values):
        raise HTTPException(status_code=400, detail="Некорректный фильтр каналов")
    return list(dict.fromkeys(values))


def normalize_excluded_words(value: str | None) -> list[str]:
    words = [
        phrase.strip().casefold()
        for phrase in re.split(r"[,;\r\n]+", (value or "").strip())
        if phrase.strip() and len(phrase.strip()) <= 80
    ]
    normalized = list(dict.fromkeys(words))
    if len(normalized) > 50:
        raise HTTPException(status_code=400, detail="Можно исключить до 50 слов")
    return normalized


def append_post_filters(
    conditions: list[str],
    parameters: list[Any],
    channel_id: int | None = None,
    channel_ids: list[int] | None = None,
    media_types: list[str] | None = None,
    search: str | None = None,
    exclude_words: str | None = None,
) -> list[int]:
    selected_channels = normalize_channel_filters(channel_id, channel_ids)
    if selected_channels:
        placeholders = ", ".join("?" for _ in selected_channels)
        conditions.append(f"p.channel_id IN ({placeholders})")
        parameters.extend(selected_channels)

    selected_media = list(dict.fromkeys(media_types or []))
    invalid_media = [item for item in selected_media if item not in MEDIA_FILTER_TYPES]
    if invalid_media:
        raise HTTPException(status_code=400, detail="Некорректный фильтр медиа")
    if selected_media:
        database_types = list(
            dict.fromkeys(
                media_type
                for selected in selected_media
                for media_type in MEDIA_FILTER_TYPES[selected]
            )
        )
        media_clauses: list[str] = []
        if database_types:
            placeholders = ", ".join("?" for _ in database_types)
            media_clauses.append(f"json_extract(media.value, '$.type') IN ({placeholders})")
            parameters.extend(database_types)
        if "music" in selected_media:
            extensions = sorted(AUDIO_DOCUMENT_EXTENSIONS)
            placeholders = ", ".join("?" for _ in extensions)
            media_clauses.append(
                "(json_extract(media.value, '$.type') = 'document' "
                f"AND LOWER(json_extract(media.value, '$.extension')) IN ({placeholders}))"
            )
            parameters.extend(extensions)
        if "video" in selected_media:
            extensions = sorted(VIDEO_DOCUMENT_EXTENSIONS)
            placeholders = ", ".join("?" for _ in extensions)
            media_clauses.append(
                "(json_extract(media.value, '$.type') = 'document' "
                f"AND LOWER(json_extract(media.value, '$.extension')) IN ({placeholders}))"
            )
            parameters.extend(extensions)
        if "file" in selected_media:
            # Include old cached attachments whose public Telegram card used
            # the audio icon despite a non-audio extension.
            extensions = sorted(AUDIO_DOCUMENT_EXTENSIONS)
            placeholders = ", ".join("?" for _ in extensions)
            extension_sql = "LOWER(COALESCE(json_extract(media.value, '$.extension'), ''))"
            media_clauses.append(
                "(json_extract(media.value, '$.type') = 'audio' "
                f"AND {extension_sql} <> '' AND {extension_sql} NOT IN ({placeholders}))"
            )
            parameters.extend(extensions)
        conditions.append(
            "EXISTS (SELECT 1 FROM json_each(p.media_json) AS media WHERE "
            + " OR ".join(media_clauses)
            + ")"
        )

    search_query = (search or "").strip()
    if search_query:
        conditions.append(
            "(CASEFOLD_CONTAINS(p.text, ?) = 1 "
            "OR CASEFOLD_CONTAINS(c.title, ?) = 1 "
            "OR CASEFOLD_CONTAINS(c.username, ?) = 1)"
        )
        parameters.extend((search_query, search_query, search_query))
    for word in normalize_excluded_words(exclude_words):
        conditions.append("CASEFOLD_CONTAINS(COALESCE(p.text, ''), ?) = 0")
        parameters.append(word)
    return selected_channels


def read_post_page(
    viewed: bool | None,
    limit: int,
    cursor: str | None,
    channel_id: int | None = None,
    channel_ids: list[int] | None = None,
    media_types: list[str] | None = None,
    search: str | None = None,
    exclude_words: str | None = None,
    include_ignored: bool = False,
    favorites_only: bool = False,
    channel_favorites_only: bool = False,
) -> dict[str, Any]:
    conditions: list[str] = ["IS_HIDDEN_POST(p.id) = 0"]
    if not include_ignored:
        conditions.append("c.is_ignored = 0")
    sort_expression = "p.viewed_at" if viewed is True else "COALESCE(p.published_at, p.fetched_at)"
    sort_key = "viewed_sort_at" if viewed is True else "sort_at"
    if viewed is not None:
        conditions.append(
            "p.viewed_at IS NOT NULL"
            if viewed
            else "p.viewed_at IS NULL AND p.is_baseline = 0"
        )
    if favorites_only:
        conditions.append("p.is_favorite = 1")
    if channel_favorites_only:
        conditions.append("c.is_favorite = 1")
    parameters: list[Any] = []
    excluded_phrases = normalize_excluded_words(exclude_words)
    append_post_filters(
        conditions,
        parameters,
        channel_id=channel_id,
        channel_ids=channel_ids,
        media_types=media_types,
        search=search,
        exclude_words=None,
    )
    scope_conditions = list(conditions)
    scope_parameters = list(parameters)
    for phrase in excluded_phrases:
        conditions.append("CASEFOLD_CONTAINS(COALESCE(p.text, ''), ?) = 0")
        parameters.append(phrase)
    if cursor:
        sort_at, post_id = decode_post_cursor(cursor)
        conditions.append(
            f"({sort_expression} < ? OR "
            f"({sort_expression} = ? AND p.id < ?))"
        )
        parameters.extend((sort_at, sort_at, post_id))
    parameters.append(limit + 1)
    where_clause = " WHERE " + " AND ".join(conditions) if conditions else ""
    query = POST_SELECT + where_clause + f" ORDER BY {sort_expression} DESC, p.id DESC LIMIT ?"
    excluded_count = 0
    with closing(db_connect()) as db:
        rows = db.execute(query, parameters).fetchall()
        if cursor is None and excluded_phrases:
            blocked_conditions = scope_conditions + [
                "(" + " OR ".join(
                    "CASEFOLD_CONTAINS(COALESCE(p.text, ''), ?) = 1"
                    for _ in excluded_phrases
                ) + ")"
            ]
            blocked_where = " WHERE " + " AND ".join(blocked_conditions)
            count_row = db.execute(
                "SELECT COUNT(p.id) "
                "FROM posts p JOIN channels c ON c.id = p.channel_id"
                + blocked_where,
                [*scope_parameters, *excluded_phrases],
            ).fetchone()
            excluded_count = int(count_row[0] or 0)
    has_more = len(rows) > limit
    page_rows = rows[:limit]
    result = {
        "items": [serialize_post(row) for row in page_rows],
        "next_cursor": encode_post_cursor(page_rows[-1], sort_key) if has_more and page_rows else None,
        # A selected channel can fetch one older Telegram post after reaching
        # the local end. Keep a cursor for that last visible row even when the
        # current SQLite page itself has no additional local row yet.
        "continuation_cursor": encode_post_cursor(page_rows[-1], sort_key) if page_rows else cursor,
    }
    if cursor is None:
        result["excluded_count"] = excluded_count
    return result


def read_post_window(target: sqlite3.Row, newer_limit: int = 4, older_limit: int = 6) -> dict[str, Any]:
    sort_expression = "COALESCE(p.published_at, p.fetched_at)"
    target_sort_at = target["sort_at"]
    with closing(db_connect()) as db:
        newer = db.execute(
            POST_SELECT
            + f"""
            WHERE p.channel_id = ?
              AND ({sort_expression} > ? OR ({sort_expression} = ? AND p.id > ?))
            ORDER BY {sort_expression} ASC, p.id ASC
            LIMIT ?
            """,
            (
                target["channel_id"],
                target_sort_at,
                target_sort_at,
                target["id"],
                newer_limit,
            ),
        ).fetchall()
        target_and_older = db.execute(
            POST_SELECT
            + f"""
            WHERE p.channel_id = ?
              AND ({sort_expression} < ? OR ({sort_expression} = ? AND p.id <= ?))
            ORDER BY {sort_expression} DESC, p.id DESC
            LIMIT ?
            """,
            (
                target["channel_id"],
                target_sort_at,
                target_sort_at,
                target["id"],
                older_limit,
            ),
        ).fetchall()
    rows = list(reversed(newer)) + list(target_and_older)
    return {
        "items": [serialize_post(row) for row in rows],
        "next_cursor": encode_post_cursor(rows[-1], "sort_at") if rows else None,
    }


@app.get("/", include_in_schema=False)
async def index() -> FileResponse:
    return FileResponse(
        STATIC_DIR / "index.html",
        headers={"Cache-Control": "no-cache, no-store, must-revalidate"},
    )


@app.post("/api/ui/language")
async def set_ui_language(body: UiLanguageBody) -> dict[str, str]:
    language = str(body.language or "").strip().lower()
    if language not in {"ru", "en"}:
        raise HTTPException(status_code=422, detail="Поддерживаются только языки ru и en")
    try:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        UI_LANGUAGE_FILE.write_text(language, encoding="utf-8")
    except OSError as exc:
        raise HTTPException(status_code=500, detail="Не удалось сохранить язык интерфейса") from exc
    return {"language": language}


@app.post("/api/ui/theme")
async def set_ui_theme(body: UiThemeBody) -> dict[str, str]:
    theme = str(body.theme or "").strip().lower()
    if theme not in {"dark", "light"}:
        raise HTTPException(status_code=422, detail="Поддерживаются только темы dark и light")
    try:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        UI_THEME_FILE.write_text(theme, encoding="utf-8")
    except OSError as exc:
        raise HTTPException(status_code=500, detail="Не удалось сохранить тему интерфейса") from exc
    return {"theme": theme}


@app.get("/api/channels")
async def list_channels(
    exclude_words: str | None = Query(default=None, max_length=1200),
) -> list[dict[str, Any]]:
    await import_channels_file()
    new_conditions = ["p.viewed_at IS NULL", "p.is_baseline = 0"]
    parameters: list[Any] = []
    for word in normalize_excluded_words(exclude_words):
        new_conditions.append("CASEFOLD_CONTAINS(COALESCE(p.text, ''), ?) = 0")
        parameters.append(word)
    new_condition = " AND ".join(new_conditions)
    with closing(db_connect()) as db:
        rows = db.execute(
            f"""
            SELECT
                c.*,
                COUNT(p.id) AS post_count,
                COALESCE(SUM(CASE WHEN {new_condition} THEN 1 ELSE 0 END), 0) AS new_count,
                MAX(COALESCE(p.published_at, p.fetched_at)) AS latest_post_at
            FROM channels c
            LEFT JOIN posts p ON p.channel_id = c.id AND IS_HIDDEN_POST(p.id) = 0
            GROUP BY c.id
            """,
            parameters,
        ).fetchall()
    channels = [dict(row) for row in rows]
    return sorted(
        channels,
        key=lambda channel: (
            bool(channel["is_ignored"]),
            not bool(channel["is_favorite"]),
            0 if channel["is_favorite"] else -int(channel["new_count"] or 0),
            channel["title"].casefold(),
        ),
    )


def split_channel_links(body: AddChannelBody) -> list[str]:
    raw = body.urls if isinstance(body.urls, str) else body.url
    links = [item for item in re.split(r"[\s,;]+", (raw or "").strip()) if item]
    if not links:
        raise HTTPException(status_code=400, detail="Вставьте хотя бы одну ссылку на канал")
    if len(links) > 50:
        raise HTTPException(status_code=400, detail="За один раз можно добавить до 50 каналов")
    return links


@app.post("/api/channels")
async def add_channel(body: AddChannelBody) -> dict[str, Any]:
    candidates: list[tuple[str, str]] = []
    duplicate_count = 0
    failed_count = 0
    seen_usernames: set[str] = set()

    for raw_link in split_channel_links(body):
        try:
            username, canonical_url = normalize_channel_link(raw_link)
        except ValueError:
            failed_count += 1
            continue
        key = username.casefold()
        if key in seen_usernames:
            duplicate_count += 1
            continue
        seen_usernames.add(key)
        candidates.append((username, canonical_url))

    existing_usernames: set[str] = set()
    if candidates:
        placeholders = ", ".join("?" for _ in candidates)
        with closing(db_connect()) as db:
            rows = db.execute(
                f"SELECT username FROM channels WHERE username IN ({placeholders})",
                [username for username, _ in candidates],
            ).fetchall()
        existing_usernames = {row["username"].casefold() for row in rows}

    added_count = 0
    added_channel_ids: list[int] = []
    for username, canonical_url in candidates:
        if username.casefold() in existing_usernames:
            duplicate_count += 1
            continue
        try:
            scraped = await fetch_public_channel(username)
        except Exception:
            failed_count += 1
            continue

        try:
            with closing(db_connect()) as db:
                existing = db.execute(
                    "SELECT id FROM channels WHERE username = ? COLLATE NOCASE",
                    (username,),
                ).fetchone()
                if existing:
                    duplicate_count += 1
                    continue
                now = utc_now()
                cursor = db.execute(
                    """
                    INSERT INTO channels (username, title, url, avatar_url, created_at, last_checked_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (
                        username,
                        scraped["title"],
                        canonical_url,
                        scraped["avatar_url"],
                        now,
                        now,
                    ),
                )
                channel_id = int(cursor.lastrowid)
                db.commit()
        except sqlite3.IntegrityError:
            duplicate_count += 1
            continue

        save_scraped_channel(channel_id, scraped, initial=True)
        added_channel_ids.append(channel_id)
        added_count += 1

    if added_count:
        write_channels_file()
        await hydrate_channel_identities(added_channel_ids)

    return {
        "added": added_count,
        "duplicates": duplicate_count,
        "failed": failed_count,
    }


@app.post("/api/channels/{channel_id}/favorite")
async def toggle_channel_favorite(channel_id: int) -> dict[str, Any]:
    with closing(db_connect()) as db:
        row = db.execute(
            "SELECT is_favorite FROM channels WHERE id = ?", (channel_id,)
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Канал не найден")
        is_favorite = 0 if row["is_favorite"] else 1
        db.execute(
            "UPDATE channels SET is_favorite = ? WHERE id = ?",
            (is_favorite, channel_id),
        )
        db.commit()
    return {"id": channel_id, "is_favorite": bool(is_favorite)}


@app.post("/api/channels/{channel_id}/ignore")
async def toggle_channel_ignore(channel_id: int) -> dict[str, Any]:
    with closing(db_connect()) as db:
        row = db.execute(
            "SELECT is_ignored FROM channels WHERE id = ?", (channel_id,)
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Канал не найден")
        is_ignored = 0 if row["is_ignored"] else 1
        db.execute(
            "UPDATE channels SET is_ignored = ? WHERE id = ?",
            (is_ignored, channel_id),
        )
        db.commit()
    return {"id": channel_id, "is_ignored": bool(is_ignored)}


@app.delete("/api/channels/{channel_id}", status_code=204)
async def delete_channel(channel_id: int) -> None:
    with closing(db_connect()) as db:
        channel = db.execute(
            "SELECT username FROM channels WHERE id = ?", (channel_id,)
        ).fetchone()
        cursor = db.execute("DELETE FROM channels WHERE id = ?", (channel_id,))
        db.commit()
    if not cursor.rowcount:
        raise HTTPException(status_code=404, detail="Канал не найден")
    write_channels_file(
        excluded_usernames={str(channel["username"])} if channel else set()
    )


@app.post("/api/sync")
async def sync_now() -> dict[str, Any]:
    imported = await import_channels_file()
    await sync_all_channels()
    waveforms = await hydrate_stored_voice_waveforms()
    polls = await hydrate_stored_polls()
    return {
        "status": "ok",
        "imported_channels": imported,
        "voice_waveforms": waveforms,
        "polls": polls,
    }


async def run_single_channel_sync(channel_id: int, username: str) -> dict[str, Any]:
    added = await sync_channel(channel_id, username)
    return {"status": "ok", "channel_id": channel_id, "added": added}


def forget_single_channel_sync(channel_id: int, task: asyncio.Task[dict[str, Any]]) -> None:
    if channel_sync_jobs.get(channel_id) is task:
        channel_sync_jobs.pop(channel_id, None)
    try:
        task.exception()
    except asyncio.CancelledError:
        pass


@app.post("/api/channels/{channel_id}/sync")
async def sync_single_channel(channel_id: int) -> dict[str, Any]:
    with closing(db_connect()) as db:
        channel = db.execute(
            "SELECT id, username FROM channels WHERE id = ? AND enabled = 1",
            (channel_id,),
        ).fetchone()
    if not channel:
        raise HTTPException(status_code=404, detail="Канал не найден")

    task = channel_sync_jobs.get(channel_id)
    if task is None or task.done():
        task = asyncio.create_task(run_single_channel_sync(channel_id, str(channel["username"])))
        channel_sync_jobs[channel_id] = task
        task.add_done_callback(lambda finished, selected_id=channel_id: forget_single_channel_sync(selected_id, finished))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        if task.cancelled():
            return {"status": "cancelled", "channel_id": channel_id, "added": 0}
        raise


@app.delete("/api/channels/{channel_id}/sync")
async def cancel_single_channel_sync(channel_id: int) -> dict[str, Any]:
    task = channel_sync_jobs.get(channel_id)
    if task is None or task.done():
        return {"status": "idle", "channel_id": channel_id}
    task.cancel()
    try:
        await task
    except asyncio.CancelledError:
        pass
    return {"status": "cancelled", "channel_id": channel_id}


@app.get("/api/post-polls/{post_id}")
async def refresh_post_poll(post_id: int) -> dict[str, Any]:
    return {"poll": await fetch_authenticated_post_poll(post_id)}


@app.post("/api/post-polls/{post_id}/vote")
async def vote_in_post_poll(post_id: int, body: PollVoteBody) -> dict[str, Any]:
    option_text = body.option.strip().lower()
    if not re.fullmatch(r"(?:[0-9a-f]{2}){1,32}", option_text):
        raise HTTPException(status_code=400, detail="Некорректный вариант опроса")
    return {"poll": await fetch_authenticated_post_poll(post_id, bytes.fromhex(option_text))}


@app.get("/api/post-reactions/{post_id}")
async def refresh_post_reactions(post_id: int) -> dict[str, Any]:
    reactions, _ = await fetch_authenticated_post_reactions(post_id)
    return {"reactions": reactions}


@app.post("/api/post-reactions/{post_id}")
async def toggle_post_reaction(post_id: int, body: ReactionSelectBody) -> dict[str, Any]:
    emoji = (body.emoji or "").strip()
    emoji_id = (body.emoji_id or "").strip()
    if bool(emoji) == bool(emoji_id):
        raise HTTPException(status_code=400, detail="Выберите одну реакцию")
    if emoji_id and not re.fullmatch(r"\d{10,24}", emoji_id):
        raise HTTPException(status_code=400, detail="Некорректная реакция")
    if len(emoji) > 32:
        raise HTTPException(status_code=400, detail="Некорректная реакция")
    selected = {"emoji_id": emoji_id} if emoji_id else {"emoji": emoji}
    selected["remove"] = body.remove
    reactions, removed = await fetch_authenticated_post_reactions(post_id, selected)
    return {"reactions": reactions, "removed": removed}


@app.get("/api/posts/{post_id}/comments/{comment_id}/reactions")
async def refresh_comment_reactions(post_id: int, comment_id: int) -> dict[str, Any]:
    reactions, _ = await fetch_authenticated_comment_reactions(post_id, comment_id)
    return {"reactions": reactions}


@app.post("/api/posts/{post_id}/comments/{comment_id}/reactions")
async def toggle_comment_reaction(
    post_id: int,
    comment_id: int,
    body: ReactionSelectBody,
) -> dict[str, Any]:
    emoji = (body.emoji or "").strip()
    emoji_id = (body.emoji_id or "").strip()
    if bool(emoji) == bool(emoji_id):
        raise HTTPException(status_code=400, detail="Выберите одну реакцию")
    if emoji_id and not re.fullmatch(r"\d{10,24}", emoji_id):
        raise HTTPException(status_code=400, detail="Некорректная реакция")
    if len(emoji) > 32:
        raise HTTPException(status_code=400, detail="Некорректная реакция")
    selected = {"emoji_id": emoji_id} if emoji_id else {"emoji": emoji}
    selected["remove"] = body.remove
    reactions, removed = await fetch_authenticated_comment_reactions(
        post_id,
        comment_id,
        selected,
    )
    return {"reactions": reactions, "removed": removed}


@app.get("/api/posts/new")
async def new_posts(
    limit: int = Query(default=10, ge=1, le=50),
    cursor: str | None = Query(default=None, max_length=300),
    channel_id: int | None = Query(default=None, ge=1),
    channel_ids: list[int] | None = Query(default=None),
    media_types: list[str] | None = Query(default=None),
    search: str | None = Query(default=None, max_length=200),
    exclude_words: str | None = Query(default=None, max_length=1200),
    include_ignored: bool = Query(default=False),
) -> dict[str, Any]:
    return read_post_page(
        viewed=False,
        limit=limit,
        cursor=cursor,
        channel_id=channel_id,
        channel_ids=channel_ids,
        media_types=media_types,
        search=search,
        exclude_words=exclude_words,
        include_ignored=include_ignored,
    )


@app.get("/api/posts/all")
async def all_posts(
    limit: int = Query(default=10, ge=1, le=50),
    cursor: str | None = Query(default=None, max_length=300),
    channel_id: int | None = Query(default=None, ge=1),
    channel_ids: list[int] | None = Query(default=None),
    media_types: list[str] | None = Query(default=None),
    search: str | None = Query(default=None, max_length=200),
    exclude_words: str | None = Query(default=None, max_length=1200),
    include_ignored: bool = Query(default=False),
) -> dict[str, Any]:
    page = read_post_page(
        viewed=None,
        limit=limit,
        cursor=cursor,
        channel_id=channel_id,
        channel_ids=channel_ids,
        media_types=media_types,
        search=search,
        exclude_words=exclude_words,
        include_ignored=include_ignored,
    )
    selected_channels = normalize_channel_filters(channel_id, channel_ids)
    if selected_channels and page["next_cursor"] is None:
        # Load only the nearest older post in this request.  The client keeps
        # the sentinel active via has_remote_older and asks for the next one
        # only after the reader reaches the end again.
        loaded = sum(
            [await fetch_older_channel_posts(selected_id) for selected_id in selected_channels]
        )
        if loaded:
            page = read_post_page(
                viewed=None,
                limit=limit,
                cursor=cursor,
                channel_id=channel_id,
                channel_ids=channel_ids,
                media_types=media_types,
                search=search,
                exclude_words=exclude_words,
                include_ignored=include_ignored,
            )
            page["has_remote_older"] = True
    return page


@app.get("/api/posts/resolve/{username}/{telegram_post_id}")
async def resolve_local_post(
    username: str,
    telegram_post_id: int,
) -> dict[str, Any]:
    if not USERNAME_RE.fullmatch(username) or telegram_post_id < 1:
        raise HTTPException(status_code=400, detail="Некорректная ссылка на пост")

    with closing(db_connect()) as db:
        channel = db.execute(
            "SELECT id, username FROM channels WHERE username = ? COLLATE NOCASE AND is_ignored = 0",
            (username,),
        ).fetchone()
    if not channel:
        return {"local": False}

    def find_post() -> sqlite3.Row | None:
        with closing(db_connect()) as db:
            return db.execute(
                POST_SELECT
                + " WHERE p.channel_id = ? AND p.telegram_post_id = ? AND c.is_ignored = 0",
                (channel["id"], telegram_post_id),
            ).fetchone()

    post = find_post()
    if not post:
        try:
            scraped = await fetch_public_channel(
                channel["username"],
                before=telegram_post_id + 1,
            )
            save_scraped_channel(channel["id"], scraped)
        except ValueError:
            return {"local": False}
        post = find_post()
    if not post:
        return {"local": False}

    window = read_post_window(post)
    return {
        "local": True,
        "id": post["id"],
        "channel_id": post["channel_id"],
        "telegram_post_id": post["telegram_post_id"],
        "post": serialize_post(post),
        "items": window["items"],
        "next_cursor": window["next_cursor"],
    }


async def fetch_public_post_snapshot(
    username: str,
    telegram_post_id: int,
) -> dict[str, Any] | None:
    """Fetch fresh public CDN URLs for one already stored post."""

    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 Chrome/124.0 Safari/537.36"
        ),
        "Accept-Language": "ru,en;q=0.8",
    }
    requests = (
        (f"https://t.me/{username}/{telegram_post_id}", {"embed": "1", "mode": "tme"}),
        (f"https://t.me/s/{username}", {"before": str(telegram_post_id + 1)}),
    )
    try:
        async with httpx.AsyncClient(
            headers=headers,
            follow_redirects=True,
            timeout=45,
        ) as client:
            for url, parameters in requests:
                response = await client.get(url, params=parameters)
                if response.status_code >= 400:
                    continue
                try:
                    parsed = parse_public_page(response.text, username)
                except ValueError:
                    continue
                match = next(
                    (
                        post
                        for post in parsed.get("posts", [])
                        if int(post.get("telegram_post_id") or 0) == telegram_post_id
                    ),
                    None,
                )
                if match:
                    return match
    except httpx.HTTPError:
        return None
    return None


async def refresh_expired_public_media_item(
    row: sqlite3.Row,
    media_index: int,
    item: dict[str, Any],
) -> bool:
    """Replace an expired temporary Telegram CDN URL and persist it."""

    fresh = await fetch_public_post_snapshot(
        str(row["username"]),
        int(row["telegram_post_id"]),
    )
    if not fresh:
        return False
    fresh_media = [value for value in fresh.get("media", []) if isinstance(value, dict)]
    media_type = str(item.get("type") or "")
    replacement = None
    if media_index < len(fresh_media) and fresh_media[media_index].get("type") == media_type:
        replacement = fresh_media[media_index]
    if replacement is None:
        current_name = Path(urlparse(str(item.get("url") or "")).path).name
        replacement = next(
            (
                value
                for value in fresh_media
                if value.get("type") == media_type
                and Path(urlparse(str(value.get("url") or "")).path).name == current_name
            ),
            None,
        )
    new_url = str((replacement or {}).get("url") or "")
    if not new_url or new_url == str(item.get("url") or ""):
        return False

    refreshed_fields = {
        key: replacement[key]
        for key in ("url", "poster", "duration", "format", "extension", "spoiler")
        if key in replacement
    }
    with closing(db_connect()) as db:
        stored = db.execute(
            "SELECT media_json FROM posts WHERE id = ?",
            (int(row["id"]),),
        ).fetchone()
        if not stored:
            return False
        try:
            stored_media = json.loads(stored["media_json"] or "[]")
        except (json.JSONDecodeError, TypeError):
            return False
        if media_index >= len(stored_media) or not isinstance(stored_media[media_index], dict):
            return False
        # Merge instead of replacing so an authenticated spoiler flag and
        # album source metadata survive a lightweight public URL refresh.
        stored_media[media_index].update(refreshed_fields)
        db.execute(
            "UPDATE posts SET media_json = ? WHERE id = ?",
            (json.dumps(stored_media, ensure_ascii=False), int(row["id"])),
        )
        db.commit()
    item.update(refreshed_fields)
    return True


@app.post("/api/posts/{post_id}/refresh-media")
async def refresh_public_post_media(post_id: int) -> dict[str, Any]:
    with closing(db_connect()) as db:
        source = db.execute(
            """
            SELECT p.id, p.telegram_post_id, p.media_json, c.username
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE p.id = ?
            """,
            (post_id,),
        ).fetchone()
    if not source:
        raise HTTPException(status_code=404, detail="Пост не найден")

    fresh = await fetch_public_post_snapshot(
        str(source["username"]),
        int(source["telegram_post_id"]),
    )
    if not fresh:
        raise HTTPException(status_code=404, detail="Telegram больше не показывает медиа этого поста")
    await hydrate_public_polls(str(source["username"]), [fresh])
    try:
        previous_media = json.loads(source["media_json"] or "[]")
    except (json.JSONDecodeError, TypeError):
        previous_media = []
    for index, fresh_item in enumerate(fresh.get("media", [])):
        if not isinstance(fresh_item, dict) or index >= len(previous_media):
            continue
        previous_item = previous_media[index]
        if (
            isinstance(previous_item, dict)
            and previous_item.get("spoiler") is True
            and previous_item.get("type") == fresh_item.get("type")
        ):
            fresh_item["spoiler"] = True
    has_hydrated_entity = "tg-custom-emoji" in str(fresh.get("text_html") or "")
    if not fresh.get("media") and not has_hydrated_entity:
        raise HTTPException(status_code=404, detail="Telegram больше не показывает медиа этого поста")

    with closing(db_connect()) as db:
        db.execute(
            """
            UPDATE posts
            SET media_json = ?, media_above_text = ?, context_json = ?, reactions_json = ?,
                views = COALESCE(?, views), original_url = COALESCE(?, original_url)
            WHERE id = ?
            """,
            (
                json.dumps(fresh["media"], ensure_ascii=False),
                1 if fresh.get("media_above_text", True) else 0,
                json.dumps(fresh.get("context", {}), ensure_ascii=False),
                json.dumps(fresh.get("reactions", []), ensure_ascii=False),
                fresh.get("views"),
                fresh.get("original_url"),
                post_id,
            ),
        )
        db.commit()
        row = db.execute(POST_SELECT + " WHERE p.id = ?", (post_id,)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Пост не найден")
    return {"post": serialize_post(row)}


@app.post("/api/posts/{post_id}/view")
async def mark_post_viewed(post_id: int) -> dict[str, Any]:
    viewed_at = utc_now()
    with closing(db_connect()) as db:
        row = db.execute("SELECT id, viewed_at FROM posts WHERE id = ?", (post_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Пост не найден")
        if row["viewed_at"] is None:
            db.execute("UPDATE posts SET viewed_at = ? WHERE id = ?", (viewed_at, post_id))
            db.commit()
        else:
            viewed_at = row["viewed_at"]
    return {"id": post_id, "viewed_at": viewed_at}


def load_telegram_video_context(
    post_id: int,
    media_index: int,
) -> tuple[sqlite3.Row, dict[str, Any], int, Path]:
    with closing(db_connect()) as db:
        row = db.execute(
            """
            SELECT p.id, p.telegram_post_id, p.media_json, c.username
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE p.id = ?
            """,
            (post_id,),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Пост не найден")
    media = json.loads(row["media_json"])
    if media_index < 0 or media_index >= len(media):
        raise HTTPException(status_code=404, detail="Медиафайл не найден")
    item = media[media_index]
    media_type = repair_document_media_item(item)
    if media_type not in {
        "video",
        "round_video",
        "telegram_video",
        "voice",
        "audio",
    }:
        raise HTTPException(status_code=404, detail="Медиафайл не найден")
    album_indexes = [
        index
        for index, media_item in enumerate(media)
        if str(media_item.get("type") or "")
        in {"photo", "video", "telegram_video", "animation"}
    ]
    if len(album_indexes) > 1 and media_index in album_indexes:
        item["_album_position"] = album_indexes.index(media_index)
        item["_album_v2"] = True
    source_post_id = telegram_media_source_post_id(item, row["telegram_post_id"])
    cache_file = cached_telegram_media_path(post_id, media_index, item)
    legacy_audio = legacy_cached_audio_path(post_id, media_index, item)
    return row, item, source_post_id, legacy_audio or cache_file


async def ensure_telegram_video_metadata(
    row: sqlite3.Row,
    item: dict[str, Any],
    source_post_id: int,
    cache_file: Path,
) -> None:
    """Read duration and size without downloading the Telegram media bytes."""
    _, metadata = telegram_video_buffer_paths(cache_file)
    stored = read_telegram_video_buffer_metadata(metadata)
    if stored["total_bytes"] > 0 and stored["duration_seconds"] > 0:
        return

    if is_public_direct_media_url(item):
        total_bytes = stored["total_bytes"]
        try:
            headers = {
                "User-Agent": "Mozilla/5.0 Chrome/124.0 Safari/537.36",
                "Accept-Encoding": "identity",
            }
            async with httpx.AsyncClient(follow_redirects=True, timeout=30) as client:
                response = await client.head(str(item["url"]), headers=headers)
                if response.status_code < 400:
                    total_bytes = int(response.headers.get("content-length") or 0)
                if total_bytes <= 0:
                    headers["Range"] = "bytes=0-0"
                    async with client.stream("GET", str(item["url"]), headers=headers) as ranged:
                        if ranged.status_code < 400:
                            content_range = ranged.headers.get("content-range", "")
                            match = re.search(r"/(\d+)$", content_range)
                            if match:
                                total_bytes = int(match.group(1))
                            elif ranged.status_code == 200:
                                total_bytes = int(ranged.headers.get("content-length") or 0)
        except (httpx.HTTPError, ValueError, TypeError):
            # The actual background request can still succeed after a HEAD
            # refusal, so leave the control usable with unknown progress.
            total_bytes = stored["total_bytes"]
        store_telegram_video_buffer_metadata(
            metadata,
            total_bytes,
            media_duration_seconds(item.get("duration")),
        )
        return

    metadata_lock = telegram_video_metadata_locks.setdefault(
        str(cache_file), asyncio.Lock()
    )
    async with metadata_lock:
        stored = read_telegram_video_buffer_metadata(metadata)
        if stored["total_bytes"] > 0 and stored["duration_seconds"] > 0:
            return
        client: TelegramClient | None = None
        try:
            async with telegram_session_lock:
                client = await open_telegram_client()
                if not await client.is_user_authorized():
                    return
                message = await client.get_messages(row["username"], ids=source_post_id)
                message = await resolve_telegram_album_message(
                    client,
                    row["username"],
                    message,
                    item.get("_album_position"),
                )
                if not message or not message.media:
                    return
                total_bytes = int(getattr(message.file, "size", 0) or 0)
                document = getattr(message, "document", None)
                media_attribute = next(
                    (
                        attribute
                        for attribute in getattr(document, "attributes", [])
                        if isinstance(
                            attribute,
                            (DocumentAttributeVideo, DocumentAttributeAudio),
                        )
                    ),
                    None,
                )
                duration_seconds = int(
                    getattr(media_attribute, "duration", 0) or 0
                )
                store_telegram_video_buffer_metadata(
                    metadata,
                    total_bytes,
                    duration_seconds,
                )
                await client.disconnect()
                client = None
        except Exception:
            # Metadata only improves the preview. Playback must remain available
            # when Telegram temporarily refuses this lightweight lookup.
            return
        finally:
            if client:
                try:
                    await client.disconnect()
                except Exception:
                    pass


async def pause_telegram_video_buffer(
    cache_file: Path,
    *,
    wait_for_stop: bool = True,
    keep_direct_stream_resume: bool = False,
) -> None:
    job = telegram_video_buffer_jobs.get(str(cache_file))
    if not job:
        return
    if not keep_direct_stream_resume:
        # An explicit pause (including closing the viewer) must also cancel a
        # pending restart after a priority MP4 range request finishes.
        job.pop("direct_stream_resume_token", None)
    job["desired_running"] = False
    job["pause_requested"] = True
    task = job.get("task")
    if (
        not wait_for_stop
        or not task
        or task.done()
        or task is asyncio.current_task()
    ):
        return
    try:
        await asyncio.wait_for(asyncio.shield(task), timeout=3)
    except asyncio.TimeoutError:
        task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):
            pass
    except (asyncio.CancelledError, Exception):
        pass


async def continue_telegram_video_buffer(
    post_id: int,
    media_index: int,
    row: sqlite3.Row,
    item: dict[str, Any],
    source_post_id: int,
    cache_file: Path,
) -> None:
    global telegram_media_access_enabled
    key = str(cache_file)
    job = telegram_video_buffer_jobs.setdefault(key, {})
    partial, metadata = telegram_video_buffer_paths(cache_file)
    lock = telegram_media_download_locks.setdefault(key, asyncio.Lock())
    client: TelegramClient | None = None
    iterator = None
    yielded_for_priority = False
    try:
        async with lock:
            if cache_file.exists() and cache_file.stat().st_size > 0:
                return
            if job.get("pause_requested"):
                return
            cache_file.parent.mkdir(parents=True, exist_ok=True)
            prune_telegram_media_cache()
            if is_public_direct_media_url(item):
                for attempt in range(2):
                    headers = {
                        "User-Agent": "Mozilla/5.0 Chrome/124.0 Safari/537.36",
                        "Accept-Encoding": "identity",
                    }
                    downloaded_bytes = partial.stat().st_size if partial.exists() else 0
                    if downloaded_bytes > 0:
                        headers["Range"] = f"bytes={downloaded_bytes}-"
                    try:
                        async with httpx.AsyncClient(
                            follow_redirects=True,
                            timeout=httpx.Timeout(60, read=60),
                        ) as public_client:
                            async with public_client.stream(
                                "GET",
                                str(item["url"]),
                                headers=headers,
                            ) as response:
                                if response.status_code == 416:
                                    known_total = read_telegram_video_buffer_total(metadata)
                                    if known_total > 0 and downloaded_bytes >= known_total:
                                        partial.replace(cache_file)
                                    return
                                response.raise_for_status()
                                if downloaded_bytes and response.status_code != 206:
                                    partial.unlink(missing_ok=True)
                                    downloaded_bytes = 0
                                content_range = response.headers.get("content-range", "")
                                range_match = re.search(r"/(\d+)$", content_range)
                                if range_match:
                                    total_bytes = int(range_match.group(1))
                                else:
                                    response_bytes = int(response.headers.get("content-length") or 0)
                                    total_bytes = downloaded_bytes + response_bytes if response_bytes else 0
                                store_telegram_video_buffer_metadata(
                                    metadata,
                                    total_bytes,
                                    media_duration_seconds(item.get("duration")),
                                )
                                mode = "ab" if downloaded_bytes else "wb"
                                with partial.open(mode) as output:
                                    async for chunk in response.aiter_bytes(
                                        TELEGRAM_MEDIA_STREAM_CHUNK_BYTES
                                    ):
                                        if job.get("pause_requested"):
                                            break
                                        if not chunk:
                                            continue
                                        output.write(chunk)
                                        output.flush()
                                final_size = partial.stat().st_size if partial.exists() else 0
                                if (
                                    not job.get("pause_requested")
                                    and final_size > 0
                                    and (total_bytes <= 0 or final_size >= total_bytes)
                                ):
                                    partial.replace(cache_file)
                                    await ensure_browser_compatible_video(cache_file, item)
                    except httpx.HTTPStatusError as exc:
                        if (
                            attempt == 0
                            and exc.response.status_code in {401, 403, 404, 410}
                            and await refresh_expired_public_media_item(
                                row,
                                media_index,
                                item,
                            )
                        ):
                            continue
                        return
                    except (httpx.HTTPError, OSError, ValueError):
                        return
                    break
                return
            async with telegram_session_lock:
                client = await open_telegram_client()
                if not await client.is_user_authorized():
                    telegram_media_access_enabled = False
                    raise PermissionError("Войдите в Telegram через кнопку в окне плюса")
                message = await client.get_messages(row["username"], ids=source_post_id)
                message = await resolve_telegram_album_message(
                    client,
                    row["username"],
                    message,
                    item.get("_album_position"),
                )
                if not message or not message.media:
                    raise LookupError("Telegram не нашёл медиафайл в этом посте")
                total_bytes = int(getattr(message.file, "size", 0) or 0)
                if total_bytes <= 0:
                    raise LookupError("Telegram не сообщил размер видеофайла")
                store_telegram_video_buffer_total(metadata, total_bytes)
                downloaded_bytes = partial.stat().st_size if partial.exists() else 0
                if downloaded_bytes > total_bytes:
                    partial.unlink(missing_ok=True)
                    downloaded_bytes = 0
                aligned_bytes = downloaded_bytes - (downloaded_bytes % 4096)
                if aligned_bytes != downloaded_bytes:
                    with partial.open("r+b") as output:
                        output.truncate(aligned_bytes)
                    downloaded_bytes = aligned_bytes
                if downloaded_bytes >= total_bytes:
                    partial.replace(cache_file)
                    await client.disconnect()
                    client = None
                    return
                iterator = client.iter_download(
                    message.media,
                    offset=downloaded_bytes,
                    request_size=TELEGRAM_MEDIA_STREAM_CHUNK_BYTES,
                    chunk_size=TELEGRAM_MEDIA_STREAM_CHUNK_BYTES,
                )
                with partial.open("ab") as output:
                    async for chunk in iterator:
                        if job.get("pause_requested"):
                            break
                        payload = bytes(chunk)
                        if not payload:
                            continue
                        remaining = total_bytes - output.tell()
                        if remaining <= 0:
                            break
                        output.write(payload[:remaining])
                        output.flush()
                        if output.tell() >= total_bytes:
                            break
                        if telegram_session_lock.has_priority_waiters():
                            yielded_for_priority = True
                            break
                if partial.exists() and partial.stat().st_size >= total_bytes:
                    partial.replace(cache_file)
                    await ensure_browser_compatible_video(cache_file, item)
                if iterator is not None:
                    try:
                        await asyncio.wait_for(iterator.close(), timeout=2)
                    except Exception:
                        pass
                    iterator = None
                await client.disconnect()
                client = None
            if yielded_for_priority and job.get("desired_running"):
                # Continue after the queued comment/reaction action finishes.
                # The current task is still registered, so start() installs a
                # waiter and resumes from the exact buffered byte afterwards.
                start_telegram_video_buffer(
                    post_id,
                    media_index,
                    row,
                    item,
                    source_post_id,
                    cache_file,
                )
    except asyncio.CancelledError:
        raise
    except (PermissionError, LookupError):
        return
    except Exception:
        # A resumable download keeps the completed chunks. The next click can
        # continue from the same byte instead of discarding a large transfer.
        return
    finally:
        if iterator is not None:
            try:
                await asyncio.wait_for(iterator.close(), timeout=2)
            except Exception:
                pass
        if client:
            try:
                await asyncio.wait_for(client.disconnect(), timeout=2)
            except Exception:
                pass
        job["pause_requested"] = not bool(job.get("desired_running"))


def start_telegram_video_buffer(
    post_id: int,
    media_index: int,
    row: sqlite3.Row,
    item: dict[str, Any],
    source_post_id: int,
    cache_file: Path,
) -> None:
    """Start or preserve the latest resume request without racing an old pause."""
    key = str(cache_file)
    for other_key, other_job in telegram_video_buffer_jobs.items():
        if other_key == key:
            continue
        other_job["desired_running"] = False
        other_job["pause_requested"] = True
    job = telegram_video_buffer_jobs.setdefault(key, {})
    job["desired_running"] = True
    job["pause_requested"] = False
    if cache_file.exists() and cache_file.stat().st_size > 0:
        return

    task = job.get("task")
    if task and not task.done():
        waiter = job.get("resume_waiter")
        if waiter and not waiter.done():
            return

        async def restart_after_current(current_task: asyncio.Task) -> None:
            try:
                await asyncio.shield(current_task)
            except (asyncio.CancelledError, Exception):
                pass
            finally:
                if job.get("resume_waiter") is asyncio.current_task():
                    job["resume_waiter"] = None
            if (
                job.get("desired_running")
                and not cache_file.exists()
                and job.get("task") is current_task
            ):
                job["task"] = None
                start_telegram_video_buffer(
                    post_id,
                    media_index,
                    row,
                    item,
                    source_post_id,
                    cache_file,
                )

        job["resume_waiter"] = asyncio.create_task(restart_after_current(task))
        return

    task = asyncio.create_task(
        continue_telegram_video_buffer(
            post_id,
            media_index,
            row,
            item,
            source_post_id,
            cache_file,
        )
    )
    job["task"] = task


async def serve_growing_telegram_video_buffer(
    cache_file: Path,
    item: dict[str, Any],
    total_bytes: int,
    request: Request,
) -> Response:
    """Serve the already downloaded prefix while the background task appends it."""
    range_header = request.headers.get("range")
    try:
        start, requested_end, is_range = parse_media_range(range_header, total_bytes)
    except ValueError as exc:
        raise HTTPException(
            status_code=416,
            detail=str(exc),
            headers={"Content-Range": f"bytes */{total_bytes}"},
        ) from exc
    requested_end = limit_open_ended_media_range(
        range_header,
        start,
        requested_end,
        is_range,
    )
    window_bytes = (
        TELEGRAM_MEDIA_STREAM_CHUNK_BYTES
        if start == 0
        else TELEGRAM_MEDIA_PLAYBACK_WINDOW_BYTES
    )
    requested_end = min(requested_end, start + window_bytes - 1)
    partial, _ = telegram_video_buffer_paths(cache_file)
    deadline = asyncio.get_running_loop().time() + 30

    while True:
        source = cache_file if cache_file.exists() else partial
        try:
            available_bytes = source.stat().st_size if source.exists() else 0
        except OSError:
            available_bytes = 0
        if available_bytes > start:
            end = min(requested_end, available_bytes - 1, total_bytes - 1)
            length = end - start + 1
            try:
                with source.open("rb") as buffered_video:
                    buffered_video.seek(start)
                    payload = buffered_video.read(length)
            except (FileNotFoundError, OSError):
                payload = b""
            if payload:
                end = start + len(payload) - 1
                headers = {
                    "Accept-Ranges": "bytes",
                    "Cache-Control": "private, max-age=3600",
                    "Content-Encoding": "identity",
                    "Content-Length": str(len(payload)),
                    "Content-Range": f"bytes {start}-{end}/{total_bytes}",
                    "ETag": f'"telegram-{cache_file.stem}-{total_bytes}"',
                }
                return Response(
                    content=payload,
                    media_type=telegram_media_content_type(cache_file, item),
                    status_code=206,
                    headers=headers,
                )

        snapshot = telegram_video_buffer_snapshot(cache_file)
        if snapshot["status"] == "paused":
            raise HTTPException(
                status_code=503,
                detail="Загрузка видео приостановлена",
                headers={"Retry-After": "1"},
            )
        if asyncio.get_running_loop().time() >= deadline:
            raise HTTPException(
                status_code=503,
                detail="Запрошенная часть видео ещё загружается",
                headers={"Retry-After": "1"},
            )
        await asyncio.sleep(0.1)


@app.get("/api/posts/{post_id}/media/{media_index}/buffer-status")
async def telegram_video_buffer_status(post_id: int, media_index: int) -> dict[str, Any]:
    row, item, source_post_id, cache_file = load_telegram_video_context(
        post_id, media_index
    )
    snapshot = telegram_video_buffer_snapshot(cache_file)
    if not snapshot["duration"] or snapshot["total_bytes"] <= 0:
        await ensure_telegram_video_metadata(
            row,
            item,
            source_post_id,
            cache_file,
        )
    return telegram_video_buffer_snapshot(cache_file)


@app.post("/api/posts/{post_id}/media/{media_index}/buffer-control")
async def telegram_video_buffer_control(
    post_id: int,
    media_index: int,
    body: VideoBufferControlBody,
) -> dict[str, Any]:
    row, item, source_post_id, cache_file = load_telegram_video_context(post_id, media_index)
    action = body.action.strip().casefold()
    if action == "pause":
        await pause_telegram_video_buffer(cache_file, wait_for_stop=False)
    elif action == "resume":
        start_telegram_video_buffer(
            post_id,
            media_index,
            row,
            item,
            source_post_id,
            cache_file,
        )
    else:
        raise HTTPException(status_code=400, detail="Действие должно быть pause или resume")
    return telegram_video_buffer_snapshot(cache_file)


@app.get("/api/posts/{post_id}/media/{media_index}/file")
async def serve_authorized_telegram_media(
    post_id: int,
    media_index: int,
    request: Request,
):
    with closing(db_connect()) as db:
        row = db.execute(
            """
            SELECT p.id, p.telegram_post_id, p.media_json, c.username
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE p.id = ?
            """,
            (post_id,),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Пост не найден")

    media = json.loads(row["media_json"])
    # Preserve the same correction used by the feed for cached arbitrary
    # attachments that Telegram once marked with an audio-shaped icon.
    if 0 <= media_index < len(media):
        cached_item = media[media_index]
        if (
            cached_item.get("type") == "audio"
            and media_file_extension(cached_item) not in AUDIO_DOCUMENT_EXTENSIONS
        ):
            cached_item["type"] = "document"
        repair_document_media_item(cached_item)
    if (
        media_index < 0
        or media_index >= len(media)
        or media[media_index].get("type") not in DIRECT_TELEGRAM_MEDIA_TYPES
    ):
        raise HTTPException(status_code=404, detail="Медиафайл не найден")

    item = media[media_index]
    album_indexes = [
        index
        for index, media_item in enumerate(media)
        if str(media_item.get("type") or "")
        in {"photo", "video", "telegram_video", "animation"}
    ]
    if len(album_indexes) > 1 and media_index in album_indexes:
        # Public t.me HTML exposes one wrapper id for the whole album. Keep a
        # new cache namespace and resolve the exact grouped Telegram message
        # by the visual item's position before downloading it.
        item["_album_position"] = album_indexes.index(media_index)
        item["_album_v2"] = True
    # Albums are represented by one database post, but every tile has its own
    # Telegram message id in the public t.me URL.  Fetching the parent id for
    # all tiles made Telegram return the first file over and over again.
    source_telegram_post_id = telegram_media_source_post_id(
        item, row["telegram_post_id"]
    )
    cache_file = cached_telegram_media_path(post_id, media_index, item)
    discard_invalid_cached_media(cache_file, item)
    legacy_audio = legacy_cached_audio_path(post_id, media_index, item)
    if legacy_audio is not None:
        return FileResponse(
            legacy_audio,
            media_type=telegram_media_content_type(legacy_audio, item),
        )
    is_buffered_media = item.get("type") in {
        "video",
        "round_video",
        "telegram_video",
        "voice",
        "audio",
    }
    direct_stream_resume_token: object | None = None
    if is_buffered_media and not cache_file.exists():
        _, buffer_metadata = telegram_video_buffer_paths(cache_file)
        total_bytes = read_telegram_video_buffer_total(buffer_metadata)
        if total_bytes <= 0:
            await ensure_telegram_video_metadata(
                row,
                item,
                source_telegram_post_id,
                cache_file,
            )
            total_bytes = read_telegram_video_buffer_total(buffer_metadata)
        if total_bytes > 0:
            start_telegram_video_buffer(
                post_id,
                media_index,
                row,
                item,
                source_telegram_post_id,
                cache_file,
            )
            # The growing cache contains a contiguous prefix. MP4 files often
            # keep their index (`moov`) at the end, so mobile browsers request
            # a tail range before they can decode even the first buffered
            # frames. Do not make that request wait for the sequential cache
            # to reach the end: give it priority through Telegram's arbitrary
            # range streamer below, then resume the background prefix.
            range_start = 0
            try:
                range_start, _, _ = parse_media_range(
                    request.headers.get("range"), total_bytes
                )
            except ValueError:
                # Let the normal growing response return the proper 416.
                pass
            partial, _ = telegram_video_buffer_paths(cache_file)
            try:
                available_prefix = partial.stat().st_size if partial.exists() else 0
            except OSError:
                available_prefix = 0
            needs_remote_range = (
                item.get("type") in {"video", "round_video", "telegram_video"}
                and range_start > available_prefix
            )
            if not needs_remote_range:
                return await serve_growing_telegram_video_buffer(
                    cache_file,
                    item,
                    total_bytes,
                    request,
                )
            direct_stream_resume_token = object()
            buffer_job = telegram_video_buffer_jobs.setdefault(str(cache_file), {})
            buffer_job["direct_stream_resume_token"] = direct_stream_resume_token
    lock_key = str(cache_file)
    lock = telegram_media_download_locks.setdefault(lock_key, asyncio.Lock())

    def resume_buffer_after_direct_stream() -> None:
        stream_job = telegram_video_buffer_jobs.setdefault(str(cache_file), {})
        if (
            direct_stream_resume_token is None
            or stream_job.get("direct_stream_resume_token")
            is not direct_stream_resume_token
        ):
            return
        stream_job.pop("direct_stream_resume_token", None)
        start_telegram_video_buffer(
            post_id,
            media_index,
            row,
            item,
            source_telegram_post_id,
            cache_file,
        )

    # Opening the player has priority over an optional background download.
    # Stop that job first so Play never waits for an entire large file.
    await pause_telegram_video_buffer(
        cache_file,
        keep_direct_stream_resume=direct_stream_resume_token is not None,
    )
    await lock.acquire()
    if cache_file.exists() and cache_file.stat().st_size > 0:
        telegram_video_buffer_jobs.setdefault(str(cache_file), {}).pop(
            "direct_stream_resume_token", None
        )
        try:
            cache_file = await ensure_browser_compatible_video(cache_file, item)
        finally:
            lock.release()
        return FileResponse(
            cache_file,
            media_type=telegram_media_content_type(cache_file, item),
        )

    # Small media are inexpensive to cache in full. Videos deliberately fall
    # through to the range streamer below: waiting for a long clip to download
    # completely made Play appear frozen, especially in older feed pages.
    if item.get("type") in {
        "photo",
        "sticker",
        "animation",
        "voice",
        "audio",
    }:
        lock.release()
        try:
            file_path = await download_telegram_media(
                row["id"],
                media_index,
                row["username"],
                source_telegram_post_id,
                item,
            )
        except PermissionError as exc:
            raise HTTPException(status_code=401, detail=str(exc)) from exc
        except LookupError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(
                status_code=502,
                detail="Не удалось загрузить медиа из Telegram",
            ) from exc
        return FileResponse(
            file_path,
            media_type=telegram_media_content_type(file_path, item),
        )

    client: TelegramClient | None = None
    session_lock_acquired = False
    try:
        if not telegram_media_access_enabled:
            raise PermissionError("Войдите в Telegram через кнопку в окне плюса")
        await telegram_session_lock.acquire()
        session_lock_acquired = True
        client = await open_telegram_client()
        if not await client.is_user_authorized():
            await client.disconnect()
            raise PermissionError("Войдите в Telegram через кнопку в окне плюса")
        message = await client.get_messages(
            row["username"], ids=source_telegram_post_id
        )
        message = await resolve_telegram_album_message(
            client,
            row["username"],
            message,
            item.get("_album_position"),
        )
        if not message or not message.media:
            await client.disconnect()
            raise LookupError("Telegram не нашёл медиафайл в этом посте")
        size = int(getattr(message.file, "size", 0) or 0)
        if size <= 0:
            await client.disconnect()
            client = None
            if session_lock_acquired and telegram_session_lock.locked():
                telegram_session_lock.release()
                session_lock_acquired = False
            lock.release()
            file_path = await download_telegram_media(
                row["id"],
                media_index,
                row["username"],
                source_telegram_post_id,
                item,
            )
            return FileResponse(
                file_path,
                media_type=mimetypes.guess_type(file_path.name)[0] or "application/octet-stream",
            )
        _, buffer_metadata = telegram_video_buffer_paths(cache_file)
        store_telegram_video_buffer_total(buffer_metadata, size)
        range_header = request.headers.get("range")
        start, end, is_range = parse_media_range(range_header, size)
        end = limit_open_ended_media_range(range_header, start, end, is_range)
    except PermissionError as exc:
        if client:
            await client.disconnect()
        if session_lock_acquired and telegram_session_lock.locked():
            telegram_session_lock.release()
        if lock.locked():
            lock.release()
        resume_buffer_after_direct_stream()
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except LookupError as exc:
        if client:
            await client.disconnect()
        if session_lock_acquired and telegram_session_lock.locked():
            telegram_session_lock.release()
        if lock.locked():
            lock.release()
        resume_buffer_after_direct_stream()
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        if client:
            await client.disconnect()
        if session_lock_acquired and telegram_session_lock.locked():
            telegram_session_lock.release()
        if lock.locked():
            lock.release()
        resume_buffer_after_direct_stream()
        raise HTTPException(
            status_code=416,
            detail=str(exc),
            headers={"Content-Range": f"bytes */{size}"},
        ) from exc
    except Exception as exc:
        if client:
            await client.disconnect()
        if session_lock_acquired and telegram_session_lock.locked():
            telegram_session_lock.release()
        if lock.locked():
            lock.release()
        resume_buffer_after_direct_stream()
        raise HTTPException(status_code=502, detail="Не удалось открыть медиа из Telegram") from exc

    length = end - start + 1
    full_file_request = start == 0 and end == size - 1
    partial, _ = telegram_video_buffer_paths(cache_file)
    partial_size = partial.stat().st_size if partial.exists() else 0
    capture_stream = start == partial_size and partial_size < size
    stream_job = telegram_video_buffer_jobs.setdefault(str(cache_file), {})

    async def stream_media():
        cache_handle = None
        download_iterator = None
        completed = False
        remaining = length
        try:
            if capture_stream:
                cache_file.parent.mkdir(parents=True, exist_ok=True)
                cache_handle = partial.open("ab")
                stream_job["streaming"] = True
            chunk_size = 512 * 1024
            # Keep every Telegram request on a full 512 KiB block boundary.
            # A merely 4 KiB-aligned tail can make Telegram reject the final
            # short block with LIMIT_INVALID. Fetch from the preceding full
            # block and trim the unwanted prefix for the browser instead.
            aligned_start = start - (start % chunk_size)
            prefix_to_skip = start - aligned_start
            download_length = prefix_to_skip + length
            chunks_needed = max(1, (download_length + chunk_size - 1) // chunk_size)
            download_iterator = client.iter_download(
                message.media,
                offset=aligned_start,
                request_size=chunk_size,
                chunk_size=chunk_size,
                limit=chunks_needed,
            )
            async for chunk in download_iterator:
                if remaining <= 0:
                    break
                payload = bytes(chunk)
                if prefix_to_skip:
                    payload = payload[prefix_to_skip:]
                    prefix_to_skip = 0
                payload = payload[:remaining]
                if not payload:
                    break
                if cache_handle:
                    cache_handle.write(payload)
                remaining -= len(payload)
                yield payload
            completed = remaining == 0
        finally:
            try:
                # A Telethon iterator stopped by `limit` does not close its
                # borrowed media-DC sender automatically. Leaving it alive
                # makes the next browser range wait behind this request.
                if download_iterator is not None:
                    try:
                        await asyncio.wait_for(download_iterator.close(), timeout=2)
                    except Exception:
                        # A remote media-DC sender may be slow to shut down.
                        # Never let cleanup keep the next range locked.
                        pass
                if cache_handle:
                    cache_handle.close()
                    if partial.exists() and partial.stat().st_size >= size:
                        try:
                            partial.replace(cache_file)
                        except OSError:
                            pass
                stream_job["streaming"] = False
                try:
                    await asyncio.wait_for(client.disconnect(), timeout=2)
                except Exception:
                    pass
            finally:
                # This outer finally also runs if the browser aborts a preload
                # and cancellation interrupts one of the cleanup awaits.
                if session_lock_acquired and telegram_session_lock.locked():
                    telegram_session_lock.release()
                if lock.locked():
                    lock.release()
                resume_buffer_after_direct_stream()

    response_headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=3600",
        "Content-Length": str(length),
        "ETag": f'"telegram-{post_id}-{media_index}-{size}"',
    }
    if is_range:
        response_headers["Content-Range"] = f"bytes {start}-{end}/{size}"
    return StreamingResponse(
        stream_media(),
        media_type=mimetypes.guess_type(cache_file.name)[0] or "application/octet-stream",
        status_code=206 if is_range else 200,
        headers=response_headers,
    )


@app.get("/api/posts/{post_id}/media/{media_index}/thumbnail")
async def serve_authorized_telegram_thumbnail(post_id: int, media_index: int):
    if media_index < 0:
        raise HTTPException(status_code=404, detail="Обложка не найдена")
    with closing(db_connect()) as db:
        row = db.execute(
            """
            SELECT p.telegram_post_id, p.media_json, c.username
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE p.id = ?
            """,
            (post_id,),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Пост не найден")
    media = json.loads(row["media_json"])
    if 0 <= media_index < len(media) and isinstance(media[media_index], dict):
        repair_document_media_item(media[media_index])
    if (
        media_index >= len(media)
        or media[media_index].get("type")
        not in {"video", "round_video", "animation", "telegram_video"}
    ):
        raise HTTPException(status_code=404, detail="Обложка не найдена")

    item = media[media_index]

    source_telegram_post_id = telegram_media_source_post_id(
        item, row["telegram_post_id"]
    )

    destination = cached_telegram_thumbnail_path(post_id, media_index)
    if destination.exists() and destination.stat().st_size > 0:
        return FileResponse(destination, media_type="image/jpeg")
    lock = telegram_media_download_locks.setdefault(str(destination), asyncio.Lock())
    async with lock:
        if destination.exists() and destination.stat().st_size > 0:
            return FileResponse(destination, media_type="image/jpeg")
        if is_public_direct_media_url(item):
            generated = await create_public_video_thumbnail(
                str(item.get("url") or ""),
                destination,
            )
            if generated:
                return FileResponse(destination, media_type="image/jpeg")
            if not telegram_media_access_enabled:
                raise HTTPException(
                    status_code=502,
                    detail="Не удалось создать превью из публичного видео",
                )
        if not telegram_media_access_enabled:
            raise HTTPException(status_code=401, detail="Войдите в Telegram через кнопку в окне плюса")
        client: TelegramClient | None = None
        session_lock_acquired = False
        temporary = destination.with_name(f"{destination.stem}.part{destination.suffix}")
        try:
            await telegram_session_lock.acquire()
            session_lock_acquired = True
            client = await open_telegram_client()
            if not await client.is_user_authorized():
                raise PermissionError("Войдите в Telegram через кнопку в окне плюса")
            message = await client.get_messages(
                row["username"], ids=source_telegram_post_id
            )
            if not message or not getattr(getattr(message, "document", None), "thumbs", None):
                raise LookupError("У видео нет доступной обложки")
            destination.parent.mkdir(parents=True, exist_ok=True)
            prune_telegram_media_cache()
            temporary.unlink(missing_ok=True)
            downloaded = await client.download_media(message, file=str(temporary), thumb=-1)
            if not downloaded:
                raise LookupError("Telegram не отдал обложку видео")
            downloaded_path = Path(downloaded)
            if downloaded_path != destination:
                downloaded_path.replace(destination)
        except PermissionError as exc:
            raise HTTPException(status_code=401, detail=str(exc)) from exc
        except LookupError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=502, detail="Не удалось загрузить обложку видео") from exc
        finally:
            await close_telegram_session(client, session_lock_acquired)
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass
    return FileResponse(destination, media_type="image/jpeg")


@app.get("/api/posts/{post_id}/comments/{comment_id}/media/{media_index}/file")
async def serve_authorized_telegram_comment_media(
    post_id: int,
    comment_id: int,
    media_index: int,
    request: Request,
):
    if media_index < 0:
        raise HTTPException(status_code=404, detail="Медиафайл не найден")
    with closing(db_connect()) as db:
        row = db.execute(
            """
            SELECT p.telegram_post_id, c.username
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE p.id = ?
            """,
            (post_id,),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Пост не найден")
    if not telegram_media_access_enabled:
        raise HTTPException(status_code=401, detail="Войдите в Telegram через кнопку в окне плюса")

    client: TelegramClient | None = None
    lock: asyncio.Lock | None = None
    cache_file: Path | None = None
    session_lock_acquired = False
    try:
        await telegram_session_lock.acquire()
        session_lock_acquired = True
        client = await open_telegram_client()
        if not await client.is_user_authorized():
            await client.disconnect()
            raise PermissionError("Войдите в Telegram через кнопку в окне плюса")
        message = await get_telegram_comment_message(
            client,
            row["username"],
            row["telegram_post_id"],
            comment_id,
        )
        document = getattr(message, "document", None)
        attribute = next(
            (
                value
                for value in getattr(document, "attributes", [])
                if isinstance(value, DocumentAttributeAudio) and not value.voice
            ),
            None,
        )
        mime_type = str(getattr(message.file, "mime_type", "") or "")
        is_audio = attribute is not None
        is_image = mime_type.startswith("image/")
        if not is_audio and not is_image:
            raise LookupError("В комментарии нет поддерживаемого медиафайла")
        extension = Path(str(getattr(message.file, "name", "") or "")).suffix.lstrip(".").lower()
        item = {
            "type": "audio" if is_audio else "photo",
            "extension": extension or ("mp3" if is_audio else "jpg"),
        }
        cache_file = cached_telegram_comment_media_path(
            post_id,
            comment_id,
            media_index,
            item,
        )
        media_type = mime_type or (
            mimetypes.guess_type(cache_file.name)[0]
            or ("audio/mpeg" if is_audio else "application/octet-stream")
        )
        if cache_file.exists() and cache_file.stat().st_size > 0:
            await client.disconnect()
            telegram_session_lock.release()
            session_lock_acquired = False
            return FileResponse(cache_file, media_type=media_type)

        lock = telegram_media_download_locks.setdefault(str(cache_file), asyncio.Lock())
        await lock.acquire()
        if cache_file.exists() and cache_file.stat().st_size > 0:
            lock.release()
            await client.disconnect()
            telegram_session_lock.release()
            session_lock_acquired = False
            return FileResponse(cache_file, media_type=media_type)

        size = int(getattr(message.file, "size", 0) or 0)
        if size <= 0:
            raise LookupError("Telegram не отдал размер аудиофайла")
        range_header = request.headers.get("range")
        start, end, is_range = parse_media_range(range_header, size)
        end = limit_open_ended_media_range(range_header, start, end, is_range)
    except PermissionError as exc:
        if client:
            await client.disconnect()
        if session_lock_acquired:
            telegram_session_lock.release()
        if lock and lock.locked():
            lock.release()
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except LookupError as exc:
        if client:
            await client.disconnect()
        if session_lock_acquired:
            telegram_session_lock.release()
        if lock and lock.locked():
            lock.release()
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        if client:
            await client.disconnect()
        if session_lock_acquired:
            telegram_session_lock.release()
        if lock and lock.locked():
            lock.release()
        raise HTTPException(
            status_code=416,
            detail=str(exc),
            headers={"Content-Range": f"bytes */{size}"},
        ) from exc
    except Exception as exc:
        if client:
            await client.disconnect()
        if session_lock_acquired:
            telegram_session_lock.release()
        if lock and lock.locked():
            lock.release()
        raise HTTPException(status_code=502, detail="Не удалось открыть аудио из Telegram") from exc

    assert cache_file is not None and lock is not None
    # The browser seeks by asking for arbitrary byte offsets.  Short MTProto
    # fragments made Chromium lose its decoder after a few seeks, so cache this
    # one audio file first and then serve regular local byte ranges.
    partial_file = cache_file.with_suffix(f"{cache_file.suffix}.part")
    try:
        partial_file.unlink(missing_ok=True)
        await client.download_media(message.media, file=str(partial_file))
        if not partial_file.exists() or partial_file.stat().st_size != size:
            raise LookupError("Telegram отдал неполную аудиозапись")
        partial_file.replace(cache_file)
    except LookupError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail="Не удалось загрузить аудиозапись") from exc
    finally:
        await client.disconnect()
        if session_lock_acquired and telegram_session_lock.locked():
            telegram_session_lock.release()
        if lock.locked():
            lock.release()

    return FileResponse(cache_file, media_type=media_type)


@app.get("/api/posts/{post_id}/comments/{comment_id}/media/{media_index}/thumbnail")
async def serve_authorized_telegram_comment_thumbnail(
    post_id: int,
    comment_id: int,
    media_index: int,
):
    if media_index < 0:
        raise HTTPException(status_code=404, detail="Обложка не найдена")
    with closing(db_connect()) as db:
        row = db.execute(
            """
            SELECT p.telegram_post_id, c.username
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE p.id = ?
            """,
            (post_id,),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Пост не найден")
    if not telegram_media_access_enabled:
        raise HTTPException(status_code=401, detail="Войдите в Telegram через кнопку в окне плюса")

    destination = cached_telegram_comment_thumbnail_path(post_id, comment_id, media_index)
    if destination.exists() and destination.stat().st_size > 0:
        return FileResponse(destination, media_type="image/jpeg")
    lock = telegram_media_download_locks.setdefault(str(destination), asyncio.Lock())
    async with lock:
        if destination.exists() and destination.stat().st_size > 0:
            return FileResponse(destination, media_type="image/jpeg")
        client: TelegramClient | None = None
        session_lock_acquired = False
        temporary = destination.with_name(f"{destination.stem}.part{destination.suffix}")
        try:
            await telegram_session_lock.acquire()
            session_lock_acquired = True
            client = await open_telegram_client()
            if not await client.is_user_authorized():
                raise PermissionError("Войдите в Telegram через кнопку в окне плюса")
            message = await get_telegram_comment_message(
                client,
                row["username"],
                row["telegram_post_id"],
                comment_id,
            )
            if not getattr(getattr(message, "document", None), "thumbs", None):
                raise LookupError("У этой аудиозаписи нет обложки")
            destination.parent.mkdir(parents=True, exist_ok=True)
            prune_telegram_media_cache()
            temporary.unlink(missing_ok=True)
            downloaded = await client.download_media(message, file=str(temporary), thumb=-1)
            if not downloaded:
                raise LookupError("Telegram не отдал обложку аудиозаписи")
            downloaded_path = Path(downloaded)
            if downloaded_path != destination:
                downloaded_path.replace(destination)
        except PermissionError as exc:
            raise HTTPException(status_code=401, detail=str(exc)) from exc
        except LookupError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=502, detail="Не удалось загрузить обложку аудио") from exc
        finally:
            await close_telegram_session(client, session_lock_acquired)
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass
    return FileResponse(destination, media_type="image/jpeg")


@app.get("/api/posts/{post_id}/comments")
async def post_comments(
    post_id: int,
    before: int | None = Query(default=None, ge=1),
    limit: int = Query(default=50, ge=1, le=50),
    refresh: int | None = Query(default=None),
    load_all: bool = Query(default=False, alias="all"),
) -> dict[str, Any]:
    with closing(db_connect()) as db:
        post = db.execute(
            """
            SELECT p.telegram_post_id, c.username
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE p.id = ?
            """,
            (post_id,),
        ).fetchone()
    if not post:
        raise HTTPException(status_code=404, detail="Пост не найден")
    try:
        result = await cached_public_comments_page(
            post_id,
            post["username"],
            post["telegram_post_id"],
            before_id=before,
            page_size=limit,
            refresh=refresh is not None,
            load_all=load_all,
        )
    except ValueError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    # Public HTML omits user emoji statuses and Premium/verification badges.
    # One batched Telegram request enriches every displayed author while also
    # resolving special document media when needed.
    await enrich_public_comment_telegram_data(
        post_id,
        post["username"],
        post["telegram_post_id"],
        result,
        include_reactions=False,
    )
    return {
        **result,
        "refreshed_at": utc_now(),
    }


@app.get("/api/posts/{post_id}/comment-composer")
async def post_comment_composer(post_id: int) -> dict[str, Any]:
    return await get_comment_composer_capabilities(post_id)


@app.post("/api/posts/{post_id}/comments")
async def send_post_comment(post_id: int, body: CommentSendBody) -> dict[str, Any]:
    text = (body.text or "").replace("\r\n", "\n").strip()
    if len(text) > COMMENT_MAX_LENGTH:
        raise HTTPException(status_code=400, detail="Комментарий слишком длинный")
    attachments = decode_comment_attachments(body.attachments)
    if not text and not attachments:
        raise HTTPException(status_code=400, detail="Напишите комментарий или выберите файл")
    sent_ids = await send_comment_from_account(post_id, text, attachments, body.reply_to)
    return {"ok": True, "sent": len(sent_ids), "comment_ids": sent_ids}


@app.get("/api/posts/{post_id}/comments/{comment_id}/actions")
async def post_comment_actions(post_id: int, comment_id: int) -> dict[str, bool]:
    return {"is_own": await get_comment_ownership(post_id, comment_id)}


@app.patch("/api/posts/{post_id}/comments/{comment_id}")
async def edit_post_comment(post_id: int, comment_id: int, body: CommentEditBody) -> dict[str, bool]:
    text = (body.text or "").replace("\r\n", "\n").strip()
    if not text:
        raise HTTPException(status_code=400, detail="Комментарий не может быть пустым")
    if len(text) > COMMENT_MAX_LENGTH:
        raise HTTPException(status_code=400, detail="Комментарий слишком длинный")
    await edit_comment_from_account(post_id, comment_id, text)
    return {"ok": True}


@app.delete("/api/posts/{post_id}/comments/{comment_id}")
async def delete_post_comment(post_id: int, comment_id: int) -> dict[str, bool]:
    await delete_comment_from_account(post_id, comment_id)
    return {"ok": True}


@app.get("/api/audio-proxy")
async def proxy_audio(
    request: Request,
    url: str = Query(..., min_length=8, max_length=4000),
) -> StreamingResponse:
    parsed = urlparse(url)
    hostname = (parsed.hostname or "").lower()
    is_telegram_cdn = hostname.endswith(".telesco.pe") or hostname.endswith(".telegram-cdn.org")
    if parsed.scheme != "https" or (hostname not in MEDIA_PROXY_HOSTS and not is_telegram_cdn):
        raise HTTPException(status_code=400, detail="Недопустимая ссылка на аудио")

    request_headers = {
        "User-Agent": "Mozilla/5.0",
        "Referer": "https://t.me/",
    }
    # Browsers seek in media by requesting a byte range.  Forward it to
    # Telegram's CDN and preserve the 206 response headers below.
    if range_header := request.headers.get("range"):
        request_headers["Range"] = range_header
    client = httpx.AsyncClient(
        follow_redirects=True,
        timeout=60,
        headers=request_headers,
    )
    try:
        response = await client.send(client.build_request("GET", url), stream=True)
        response.raise_for_status()
    except httpx.HTTPError as exc:
        await client.aclose()
        raise HTTPException(status_code=502, detail="Не удалось загрузить аудио из Telegram") from exc

    async def stream_audio():
        try:
            async for chunk in response.aiter_bytes(1024 * 256):
                yield chunk
        finally:
            await response.aclose()
            await client.aclose()

    content_type = response.headers.get("content-type", "audio/mpeg").split(";", 1)[0]
    response_headers = {"Accept-Ranges": "bytes"}
    for header_name in ("content-length", "content-range"):
        if value := response.headers.get(header_name):
            response_headers[header_name.title()] = value
    return StreamingResponse(
        stream_audio(),
        media_type=content_type,
        status_code=response.status_code,
        headers=response_headers,
    )


@app.get("/api/image-proxy")
async def proxy_image(
    url: str = Query(..., min_length=8, max_length=4000),
) -> StreamingResponse:
    parsed = urlparse(url)
    hostname = (parsed.hostname or "").lower()
    is_telegram_cdn = hostname.endswith(".telesco.pe") or hostname.endswith(".telegram-cdn.org")
    if parsed.scheme != "https" or (hostname not in MEDIA_PROXY_HOSTS and not is_telegram_cdn):
        raise HTTPException(status_code=400, detail="Недопустимая ссылка на изображение")

    client = httpx.AsyncClient(
        follow_redirects=True,
        timeout=30,
        headers={
            "User-Agent": "Mozilla/5.0",
            "Referer": "https://t.me/",
        },
    )
    try:
        response = await client.send(client.build_request("GET", url), stream=True)
        response.raise_for_status()
        content_type = response.headers.get("content-type", "").split(";", 1)[0].lower()
        if not content_type.startswith("image/"):
            raise ValueError("Источник не вернул изображение")
    except (httpx.HTTPError, ValueError) as exc:
        await client.aclose()
        raise HTTPException(status_code=502, detail="Не удалось загрузить изображение из Telegram") from exc

    async def stream_image():
        try:
            async for chunk in response.aiter_bytes(1024 * 256):
                yield chunk
        finally:
            await response.aclose()
            await client.aclose()

    headers = {"Cache-Control": "public, max-age=86400"}
    if content_length := response.headers.get("content-length"):
        headers["Content-Length"] = content_length
    return StreamingResponse(stream_image(), media_type=content_type, headers=headers)


@app.get("/api/posts/{post_id}/media/{media_index}/preview")
async def serve_public_post_image_preview(post_id: int, media_index: int):
    """Proxy a post image and refresh an expired public Telegram CDN URL."""

    if media_index < 0:
        raise HTTPException(status_code=404, detail="Изображение не найдено")
    with closing(db_connect()) as db:
        row = db.execute(
            """
            SELECT p.id, p.telegram_post_id, p.media_json, c.username
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE p.id = ?
            """,
            (post_id,),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Пост не найден")
    try:
        media = json.loads(row["media_json"] or "[]")
    except (json.JSONDecodeError, TypeError):
        media = []
    if (
        media_index >= len(media)
        or not isinstance(media[media_index], dict)
        or media[media_index].get("type") != "photo"
    ):
        raise HTTPException(status_code=404, detail="Изображение не найдено")

    item = media[media_index]
    try:
        return await proxy_image(str(item.get("url") or ""))
    except HTTPException:
        if not await refresh_expired_public_media_item(row, media_index, item):
            raise
    return await proxy_image(str(item.get("url") or ""))


@app.get("/api/reply-thumbnail")
async def serve_public_reply_thumbnail(
    url: str = Query(..., min_length=8, max_length=1000),
):
    """Resolve a fresh thumbnail for a Telegram reply preview."""

    parsed = urlparse(url)
    hostname = (parsed.hostname or "").casefold()
    parts = [part for part in parsed.path.split("/") if part]
    if (
        parsed.scheme != "https"
        or hostname not in {"t.me", "www.t.me", "telegram.me", "www.telegram.me"}
        or len(parts) < 2
        or not USERNAME_RE.fullmatch(parts[0].lstrip("@"))
    ):
        raise HTTPException(status_code=400, detail="Недопустимая ссылка на ответ")
    try:
        telegram_post_id = int(parts[1])
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Недопустимая ссылка на ответ") from exc

    snapshot = await fetch_public_post_snapshot(
        parts[0].lstrip("@"),
        telegram_post_id,
    )
    if not snapshot:
        raise HTTPException(status_code=404, detail="Превью ответа не найдено")
    source = ""
    for item in snapshot.get("media", []):
        if not isinstance(item, dict):
            continue
        media_type = str(item.get("type") or "")
        extension = str(item.get("extension") or "").casefold()
        if media_type in {"photo", "sticker"} and extension != "tgs":
            source = str(item.get("url") or "")
        elif media_type in {"video", "round_video", "animation"}:
            source = str(item.get("poster") or "")
        if source:
            break
    if not source:
        raise HTTPException(status_code=404, detail="Превью ответа не найдено")
    return await proxy_image(source)


@app.get("/api/tgs-proxy")
async def proxy_tgs_sticker(
    url: str = Query(..., min_length=8, max_length=4000),
) -> Response:
    """Fetch a Telegram vector sticker for lazy in-browser Lottie rendering."""

    parsed = urlparse(url)
    hostname = (parsed.hostname or "").casefold()
    is_telegram_cdn = hostname.endswith(".telesco.pe") or hostname.endswith(
        ".telegram-cdn.org"
    )
    if parsed.scheme != "https" or not is_telegram_cdn:
        raise HTTPException(status_code=400, detail="Недопустимая ссылка на стикер")
    try:
        async with httpx.AsyncClient(
            follow_redirects=True,
            timeout=30,
            headers={"User-Agent": "Mozilla/5.0", "Referer": "https://t.me/"},
        ) as client:
            response = await client.get(url)
            response.raise_for_status()
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="Не удалось загрузить стикер") from exc
    if not response.content or len(response.content) > 8 * 1024 * 1024:
        raise HTTPException(status_code=502, detail="Telegram вернул некорректный стикер")
    return Response(
        content=response.content,
        media_type="application/x-tgsticker",
        headers={"Cache-Control": "public, max-age=86400"},
    )


@app.get("/api/posts/{post_id}/comments/preview")
async def post_comment_preview(post_id: int) -> dict[str, Any]:
    with closing(db_connect()) as db:
        post = db.execute(
            """
            SELECT p.telegram_post_id, c.username
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE p.id = ?
            """,
            (post_id,),
        ).fetchone()
    if not post:
        raise HTTPException(status_code=404, detail="Пост не найден")
    try:
        # The post bar needs only three recent commenters. Do not populate the
        # full discussion cache here: all comments must start loading only
        # after the user opens the discussion.
        result = await fetch_public_comments_page(
            post["username"],
            post["telegram_post_id"],
            page_size=3,
        )
    except ValueError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    return {
        "comment": most_popular_comment(result["items"]),
        "commenters": recent_commenters(result["items"]),
        "total": result["total"],
        "loaded": result["loaded"],
        "has_more": result["has_more"],
        "available": bool(result.get("available", False)),
        "refreshed_at": utc_now(),
    }


@app.get("/api/posts/{post_id}/media/{media_index}/download")
async def download_post_video(post_id: int, media_index: int):
    with closing(db_connect()) as db:
        row = db.execute(
            """
            SELECT p.telegram_post_id, p.media_json, c.username
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE p.id = ?
            """,
            (post_id,),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Пост не найден")

    media = json.loads(row["media_json"])
    if 0 <= media_index < len(media):
        cached_item = media[media_index]
        if (
            cached_item.get("type") == "audio"
            and media_file_extension(cached_item) not in AUDIO_DOCUMENT_EXTENSIONS
        ):
            cached_item["type"] = "document"
    if (
        media_index < 0
        or media_index >= len(media)
        or media[media_index].get("type")
        not in {"video", "round_video", "animation", "telegram_video", "voice", "audio", "document"}
    ):
        raise HTTPException(status_code=404, detail="Медиафайл не найден")

    item = media[media_index]
    source_telegram_post_id = telegram_media_source_post_id(
        item, row["telegram_post_id"]
    )
    is_audio = item.get("type") in {"voice", "audio"}
    is_document = item.get("type") == "document"
    default_extension = "ogg" if is_audio else ("bin" if is_document else "mp4")
    extension = item.get("extension") or Path(urlparse(item["url"]).path).suffix.lstrip(".") or default_extension
    if not re.fullmatch(r"[a-z0-9]{1,8}", extension, re.I):
        extension = default_extension
    filename = str(item.get("name") or "").strip() if is_document else ""
    if not filename:
        filename = f'{row["username"]}_{row["telegram_post_id"]}.{extension.lower()}'

    if telegram_media_access_enabled:
        try:
            file_path = await download_telegram_media(
                post_id,
                media_index,
                row["username"],
                source_telegram_post_id,
                item,
            )
            return FileResponse(
                file_path,
                media_type=mimetypes.guess_type(file_path.name)[0] or "application/octet-stream",
                filename=filename,
            )
        except PermissionError:
            pass
        except LookupError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    client = httpx.AsyncClient(follow_redirects=True, timeout=60)
    try:
        request = client.build_request("GET", item["url"])
        response = await client.send(request, stream=True)
        response.raise_for_status()
    except httpx.HTTPError as exc:
        await client.aclose()
        raise HTTPException(status_code=502, detail="Не удалось скачать видео из Telegram") from exc

    async def stream_video():
        try:
            async for chunk in response.aiter_bytes(1024 * 256):
                yield chunk
        finally:
            await response.aclose()
            await client.aclose()

    headers = {"Content-Disposition": f'attachment; filename="{filename}"'}
    if response.headers.get("content-length"):
        headers["Content-Length"] = response.headers["content-length"]
    return StreamingResponse(
        stream_video(),
        media_type=response.headers.get(
            "content-type",
            (f"audio/{extension.lower()}" if is_audio else "application/octet-stream")
            if is_document else f"video/{extension.lower()}",
        ),
        headers=headers,
    )


@app.get("/api/posts/favorites")
async def favorite_posts(
    limit: int = Query(default=10, ge=1, le=50),
    cursor: str | None = Query(default=None, max_length=300),
    channel_id: int | None = Query(default=None, ge=1),
    channel_ids: list[int] | None = Query(default=None),
    media_types: list[str] | None = Query(default=None),
    search: str | None = Query(default=None, max_length=200),
    exclude_words: str | None = Query(default=None, max_length=1200),
    include_ignored: bool = Query(default=False),
) -> dict[str, Any]:
    return read_post_page(
        viewed=None,
        limit=limit,
        cursor=cursor,
        channel_id=channel_id,
        channel_ids=channel_ids,
        media_types=media_types,
        search=search,
        exclude_words=exclude_words,
        include_ignored=include_ignored,
        favorites_only=True,
    )


@app.get("/api/posts/channel-favorites")
async def favorite_channel_posts(
    limit: int = Query(default=10, ge=1, le=50),
    cursor: str | None = Query(default=None, max_length=300),
    channel_id: int | None = Query(default=None, ge=1),
    channel_ids: list[int] | None = Query(default=None),
    media_types: list[str] | None = Query(default=None),
    search: str | None = Query(default=None, max_length=200),
    exclude_words: str | None = Query(default=None, max_length=1200),
    include_ignored: bool = Query(default=False),
) -> dict[str, Any]:
    return read_post_page(
        viewed=None,
        limit=limit,
        cursor=cursor,
        channel_id=channel_id,
        channel_ids=channel_ids,
        media_types=media_types,
        search=search,
        exclude_words=exclude_words,
        include_ignored=include_ignored,
        channel_favorites_only=True,
    )


@app.post("/api/posts/{post_id}/favorite")
async def toggle_post_favorite(post_id: int) -> dict[str, Any]:
    with closing(db_connect()) as db:
        row = db.execute(
            "SELECT is_favorite FROM posts WHERE id = ?", (post_id,)
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Пост не найден")
        is_favorite = 0 if row["is_favorite"] else 1
        db.execute(
            "UPDATE posts SET is_favorite = ? WHERE id = ?",
            (is_favorite, post_id),
        )
        db.commit()
    return {"id": post_id, "is_favorite": bool(is_favorite)}


@app.post("/api/posts/{post_id}/hidden")
async def hide_post_from_feed(post_id: int) -> dict[str, Any]:
    with closing(db_connect()) as db:
        row = db.execute(
            """
            SELECT p.id, p.telegram_post_id, p.original_url, c.username, c.title
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            WHERE p.id = ?
            """,
            (post_id,),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Пост не найден")
    record = {
        "id": int(row["id"]),
        "telegram_post_id": int(row["telegram_post_id"]),
        "original_url": str(row["original_url"] or ""),
        "channel_username": str(row["username"] or ""),
        "channel_title": str(row["title"] or ""),
        "hidden_at": utc_now(),
    }
    async with hidden_posts_lock:
        previous = hidden_posts.get(post_id)
        hidden_posts[post_id] = record
        try:
            persist_hidden_posts()
        except OSError as exc:
            if previous is None:
                hidden_posts.pop(post_id, None)
            else:
                hidden_posts[post_id] = previous
            raise HTTPException(status_code=500, detail="Не удалось сохранить скрытый пост") from exc
    return {"id": post_id, "hidden": True}


@app.delete("/api/posts/{post_id}/hidden")
async def restore_hidden_post(post_id: int) -> dict[str, Any]:
    async with hidden_posts_lock:
        previous = hidden_posts.pop(post_id, None)
        try:
            persist_hidden_posts()
        except OSError as exc:
            if previous is not None:
                hidden_posts[post_id] = previous
            raise HTTPException(status_code=500, detail="Не удалось вернуть пост") from exc
    return {"id": post_id, "hidden": False}


@app.get("/api/counts")
async def counts(
    channel_id: int | None = Query(default=None, ge=1),
    channel_ids: list[int] | None = Query(default=None),
    media_types: list[str] | None = Query(default=None),
    search: str | None = Query(default=None, max_length=200),
) -> dict[str, int]:
    conditions: list[str] = ["IS_HIDDEN_POST(p.id) = 0"]
    parameters: list[Any] = []
    append_post_filters(
        conditions,
        parameters,
        channel_id=channel_id,
        channel_ids=channel_ids,
        media_types=media_types,
        search=search,
    )
    where_clause = " WHERE " + " AND ".join(conditions) if conditions else ""
    with closing(db_connect()) as db:
        row = db.execute(
            """
            SELECT
                SUM(CASE WHEN viewed_at IS NULL AND is_baseline = 0 THEN 1 ELSE 0 END) AS new_count,
                SUM(CASE WHEN is_favorite = 1 THEN 1 ELSE 0 END) AS favorite_count,
                COUNT(*) AS all_count
            FROM posts p
            JOIN channels c ON c.id = p.channel_id
            """
            + where_clause,
            parameters,
        ).fetchone()
    return {
        "new": row["new_count"] or 0,
        "favorites": row["favorite_count"] or 0,
        "all": row["all_count"] or 0,
    }
