/**
 * Classify a playback problem into one ErrorClass, and decide whether it is serious enough to act on.
 * Pure: no DOM access, so it is unit-tested (see __tests__/classify.test.ts).
 */
import type { ErrorClass } from "./contracts";

export type Signal =
  /** HTMLMediaElement.error / Vidstack onError: code 1 aborted, 2 network, 3 decode, 4 src not supported. */
  | { kind: "media"; code?: number; message?: string; status?: number }
  /** An HTTP status seen while fetching media (engine fetch, HLS fragment, /api/play). */
  | { kind: "http"; status: number }
  /** A buffering spell, sampled by the stall watchdog. */
  | { kind: "stall"; seconds: number; seeking: boolean; paused: boolean; online: boolean; hidden?: boolean }
  /** Never produced a first frame. */
  | { kind: "start_timeout"; seconds: number; bytesArriving: boolean }
  /** Direct play with no decoded audio (Chromium's webkitAudioDecodedByteCount). */
  | { kind: "no_audio" }
  /** Dropped-frame ratio over a sampling window (getVideoPlaybackQuality deltas). */
  | { kind: "frames"; dropped: number; total: number; hidden?: boolean }
  /** An engine (remux / MME) error object or message. */
  | { kind: "engine"; message: string };

export interface Verdict {
  cls: ErrorClass;
  /** false = note it, but don't change anything (normal seeking, pause, a brief blip, a background tab). */
  act: boolean;
  detail: string;
}

/** Thresholds (seconds / ratios). Exported so the player and tests use the same numbers. */
export const STALL_ACT_S = 12; // continuous buffering while playing, not seeking, not paused
export const STALL_OFFLINE_GRACE_S = 30; // offline: wait for the network to come back first
export const DROP_RATIO = 0.25; // a quarter of frames dropped...
export const DROP_MIN_FRAMES = 240; // ...over at least ~10 s of 24 fps video

const has = (s: string | undefined, re: RegExp) => !!s && re.test(s);

export function classify(sig: Signal): Verdict {
  switch (sig.kind) {
    case "http": {
      const s = sig.status;
      if (s === 403 || s === 410) return { cls: "expired", act: true, detail: `HTTP ${s}` };
      if (s === 404) return { cls: "expired", act: true, detail: "HTTP 404" }; // provider dropped the link
      if (s === 0 || s === 408 || s === 429 || s >= 500) return { cls: "network", act: true, detail: `HTTP ${s || "network"}` };
      return { cls: "unknown", act: true, detail: `HTTP ${s}` };
    }
    case "media": {
      if (sig.status) return classify({ kind: "http", status: sig.status });
      const m = sig.message ?? "";
      if (has(m, /\b(403|410)\b|forbidden|expired/i)) return { cls: "expired", act: true, detail: m.slice(0, 120) };
      switch (sig.code) {
        case 1:
          return { cls: "aborted", act: false, detail: "aborted" };
        case 2:
          return { cls: "network", act: true, detail: m.slice(0, 120) || "network error" };
        case 3:
          return { cls: "decode", act: true, detail: m.slice(0, 120) || "decode error" };
        case 4:
          return { cls: "unsupported", act: true, detail: m.slice(0, 120) || "format not supported" };
      }
      if (has(m, /decode|PIPELINE_ERROR_DECODE|bufferAppendError/i)) return { cls: "decode", act: true, detail: m.slice(0, 120) };
      if (has(m, /network|fetch|load|timeout|manifest|frag/i)) return { cls: "network", act: true, detail: m.slice(0, 120) };
      if (has(m, /not supported|unsupported|codec/i)) return { cls: "unsupported", act: true, detail: m.slice(0, 120) };
      return { cls: "unknown", act: true, detail: m.slice(0, 120) || "unknown error" };
    }
    case "stall": {
      const d = `stalled ${sig.seconds.toFixed(0)} s`;
      if (sig.seeking || sig.paused || sig.hidden) return { cls: "stall", act: false, detail: d };
      if (!sig.online) return { cls: "network", act: sig.seconds >= STALL_OFFLINE_GRACE_S, detail: `${d} (offline)` };
      return { cls: "stall", act: sig.seconds >= STALL_ACT_S, detail: d };
    }
    case "start_timeout":
      // A remux still receiving bytes is slow, not stuck.
      return { cls: "start_timeout", act: !sig.bytesArriving, detail: `no first frame after ${sig.seconds.toFixed(0)} s` };
    case "no_audio":
      return { cls: "no_audio", act: true, detail: "no sound decoded" };
    case "frames": {
      const ratio = sig.total > 0 ? sig.dropped / sig.total : 0;
      const act = !sig.hidden && sig.total >= DROP_MIN_FRAMES && ratio >= DROP_RATIO;
      return { cls: "overload", act, detail: `${Math.round(ratio * 100)}% frames dropped` };
    }
    case "engine": {
      const m = sig.message;
      if (has(m, /\b(403|410)\b|forbidden|expired/i)) return { cls: "expired", act: true, detail: m.slice(0, 120) };
      if (has(m, /abort/i)) return { cls: "aborted", act: false, detail: "aborted" };
      if (has(m, /quota|SourceBuffer is full/i)) return { cls: "stall", act: true, detail: m.slice(0, 120) };
      if (has(m, /network|fetch|timed? ?out|load failed|ECONN/i)) return { cls: "network", act: true, detail: m.slice(0, 120) };
      if (has(m, /decode|codec|unsupported|not supported/i)) return { cls: "decode", act: true, detail: m.slice(0, 120) };
      return { cls: "unknown", act: true, detail: m.slice(0, 120) };
    }
  }
}
