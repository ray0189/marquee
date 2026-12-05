/**
 * Adapter to the smart-playback endpoints, with feature detection.
 *
 * The back-end layer that adds them is being built in parallel. Until it is merged each call answers 404, which
 * is remembered for the page's lifetime and the caller falls back to today's behaviour:
 *
 *   GET  /api/playback/defaults  -> SERVER_DEFAULTS (same values as api/app/advanced.py)
 *   POST /api/playback/plan      -> null: Watch.tsx orders the SSE list itself (rank.ts + quality.ts)
 *   POST /api/playback/failure   -> no-op (stalls still go to the existing /api/diag/stall)
 *   POST /api/playback/refresh   -> POST /api/play again for the same source and mode
 *
 * REWIRE after the providers merge: check the request/response shapes below against the merged routes
 * (docs/progress/player-ui.md lists each function).
 */
import { api, ApiError, post } from "../../api";
import type { PlayResult } from "../../types";
import { device } from "../device";
import { remuxSupported } from "../remux";
import { capFor } from "./quality";
import { SERVER_DEFAULTS, type CapabilityProfile, type DevicePrefs, type FailureReport, type PlanRequest, type PlanResponse, type PlaybackDefaults } from "./contracts";
import { mmeEnabled } from "@marquee/mme/flags";
import { getCapabilityProfile, getEngineCaps, type CapabilityProfile as SdkProfile, type EngineCaps } from "@marquee/mme/capabilities";

type Feature = "defaults" | "plan" | "failure" | "refresh";
const missing = new Set<Feature>();
export const endpointAvailable = (f: Feature) => !missing.has(f);

/** A route that doesn't exist (yet): FastAPI's plain 404/405, not a structured error from a real handler. */
const isMissingRoute = (e: unknown) => e instanceof ApiError && (e.status === 404 || e.status === 405 || e.status === 501) && e.code === "ERROR";

async function call<T>(f: Feature, run: () => Promise<T>): Promise<T | null> {
  if (missing.has(f)) return null;
  try {
    return await run();
  } catch (e) {
    if (isMissingRoute(e)) {
      missing.add(f);
      return null;
    }
    throw e;
  }
}

export async function fetchDefaults(): Promise<PlaybackDefaults> {
  try {
    const d = await call("defaults", () => api<Partial<PlaybackDefaults>>("/api/playback/defaults"));
    return { ...SERVER_DEFAULTS, ...(d && typeof d === "object" ? d : {}) };
  } catch {
    return SERVER_DEFAULTS;
  }
}

let engineCaps: EngineCaps | null = null;
let capsAsked = false;
/** Start measuring engine capabilities (async; used by the next profile). Called when the watch page opens. */
export function primeCapabilities(): void {
  if (capsAsked) return;
  capsAsked = true;
  void getEngineCaps()
    .then((c) => (engineCaps = c))
    .catch(() => undefined);
  void getCapabilityProfile()
    .then((p) => (sdkProfile = p))
    .catch(() => undefined);
}
let sdkProfile: SdkProfile | null = null;

/** What this device can do plus the viewer's playback preferences. REWIRE: the MME SDK's capability profile. */
export function capabilityProfile(prefs: DevicePrefs): CapabilityProfile {
  primeCapabilities();
  const d = device();
  const g = globalThis as unknown as { ManagedMediaSource?: unknown };
  return {
    version: 1,
    os: d.os,
    kind: d.kind,
    browser: d.browser,
    mse: d.mse,
    managedMse: !!g.ManagedMediaSource,
    nativeHls: d.nativeHls,
    video: { hevc: d.hevc, av1: d.av1, hdr: d.hdr, maxRes: d.maxRes },
    audio: { ...d.audio },
    saveData: d.saveData,
    remux: remuxSupported(),
    engine: engineCaps ? { mme: mmeEnabled(), webcodecs: engineCaps.webcodecs, cores: engineCaps.cores, memoryGB: engineCaps.memoryGB } : null,
    prefs: {
      quality: prefs.quality,
      maxRes: capFor(prefs.quality, prefs.resolution, d.maxRes),
      maxBitrateMbps: prefs.maxBitrateMbps,
      hardwareAcceleration: prefs.hardwareAcceleration,
      softwareDecoding: prefs.softwareDecoding,
      hdrToSdr: prefs.hdrToSdr,
      downmix: prefs.downmix,
      providerTranscoding: prefs.providerTranscoding,
    },
  };
}

/** The compact device profile the back end ranks with (api/app/smart.py DeviceProfile; unknown keys ignored). */
/** The SDK reports per-codec detail ({mse, webcodecs, hardware}, {native, engine}); the server's DeviceProfile wants
 * flat "the browser plays it natively" flags plus the hardware-decoded list. What MME can decode itself is carried by
 * `engine` and `wcodecs`, which the server already uses to choose the MME path. */
export function serverProfile(p: SdkProfile): Record<string, unknown> {
  const videos = { avc: p.h264, hevc: p.hevc, vp9: p.vp9, av1: p.av1 } as const;
  return {
    maxRes: p.maxRes,
    hdr: p.hdr,
    dv: p.dv,
    hevc: !!p.hevc?.mse,
    av1: !!p.av1?.mse,
    vp9: !!p.vp9?.mse,
    ac3: !!p.ac3?.native,
    eac3: !!p.eac3?.native,
    dts: !!p.dts?.native,
    truehd: !!p.truehd?.native,
    mse: p.mse || p.mms,
    wcodecs: p.wcodecs,
    hw: Object.entries(videos).filter(([, v]) => v?.hardware).map(([k]) => k),
    cores: Math.max(1, Math.min(128, p.cores || 4)),
    memGB: p.memGB ?? undefined,
    downlinkMbps: p.downlinkMbps ?? undefined,
    measuredMbps: p.measuredMbps ?? undefined,
  };
}

export function deviceProfile(c: CapabilityProfile): Record<string, unknown> {
  const nav = navigator as Navigator & { connection?: { downlink?: number } };
  const engine = c.engine ? (c.engine.mme ? "mme" : "legacy") : "auto";
  // The MME SDK's measured profile (MediaCapabilities, WebCodecs, MSE probes) when it's ready.
  if (sdkProfile) return { ...serverProfile(sdkProfile), engine };
  return {
    maxRes: c.video.maxRes,
    hdr: c.video.hdr,
    hevc: c.video.hevc,
    av1: c.video.av1,
    ac3: !!c.audio.ac3,
    eac3: !!c.audio.eac3,
    dts: !!c.audio.dts,
    truehd: !!c.audio.truehd,
    mse: c.mse || c.managedMse,
    wcodecs: !!c.engine?.webcodecs,
    cores: c.engine?.cores,
    memGB: c.engine?.memoryGB ?? undefined,
    downlinkMbps: nav.connection?.downlink,
    engine: c.engine ? (c.engine.mme ? "mme" : "legacy") : "auto",
  };
}

interface ServerPlan extends Partial<PlanResponse> {
  candidates?: { hash: string }[];
}

/** Server-side order for this device, or null (endpoint missing, error, or nothing usable): use the local order. */
export async function planSources(req: PlanRequest, timeoutMs = 3000): Promise<string[] | null> {
  try {
    const p = req.capabilities.prefs;
    const body = {
      media_type: req.media_type,
      tmdb_id: req.tmdb_id,
      season: req.season,
      episode: req.episode,
      device: deviceProfile(req.capabilities),
      prefs: { quality_mode: p.quality, max_resolution: p.maxRes, max_bitrate_mbps: p.maxBitrateMbps, provider_transcoding: p.providerTranscoding },
      limit: 30,
    };
    const res = await Promise.race([
      call("plan", () => post<ServerPlan>("/api/playback/plan", body)),
      new Promise<null>((r) => setTimeout(() => r(null), timeoutMs)),
    ]);
    const raw: unknown[] = Array.isArray(res?.candidates) ? res!.candidates : Array.isArray(res?.ordered) ? res!.ordered : [];
    const list = raw.map((o) => (typeof o === "string" ? o : (o as { hash?: string })?.hash)).filter((h): h is string => typeof h === "string");
    const known = new Set(req.candidates);
    const skip = new Set(req.exclude);
    const ordered = list.filter((h) => known.has(h) && !skip.has(h)); // never play something the SSE list didn't offer
    return ordered.length ? ordered : null;
  } catch {
    return null;
  }
}

// One id per playback session (page view of a title), so the server's ladder can spot loops across reports.
const sessionId = `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
const KIND: Partial<Record<FailureReport["error_class"], string>> = {
  expired: "url_expired",
  network: "network_interrupt",
  decode: "decoder_error",
  unsupported: "unsupported_format",
  stall: "persistent_buffering",
  start_timeout: "upstream_failure",
  no_audio: "missing_audio",
  overload: "software_decode_overload",
  unknown: "upstream_failure",
};

/** Fire-and-forget report to the server (exclusions, admin counters). The client-side ladder decides what to do. */
export function reportFailure(r: FailureReport): void {
  const kind = KIND[r.error_class];
  if (!kind || missing.has("failure")) return; // "aborted": not a failure
  const body = {
    session_id: sessionId,
    media_type: r.media_type,
    tmdb_id: r.tmdb_id,
    season: r.season,
    episode: r.episode,
    hash: r.hash,
    provider: r.provider,
    kind,
    position: Math.max(0, r.position || 0),
    engine: r.mode === "remux" || r.mode === "direct" ? "native" : r.mode === "mme" ? "mme" : undefined,
    path: r.mode === "hls" ? "provider_transcode" : r.mode === "remux" ? "remux" : r.mode === "direct" ? "native" : undefined,
  };
  void call("failure", () => post<unknown>("/api/playback/failure", body)).catch(() => undefined);
}

const ACTION: Record<string, string> = {
  recover: "recover_session",
  refresh: "refresh_url",
  reconnect: "reconnect",
  engine: "alt_engine",
  transcode: "provider_transcode",
  source: "next_source",
  quality: "lower_quality",
};

/** Playback is going again after a recovery step (admin Monitor counter). */
export function reportRecovered(step: string): void {
  const action = ACTION[step];
  if (!action || missing.has("failure")) return;
  void post<unknown>("/api/playback/recovered", { action }).catch(() => undefined);
}

export interface PlayArgs {
  media_type: "movie" | "tv";
  tmdb_id: number;
  hash: string;
  season: number | null;
  episode: number | null;
  mode: "direct" | "hls";
  audio_index?: number;
}

/** A fresh link for the same source (signed URLs expire). */
export async function refreshPlay(a: PlayArgs): Promise<PlayResult> {
  const r = await call("refresh", () => post<PlayResult>("/api/playback/refresh", a));
  return r && typeof r.url === "string" ? r : post<PlayResult>("/api/play", a);
}
