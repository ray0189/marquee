/**
 * Diagnostics snapshot for a player's "Advanced" / "Stats for nerds" panel: one call, plain data, no UI.
 *
 *   const s = getPlaybackStats(video, session);   // session: any EngineSession (MME or legacy) or null
 *
 * Everything the browser or the engine can measure; fields that can't be measured here are null (never guessed).
 */
import type { EngineSession } from "./types";
import { measuredMbps } from "./capabilities";
import { getPreferences } from "./preferences";
import { MME_VERSION } from "./flags";

export interface PlaybackStats {
  at: number;
  /** "direct" (the browser plays the file), "mme" (fast path / FFmpeg path), "legacy" (legacy remux), "hls". */
  enginePath: string;
  engineVersion: string;
  engineChoice: string;
  backend: "mediabunny" | "libav" | null;
  container: string | null;
  video: {
    codec: string | null;
    width: number;
    height: number;
    fps: number | null;
    hdr: boolean | null;
    /** Decoder in use: "browser (hardware|software|unknown)", "webcodecs → H.264", "software (FFmpeg) → H.264". */
    decoder: string;
    /** Re-encode path: decode rate vs film frame rate; governor level (0 = full quality). */
    decodeFps: number | null;
    contentFps: number | null;
    governorLevel: number | null;
  };
  audio: {
    codec: string | null;
    /** "copy" or the codec it is converted to. */
    output: string | null;
    channels: number | null;
    /** Source layout and mixer when converted ("7.1 → stereo (wasm)"). */
    mix: string | null;
    track: string | null;
  };
  /** Stream bitrate measured from what was produced (kbit/s), per lane. */
  bitrateKbps: { video: number | null; audio: number | null };
  /** Network throughput measured on range requests (Mbit/s; FFmpeg path / last hour on this device). */
  throughputMbps: number | null;
  /** Seconds buffered ahead of the playhead: what plays (the <video>), and per SourceBuffer. */
  bufferedSeconds: { playable: number; video: number | null; audio: number | null };
  /** Bytes held ahead, MB, against each lane's cap. */
  bufferedMB: { video: number | null; audio: number | null; videoCap: number | null; audioCap: number | null };
  /** Pipeline speed (film s per wall s; < 1 cannot keep up). */
  speed: { video: number | null; audio: number | null };
  frames: { total: number | null; dropped: number | null; droppedPct: number | null };
  recoveries: number | null;
  gapsSkipped: number | null;
  holesRefilled: number | null;
  lastRecovery: string | null;
  /** JS heap of the page (Chromium only), MB. Worker and WASM heaps are not measurable from the page. */
  heapMB: number | null;
  paused: boolean;
  readyState: number;
}

const round = (x: number | null | undefined, d = 1) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);

function aheadOf(b: TimeRanges | undefined, t: number): number {
  if (!b) return 0;
  for (let i = 0; i < b.length; i++) if (t >= b.start(i) - 0.1 && t <= b.end(i)) return b.end(i) - t;
  return 0;
}

export function getPlaybackStats(video: HTMLVideoElement | null, session: EngineSession | null, opts: { path?: string } = {}): PlaybackStats {
  const st = session?.stats?.() ?? null;
  const lane = (k: string) => st?.lanes.find((l) => l.kind === k) ?? null;
  const vl = lane("video");
  const al = lane("audio");
  const q = video && typeof video.getVideoPlaybackQuality === "function" ? video.getVideoPlaybackQuality() : null;
  const a = session ? session.audios[session.audioIndex] : undefined;
  const mem = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
  const decoder = st?.transcode
    ? st.transcode.decoder === "webcodecs"
      ? "webcodecs → H.264"
      : "software (FFmpeg) → H.264"
    : `browser (${st?.decode?.hardware === "yes" ? "hardware" : st?.decode?.hardware === "no" ? "software" : st?.decode?.hardware === "likely" ? "hardware, likely" : "unknown"})`;
  const t = video?.currentTime ?? 0;
  return {
    at: Date.now(),
    enginePath: opts.path ?? (session ? session.engine : video?.currentSrc?.includes(".m3u8") ? "hls" : "direct"),
    engineVersion: MME_VERSION,
    engineChoice: getPreferences().engine,
    backend: st?.backend ?? null,
    container: session?.container || null,
    video: {
      codec: session?.videoCodecString || null,
      width: video?.videoWidth || st?.video.width || 0,
      height: video?.videoHeight || st?.video.height || 0,
      fps: round(st?.video.fps),
      hdr: st ? st.video.hdr : null,
      decoder: session ? decoder : "browser",
      decodeFps: round(st?.decodeRate?.fps),
      contentFps: round(st?.decodeRate?.contentFps),
      governorLevel: st?.decodeRate ? st.decodeRate.level : null,
    },
    audio: {
      codec: a?.codec ?? null,
      output: a ? (a.copy ? "copy" : a.out) : null,
      channels: a?.channels ?? null,
      mix: st?.audioMix ? `${st.audioMix.layout} → stereo (${st.audioMix.impl})` : null,
      track: a?.label ?? null,
    },
    bitrateKbps: { video: vl ? round((vl.rateKBps * 8 * 1024) / 1000, 0) : null, audio: al ? round((al.rateKBps * 8 * 1024) / 1000, 0) : null },
    throughputMbps: round(st?.network?.measuredMbps ?? measuredMbps()),
    bufferedSeconds: { playable: round(aheadOf(video?.buffered, t)) ?? 0, video: round(vl?.ahead), audio: round(al?.ahead) },
    bufferedMB: { video: round(vl?.bytesAheadMB), audio: round(al?.bytesAheadMB), videoCap: round(vl?.capMB, 0), audioCap: round(al?.capMB, 0) },
    speed: { video: round(vl?.speed, 2) || null, audio: round(al?.speed, 2) || null },
    frames: { total: q?.totalVideoFrames ?? null, dropped: q?.droppedVideoFrames ?? null, droppedPct: q && q.totalVideoFrames ? round((100 * q.droppedVideoFrames) / q.totalVideoFrames, 2) : null },
    recoveries: st?.recoveries ?? null,
    gapsSkipped: st?.gapsSkipped ?? null,
    holesRefilled: st?.holesRefilled ?? null,
    lastRecovery: st?.lastRecovery || null,
    heapMB: mem ? round(mem.usedJSHeapSize / 1048576) : null,
    paused: video?.paused ?? true,
    readyState: video?.readyState ?? 0,
  };
}
