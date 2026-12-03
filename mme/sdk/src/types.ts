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
}
