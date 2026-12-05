"""Advanced, admin-configurable runtime settings (shared contract between playback, providers and admin).

Stored as one JSON document under the settings key "advanced". Every field has a safe default, so a database
without the key behaves exactly like before. Validation is server-side (pydantic). `RESTART_REQUIRED` lists the
fields that only take effect after the API/worker restart; everything else applies within ~20 s (settings cache).
"""

from typing import Literal

from pydantic import BaseModel, Field

from . import settings_store as store

QualityMode = Literal["auto", "max", "balanced", "data_saver"]
Engine = Literal["auto", "mme", "legacy"]


class PlaybackDefaults(BaseModel):
    """Defaults viewers inherit (each device may override its own in the player settings)."""

    default_engine: Engine = "auto"
    auto_source: bool = True  # pick the best source automatically when Play is pressed
    auto_switch: bool = True  # switch source automatically when playback genuinely fails
    quality_mode: QualityMode = "auto"
    max_resolution: int = Field(2160, ge=360, le=4320)
    max_bitrate_mbps: float = Field(0, ge=0, le=500)  # 0 = no cap
    preferred_audio_language: str = Field("en", max_length=8)
    subtitles_default: Literal["off", "auto", "forced", "always"] = "auto"
    adaptive_buffering: bool = True
    max_retries: int = Field(3, ge=0, le=10)
    provider_transcoding: Literal["never", "fallback", "prefer"] = "fallback"
    hardware_acceleration: Literal["auto", "prefer", "avoid"] = "auto"
    diagnostics: bool = False  # show the diagnostics section to viewers by default


class Runtime(BaseModel):
    api_concurrency: int = Field(16, ge=1, le=128)  # outbound provider/indexer requests in flight per process
    worker_concurrency: int = Field(2, ge=1, le=16)
    discovery_timeout_s: float = Field(12, ge=3, le=60)
    good_enough_wait_s: float = Field(4, ge=0, le=30)  # stop waiting on slow indexers once a good source exists
    stream_cache_minutes: int = Field(120, ge=1, le=1440)
    metadata_cache_minutes: int = Field(60, ge=1, le=1440)
    library_sync_minutes: int = Field(5, ge=2, le=1440)  # worker: provider library re-index interval
    search_ingest_hours: int = Field(24, ge=6, le=168)  # worker: TMDB -> Meilisearch catalogue refresh interval


class Advanced(BaseModel):
    playback: PlaybackDefaults = PlaybackDefaults()
    runtime: Runtime = Runtime()


RESTART_REQUIRED = {"runtime.worker_concurrency"}
KEY = "advanced"


async def get() -> Advanced:
    raw = await store.get(KEY)
    try:
        return Advanced(**(raw or {}))
    except Exception:  # noqa: BLE001  (a stored value from a newer/older version: fall back to defaults)
        return Advanced()


async def put(value: Advanced) -> None:
    await store.put(KEY, value.model_dump())


async def reset() -> Advanced:
    await store.remove(KEY)
    return Advanced()


SECTIONS = {"playback": PlaybackDefaults, "runtime": Runtime}

# Labels and tooltips for the admin panel. Ranges, defaults and choices come from the pydantic models themselves
# (see field_metadata), so the client mirrors the server's validation without a second copy of the numbers.
META: dict[str, tuple[str, str]] = {
    "playback.default_engine": ("Default playback engine", "Which player engine new devices start with. Auto picks per title and browser; MME is the in-browser media engine; Legacy is the plain browser/HLS player."),
    "playback.auto_source": ("Automatic source detection", "When Play is pressed, pick the best available source automatically instead of showing the list."),
    "playback.auto_switch": ("Automatic source switching", "If playback genuinely fails (not a short stall), switch to the next good source automatically."),
    "playback.quality_mode": ("Default quality mode", "Auto adapts to the device; Max always prefers the highest quality; Balanced caps quality for smoother playback; Data saver prefers small files."),
    "playback.max_resolution": ("Maximum resolution", "Sources above this vertical resolution are not chosen automatically (viewers can still pick them)."),
    "playback.max_bitrate_mbps": ("Maximum bitrate", "Upper bound for automatically chosen sources, in Mbit/s. 0 means no cap."),
    "playback.preferred_audio_language": ("Preferred audio language", "ISO 639-1 code (for example en, fr, ja) used to pick the audio track."),
    "playback.subtitles_default": ("Default subtitle behaviour", "Off: never on by default. Auto: on when the audio isn't in the viewer's language. Forced: only forced (foreign-parts) tracks. Always: always on."),
    "playback.adaptive_buffering": ("Adaptive buffering", "Grow the playback buffer on slow or unstable connections, shrink it on fast ones."),
    "playback.max_retries": ("Maximum retry count", "How many times a failing stream is retried before giving up or switching source."),
    "playback.provider_transcoding": ("Provider-side transcoding", "Whether the provider's own transcoder may be used. The Marquee server never transcodes."),
    "playback.hardware_acceleration": ("Hardware acceleration", "Preference passed to the browser's decoders. Avoid can help on devices with buggy hardware decoders."),
    "playback.diagnostics": ("Diagnostics", "Show the playback diagnostics section to viewers by default."),
    "runtime.api_concurrency": ("API request concurrency", "Outbound provider and indexer requests in flight per API process. Lower is gentler on a 1 vCPU server."),
    "runtime.worker_concurrency": ("Background worker concurrency", "Parallel jobs in the background worker (catalogue ingest). Read when the worker starts."),
    "runtime.discovery_timeout_s": ("Source discovery timeout", "Longest time to wait for indexers when looking for sources, in seconds."),
    "runtime.good_enough_wait_s": ("Good-enough wait", "Once a good source has been found, stop waiting for slow indexers after this many seconds."),
    "runtime.stream_cache_minutes": ("Source list cache", "How long a title's list of sources is reused before indexers are asked again, in minutes."),
    "runtime.metadata_cache_minutes": ("Metadata cache", "How long TMDB catalogue answers (titles, artwork, episode lists) are cached, in minutes."),
    "runtime.library_sync_minutes": ("Library sync interval", "How often the worker re-reads the provider library, in minutes."),
    "runtime.search_ingest_hours": ("Search catalogue refresh", "How often the worker refreshes the local search index from TMDB, in hours."),
}

UNITS = {
    "playback.max_resolution": "p", "playback.max_bitrate_mbps": "Mbit/s", "runtime.discovery_timeout_s": "s",
    "runtime.good_enough_wait_s": "s", "runtime.stream_cache_minutes": "min", "runtime.metadata_cache_minutes": "min",
    "runtime.library_sync_minutes": "min", "runtime.search_ingest_hours": "h",
}


def field_metadata() -> dict:
    """Per-field label, help, type, default, choices and range, derived from the models (single source of truth)."""
    out: dict = {}
    for section, model in SECTIONS.items():
        props = model.model_json_schema().get("properties", {})
        fields = []
        for name, info in model.model_fields.items():
            path = f"{section}.{name}"
            p = props.get(name, {})
            label, help_ = META.get(path, (name.replace("_", " ").capitalize(), ""))
            f = {
                "key": name, "path": path, "label": label, "help": help_, "default": info.default,
                "type": {"boolean": "bool", "integer": "int", "number": "float", "string": "str"}.get(p.get("type", ""), "str"),
                "restart_required": path in RESTART_REQUIRED, "unit": UNITS.get(path, ""),
            }
            if "enum" in p:
                f["type"], f["choices"] = "choice", p["enum"]
            for k_json, k_out in (("minimum", "min"), ("maximum", "max"), ("maxLength", "max_length")):
                if k_json in p:
                    f[k_out] = p[k_json]
            fields.append(f)
        out[section] = fields
    return out


def changed_paths(old: Advanced, new: Advanced) -> list[str]:
    a, b = old.model_dump(), new.model_dump()
    return sorted(f"{s}.{k}" for s in b for k in b[s] if a.get(s, {}).get(k) != b[s][k])


async def reset_section(section: str) -> Advanced:
    cur = await get()
    if section == "playback":
        cur.playback = PlaybackDefaults()
    elif section == "runtime":
        cur.runtime = Runtime()
    else:
        raise KeyError(section)
    await put(cur)
    return cur
