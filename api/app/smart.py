"""Device-aware source selection (Phase 4).

Pure functions (no I/O) except `context()`, so the scoring is easy to test. The resolver's ranking
(release.score: cached, resolution, source, codec, seeders, browser bias) stays the baseline; this module adjusts it
for one device, the playback settings and what Marquee knows about providers and past failures, and decides the
playback path for each candidate.

Paths
- native               the browser plays the file as served (MP4/WebM with codecs it supports)
- remux                the client remuxes MKV -> fMP4 in the browser (MSE), no decoding
- mme_webcodecs        MME engine: video via WebCodecs (hardware), audio the browser can't do decoded in WASM
- mme_wasm             MME engine: software (WASM) decoding, costs CPU
- provider_transcode   the provider's HLS transcode (fixed quality, slower start, but plays anywhere)

Position mapping when switching sources (documented contract for the player):
- candidates carry `cut` (edition tags) and `runtime_min` (TMDB runtime; null when the cut makes it unknowable);
- same cut on both sides (including "no tag" on both): keep the absolute position;
- different cuts: map proportionally, new = old * new_duration / old_duration, using the real durations the player
  sees once the new source has loaded (fall back to the absolute position until then);
- always resume ~3 s earlier than the mapped position.
"""

from __future__ import annotations

import base64
import json
import re
from typing import Annotated, Any, Literal

from pydantic import BaseModel, BeforeValidator, Field, ValidationError

from .language import is_english
from .release import Release, parse

Path = Literal["native", "remux", "mme_webcodecs", "mme_wasm", "provider_transcode"]
_STEPS = [480, 720, 1080, 2160]


class DeviceProfile(BaseModel):
    """Compact capability profile the player sends (query `device=` / header `X-MQ-Device`, JSON or base64url JSON).
    Unknown keys are ignored; every field has a conservative default."""

    maxRes: int = Field(1080, ge=0, le=4320)  # display height in px (0 = unknown)
    hdr: bool = False
    dv: bool = False
    hevc: bool = False
    av1: bool = False
    vp9: bool = False
    ac3: bool = False
    eac3: bool = False
    dts: bool = False
    truehd: bool = False
    mse: bool = True
    wcodecs: bool = False
    hw: list[str] = Field(default_factory=list, max_length=8)  # codecs with hardware decode ("avc","hevc","av1","vp9")
    cores: int = Field(4, ge=1, le=128)
    memGB: float = Field(4, ge=0, le=1024)
    downlinkMbps: float | None = Field(None, ge=0, le=100000)  # navigator.connection.downlink
    measuredMbps: float | None = Field(None, ge=0, le=100000)  # measured during playback
    engine: Literal["auto", "mme", "legacy"] = "auto"

    model_config = {"extra": "ignore"}

    def throughput(self) -> float | None:
        if self.measuredMbps:
            return self.measuredMbps
        if self.downlinkMbps:
            return self.downlinkMbps * 0.8  # downlink is an optimistic estimate (and capped at 10 by Chrome)
        return None


def _lenient(v: Any) -> DeviceProfile | None:
    """A device profile in a request body is a hint: one that doesn't validate (an older or newer client) is ignored
    rather than failing the whole request, the same as parse_profile does for the header."""
    if v is None or isinstance(v, DeviceProfile):
        return v
    try:
        return DeviceProfile(**v) if isinstance(v, dict) else None
    except ValidationError:
        return None


LenientProfile = Annotated[DeviceProfile | None, BeforeValidator(_lenient)]


def parse_profile(raw: str | None) -> DeviceProfile | None:
    """JSON or base64url(JSON), max 1 KB. Bad input = no profile (behave as before), never an error."""
    if not raw or len(raw) > 1024:
        return None
    for text in (raw, _b64(raw)):
        if not text:
            continue
        try:
            data = json.loads(text)
            if isinstance(data, dict):
                return DeviceProfile(**data)
        except (ValueError, ValidationError):
            continue
    return None


def _b64(s: str) -> str | None:
    try:
        return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4)).decode()
    except Exception:  # noqa: BLE001
        return None


class Prefs(BaseModel):
    """advanced.PlaybackDefaults fields that matter here, optionally overridden per request."""

    quality_mode: Literal["auto", "max", "balanced", "data_saver"] = "auto"
    max_resolution: int = 2160
    max_bitrate_mbps: float = 0
    provider_transcoding: Literal["never", "fallback", "prefer"] = "fallback"
    preferred_audio_language: str = "en"
    resolution: int | None = Field(None, ge=240, le=4320)  # explicit "I want 1080p"


class PrefsOverride(BaseModel):
    quality_mode: Literal["auto", "max", "balanced", "data_saver"] | None = None
    max_resolution: int | None = Field(None, ge=360, le=4320)
    max_bitrate_mbps: float | None = Field(None, ge=0, le=500)
    provider_transcoding: Literal["never", "fallback", "prefer"] | None = None
    preferred_audio_language: str | None = Field(None, max_length=8)
    resolution: int | None = Field(None, ge=240, le=4320)


async def prefs(override: PrefsOverride | None = None) -> Prefs:
    from . import advanced

    pb = (await advanced.get()).playback
    base = Prefs(quality_mode=pb.quality_mode, max_resolution=pb.max_resolution, max_bitrate_mbps=pb.max_bitrate_mbps,
                 provider_transcoding=pb.provider_transcoding, preferred_audio_language=pb.preferred_audio_language)
    if override:
        base = base.model_copy(update={k: v for k, v in override.model_dump().items() if v is not None})
    return base


class Ctx(BaseModel):
    """What the server knows beyond the release name."""

    unhealthy: set[str] = Field(default_factory=set)  # providers with an open circuit breaker
    quota: dict[str, float] = Field(default_factory=dict)  # provider -> fraction of fair-use used
    transcoders: set[str] = Field(default_factory=set)  # configured providers that can transcode
    failures: dict[str, int] = Field(default_factory=dict)  # hash -> recent playback failures
    excluded: set[str] = Field(default_factory=set)  # hashes on cool-down for this title
    default_providers: list[str] = Field(default_factory=list)


# --- editions / runtime ---------------------------------------------------------------------------------------------

_CUTS = [
    ("extended", r"extended(?: (?:cut|edition))?"),
    ("directors_cut", r"director'?s? ?cut|\bdc\b"),
    ("theatrical", r"theatrical"),
    ("unrated", r"unrated|uncut"),
    ("imax", r"imax"),
    ("final_cut", r"final ?cut"),
    ("ultimate", r"ultimate (?:cut|edition)"),
    ("special_edition", r"special edition"),
    ("remastered", r"remaster(?:ed)?"),
]
_RUNTIME_CHANGING = {"extended", "directors_cut", "unrated", "final_cut", "ultimate", "special_edition"}


def cut_tags(name: str) -> list[str]:
    s = re.sub(r"[._\[\]()-]", " ", (name or "").lower())
    return [tag for tag, pat in _CUTS if re.search(rf"(?<![a-z0-9]){pat}(?![a-z0-9])", s)]


def estimate_bitrate(size: int, runtime_min: int | None, media_type: str) -> float | None:
    """Mbps from size / runtime. None when unknowable (no runtime, or a TV season pack)."""
    if not size or not runtime_min or runtime_min <= 0:
        return None
    if media_type == "tv" and size > 15_000_000_000:  # a pack: size covers many episodes
        return None
    return round(size * 8 / (runtime_min * 60) / 1_000_000, 1)


# --- scoring ----------------------------------------------------------------------------------------------------------

_BAND = {2160: (12, 90), 1080: (4, 30), 720: (2, 10), 480: (0.7, 4)}


def _step(res: int) -> int:
    for i, r in enumerate(_STEPS):
        if res <= r:
            return i
    return len(_STEPS) - 1


def target_resolution(p: Prefs, dev: DeviceProfile | None) -> int:
    t = min(p.max_resolution, (dev.maxRes if dev and dev.maxRes else 2160))
    if p.resolution:
        return p.resolution
    if p.quality_mode == "balanced":
        t = min(t, 1080)
    elif p.quality_mode == "data_saver":
        t = min(t, 720)
    elif p.quality_mode == "auto" and dev and (tp := dev.throughput()):
        t = min(t, 2160 if tp >= 40 else 1080 if tp >= 10 else 720 if tp >= 4 else 480)
    return t


def evaluate(item: dict, dev: DeviceProfile | None, p: Prefs, ctx: Ctx, runtime_min: int | None = None,
             media_type: str = "movie", title: str = "") -> dict:
    """Device score, playback path and the reasons for one source-list item (as produced by resolver.to_item)."""
    rel = Release(**item["release"]) if isinstance(item.get("release"), dict) else parse(item.get("title", ""))
    reasons: list[str] = []
    pts = int(item.get("score") or 0)
    res = rel.resolution or 720  # unknown: assume an ordinary encode

    # resolution vs target
    target = target_resolution(p, dev)
    d = _step(res) - _step(target)
    if p.resolution and res == p.resolution:
        pts += 150
        reasons.append(f"matches the requested {p.resolution}p")
    if d > 0:
        pts -= 140 * d
        reasons.append(f"{res}p is above the {target}p target")
    elif d < 0:
        pts -= 60 * -d
        reasons.append(f"{res}p is below the {target}p target")

    # bitrate (size / runtime): stable quality, not "largest wins"
    cuts = cut_tags(item.get("title", ""))
    rt = None if set(cuts) & _RUNTIME_CHANGING else runtime_min
    br = estimate_bitrate(int(item.get("size") or 0), runtime_min, media_type)
    if br is not None:
        lo, hi = _BAND.get(rel.resolution or 1080, _BAND[1080])
        if br < lo * 0.5:
            pts -= 100
            reasons.append(f"very low bitrate for {res}p (~{br} Mbps)")
        elif br < lo:
            pts -= 40
            reasons.append(f"low bitrate for {res}p (~{br} Mbps)")
        elif br > hi and p.quality_mode != "max":
            pts -= 30
            reasons.append(f"very high bitrate (~{br} Mbps)")
        if p.max_bitrate_mbps and br > p.max_bitrate_mbps:
            pts -= 300
            reasons.append(f"over the {p.max_bitrate_mbps:g} Mbps cap")
        if p.quality_mode == "data_saver" and br > 5:
            pts -= 100
            reasons.append("heavy for data saver")
        if dev and (tp := dev.throughput()):
            if br > tp * 0.8:
                pts -= 250
                reasons.append(f"needs ~{br} Mbps, connection ~{tp:g} Mbps")
            elif br > tp * 0.5:
                pts -= 60
                reasons.append("close to the connection's limit")

    path, path_pts, path_why = playback_path(rel, dev, p, _can_transcode(item, ctx, p))
    pts += path_pts
    reasons += path_why

    # audio language
    lang = (p.preferred_audio_language or "").lower()
    if lang == "en" and not is_english(item.get("title", ""), "", title=title):
        pts -= 200
        reasons.append("audio probably not English")

    # provider health / quota
    provs = item.get("providers") or ctx.default_providers
    if provs and all(x in ctx.unhealthy for x in provs):
        pts -= 200
        reasons.append("provider currently unhealthy")
    if provs and all(ctx.quota.get(x, 0) >= 0.9 for x in provs):
        pts -= 80
        reasons.append("provider fair-use nearly used up")

    # history
    if (n := ctx.failures.get(item["hash"], 0)):
        pts -= 150 * min(n, 4)
        reasons.append(f"failed {n}x recently")
    excluded = item["hash"] in ctx.excluded
    if excluded:
        pts -= 10_000
        reasons.append("on cool-down after a failure")

    return {"device_score": pts, "path": path, "reasons": reasons, "est_bitrate_mbps": br, "runtime_min": rt,
            "cut": cuts, "excluded": excluded}


def _can_transcode(item: dict, ctx: Ctx, p: Prefs) -> bool:
    if p.provider_transcoding == "never":
        return False
    provs = item.get("providers") or ctx.default_providers
    return any(x in ctx.transcoders for x in provs)


# The provider's transcode is the last resort (slow start, fixed quality, relayed through the server): it costs more
# than the whole gap between 2160p and 720p, so any source that plays on the device itself ranks above it.
TRANSCODE_PENALTY = 900


def playback_path(rel: Release, dev: DeviceProfile | None, p: Prefs, can_transcode: bool) -> tuple[Path, int, list[str]]:
    dev = dev or DeviceProfile()
    v = rel.codec or "avc"
    video_ok = v == "avc" or (v == "hevc" and dev.hevc) or (v == "av1" and dev.av1) or (v == "vp9" and dev.vp9)
    pts, why = 0, []
    if "DV" in rel.hdr and not dev.dv:
        if "HDR" in rel.hdr or "HDR10+" in rel.hdr:
            pts -= 30
            why.append("Dolby Vision shown as HDR10")
        elif dev.mse and dev.engine != "legacy" and dev.hevc:
            # The engine reads the file's Dolby Vision record: profile 8 (the usual "DV" web release) plays its HDR10
            # layer, and only profile 5 goes to the provider's conversion. Unknown until the file is opened.
            pts -= 60
            why.append("Dolby Vision: HDR10 layer if the file has one, else converted")
        else:
            pts -= 150
            why.append("Dolby Vision without HDR10 fallback: colours may be wrong")
            video_ok = False
    elif rel.hdr and not dev.hdr:
        pts -= 40
        why.append("HDR tone-mapped on an SDR display")
    a = set(rel.audio)
    native_audio = (not a or bool(a & {"aac", "opus", "mp3", "flac"}) or ("ac3" in a and dev.ac3) or ("eac3" in a and dev.eac3)
                    or (bool(a & {"dts", "dtshd", "dtsx"}) and dev.dts) or ("truehd" in a and dev.truehd))
    c = rel.container
    hard_container = c in ("avi", "wmv", "ts", "m2ts", "mpg", "mpeg")
    mme = dev.engine != "legacy"

    if video_ok and dev.hw and v not in dev.hw and rel.resolution >= 1080:
        pts -= 40
        why.append(f"{v.upper()} decoded without hardware acceleration")

    path: Path
    if video_ok and native_audio and not hard_container:
        if c in ("mp4", "m4v", "webm"):
            path = "native"
        elif dev.mse:
            path = "remux"
        elif can_transcode:
            path, pts = "provider_transcode", pts - TRANSCODE_PENALTY
            why.append("no MSE: needs the provider's transcode")
        else:
            path, pts = "native", pts - 200
            why.append("container may not play without MSE")
    elif video_ok and mme and dev.wcodecs:
        path, pts = "mme_webcodecs", pts - 20
        why.append("audio decoded in software" if not native_audio else "container handled by MME")
    elif mme and _software_ok(v, rel.resolution, dev):
        path, pts = "mme_wasm", pts - 120
        why.append("software decoding")
        if dev.cores <= 4 and rel.resolution >= 1080:
            pts -= 60
            why.append("may overload this CPU")
    elif can_transcode:
        path, pts = "provider_transcode", pts - TRANSCODE_PENALTY
        why.append("needs the provider's transcode (slower start)")
    else:
        path, pts = ("mme_wasm" if mme else "native"), pts - 400
        why.append("likely unplayable on this device")

    if p.provider_transcoding == "prefer" and can_transcode and path in ("mme_wasm", "mme_webcodecs"):
        path = "provider_transcode"
        why.append("provider transcode preferred by settings")
    return path, pts, why


def _software_ok(codec: str, res: int, dev: DeviceProfile) -> bool:
    if codec not in ("avc", "hevc", "av1", "vp9") or dev.memGB and dev.memGB < 2:
        return False
    if res >= 2160:
        return dev.cores >= 8
    return dev.cores >= 4 or res <= 720


def annotate(items: list[dict], dev: DeviceProfile | None, p: Prefs, ctx: Ctx, runtime_min: int | None,
             media_type: str, title: str = "", drop_excluded: bool = False) -> list[dict]:
    """Every item plus its evaluation, best for this device first (stable on ties)."""
    out = []
    for it in items:
        ev = evaluate(it, dev, p, ctx, runtime_min, media_type, title)
        if drop_excluded and ev["excluded"]:
            continue
        out.append({**it, **ev})
    out.sort(key=lambda i: i["device_score"], reverse=True)
    return out


def good_enough(items: list[dict], min_res: int = 1080) -> bool:
    """A source the player can start on without waiting for slower indexers: confirmed cached, at least `min_res`
    (or the best that exists at 720p+), no 3D/cam flags (already filtered)."""
    for it in items[:5]:
        r = (it.get("release") or {}).get("resolution") or 0
        if it.get("cached") and r >= min_res:
            return True
    return False


async def context(hashes: list[str], title_key: str | None = None) -> Ctx:
    from . import recovery
    from .providers import registry, resilience
    from .rds import redis

    ps = await registry.configured()
    unhealthy = {p.name for p in ps if (await resilience.breaker_state(p.name))["open"]}
    quota = {}
    for p in ps:
        q = await redis.get(f"pv:quota:{p.name}")
        if q is not None:
            quota[p.name] = float(q)
    return Ctx(
        unhealthy=unhealthy, quota=quota,
        transcoders={p.name for p in ps if p.supports("transcoding")},
        failures=await recovery.failure_counts(hashes),
        excluded=await recovery.excluded_hashes(title_key) if title_key else set(),
        default_providers=[ps[0].name] if ps else ["torbox"],
    )
