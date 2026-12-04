/**
 * Quality preference -> source order. Pure (the play-path check is passed in), unit-tested.
 *
 *   auto        the browser's own ranking (rank.ts: cached, fits the screen, plays without transcode, score)
 *   max         highest resolution first, regardless of the screen (still cached and no-transcode first)
 *   balanced    at most 1080p
 *   data_saver  at most 720p, smallest file first
 *   explicit    a resolution chosen in the menu caps everything (takes precedence over the mode's cap)
 *
 * Sources above the cap, over the bitrate cap, or recently failed are never dropped, only moved to the end, so
 * there is always something to try.
 */
import type { DevicePrefs, QualityMode } from "./contracts";

export interface QItem {
  hash: string;
  title: string;
  size: number;
  cached: boolean;
  release: { resolution: number; hdr: string[] };
}
export type PathOf = (it: QItem) => "direct" | "remux" | "hls";

export interface QualityCtx {
  deviceMaxRes: number;
  hdrScreen: boolean;
  /** Expected runtime in minutes (films), for a rough bitrate from file size. */
  runtimeMin: number | null;
  exclude: Set<string>;
  pathOf: PathOf;
}

export function capFor(mode: QualityMode, explicit: number | null, deviceMaxRes: number): number {
  if (explicit) return explicit;
  switch (mode) {
    case "max":
      return 4320;
    case "balanced":
      return Math.min(1080, deviceMaxRes);
    case "data_saver":
      return 720;
    default:
      return deviceMaxRes;
  }
}

/** Rough average bitrate (Mbps) from size and runtime; null when unknown. */
export const estMbps = (size: number, runtimeMin: number | null) => (runtimeMin && size > 0 ? (size * 8) / (runtimeMin * 60) / 1e6 : null);

export function orderSources<T extends QItem>(ranked: T[], prefs: Pick<DevicePrefs, "quality" | "resolution" | "maxBitrateMbps" | "hdrToSdr">, ctx: QualityCtx): T[] {
  const cap = capFor(prefs.quality, prefs.resolution, ctx.deviceMaxRes);
  const pathScore = (it: T) => ({ direct: 2, remux: 1, hls: 0 })[ctx.pathOf(it)];
  const over = (it: T) => {
    if (it.release.resolution > cap) return true;
    const mb = estMbps(it.size, ctx.runtimeMin);
    return prefs.maxBitrateMbps > 0 && mb != null && mb > prefs.maxBitrateMbps;
  };
  const sdrWanted = prefs.hdrToSdr === "prefer_sdr"; // "auto": rank.ts already pushes HDR down on SDR screens
  const idx = new Map(ranked.map((it, i) => [it.hash, i]));
  const key = (it: T): number[] => {
    const base = [ctx.exclude.has(it.hash.toLowerCase()) ? 0 : 1, over(it) ? 0 : 1, it.cached ? 1 : 0];
    if (sdrWanted) base.push(it.release.hdr.length ? 0 : 1);
    if (prefs.resolution == null && prefs.quality === "max") base.push(pathScore(it) > 0 ? 1 : 0, it.release.resolution);
    else if (prefs.resolution == null && prefs.quality === "data_saver") base.push(pathScore(it) > 0 ? 1 : 0, -it.size);
    else if (prefs.resolution != null) base.push(it.release.resolution); // tallest within the explicit cap
    base.push(-(idx.get(it.hash) ?? 0)); // otherwise keep the browser's ranking
    return base;
  };
  return [...ranked].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    for (let i = 0; i < Math.max(ka.length, kb.length); i++) if ((ka[i] ?? 0) !== (kb[i] ?? 0)) return (kb[i] ?? 0) - (ka[i] ?? 0);
    return 0;
  });
}

/** Best usable candidate after `current` (not excluded, not current). */
export function nextSource<T extends QItem>(ordered: T[], current: string | null, exclude: Set<string>): T | null {
  return ordered.find((it) => it.hash !== current && !exclude.has(it.hash.toLowerCase())) ?? null;
}

/** Best usable candidate strictly below the current resolution (for the "quality" recovery step). */
export function lowerSource<T extends QItem>(ordered: T[], currentRes: number, current: string | null, exclude: Set<string>): T | null {
  return ordered.find((it) => it.hash !== current && !exclude.has(it.hash.toLowerCase()) && it.release.resolution < currentRes) ?? null;
}

export const QUALITY_LABEL: Record<QualityMode, string> = {
  auto: "Automatic",
  max: "Maximum",
  balanced: "Balanced",
  data_saver: "Data saver",
};
