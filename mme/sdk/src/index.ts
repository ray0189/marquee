/**
 * Marquee Media Engine (MME) SDK: a framework-independent browser media engine.
 *
 *   import { MmeSession } from "@marquee/mme";
 *   const s = await MmeSession.open(url, 0, "en");
 *   video.src = s.url;
 *   s.bind(video);
 *
 * Heavier pieces are separate entry points so apps load them only when needed (`@marquee/mme/session`,
 * `@marquee/mme/diagnostics`, ...). Nothing here depends on React or any UI framework.
 */
export { MME_VERSION, mmeEnabled, setMme, diagEnabled, setDiag } from "./flags";
export { MmeUnsupported } from "./errors";
export { msConstructor, isManagedMse, mseEngineSupported } from "./platform";
export { audioScore, langIso3to2 } from "./audio";
export { loadCore, coreNow, type MmeCore } from "./core";
export { probeDecode, getEngineCaps, getCapabilityProfile, reportThroughput, measuredMbps, type DecodeCaps, type EngineCaps, type CapabilityProfile, type VideoCodecSupport, type AudioCodecSupport } from "./capabilities";
export * from "./preferences";
export { createDownmixer, stereoProcess, defaultLayoutMask, downmixMatrix, layoutName, CH, LAYOUT, type DownmixOptions, type DownmixProtect, type StereoMixer } from "./downmix";
export { getPlaybackStats, type PlaybackStats } from "./playback-stats";
export { SubtitleController, pickSubtitleTrack, detectForced, detectSdh, sniffFormat, formatFromCodec, embeddedSubtitleTracks, externalSubtitleTrack, parseVttCues, styledHeader, type SubtitleTrackInfo, type SubtitleFormat, type ExternalSubtitle, type SubtitleStyle, type PickOptions, type SubtitleSource } from "./subtitle-tracks";
export { MmeSession } from "./session";
export { prewarmWorker } from "./workers";
export { diagnostics, installDiagnostics, Diagnostics, type DiagSnapshot } from "./diagnostics";
export { fetchSubtitleText, retimeSubtitles, retimedSubtitleUrl } from "./subtitles";
export { SubtitleOverlay, cueTextToAss, type OverlayTrack, type SubtitlePacket } from "./subtitle-overlay";
export type { ProbeSubtitle } from "./protocol";
export type { EngineSession, EngineStats, LaneStats, MmeAudio, TrackInfo } from "./types";
