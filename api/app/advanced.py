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
