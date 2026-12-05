/**
 * Typed contracts between the player UI and the playback back end / MME SDK.
 *
 * Two pieces of work are landing in parallel with this UI: a back-end smart-playback layer (plan / failure /
 * refresh endpoints, device-aware ranking) and an MME SDK upgrade (capability profile, typed preferences,
 * diagnostics snapshot, subtitle API). Everything the UI needs from them goes through the small adapter modules
 * in this folder, against the types below, so that rewiring after those merges touches only the adapters.
 * See docs/progress/player-ui.md ("Rewire after merge") for the exact list.
 */

/** Mirrors api/app/advanced.py PlaybackDefaults (GET /api/playback/defaults). Keep the two in step. */
export interface PlaybackDefaults {
  default_engine: EngineChoice;
  auto_source: boolean;
  auto_switch: boolean;
  quality_mode: QualityMode;
  max_resolution: number;
  max_bitrate_mbps: number; // 0 = no cap
  preferred_audio_language: string;
  subtitles_default: "off" | "auto" | "forced" | "always";
  adaptive_buffering: boolean;
  max_retries: number;
  provider_transcoding: "never" | "fallback" | "prefer";
  hardware_acceleration: "auto" | "prefer" | "avoid";
  diagnostics: boolean;
}

export type EngineChoice = "auto" | "mme" | "legacy";
export type QualityMode = "auto" | "max" | "balanced" | "data_saver";

export const SERVER_DEFAULTS: PlaybackDefaults = {
  default_engine: "auto",
  auto_source: true,
  auto_switch: true,
  quality_mode: "auto",
  max_resolution: 2160,
  max_bitrate_mbps: 0,
  preferred_audio_language: "en",
  subtitles_default: "auto",
  adaptive_buffering: true,
  max_retries: 3,
  provider_transcoding: "fallback",
  hardware_acceleration: "auto",
  diagnostics: false,
};

export type SubSize = "small" | "medium" | "large" | "xlarge";
export type SubColour = "white" | "yellow" | "cyan";
export type SubBackground = "none" | "shadow" | "box";
export type SubPosition = "bottom" | "raised" | "top";

/** What this browser/device remembers (localStorage, see prefs.ts). Starts from PlaybackDefaults. */
export interface DevicePrefs {
  engine: EngineChoice;
  autoSource: boolean;
  autoSwitch: boolean;
  quality: QualityMode;
  /** Explicit resolution cap chosen in the menu (null = follow `quality`). */
  resolution: number | null;
  maxBitrateMbps: number;
  audioLanguage: string;
  subtitles: PlaybackDefaults["subtitles_default"];
  /** Last subtitle language the viewer picked (two letters), or null for off. */
  subtitleLanguage: string | null;
  subStyle: { size: SubSize; colour: SubColour; background: SubBackground; position: SubPosition };
  speed: number;
  maxRetries: number;
  providerTranscoding: PlaybackDefaults["provider_transcoding"];
  // Advanced
  buffering: "auto" | "conservative" | "aggressive";
  bufferSeconds: number; // 0 = automatic
  hardwareAcceleration: PlaybackDefaults["hardware_acceleration"];
  softwareDecoding: boolean; // force software decode (MME libav path) when the SDK supports it
  hdrToSdr: "auto" | "prefer_sdr" | "never";
  downmix: "auto" | "stereo";
  showDiagnostics: boolean;
}

/** Device capability profile sent with a plan request (MME SDK will export the authoritative version). */
export interface CapabilityProfile {
  version: 1;
  os: string;
  kind: string;
  browser: string;
  mse: boolean;
  managedMse: boolean;
  nativeHls: boolean;
  video: { hevc: boolean; av1: boolean; hdr: boolean; maxRes: number };
  audio: Record<string, boolean>;
  saveData: boolean;
  remux: boolean;
  engine: { mme: boolean; webcodecs: boolean; cores: number; memoryGB: number | null } | null;
  prefs: { quality: QualityMode; maxRes: number; maxBitrateMbps: number; hardwareAcceleration: string; softwareDecoding: boolean; hdrToSdr: string; downmix: string; providerTranscoding: string };
}

export interface PlanRequest {
  media_type: "movie" | "tv";
  tmdb_id: number;
  season: number | null;
  episode: number | null;
  capabilities: CapabilityProfile;
  /** Hashes the client already knows (from the SSE list), best first by the browser's own ranking. */
  candidates: string[];
  /** Hashes that failed recently on this device (temporary exclusion). */
  exclude: string[];
}

/** POST /api/playback/plan response (tolerantly parsed: unknown fields are ignored). */
export interface PlanResponse {
  /** Best first. */
  ordered: { hash: string; path?: "direct" | "remux" | "hls"; reason?: string }[];
}

export interface FailureReport {
  media_type: "movie" | "tv";
  tmdb_id: number;
  season: number | null;
  episode: number | null;
  hash: string;
  mode: string;
  error_class: ErrorClass;
  step: RecoveryStep | "none";
  detail: string; // sanitised, short
  position: number;
  provider?: string;
}

/** Classified playback failure (classify.ts). */
export type ErrorClass =
  | "expired" // 403/410 on the media URL: signed link timed out
  | "network" // connection dropped / fetch failed
  | "decode" // MediaError DECODE, engine decode failure
  | "unsupported" // MediaError SRC_NOT_SUPPORTED, container/codec rejected
  | "stall" // persistent buffering while not seeking/paused
  | "start_timeout" // never produced a frame
  | "no_audio" // direct play with no decoded audio
  | "overload" // software decode can't keep up (dropped-frame ratio)
  | "aborted" // user/navigation abort: never recover
  | "unknown";

/** One rung of the client-side recovery ladder (recovery.ts). */
export type RecoveryStep =
  | "recover" // nudge / re-seek the current session in place
  | "refresh" // ask for a fresh URL for the same source
  | "reconnect" // reload the same URL after a short backoff
  | "engine" // another engine/path on this device (direct -> remux, MME -> legacy)
  | "transcode" // provider transcode (existing "hls" mode)
  | "source" // next source
  | "quality"; // next source at a lower resolution
