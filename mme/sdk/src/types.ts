/** One playable audio track as an engine offers it. */
export interface MmeAudio {
  index: number;
  label: string;
  lang: string;
  codec: string;
  copy: boolean; // false => converted in the browser (see `out`)
  out: "aac" | "flac" | null; // codec used when converting
  channels: number; // of the source track; 7.1 (TrueHD, DTS-HD MA) is mixed down to stereo when converted
}

/** Every audio track in the file, playable or not. */
export interface TrackInfo {
  codec: string;
  lang: string;
  label: string;
  decodable: boolean;
}

/** What the player needs from a browser-side playback session: the legacy RemuxSession and MmeSession both fit. */
export interface EngineSession {
  readonly url: string;
  readonly src: string;
  duration: number;
  container: string;
  videoCodecString: string;
  allAudio: TrackInfo[];
  audios: MmeAudio[];
  audioIndex: number;
  onError: (e: unknown) => void;
  onAudioSwitched: () => void;
  readonly appended: number;
  /** "legacy" (lib/remux.ts) or "mme". */
  readonly engine: "legacy" | "mme";
  bind(video: HTMLVideoElement): void;
  switchAudio(i: number): Promise<void>;
  destroy(): void;
  stats?(): EngineStats;
}

export interface LaneStats {
  kind: string;
  ahead: number;
  target: number;
  rateKBps: number;
  appendedMB: number;
  queuedKB: number;
  done: boolean;
  running: boolean;
  /** Film seconds produced per wall second while running (≥ 1 keeps up with playback; 0 = not measured). */
  speed?: number;
  /** Bytes held ahead of the playhead (appended + queued), MB, and the lane's hard cap. */
  bytesAheadMB?: number;
  /** Video held in memory past the SourceBuffer cap, waiting for room. */
  reserveMB?: number;
  capMB?: number;
}

export interface EngineStats {
  engine: string;
  version: string;
  backend: "mediabunny" | "libav";
  transcode: { from: string; decoder: "webcodecs" | "software" } | null;
  subtitleTracks: number;
  lanes: LaneStats[];
  recoveries: number;
  gapsSkipped: number;
  lastRecovery: string;
  codec: { family: string; profile: number; level: number; bitDepth: number; uhd60: boolean; dolbyVision: boolean } | null;
  video: { width: number; height: number; fps: number; hdr: boolean };
  decode: import("./capabilities").DecodeCaps | null;
  workerMs: number;
  /** Memory budget in use (MB) and the time window (s). */
  budget?: { videoMB: number; reserveMB?: number; audioMB: number; readCacheMB: number; minAhead: number; maxAhead: number };
  /** Network throughput measured on range requests (FFmpeg path), and how many times faster than the stream. */
  /** Disk read-ahead (OPFS): capacity, held, held past the reader, downloaded, served from disk (MB). */
  disk?: { capacityMB: number; storedMB: number; aheadMB: number; downloadedMB: number; fromDiskMB: number; active: boolean } | null;
  network?: { measuredMbps: number | null; headroom: number | null; readCachedMB: number };
  /** Source layout of the converted audio track and which mixer made the stereo (null: copied, not converted). */
  audioMix?: { layout: string; channels: number; impl: "wasm" | "js" } | null;
  /** Open timeline in ms since open() began: probe steps (probe.*), audio decoder setup (prepared), first media per lane (first.*). */
  openPhases?: Record<string, number>;
  /** How a Dolby Vision file is being shown (browser decoder, or its base layer), when it is one. */
  dolbyVision?: string;
  /** Re-encode path: decode rate vs the film's frame rate, output height, governor level. */
  decodeRate?: { fps: number; contentFps: number; height: number; level: number } | null;
  holesRefilled?: number;
  paused?: boolean;
}
