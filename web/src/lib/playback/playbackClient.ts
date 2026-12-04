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
import { getEngineCaps, type EngineCaps } from "@marquee/mme/capabilities";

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
}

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

/** Server-side order for this device, or null (endpoint missing, error, or nothing usable): use the local order. */
export async function planSources(req: PlanRequest, timeoutMs = 3000): Promise<string[] | null> {
  try {
    const res = await Promise.race([
      call("plan", () => post<PlanResponse>("/api/playback/plan", req)),
      new Promise<null>((r) => setTimeout(() => r(null), timeoutMs)),
    ]);
    const list = Array.isArray(res?.ordered) ? res!.ordered.map((o) => (typeof o === "string" ? o : o?.hash)).filter((h): h is string => typeof h === "string") : [];
    const known = new Set(req.candidates);
    const ordered = list.filter((h) => known.has(h)); // never play something the SSE list didn't offer
    return ordered.length ? ordered : null;
  } catch {
    return null;
  }
}

/** Fire-and-forget. Detail is sanitised by the caller (no URLs). */
export function reportFailure(r: FailureReport): void {
  if (missing.has("failure")) return;
  void call("failure", () => post<unknown>("/api/playback/failure", r)).catch(() => undefined);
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
