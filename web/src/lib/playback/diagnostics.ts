/**
 * Read-only diagnostics for the player settings menu, and a sanitised text copy for bug reports.
 *
 * Reads the <video> element, the engine session's own stats and the MME SDK's `getPlaybackStats()` (one consistent
 * measurement of throughput and buffer for every path: MME, legacy remux, direct, HLS).
 */
import type { EngineSession } from "@marquee/mme/types";
import { getPlaybackStats } from "@marquee/mme/playback-stats";

export interface DiagRow {
  label: string;
  value: string;
}

export interface DiagInput {
  video: HTMLVideoElement | null;
  mode: string; // direct | remux | hls
  engineLabel: string;
  session: EngineSession | null;
  hints: { codec: string; audio: string[]; resolution: number; hdr: string[]; container: string } | null;
  file: { name: string; size: number } | null;
  provider: string;
  startMs: number | null;
  recoveries: string[];
  snapshot?: { rebuffers: number; rebufferMs: number; heapMB: number | null } | null;
}

const NA = "not available";
const mb = (b: number) => `${(b / 1048576).toFixed(0)} MB`;

export function bufferedAhead(v: HTMLVideoElement): number {
  for (let i = 0; i < v.buffered.length; i++) if (v.currentTime >= v.buffered.start(i) - 0.1 && v.currentTime <= v.buffered.end(i)) return v.buffered.end(i) - v.currentTime;
  return 0;
}

export function frameCounts(v: HTMLVideoElement | null): { dropped: number; total: number } | null {
  if (!v) return null;
  const q = typeof v.getVideoPlaybackQuality === "function" ? v.getVideoPlaybackQuality() : null;
  if (q) return { dropped: q.droppedVideoFrames, total: q.totalVideoFrames };
  const w = v as HTMLVideoElement & { webkitDroppedFrameCount?: number; webkitDecodedFrameCount?: number };
  return typeof w.webkitDecodedFrameCount === "number" ? { dropped: w.webkitDroppedFrameCount ?? 0, total: w.webkitDecodedFrameCount } : null;
}

/** JS heap where the browser exposes it (Chromium), else the cross-origin-isolated API, else not available. */
export async function memoryUsage(): Promise<string> {
  const pm = (performance as Performance & { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
  if (pm?.usedJSHeapSize) return `${mb(pm.usedJSHeapSize)} JS heap (limit ${mb(pm.jsHeapSizeLimit)})`;
  const m = (performance as Performance & { measureUserAgentSpecificMemory?: () => Promise<{ bytes: number }> }).measureUserAgentSpecificMemory;
  if (typeof m === "function" && (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated) {
    try {
      return `${mb((await m.call(performance)).bytes)} page memory`;
    } catch {
      /* not allowed here */
    }
  }
  return NA;
}

export function collect(i: DiagInput): DiagRow[] {
  const v = i.video;
  const st = i.session?.stats?.() ?? null;
  const rows: DiagRow[] = [];
  const add = (label: string, value: string | null | undefined) => rows.push({ label, value: value || NA });

  add("Playback path", `${i.mode || "—"} · ${i.engineLabel || "—"}`);
  add("Provider", i.provider);
  const vcodec = i.session?.videoCodecString || st?.codec?.family || i.hints?.codec || "";
  const acur = i.session?.audios?.[i.session.audioIndex];
  // What reaches the speakers: the engine's downmixer reports its input layout once it runs (output is stereo).
  const mix = (st as { audioMix?: { layout: string; channels: number } | null } | null)?.audioMix ?? null;
  const acodec = acur
    ? `${acur.codec}${acur.channels ? ` ${acur.channels} ch` : ""}${acur.copy ? "" : ` → ${acur.out ?? "aac"}${mix ? ` stereo (downmixed from ${mix.layout}, dialogue kept)` : ""}`}`
    : (i.hints?.audio ?? []).join(", ");
  add("Codecs", [vcodec && `video ${vcodec}`, acodec && `audio ${acodec}`, i.hints?.container && `in ${i.hints.container}`].filter(Boolean).join(" · "));
  if (v && v.videoWidth) add("Picture", `${v.videoWidth}×${v.videoHeight}${i.hints?.hdr.length ? ` · ${i.hints.hdr.join("/")}` : ""}`);
  const dvDesc = (st as { dolbyVision?: string } | null)?.dolbyVision;
  if (dvDesc) add("Dolby Vision", dvDesc);
  const dur = v && isFinite(v.duration) ? v.duration : 0;
  add("Bitrate", i.file && i.file.size > 0 && dur > 60 ? `${((i.file.size * 8) / dur / 1e6).toFixed(1)} Mbps average` : null);
  // One source of truth for network and buffer figures, the same one the engine's own diagnostics use.
  let ps: ReturnType<typeof getPlaybackStats> | null = null;
  try {
    ps = getPlaybackStats(v, i.session, { path: i.mode });
  } catch {
    ps = null;
  }
  const lanes = st?.lanes ?? [];
  const rate = lanes.reduce((s, l) => s + (l.rateKBps || 0), 0);
  const conn = (navigator as Navigator & { connection?: { downlink?: number } }).connection;
  add("Network throughput", ps?.throughputMbps ? `${ps.throughputMbps.toFixed(1)} Mbps (measured while filling the buffer)` : conn?.downlink ? `~${conn.downlink} Mbps (browser estimate)` : null);
  if (rate > 0) add("Download rate now", `${((rate * 8) / 1000).toFixed(1)} Mbps${v && bufferedAhead(v) > 45 ? " (buffer full: fetching at playback speed)" : ""}`);
  const ahead = ps ? ps.bufferedSeconds.playable : v ? bufferedAhead(v) : null;
  const per = ps && (ps.bufferedSeconds.video != null || ps.bufferedSeconds.audio != null)
    ? ` (video ${ps.bufferedSeconds.video?.toFixed(0) ?? "?"} s · audio ${ps.bufferedSeconds.audio?.toFixed(0) ?? "?"} s)`
    : "";
  add("Buffered ahead", ahead != null ? `${ahead.toFixed(0)} s${per}` : null);
  // Engine memory reserve and disk read-ahead: the cushion beyond the browser's own buffer.
  const reserve = lanes.reduce((s, l) => s + ((l as { reserveMB?: number }).reserveMB ?? 0), 0);
  const disk = (st as { disk?: { capacityMB: number; aheadMB: number; storedMB: number; active: boolean } | null } | null)?.disk;
  if (reserve > 1 || disk)
    add(
      "Extra buffer",
      [reserve > 1 && `${reserve.toFixed(0)} MB in memory`, disk && `${disk.aheadMB.toFixed(0)} MB ahead on disk (${disk.storedMB.toFixed(0)} of ${disk.capacityMB.toFixed(0)} MB used${disk.active ? ", filling" : ""})`].filter(Boolean).join(" · "),
    );
  const f = frameCounts(v);
  add("Dropped frames", f ? `${f.dropped} of ${f.total}${f.total ? ` (${((f.dropped / f.total) * 100).toFixed(1)}%)` : ""}` : null);
  const dec = st?.transcode ? `${st.transcode.decoder} decode (${st.transcode.from})` : st?.decode ? `hardware: ${st.decode.hardware}${st.decode.smooth ? ", smooth" : ""}` : i.mode === "remux" || i.mode === "direct" || i.mode === "hls" ? "browser built-in" : null;
  add("Decoder", dec);
  if (i.startMs != null) add("Start-up", `${(i.startMs / 1000).toFixed(1)} s`);
  if (i.snapshot) add("Rebuffers", `${i.snapshot.rebuffers} (${(i.snapshot.rebufferMs / 1000).toFixed(1)} s)`);
  if (st) add("Engine recoveries", `${st.recoveries}${st.lastRecovery ? ` · last: ${st.lastRecovery}` : ""}`);
  if (i.recoveries.length) add("Automatic fixes", i.recoveries.slice(-4).join(" → "));
  return rows;
}

/** Remove anything that could carry a credential: URLs (signed links, tokens), long opaque strings, emails. */
export function sanitise(text: string): string {
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi, "[url]")
    .replace(/\b(mq_t|token|sig|signature|key|auth|session|password|secret)=([^\s&]+)/gi, "$1=[redacted]")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
    .replace(/\b[A-Za-z0-9_-]{48,}\b/g, "[redacted]");
}

export function diagnosticsText(rows: DiagRow[], extra: Record<string, string> = {}): string {
  const lines = [...rows.map((r) => `${r.label}: ${r.value}`), ...Object.entries(extra).map(([k, v]) => `${k}: ${v}`)];
  return sanitise(lines.join("\n"));
}
