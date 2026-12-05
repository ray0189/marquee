/**
 * Subtitle API for player UIs (framework-free): one list of every subtitle track, embedded or external, with
 * format, language, forced / SDH detection; a language-aware default pick; and a controller that shows the chosen
 * track over the video with a timing offset and a style.
 *
 *   const subs = new SubtitleController(video, session);          // session: MmeSession (optional)
 *   subs.addExternal({ id: "en-1", url, lang: "en", label: "English" });
 *   const tracks = subs.tracks();                                  // SubtitleTrackInfo[]
 *   await subs.select(pickSubtitleTrack(tracks, { languages: ["en"], mode: "auto", audioLang: "ja" })?.id ?? null);
 *   subs.setOffset(-0.5);                                          // seconds; positive shows them later
 *   subs.setStyle({ scale: 1.2, color: "#ffff00" });               // text formats (SRT/WebVTT/mov_text)
 *   subs.destroy();
 *
 * Rendering: ASS/SSA through libass (JASSUB) with the file's own styles and fonts; SRT/WebVTT/mov_text through the
 * same renderer with a default style (overridable); PGS through the Rust decoder. VobSub/DVB are listed but not
 * renderable yet (`renderable: false`).
 */
import { langIso3to2 } from "./audio";
import { loadCore } from "./core";
import { MmeUnsupported } from "./errors";
import type { ProbeSubtitle } from "./protocol";
import { SubtitleOverlay, type SubtitlePacket } from "./subtitle-overlay";

export type SubtitleFormat = "srt" | "vtt" | "ass" | "ssa" | "mov_text" | "pgs" | "vobsub" | "dvb" | "unknown";

export interface SubtitleTrackInfo {
  /** Stable id: "emb:<n>" for embedded tracks, the caller's id for external ones. */
  id: string;
  source: "embedded" | "external";
  format: SubtitleFormat;
  /** ISO 639-1 where known ("en"), else what the file says, else "". */
  lang: string;
  label: string;
  /** Forced (foreign-dialogue / signs) track: from the container flag or, failing that, the name. */
  forced: boolean;
  /** For the deaf and hard of hearing (SDH / CC). */
  sdh: boolean;
  /** Can be shown by this SDK. */
  renderable: boolean;
  /** Embedded: index in the file's subtitle list. External: its URL. */
  index?: number;
  url?: string;
}

export interface ExternalSubtitle {
  id: string;
  url?: string;
  /** Already-fetched text (instead of url). */
  text?: string;
  lang?: string;
  label?: string;
  /** Format if known (else sniffed from the name/URL and the content). */
  format?: SubtitleFormat;
  forced?: boolean;
}

export interface SubtitleStyle {
  /** 1 = default size (64 px on a 1080-line picture). */
  scale?: number;
  /** CSS hex colour of the text, e.g. "#ffffff". */
  color?: string;
  /** Outline thickness in px at 1080 lines (default 3.2). */
  outline?: number;
  /** Semi-transparent box behind the text instead of an outline. */
  background?: boolean;
  /** Distance from the bottom edge, px at 1080 lines (default 64). */
  marginV?: number;
  font?: string;
}

// --- format / language / flags --------------------------------------------------------------------------------

const CODEC_FORMAT: Record<string, SubtitleFormat> = {
  subrip: "srt", srt: "srt", text: "srt", webvtt: "vtt", ass: "ass", ssa: "ssa", mov_text: "mov_text",
  hdmv_pgs_subtitle: "pgs", pgssub: "pgs", dvd_subtitle: "vobsub", dvb_subtitle: "dvb",
};

/** FFmpeg / mediabunny codec name → format. */
export const formatFromCodec = (codec: string): SubtitleFormat => CODEC_FORMAT[codec.toLowerCase()] ?? "unknown";

/** Format from a file name / URL and, if given, the first bytes of the text. */
export function sniffFormat(name: string, text?: string): SubtitleFormat {
  const head = (text ?? "").replace(/^\uFEFF/, "").slice(0, 2000);
  if (/^WEBVTT/.test(head)) return "vtt";
  if (/^\s*\[Script Info\]/i.test(head)) return /ScriptType:\s*v4\.00\+/i.test(head) ? "ass" : "ssa";
  if (/\d+:\d\d:\d\d,\d{3}\s*-->/.test(head)) return "srt";
  const ext = name.split(/[?#]/)[0].split(".").pop()?.toLowerCase() ?? "";
  return ({ srt: "srt", vtt: "vtt", ass: "ass", ssa: "ssa", sup: "pgs" } as Record<string, SubtitleFormat>)[ext] ?? (head.includes("-->") ? "vtt" : "unknown");
}

const RENDERABLE = new Set<SubtitleFormat>(["srt", "vtt", "ass", "ssa", "mov_text", "pgs"]);
const FORCED_NAME = /\bforced\b|\bforeign\b|\bsigns?\b(?!\s*language)|\bnarrative\b|\bnon[- ]english\b|форсир|forcé|forzad/i;
const SDH_NAME = /\bsdh\b|\bcc\b|hearing|\bhoh\b|\bhi\b|malentendant/i;

/** Forced-subtitle detection: the container's forced flag, else the track name, else (when the cue count and the
 *  film length are known) a track with far fewer cues than full dialogue (< 2 per minute, under 25% of the film
 *  covered). */
export function detectForced(t: { forced?: boolean; name?: string; label?: string }, stats?: { cues: number; filmSeconds: number }): boolean {
  if (t.forced) return true;
  if (FORCED_NAME.test(`${t.name ?? ""} ${t.label ?? ""}`)) return true;
  if (stats && stats.filmSeconds > 1200 && stats.cues > 0) return stats.cues / (stats.filmSeconds / 60) < 2;
  return false;
}
export const detectSdh = (name: string) => SDH_NAME.test(name);

const normLang = (l: string) => (!l || l === "und" ? "" : l.length === 3 ? langIso3to2(l) : l.slice(0, 2).toLowerCase());

/** Embedded tracks as the engine reports them (MmeSession.subtitleTracks). */
export function embeddedSubtitleTracks(subs: ProbeSubtitle[]): SubtitleTrackInfo[] {
  return subs.map((s) => {
    const format = formatFromCodec(s.codec);
    const label = s.name || (s.lang && s.lang !== "und" ? s.lang.toUpperCase() : `Track ${s.track + 1}`);
    return { id: `emb:${s.track}`, source: "embedded", format, lang: normLang(s.lang), label, forced: detectForced({ forced: s.forced, name: s.name }), sdh: detectSdh(s.name), renderable: RENDERABLE.has(format), index: s.track };
  });
}

export function externalSubtitleTrack(e: ExternalSubtitle): SubtitleTrackInfo {
  const format = e.format ?? sniffFormat(e.url ?? e.label ?? "", e.text);
  const label = e.label || (e.lang ? e.lang.toUpperCase() : e.id);
  return { id: e.id, source: "external", format, lang: normLang(e.lang ?? ""), label, forced: detectForced({ forced: e.forced, label }), sdh: detectSdh(label), renderable: RENDERABLE.has(format) || format === "unknown", url: e.url };
}

export interface PickOptions {
  /** Viewer's languages, most preferred first (ISO 639-1 or -2). */
  languages: string[];
  /** "off": none. "forced": forced tracks only. "always": full subtitles. "auto": full subtitles when the audio
   *  isn't in a preferred language, else forced ones (foreign-dialogue parts) if there are any. */
  mode: "off" | "forced" | "always" | "auto";
  audioLang?: string;
  preferSdh?: boolean;
}

/** The track to show by default, or null. Embedded and renderable tracks win ties. */
export function pickSubtitleTrack(tracks: SubtitleTrackInfo[], o: PickOptions): SubtitleTrackInfo | null {
  if (o.mode === "off") return null;
  const langs = o.languages.map(normLang).filter(Boolean);
  const audio = normLang(o.audioLang ?? "");
  const wantFull = o.mode === "always" || (o.mode === "auto" && !!audio && !langs.includes(audio));
  const rank = (t: SubtitleTrackInfo) => {
    const li = langs.indexOf(t.lang);
    return (li < 0 ? 100 : li * 10) + (t.renderable ? 0 : 50) + (t.sdh === !!o.preferSdh ? 0 : 2) + (t.source === "embedded" ? 0 : 1);
  };
  const pool = tracks.filter((t) => t.renderable && langs.includes(t.lang) && t.forced === !wantFull);
  if (pool.length) return pool.sort((a, b) => rank(a) - rank(b))[0];
  if (!wantFull) {
    // forced parts in the audio language (signs, songs) when no forced track in a preferred language exists
    const f = tracks.filter((t) => t.renderable && t.forced && (!audio || t.lang === audio));
    return f.sort((a, b) => rank(a) - rank(b))[0] ?? null;
  }
  return tracks.filter((t) => t.renderable && langs.includes(t.lang)).sort((a, b) => rank(a) - rank(b))[0] ?? null;
}

// --- parsing external text ------------------------------------------------------------------------------------

/** WebVTT → cues (MME converts SRT/ASS to WebVTT in the Rust core first). */
export function parseVttCues(vtt: string): SubtitlePacket[] {
  const out: SubtitlePacket[] = [];
  const ts = (s: string) => {
    const p = s.trim().split(":").map(Number);
    return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
  };
  for (const block of vtt.replace(/\r/g, "").split(/\n\n+/)) {
    const lines = block.split("\n");
    const i = lines.findIndex((l) => l.includes("-->"));
    if (i < 0) continue;
    const [a, b] = lines[i].split("-->");
    const start = ts(a);
    const end = ts(b.trim().split(/\s+/)[0]);
    const text = lines.slice(i + 1).join("\n");
    if (Number.isFinite(start) && Number.isFinite(end) && text) out.push({ start, end, text, data: new Uint8Array(0) });
  }
  return out;
}

/** ASS header with the viewer's style applied to the "Default" style (text formats only). */
export function styledHeader(header: string, s: SubtitleStyle): string {
  const hexToAss = (c: string) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(c);
    return m ? `&H00${m[1].slice(4, 6)}${m[1].slice(2, 4)}${m[1].slice(0, 2)}`.toUpperCase() : null;
  };
  return header.replace(/^Style: Default,(.*)$/m, (_l, rest: string) => {
    const f = rest.split(",");
    // Fontname, Fontsize, Primary, Secondary, Outline, Back, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY,
    // Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
    if (s.font) f[0] = s.font;
    if (s.scale) f[1] = String(Math.round(64 * Math.min(3, Math.max(0.3, s.scale))));
    const c = s.color ? hexToAss(s.color) : null;
    if (c) f[2] = c;
    if (s.background) {
      f[14] = "3";
      f[5] = "&H80000000";
    }
    if (s.outline !== undefined) f[15] = String(Math.max(0, s.outline));
    if (s.marginV !== undefined) f[20] = String(Math.max(0, Math.round(s.marginV)));
    return `Style: Default,${f.join(",")}`;
  });
}

// --- controller --------------------------------------------------------------------------------------------

/** What the controller needs from a session (MmeSession fits). */
export interface SubtitleSource {
  subtitleTracks: ProbeSubtitle[];
  fonts?: Uint8Array[];
  subtitlesSoFar?(track: number): SubtitlePacket[];
  onSubtitle?: (e: { track: number; start: number; end: number; text?: string; data: Uint8Array }) => void;
}

export class SubtitleController {
  private externals = new Map<string, ExternalSubtitle>();
  private overlay: SubtitleOverlay;
  private current: SubtitleTrackInfo | null = null;
  private style: SubtitleStyle = {};
  private offset = 0;
  private prevOnSubtitle: SubtitleSource["onSubtitle"];

  constructor(video: HTMLVideoElement, private session: SubtitleSource | null = null, private fetchInit: RequestInit = { credentials: "same-origin" }) {
    this.overlay = new SubtitleOverlay(video, { fonts: session?.fonts });
    if (session) {
      this.prevOnSubtitle = session.onSubtitle;
      session.onSubtitle = (e) => {
        this.prevOnSubtitle?.(e);
        if (this.current?.source === "embedded" && this.current.index === e.track) this.overlay.push(e);
      };
    }
  }

  addExternal(e: ExternalSubtitle) {
    this.externals.set(e.id, e);
  }

  removeExternal(id: string) {
    this.externals.delete(id);
  }

  /** Every track: embedded first (file order), then external. */
  tracks(): SubtitleTrackInfo[] {
    return [...embeddedSubtitleTracks(this.session?.subtitleTracks ?? []), ...[...this.externals.values()].map(externalSubtitleTrack)];
  }

  get selected(): SubtitleTrackInfo | null {
    return this.current;
  }

  /** Show a track by id (null hides subtitles). Rejects with MmeUnsupported for formats that can't be drawn. */
  async select(id: string | null): Promise<void> {
    const t = id === null ? null : this.tracks().find((x) => x.id === id) ?? null;
    if (id !== null && !t) throw new Error(`unknown subtitle track ${id}`);
    this.current = t;
    if (!t) return this.overlay.setTrack(null);
    if (!t.renderable) throw new MmeUnsupported(`${t.format} subtitles aren't supported yet`);
    this.overlay.setTimeOffset(this.offset);
    if (t.source === "embedded") {
      const p = this.session!.subtitleTracks.find((s) => s.track === t.index)!;
      const header = p.header && (p.codec === "ass" || p.codec === "ssa") ? p.header : undefined;
      await this.overlay.setTrack({ codec: p.codec, header: header ?? this.textHeader(p.codec) });
      for (const pk of this.session!.subtitlesSoFar?.(p.track) ?? []) this.overlay.push(pk);
      return;
    }
    const e = this.externals.get(t.id)!;
    const text: string = e.text ?? (await fetch(e.url!, this.fetchInit).then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`)))));
    if (this.current?.id !== t.id) return; // another pick while fetching
    const format = t.format === "unknown" ? sniffFormat(e.url ?? "", text) : t.format;
    if (format === "ass" || format === "ssa") {
      // the whole script is the "header": libass gets every style and event at once
      await this.overlay.setTrack({ codec: format, header: text });
      return;
    }
    const core = await loadCore();
    if (!core) throw new Error("MME core unavailable");
    await this.overlay.setTrack({ codec: "subrip", header: this.textHeader("subrip") });
    for (const c of parseVttCues(core.subs_to_vtt(text, 0))) this.overlay.push(c);
  }

  /** Seconds added to subtitle times (positive shows them later). Applies at once, no refetch. */
  setOffset(seconds: number) {
    this.offset = seconds;
    this.overlay.setTimeOffset(seconds);
  }

  get timeOffset() {
    return this.offset;
  }

  /** Style for text formats (ASS keeps its own styles). Re-applies the current track. */
  async setStyle(s: SubtitleStyle) {
    this.style = { ...s };
    const cur = this.current;
    if (cur && cur.format !== "ass" && cur.format !== "ssa" && cur.format !== "pgs") await this.select(cur.id);
  }

  private textHeader(codec: string): string | undefined {
    if (codec === "ass" || codec === "ssa") return undefined;
    return styledHeader(DEFAULT_TEXT_HEADER, this.style);
  }

  destroy() {
    if (this.session) this.session.onSubtitle = this.prevOnSubtitle;
    this.overlay.destroy();
    this.current = null;
  }
}

/** Same default as the overlay's (kept here so a style can be applied to it). */
const DEFAULT_TEXT_HEADER = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Liberation Sans,64,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,3.2,1.2,2,96,96,64,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
