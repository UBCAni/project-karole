from models import (
    BlockInput,
    BlockNote,
    BlockRequest,
    PlaylistInput,
    NameInput,
    PlaylistEntry,
    PlaylistSwap,
    PlaylistMove,
    PlaylistJump,
    PlaylistPosition,
    ScreenInput,
    QueueSettingsInput,
)
from fastapi import APIRouter, Depends, HTTPException, Query, status
from name import name
from playlist.playlist_store import playlist_store, list_sessions, read_snapshot, songs_from_snapshot
from pydantic import ValidationError
from database import client
import asyncio
from concurrent.futures import ThreadPoolExecutor
import re
import json
import os
import time
from typing import Any, Callable, cast
from html.parser import HTMLParser
from urllib.parse import urlencode
from urllib.request import Request as UrlRequest, urlopen
from yt_dlp import YoutubeDL
from yt_dlp.utils import DownloadError
from auth import require_admin
from fastapi.responses import StreamingResponse

router = APIRouter(
    prefix="/playlist",
    tags=["playlist"],
    responses={404: {"description": "Not found"}}
)

# Songs longer than this are still added, but flagged so the admin can skip them.
max_song_length_seconds = os.getenv("MAX_SONG_LENGTH_SECONDS")

if (max_song_length_seconds != None):
    max_song_length_seconds = int(max_song_length_seconds)
else:
    max_song_length_seconds = 600

# YouTube stream URLs expire after about six hours, so a lookup is only reused for one.
PLAYBACK_CACHE_SECONDS = 3600
# Stream URLs already looked up, by song URL: {"time": ..., "formats": ...}.
playback_formats_cache: dict[str, dict] = {}
# Keeps a reference to running prefetch tasks so they are not garbage collected midway.
prefetch_tasks: set[asyncio.Task] = set()

def extract_video_info(url: str) -> dict:
    options = _yt_dlp_options()
    # Adding a song only needs its title, length and channel, never a playable file. YouTube often
    # hides the files from servers, which would otherwise fail the whole lookup.
    options["ignore_no_formats_error"] = True
    # That option also hides YouTube's "confirm you're not a bot" refusal: the answer then has the
    # title and channel (read from the page) but no length. So an answer with no length counts as
    # refused, and the cookies are tried; if they don't get the length either, it's kept as it is.
    return _extract_info_with_auth_fallback(url, options, complete=has_length)


def has_length(info: dict) -> bool:
    # Live streams have no length, so asking again wouldn't get one.
    return bool(info.get("duration")) or bool(info.get("is_live")) or info.get("live_status") in ("is_live", "is_upcoming")

class VideoNotFound(Exception):
    """YouTube's API says there's no video with that ID (a mistyped link, or it was removed)."""


class VideoAgeRestricted(Exception):
    """YouTube's API says the video is age-restricted."""


YOUTUBE_API_URL = "https://www.googleapis.com/youtube/v3/videos"
ISO_DURATION = re.compile(r"^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$")


def parse_iso_duration(text: str | None) -> float | None:
    # The API's lengths look like "PT4M13S" or "PT1H2M5S". Live streams say "P0D": no length.
    match = ISO_DURATION.match(text or "")
    if not match:
        return None
    days, hours, minutes, seconds = (int(part or 0) for part in match.groups())
    total = ((days * 24 + hours) * 60 + minutes) * 60 + seconds
    return float(total) if total > 0 else None


def lookup_with_api(video_id: str) -> dict | None:
    # YouTube's official Data API, for when yt-dlp is refused (YouTube is much stricter with servers
    # than with home connections, but not with its API). Needs YOUTUBE_API_KEY in backend/.env; one
    # lookup uses 1 unit of the free 10,000 a day. Returns the same fields yt-dlp's lookup is read
    # for, or None when there's no key or the API can't be reached. Raises VideoNotFound or
    # VideoAgeRestricted when the API says so.
    key = os.getenv("YOUTUBE_API_KEY")
    if not key:
        return None
    query = urlencode({"part": "snippet,contentDetails", "id": video_id, "key": key})
    try:
        with urlopen(UrlRequest(f"{YOUTUBE_API_URL}?{query}"), timeout=10) as response:
            data = json.loads(response.read().decode("utf-8"))
    except (OSError, ValueError):
        # No answer, a bad key or the day's quota used up (the key is never logged).
        return None
    items = data.get("items") or []
    if not items:
        raise VideoNotFound(video_id)
    snippet = items[0].get("snippet") or {}
    details = items[0].get("contentDetails") or {}
    if (details.get("contentRating") or {}).get("ytRating") == "ytAgeRestricted":
        raise VideoAgeRestricted(video_id)
    channel_id = snippet.get("channelId")
    return {
        "title": snippet.get("title"),
        "uploader": snippet.get("channelTitle"),
        "duration": parse_iso_duration(details.get("duration")),
        "channel_url": f"https://www.youtube.com/channel/{channel_id}" if channel_id else None,
    }


def lookup_by_search(video_id: str) -> dict | None:
    # A YouTube search for the link's video ID, the same kind of search as the Add page's "Search
    # YouTube" box. YouTube often hides a video's length from servers on the video's own page, but
    # its search results still show it. Only a result with exactly this ID is used, so it can never
    # pick another video. Returns the same fields yt-dlp's lookup is read for, or None when the
    # search fails, the video isn't in the results (say it's unlisted) or has no length (a live
    # stream). Only used for the length: lookup_video still checks the link.
    options = _yt_dlp_options()
    # Flat: only the results page is read. The ID is in quotes so one starting with "-" isn't
    # read as "leave out results with this word".
    options["extract_flat"] = True
    try:
        results = _extract_info_with_auth_fallback(f'ytsearch{SEARCH_BY_ID_RESULT_COUNT}:"{video_id}"', options)
    except Exception as error:
        print(f"Song lookup {video_id}: the search for its ID failed ({type(error).__name__})", flush=True)
        return None
    for entry in (results or {}).get("entries") or []:
        if not entry or entry.get("id") != video_id:
            continue
        if not entry.get("duration"):
            return None
        channel_id = entry.get("channel_id")
        return {
            "title": entry.get("title"),
            "uploader": entry.get("channel") or entry.get("uploader"),
            "duration": float(entry["duration"]),
            "channel_url": entry.get("channel_url") or entry.get("uploader_url")
            or (f"https://www.youtube.com/channel/{channel_id}" if channel_id else None),
        }
    return None


def lookup_video(url: str, video_id: str) -> dict:
    # The details for a song being added. Two lookups run at the same time:
    # - The link, which decides whether the video can be added at all, trying in turn: yt-dlp,
    #   yt-dlp again with the cookies file (YTDLP_COOKIE_FILE, only if set), then yt-dlp's answer
    #   with no length (both refused, but it still read the title and channel from the page; those
    #   three in extract_video_info), YouTube's Data API (only with YOUTUBE_API_KEY), and finally
    #   nothing: an empty dict, so the song is added with the name the singer typed as its title
    #   (the YouTube window plays it by its ID anyway, and reports its length). Raises
    #   DownloadError for a video that doesn't exist or is age-restricted, which won't play.
    # - A YouTube search for the link's video ID (lookup_by_search), whose length (and title and
    #   channel, if the link got none) is used when the link's answer has no length. YouTube often
    #   hides the length from servers on the video's page, but not in search results.
    search = search_pool.submit(lookup_by_search, video_id)
    info = lookup_link(url, video_id)
    if has_length(info):
        return info
    try:
        found = search.result(timeout=SEARCH_BY_ID_TIMEOUT_SECONDS)
    except Exception:
        found = None
    if not found:
        return info
    print(f"Song lookup {video_id}: length found by searching YouTube for its ID", flush=True)
    # The link's title and channel are kept when it has them; the search fills in the rest.
    return {**found, **{key: value for key, value in info.items() if value}, "duration": found["duration"]}


def lookup_link(url: str, video_id: str) -> dict:
    # The link's part of lookup_video (see there).
    try:
        info = extract_video_info(url)
    except DownloadError as error:
        # Age-restricted videos need a signed-in, age-verified account; nothing below helps.
        if "confirm your age" in str(error):
            raise
        failure = error
    else:
        print(f"Song lookup {video_id}: found by yt-dlp{'' if has_length(info) else ', but YouTube refused its length'}", flush=True)
        return info
    try:
        details = lookup_with_api(video_id)
    except VideoNotFound:
        raise failure from None
    except VideoAgeRestricted:
        raise DownloadError("ERROR: Sign in to confirm your age (YouTube Data API)") from None
    if details:
        print(f"Song lookup {video_id}: found by YouTube's API", flush=True)
    else:
        print(f"Song lookup {video_id}: nothing could look it up, added with the typed name", flush=True)
    return details or {}


def extract_playback_url(url: str) -> str | None:
    options = _yt_dlp_options()
    options["format"] = "best[ext=mp4]/best"
    video_info = _extract_info_with_auth_fallback(url, options)
    return video_info.get("url")

def extract_playback_formats(url: str) -> tuple[str, str | None]:
    options = _yt_dlp_options()
    # 1080p H.264 with AAC audio: every browser decodes it in hardware. Plain "bestvideo"
    # picks 4K AV1 when a video has it, which stutters and uses three times the bandwidth.
    options["format"] = "bestvideo[height<=1080][vcodec^=avc1]+bestaudio[ext=m4a]/best[ext=mp4]/best"
    video_info = _extract_info_with_auth_fallback(url, options)
    requested_formats = video_info.get("requested_formats") or []
    if len(requested_formats) >= 2:
        return requested_formats[0]["url"], requested_formats[1]["url"]
    if video_info.get("url"):
        return video_info["url"], None
    raise HTTPException(
        status_code=status.HTTP_502_BAD_GATEWAY,
        detail="No playable video stream was found",
    )

def _yt_dlp_options() -> dict:
    return {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        # A watch URL with a "list=" parameter would otherwise be read as the whole playlist.
        "noplaylist": True,
    }

def _extract_info_with_auth_fallback(url: str, options: dict, complete: Callable[[dict], bool] | None = None) -> dict:
    # Retried with the cookies file (YTDLP_COOKIE_FILE, only if set) when YouTube refuses. With
    # complete, an answer it says is missing something counts as refused too, and is kept if the
    # cookies are refused.
    first_answer, refusal = None, None
    try:
        with YoutubeDL(cast(Any, options)) as downloader:
            first_answer = cast(dict, downloader.extract_info(url, download=False))
        if complete is None or complete(first_answer):
            return first_answer
    except DownloadError as error:
        refusal = error
    cookie_file = os.getenv("YTDLP_COOKIE_FILE")
    if not cookie_file or not os.path.isfile(cookie_file) or options.get("cookiefile") == cookie_file:
        if refusal is not None:
            raise refusal
        return cast(dict, first_answer)
    authenticated_options = {**options, "cookiefile": cookie_file}
    print(f"yt-dlp: YouTube refused {url}, trying again with the cookies file", flush=True)
    try:
        with YoutubeDL(cast(Any, authenticated_options)) as downloader:
            return cast(dict, downloader.extract_info(url, download=False))
    except DownloadError:
        if first_answer is None:
            raise
        return first_answer

class ChannelIconParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.icon_url: str | None = None

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if tag == "meta" and attributes.get("property") == "og:image":
            self.icon_url = attributes.get("content")
        elif tag == "link" and attributes.get("rel") == "image_src":
            self.icon_url = attributes.get("href")

def extract_channel_icon_url(channel_url: str | None) -> str | None:
    if not channel_url:
        return None

    request = UrlRequest(channel_url, headers={"User-Agent": "Mozilla/5.0"})
    try:
        with urlopen(request, timeout=10) as response:
            parser = ChannelIconParser()
            parser.feed(response.read().decode("utf-8", errors="ignore"))
            return parser.icon_url
    except OSError:
        return None

# The yt-dlp and channel icon lookups take seconds, so the routes below run them
# with asyncio.to_thread to keep the server answering other requests meanwhile.

async def get_playback_formats(url: str) -> tuple[str, str | None]:
    cached = playback_formats_cache.get(url)
    if cached is not None and time.time() - cached["time"] < PLAYBACK_CACHE_SECONDS:
        return cached["formats"]
    formats = await asyncio.to_thread(extract_playback_formats, url)
    playback_formats_cache[url] = {"time": time.time(), "formats": formats}
    return formats

async def prefetch_playback_formats(url: str) -> None:
    try:
        await get_playback_formats(url)
    except Exception:
        # Only a head start: the lookup runs again, and reports its error, when the song starts.
        pass

# Songs the admin blocked. Kept in the database, unlike the playlist, so they stay blocked from
# being added after a restart.
blocked_col = client["blocked_song"]

# How many videos a search on the Add page returns.
SEARCH_RESULT_COUNT = 10
# How many results a search for one video's ID reads; that video is nearly always the first.
SEARCH_BY_ID_RESULT_COUNT = 5
# How long adding a song waits for that search once the link's lookup is done.
SEARCH_BY_ID_TIMEOUT_SECONDS = 15
# Runs those searches alongside the link's lookup, so adding a song takes no longer.
search_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="search-by-id")

def search_videos(query: str) -> list[dict]:
    options = _yt_dlp_options()
    # Flat: only the search results page is read, not every video, so it takes about a second.
    options["extract_flat"] = True
    results = _extract_info_with_auth_fallback(f"ytsearch{SEARCH_RESULT_COUNT}:{query}", options)
    videos = []
    for entry in results.get("entries") or []:
        video_id = entry.get("id")
        # Search results can include channels and playlists; only videos can be added.
        if not video_id or len(video_id) != 11:
            continue
        videos.append({
            "url_id": video_id,
            "url": f"https://www.youtube.com/watch?v={video_id}",
            "title": entry.get("title"),
            "channel": entry.get("channel") or entry.get("uploader"),
            "duration": entry.get("duration"),
            "thumbnail": f"https://i.ytimg.com/vi/{video_id}/mqdefault.jpg",
        })
    return videos

queue_settings_col = client["queue_settings"]
queue_settings_lock = asyncio.Lock()


async def read_queue_settings() -> dict[str, bool | int]:
    # open: whether new songs are taken. pause_before_songs: whether each song that becomes the
    # current one (it came next, or Skip, Back, a jump or a delete moved to it) waits for Play.
    # auto_play: whether such a song then plays by itself, auto_play_seconds after it's ready; the
    # extension keeps that countdown.
    settings = await queue_settings_col.find_one({"_id": "queue"}) or {}
    auto_play_seconds = settings.get("auto_play_seconds")
    return {
        "open": settings.get("open", True) is True,
        "pause_before_songs": settings.get("pause_before_songs") is True,
        "auto_play": settings.get("auto_play") is True,
        "auto_play_seconds": auto_play_seconds if type(auto_play_seconds) is int and auto_play_seconds > 0 else 10,
    }


def current_p_id() -> int | None:
    return playlist_store.current_song.p_id if playlist_store.current_song else None


def hold_new_song(before_p_id: int | None, pause_before_songs: bool) -> None:
    # Called straight after a change of song, with no await in between, so nothing ever sees the
    # new song playing when it should be waiting.
    song = playlist_store.current_song
    if pause_before_songs and song is not None and song.p_id != before_p_id and playlist_store.playing:
        playlist_store.playing = False
        playlist_store.reset_position()
        playlist_store.renumber_and_log()


async def is_queue_open() -> bool:
    return (await read_queue_settings())["open"]


async def find_block(service: str | None, url_id: str | None) -> dict | None:
    return await blocked_col.find_one({"service": service, "url_id": url_id})


async def refuse_blocked(body: PlaylistInput) -> None:
    # Never says why: that's for the admins.
    if await find_block(body.service, body.url_id):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Song is blocked")


async def save_block(song: PlaylistEntry | BlockInput, note: str = "") -> None:
    # Under the same lock as adding a song, so it can't land between the check and the insert there.
    queued = isinstance(song, PlaylistEntry)
    async with queue_settings_lock:
        await blocked_col.update_one(
            {"service": song.service, "url_id": song.url_id},
            {"$set": {
                "service": song.service,
                "url_id": song.url_id,
                "url": song.url,
                "youtube_title": song.youtube_title if queued else song.url,
                "duration": song.duration if queued else None,
                "name": song.name if queued else None,
                "reason": "too_long" if queued and song.is_too_long else "admin",
                "time": time.time(),
                # Blocking a song again without typing a reason keeps the one it has.
                **({"note": note} if note else {}),
            }},
            upsert=True,
        )

def remove_song(playlist_id: int, pause_before_songs: bool) -> PlaylistEntry | None:
    before = current_p_id()
    song = playlist_store.delete_song(playlist_id)
    hold_new_song(before, pause_before_songs)
    return song


async def remove_blocked(service: str | None, url_id: str | None) -> bool:
    # Run after the block is saved, as nobody can add the video from then on. Looked for by its video,
    # so it's found wherever it was blocked from, and by now it may have been added or deleted.
    pause_before_songs = (await read_queue_settings())["pause_before_songs"]
    removed = False
    while song := playlist_store.find_song_by_url(service, url_id):
        remove_song(song.p_id, pause_before_songs)
        removed = True
    return removed

@router.get("/search")
async def search(q: str = Query(min_length=1, max_length=100)) -> list[dict]:
    try:
        return await asyncio.to_thread(search_videos, q.strip())
    except Exception as error:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="YouTube search failed") from error

@router.post("/add")
async def add_song(body: PlaylistInput):
    date = time.time()

    if not await is_queue_open():
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Queue is closed")
    if playlist_store.find_song_by_url(body.service, body.url_id):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Song exists in playlist")
    # Checked before the slow YouTube lookup below.
    await refuse_blocked(body)

    try:
        video_info = await asyncio.to_thread(lookup_video, body.url, body.url_id)
    except DownloadError as error:
        # Age-restricted videos need a signed-in, age-verified YouTube account, which the server doesn't use.
        if "confirm your age" in str(error):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Video is age-restricted") from error
        raise
    channel_icon_url = await asyncio.to_thread(
        extract_channel_icon_url,
        video_info.get("channel_url") or video_info.get("uploader_url"),
    )
    name_result = await name.read_name(NameInput(name=body.name))
    if name_result["entry"].blacklist:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="This name is blacklisted")
    # yt-dlp reports no duration for some videos, such as live streams.
    duration = video_info.get("duration")
    playlist_entry = {
        "name_id": name_result["entry"].name_id,
        "time": date,
        # Shown as typed, even when it is an alternate name of someone already known.
        "name": body.name,
        "song_name": body.song_name,
        "service": body.service,
        "url": body.url,
        "url_id": body.url_id,
        # Empty when nothing could look the video up (see lookup_video): the title is then the
        # song name the singer typed.
        "url_creator": video_info.get("uploader") or video_info.get("channel") or None,
        "youtube_title": (video_info.get("title") or body.song_name)[:100],
        "url_channel_icon": channel_icon_url,
        "duration": duration,
        "is_too_long": duration is not None and duration > max_song_length_seconds,
        "file_loc": None,
        "is_downloaded": False,
    }
    async with queue_settings_lock:
        if not await is_queue_open():
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Queue is closed")
        # Again, in case it was blocked while YouTube was looked up.
        await refuse_blocked(body)
        # Checked again just before inserting: two people adding the same video at once both
        # pass the check above while YouTube is looked up.
        if playlist_store.find_song_by_url(body.service, body.url_id):
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Song exists in playlist")
        priority_num = playlist_store.find_priority_for_name(playlist_entry["name_id"]) + 1
        playlist_store.add_song(playlist_entry, priority_num)
    return playlist_entry

# The main screen: which device plays the video; every other device's View is a remote. Kept with
# the queue settings, so it survives restarts. Admin-only, and not in the public /progress.
async def read_screen() -> dict:
    settings = await queue_settings_col.find_one({"_id": "queue"}) or {}
    return {
        "device_id": settings.get("screen_device_id"),
        "label": settings.get("screen_label") or "",
        "since": settings.get("screen_since"),
    }

async def save_screen(device_id: str, label: str) -> None:
    await queue_settings_col.update_one(
        {"_id": "queue"},
        {"$set": {"screen_device_id": device_id, "screen_label": label, "screen_since": time.time()}},
        upsert=True,
    )

@router.get("/screen", dependencies=[Depends(require_admin)])
async def get_screen() -> dict:
    return await read_screen()

# Makes this device the main screen. With only_if_unset, it's only taken when no device has it
# yet (the first View with the extension claims it by itself), so it can't steal it.
@router.post("/screen", dependencies=[Depends(require_admin)])
async def set_screen(body: ScreenInput, only_if_unset: bool = False) -> dict:
    async with queue_settings_lock:
        current = await read_screen()
        if not (only_if_unset and current["device_id"]):
            await save_screen(body.device_id, body.label.strip())
        return await read_screen()

@router.get("/queue-settings")
async def get_queue_settings() -> dict[str, bool | int]:
    return await read_queue_settings()

@router.post("/queue-settings", dependencies=[Depends(require_admin)])
async def set_queue_settings(body: QueueSettingsInput) -> dict[str, bool | int]:
    changes = body.model_dump(exclude_none=True)
    async with queue_settings_lock:
        if changes:
            await queue_settings_col.update_one({"_id": "queue"}, {"$set": changes}, upsert=True)
        return await read_queue_settings()

@router.get("/")
async def get_playlist() -> list[PlaylistEntry]:
    return playlist_store.songs

@router.get("/now-playing")
async def now_playing() -> PlaylistEntry | None:
    return playlist_store.current_song

@router.get("/queue-finished")
async def queue_finished() -> bool:
    # True once playback has run past the last song; now-playing then still names that song.
    return playlist_store.finished

# For the public pages' live "about 40–45 min to go": which song is on, how far into it playback
# is (as in current-play) and the start delay settings, in one request. Nothing here is private:
# the queue is public anyway.
@router.get("/progress")
async def progress() -> dict:
    settings = await read_queue_settings()
    state = playlist_store.playback_state()
    return {
        "p_id": current_p_id(),
        "finished": playlist_store.finished,
        "playing": state["playing"],
        "position": state["position"],
        "position_at": state["position_at"],
        "server_time": state["server_time"],
        "pause_before_songs": settings["pause_before_songs"],
        "auto_play": settings["auto_play"],
        "auto_play_seconds": settings["auto_play_seconds"],
    }

@router.get("/current-play", dependencies=[Depends(require_admin)])
async def playing_song():
    return playlist_store.playback_state()

# The YouTube window's real position in the current song (see Playlist.set_position). A report
# about a song that's no longer current is ignored.
@router.post("/position", dependencies=[Depends(require_admin)])
async def report_position(body: PlaylistPosition) -> bool:
    return playlist_store.set_position(body.p_id, body.position, body.duration, max_song_length_seconds)

@router.get("/playback-source", dependencies=[Depends(require_admin)])
async def playback_source() -> dict[str, str | None]:
    current_song = playlist_store.current_song
    if current_song is None:
        return {"url": None}
    playback_url = await asyncio.to_thread(extract_playback_url, current_song.url)
    if playback_url is None:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="No playable video stream was found",
        )
    return {"url": playback_url}

@router.get("/playback-stream", dependencies=[Depends(require_admin)])
async def playback_stream(start: float = 0):
    current_song = playlist_store.current_song
    if current_song is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="No song is currently selected",
        )
    video_url, audio_url = await get_playback_formats(current_song.url)

    # Look up the next song while this one plays, so it starts without the yt-dlp wait.
    next_song = playlist_store.find_next_song()
    if next_song is not None:
        prefetch_task = asyncio.create_task(prefetch_playback_formats(next_song.url))
        prefetch_tasks.add(prefetch_task)
        prefetch_task.add_done_callback(prefetch_tasks.discard)

    # "start" (seconds) begins the stream partway through, for when the player jumps ahead.
    # The video then starts at the keyframe before that point; -copyts and delay_moov keep the
    # real start times (as MP4 edit lists) so the player can place it on the timeline.
    seek = ["-copyts", "-ss", str(start)] if start > 0 else []
    command = ["ffmpeg", "-hide_banner", "-loglevel", "error", *seek, "-i", video_url]
    if audio_url:
        command.extend([*seek[1:], "-i", audio_url, "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac"])
    else:
        command.extend(["-c", "copy"])
    movflags = "frag_keyframe+empty_moov" + ("+delay_moov" if start > 0 else "")
    command.extend(["-f", "mp4", "-movflags", movflags, "pipe:1"])

    async def stream():
        # stderr is discarded: nothing reads it, and a full pipe would stall ffmpeg.
        process = await asyncio.create_subprocess_exec(
            *command,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            if process.stdout is None:
                raise RuntimeError("FFmpeg stdout is not available")
            while chunk := await process.stdout.read(1024 * 1024):
                yield chunk
        finally:
            if process.returncode is None:
                process.terminate()
            await process.wait()

    return StreamingResponse(stream(), media_type="video/mp4")

# A toggle: two presses at once undo each other. The pages use /play and /pause instead.
@router.post("/play_pause", dependencies=[Depends(require_admin)])
async def play_pause() -> bool:
    return playlist_store.play_pause()

# Play or Pause as pressed: pressing Play on two phones at once still leaves the song playing.
@router.post("/play", dependencies=[Depends(require_admin)])
async def play() -> bool:
    return playlist_store.set_playing(True)

@router.post("/pause", dependencies=[Depends(require_admin)])
async def pause() -> bool:
    return playlist_store.set_playing(False)

# Skip and Back can say which song they were pressed on (from_p_id). If the queue has already
# moved off it (someone else pressed first), nothing happens and the current state comes back,
# so two people skipping the same song skip one song, not two.
@router.post("/skip", dependencies=[Depends(require_admin)])
async def skip(from_p_id: int | None = None):
    pause_before_songs = (await read_queue_settings())["pause_before_songs"]
    before = current_p_id()
    if from_p_id is None or from_p_id == before:
        playlist_store.skip()
        hold_new_song(before, pause_before_songs)
    return playlist_store.playback_state()

@router.post("/back", dependencies=[Depends(require_admin)])
async def back(from_p_id: int | None = None):
    pause_before_songs = (await read_queue_settings())["pause_before_songs"]
    before = current_p_id()
    if from_p_id is None or from_p_id == before:
        playlist_store.back()
        hold_new_song(before, pause_before_songs)
    return playlist_store.playback_state()

@router.post("/jump", dependencies=[Depends(require_admin)])
async def jump(body: PlaylistJump):
    pause_before_songs = (await read_queue_settings())["pause_before_songs"]
    # Where the song is now, worked out after the await above, so a change made meanwhile by
    # someone else can't make it point at another song or past the end.
    index = playlist_store.find_index(body.p_id) if body.p_id is not None else body.order_num
    if index is None or not (0 <= index < len(playlist_store.songs)):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Playlist entry not found",
        )
    before = current_p_id()
    playlist_store.jump(index)
    hold_new_song(before, pause_before_songs)
    return playlist_store.playback_state()

@router.delete("/flush", dependencies=[Depends(require_admin)])
async def flush_playlist() -> dict[str, str]:
    playlist_store.flush()
    return {"message": "Playlist flushed"}

@router.delete("/delete", dependencies=[Depends(require_admin)])
async def delete(playlist_id: int) -> PlaylistEntry:
    song = remove_song(playlist_id, (await read_queue_settings())["pause_before_songs"])
    if song is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Playlist entry not found",
        )
    return song

def find_queued_song(playlist_id: int) -> PlaylistEntry:
    index = playlist_store.find_index(playlist_id)
    if index is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Playlist entry not found",
        )
    return playlist_store.songs[index]

# Blocks a song in the queue. Without `delete` it stays and plays, but can't be added again.
@router.post("/block", dependencies=[Depends(require_admin)])
async def block(playlist_id: int, body: BlockRequest | None = None) -> PlaylistEntry:
    song = find_queued_song(playlist_id)
    body = body or BlockRequest()
    # Blocked before it's deleted: if the database is down, the song isn't lost unblocked.
    await save_block(song, body.note)
    if body.delete:
        await remove_blocked(song.service, song.url_id)
    return song

# Blocks a video by its link, in the queue or not.
@router.post("/block_link", dependencies=[Depends(require_admin)])
async def block_link(body: BlockInput) -> dict[str, str | bool]:
    queued = playlist_store.find_song_by_url(body.service, body.url_id)
    # One that's blocked but still queued can be blocked again to delete it.
    if await find_block(body.service, body.url_id) and not (queued and body.delete):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Song is already blocked")
    # Blocked straight away, with the link as its title until the slow lookup finds the real one.
    await save_block(queued or body, body.note)
    deleted = body.delete and await remove_blocked(body.service, body.url_id)
    if queued:
        return {"youtube_title": queued.youtube_title, "deleted": deleted}
    try:
        video_info = await asyncio.to_thread(lookup_video, body.url, body.url_id)
    except Exception:
        # The title is only for the list, so the block stands without it.
        video_info = {}
    title = (video_info.get("title") or body.url)[:100]
    # Not an upsert, so a song unblocked during the lookup stays unblocked.
    await blocked_col.update_one(
        {"service": body.service, "url_id": body.url_id},
        {"$set": {"youtube_title": title, "duration": video_info.get("duration")}},
    )
    return {"youtube_title": title, "deleted": deleted}

# The old name of /block with `delete`, kept for pages still open on the old version.
@router.delete("/delete_too_long", dependencies=[Depends(require_admin)])
async def delete_too_long(playlist_id: int) -> PlaylistEntry:
    return await block(playlist_id, BlockRequest(delete=True))

@router.get("/blocked", dependencies=[Depends(require_admin)])
async def get_blocked() -> list[dict]:
    blocked = await blocked_col.find({}, {"_id": 0}).sort("time", -1).to_list()
    # Blocks saved before reasons existed were all for being too long.
    return [{"reason": "too_long", "note": "", **song} for song in blocked]

# Changes (or, left empty, clears) the reason typed for a blocked song.
@router.post("/blocked_note", dependencies=[Depends(require_admin)])
async def set_blocked_note(url_id: str, body: BlockNote) -> dict[str, str]:
    result = await blocked_col.update_one({"url_id": url_id}, {"$set": {"note": body.note}})
    if result.matched_count == 0:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Blocked song not found")
    return {"note": body.note}

@router.delete("/blocked", dependencies=[Depends(require_admin)])
async def unblock(url_id: str) -> dict[str, str]:
    result = await blocked_col.delete_many({"url_id": url_id})
    if result.deleted_count == 0:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Blocked song not found")
    return {"message": "Song unblocked"}

@router.get("/sessions", dependencies=[Depends(require_admin)])
async def get_sessions() -> list[dict]:
    # Past sessions that can be restored, newest first (see list_sessions).
    return await asyncio.to_thread(list_sessions, playlist_store.log_path)

@router.post("/restore", dependencies=[Depends(require_admin)])
async def restore(line: int) -> list[PlaylistEntry]:
    # Restoring replaces the whole playlist, so it only runs on an empty one.
    if playlist_store.songs:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="The playlist still has songs. Flush it first, then restore the session.",
        )
    snapshot = await asyncio.to_thread(read_snapshot, playlist_store.log_path, line)
    if snapshot is None or not snapshot["songs"]:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="That session wasn't found in the log.")
    try:
        songs = songs_from_snapshot(snapshot)
    except ValidationError as error:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="That session's songs couldn't be read back from the log.",
        ) from error
    # Point the songs at today's names, adding any that are missing; existing names stay as they
    # are, and the queue comes back in its saved order.
    await name.relink_restored_songs(songs)
    # Checked again: someone may have added a song, or restored, while this one was waiting.
    if playlist_store.songs:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="The playlist still has songs. Flush it first, then restore the session.",
        )
    playlist_store.restore(songs, snapshot.get("current_song_p_id"), bool(snapshot.get("finished")))
    return playlist_store.songs

@router.post("/keep", dependencies=[Depends(require_admin)])
async def keep(playlist_id: int) -> PlaylistEntry:
    song = playlist_store.keep_long_song(playlist_id)
    if song is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Playlist entry not found",
        )
    return song

@router.post("/swap", dependencies=[Depends(require_admin)])
async def swap(body: PlaylistSwap) -> list[PlaylistEntry]:
    by_id = body.p_id is not None and body.swap_p_id is not None
    first, second = (body.p_id, body.swap_p_id) if by_id else (body.original, body.swap)
    if first == second:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="The songs must be different",
        )

    swapped = playlist_store.swap_songs_by_id(first, second) if by_id else playlist_store.swap_songs(first, second)
    if not swapped:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="One or both playlist entries were not found",
        )
    if by_id:
        return [playlist_store.songs[playlist_store.find_index(first)], playlist_store.songs[playlist_store.find_index(second)]]
    return [playlist_store.songs[second], playlist_store.songs[first]]

@router.post("/move", dependencies=[Depends(require_admin)])
async def move(body: PlaylistMove) -> PlaylistEntry:
    if body.order_num < 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="order_num must be non-negative",
        )
    song = playlist_store.move_song(body.p_id, body.order_num)
    if song is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Playlist entry not found",
        )
    return song
