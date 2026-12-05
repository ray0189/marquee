/** Messages between MmeSession (main thread) and the pipeline worker. */
export type LaneKind = "video" | "audio";

/** An embedded subtitle stream (libav backend). */
export interface ProbeSubtitle {
  /** Position in the file's subtitle list (what `selectSubtitle` / `sub` messages use). */
  track: number;
  /** FFmpeg codec name: ass, ssa, subrip, webvtt, mov_text, hdmv_pgs_subtitle, dvd_subtitle, dvb_subtitle, ... */
  codec: string;
  lang: string;
  name: string;
  /** ASS/SSA script header (styles), from the stream's extradata. */
  header?: string;
  forced: boolean;
}

export interface ProbeAudio {
  codec: string;
  cps: string;
  name: string;
  lang: string;
  channels: number;
}

export type ToWorker =
  | {
      t: "open";
      src: string | Blob;
      backend?: "mediabunny" | "libav";
      aacMse?: boolean;
      flacMse?: boolean;
      copyVideo?: string[];
      /** Read cache for the network reader (bytes; from the device's memory budget). */
      cacheBytes?: number;
      /** Read-ahead on the local disk (OPFS), bytes; 0 or absent = off. */
      diskCacheBytes?: number;
      /** WebCodecs hint for the re-encode path. */
      hw?: "prefer-hardware" | "prefer-software";
      /** Don't use WebCodecs decoding: FFmpeg software only (preference softwareDecode = "always"). */
      softwareOnly?: boolean;
      /** Tone map HDR on the re-encode path (preference hdrToSdr != "never"). */
      toneMap?: boolean;
    }
  /** Software-decode governor step: applied from the next run (the session restarts the lanes right after). */
  | { t: "tune"; skipLoopFilter: string; height: number }
  /** Disk read-ahead allowed (paused a long time, or the OS asked to stop streaming: false). */
  | { t: "prefetch"; run: boolean }
  | { t: "prepare"; copyable: boolean[]; aacMse: boolean; flacMse: boolean }
  | { t: "start"; lane: "video"; gen: number; at: number; dovi?: "box" | "dvh1" }
  | { t: "start"; lane: "audio"; gen: number; at: number; audioIndex: number; copy: boolean; duration: number }
  /** budget: bytes the lane may still send before the next pace message (the main thread's byte cap). */
  | { t: "pace"; lane: LaneKind; gen: number; run: boolean; budget?: number }
  | { t: "ack"; lane: LaneKind; gen: number; bytes: number } // appended: frees flow-control credit
  | { t: "config"; maxInflight: number; trace: boolean; downmix?: { protect: "limiter" | "normalize" | "none"; lfe: number } }
  | { t: "stop"; lane: LaneKind }
  | { t: "fault"; lane: LaneKind; message: string } // testing: make the lane fail with this message
  | { t: "warm" } // load mediabunny now, before the first play
  | { t: "reset" } // forget the file but keep loaded code (decoders), so the worker can be reused
  | { t: "dispose" };

export type ToMain =
  | { t: "probe"; ok: false; reason: string }
  | {
      t: "probe";
      ok: true;
      codec: string;
      container: string;
      duration: number;
      width: number;
      height: number;
      fps: number;
      hdr: boolean;
      audio: ProbeAudio[];
      ms: number;
      /** Time spent in each open step (ms) and the range requests made, for diagnostics. */
      phases?: Record<string, number>;
      /** Dolby Vision configuration found in the file (profile, level, base-layer compatibility). */
      dovi?: { profile: number; level: number; compat: number; bl: boolean; el: boolean };
      /** "libav": demuxed by FFmpeg; video copied (copyVideo) or decoded and re-encoded to H.264 (transcode). */
      backend?: "mediabunny" | "libav";
      transcode?: { from: string; decoder: "webcodecs" | "software" };
      subtitles?: ProbeSubtitle[];
      /** Fonts attached to the file (Matroska attachments), for styled ASS subtitles. */
      fonts?: ArrayBuffer[];
      encoder?: "aac" | "flac" | null;
    }
  | { t: "prepared"; decodable: boolean[]; encoder: "aac" | "flac" | null }
  /** Frame rate measured from the first packets the video lane read (sent once, after the probe). */
  | { t: "fps"; fps: number }
  | { t: "started"; lane: LaneKind; gen: number; offset: number }
  | { t: "chunk"; lane: LaneKind; gen: number; data: ArrayBuffer; until: number }
  | { t: "done"; lane: LaneKind; gen: number }
  | { t: "stopped"; lane: LaneKind }
  | { t: "reset-done" }
  /** The converted audio track's source layout and which mixer turned it into stereo (diagnostics). */
  | { t: "audio-layout"; layout: string; channels: number; impl: "wasm" | "js" }
  /** Decode speed of the software/WebCodecs video path (FFmpeg backend): frames decoded per second of wall time
   *  vs the film's frame rate, and the output height in use. */
  | { t: "decode-rate"; fps: number; contentFps: number; height: number }
  /** Network throughput measured by the FFmpeg path's range reader (bits per second) and its cache use. */
  | { t: "net"; bps: number; cachedBytes: number }
  | { t: "trace"; msg: string }
  /** Disk read-ahead state, every 2 s while it exists. */
  | { t: "cache"; stats: import("./disk-cache").CacheStats }
  | { t: "sub"; track: number; start: number; end: number; data: ArrayBuffer; text?: string } // worker trace lines (shown with ?mme_diag=1)
  | { t: "error"; lane: LaneKind | null; gen: number; message: string };
