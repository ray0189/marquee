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
  | { t: "open"; src: string | Blob; backend?: "mediabunny" | "libav"; aacMse?: boolean; flacMse?: boolean; copyVideo?: string[] }
  | { t: "prepare"; copyable: boolean[]; aacMse: boolean; flacMse: boolean }
  | { t: "start"; lane: "video"; gen: number; at: number }
  | { t: "start"; lane: "audio"; gen: number; at: number; audioIndex: number; copy: boolean; duration: number }
  /** budget: bytes the lane may still send before the next pace message (the main thread's byte cap). */
  | { t: "pace"; lane: LaneKind; gen: number; run: boolean; budget?: number }
  | { t: "ack"; lane: LaneKind; gen: number; bytes: number } // appended: frees flow-control credit
  | { t: "config"; maxInflight: number; trace: boolean }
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
      /** "libav": demuxed by FFmpeg; video copied (copyVideo) or decoded and re-encoded to H.264 (transcode). */
      backend?: "mediabunny" | "libav";
      transcode?: { from: string; decoder: "webcodecs" | "software" };
      subtitles?: ProbeSubtitle[];
      /** Fonts attached to the file (Matroska attachments), for styled ASS subtitles. */
      fonts?: ArrayBuffer[];
      encoder?: "aac" | "flac" | null;
    }
  | { t: "prepared"; decodable: boolean[]; encoder: "aac" | "flac" | null }
  | { t: "started"; lane: LaneKind; gen: number; offset: number }
  | { t: "chunk"; lane: LaneKind; gen: number; data: ArrayBuffer; until: number }
  | { t: "done"; lane: LaneKind; gen: number }
  | { t: "stopped"; lane: LaneKind }
  | { t: "reset-done" }
  | { t: "trace"; msg: string }
  | { t: "sub"; track: number; start: number; end: number; data: ArrayBuffer; text?: string } // worker trace lines (shown with ?mme_diag=1)
  | { t: "error"; lane: LaneKind | null; gen: number; message: string };
