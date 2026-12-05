/**
 * Subtitle overlay for any <video> (framework-free): draws subtitles on a canvas laid exactly over the picture.
 *
 *   ASS/SSA            libass (JASSUB, WebAssembly): full styling, positioning, karaoke, animation, embedded fonts.
 *                      Matroska packets are streamed in as they are read (no need to read the whole file first).
 *   SRT/WebVTT/mov_text converted to ASS events with a default style, so every text format renders the same way.
 *   PGS (Blu-ray)      decoded by the MME core (Rust/WASM) and drawn as bitmaps, scaled to the picture.
 *
 * DVD (VobSub) and DVB bitmap subtitles are not supported yet: setTrack() rejects them with MmeUnsupported.
 */
import { loadCore } from "./core";
import { MmeUnsupported } from "./errors";
import type { PgsDecoder } from "./wasm/mme_core";

export interface OverlayTrack {
  /** FFmpeg codec name of the stream. */
  codec: string;
  /** ASS/SSA script header (styles) from the stream's codec private data. */
  header?: string;
}

export interface SubtitlePacket {
  start: number;
  end: number;
  text?: string;
  data: Uint8Array;
}

const TEXT = new Set(["subrip", "srt", "webvtt", "mov_text", "text"]);
const ASS = new Set(["ass", "ssa"]);
const PGS = new Set(["hdmv_pgs_subtitle", "pgssub"]);

/** Default style for text formats: white, black outline, bottom centre, sized for a 1080-line script. */
const DEFAULT_HEADER = `[Script Info]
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

/** SRT / WebVTT cue text -> ASS dialogue text (basic tags kept). */
export function cueTextToAss(t: string): string {
  return t
    .replace(/\r/g, "")
    .replace(/<(\/?)([ibu])>/gi, (_, close: string, tag: string) => `{\\${tag.toLowerCase()}${close ? 0 : 1}}`)
    .replace(/<font\s+color="?#?([0-9a-f]{6})"?\s*>/gi, (_, c: string) => `{\\c&H${c.slice(4, 6)}${c.slice(2, 4)}${c.slice(0, 2)}&}`)
    .replace(/<\/font>/gi, "{\\c}")
    .replace(/<[^>]+>/g, "") // other HTML/WebVTT tags
    .replace(/\{(?!\\)/g, "(")
    .trim()
    .replace(/\n/g, "\\N");
}

/** The rectangle the picture actually occupies inside the element (object-fit: contain). */
function contentBox(v: HTMLVideoElement) {
  const w = v.clientWidth;
  const h = v.clientHeight;
  const vw = v.videoWidth || w;
  const vh = v.videoHeight || h;
  const s = Math.min(w / vw, h / vh);
  const cw = vw * s;
  const ch = vh * s;
  return { x: v.offsetLeft + (w - cw) / 2, y: v.offsetTop + (h - ch) / 2, w: cw, h: ch };
}

interface PgsSet {
  pts: number;
  w: number;
  h: number;
  rects: { x: number; y: number; bmp: ImageBitmap }[];
}

export class SubtitleOverlay {
  /** Seconds added to subtitle times (positive shows them later). */
  timeOffset = 0;
  private jassub: import("jassub").default | null = null;
  private kind: "ass" | "text" | "pgs" | null = null;
  private readOrder = 0;
  private canvas: HTMLCanvasElement | null = null;
  private pgs: PgsDecoder | null = null;
  private sets: PgsSet[] = [];
  private shown: PgsSet | null = null;
  private raf = 0;
  private ro: ResizeObserver | null = null;
  private pending: SubtitlePacket[] = [];
  private ready: Promise<void> = Promise.resolve();

  constructor(private video: HTMLVideoElement, private opts: { fonts?: Uint8Array[] } = {}) {}

  /** Show a track (null hides subtitles). Packets for it then go to push(). */
  async setTrack(track: OverlayTrack | null): Promise<void> {
    await this.clear();
    if (!track) return;
    if (ASS.has(track.codec) || TEXT.has(track.codec)) {
      this.kind = ASS.has(track.codec) ? "ass" : "text";
      this.ready = (async () => {
        const { default: JASSUB } = await import("jassub");
        const header = track.header ?? DEFAULT_HEADER; // ASS: the file's styles; text: the default (or a styled copy)
        this.jassub = new JASSUB({ video: this.video, subContent: header, fonts: this.opts.fonts ?? [], timeOffset: this.timeOffset });
        await this.jassub.ready;
      })();
    } else if (PGS.has(track.codec)) {
      this.kind = "pgs";
      this.ready = (async () => {
        const core = await loadCore();
        if (!core) throw new Error("MME core unavailable");
        this.pgs = new core.PgsDecoder();
        this.mountCanvas();
        this.loop();
      })();
    } else throw new MmeUnsupported(`${track.codec} subtitles aren't supported yet`);
    await this.ready;
    const queued = this.pending.splice(0);
    for (const p of queued) this.push(p);
  }

  /** Feed a packet of the current track (any order; seeks may resend packets). */
  push(p: SubtitlePacket) {
    if (!this.kind) return;
    if (!this.jassub && !this.pgs) {
      this.pending.push(p);
      return;
    }
    const startMs = Math.round(p.start * 1000);
    const durMs = Math.max(1, Math.round((p.end - p.start) * 1000));
    if (this.kind === "ass" && p.text !== undefined) void this.jassub!.renderer.processChunk(p.text, startMs, durMs);
    else if (this.kind === "text" && p.text !== undefined) {
      const line = `${this.readOrder++},0,Default,,0,0,0,,${cueTextToAss(p.text)}`;
      void this.jassub!.renderer.processChunk(line, startMs, durMs);
    } else if (this.kind === "pgs") void this.pushPgs(p);
  }

  setTimeOffset(seconds: number) {
    this.timeOffset = seconds;
    if (this.jassub) this.jassub.timeOffset = seconds;
    this.shown = null; // PGS: redraw at the new offset
  }

  private async pushPgs(p: SubtitlePacket) {
    const dec = this.pgs!;
    const n = dec.push(p.data, p.start);
    for (let i = 0; i < n; i++) {
      const ds = dec.take();
      if (!ds) break;
      const rects: PgsSet["rects"] = [];
      for (let r = 0; r < ds.rect_count(); r++) {
        const rect = ds.rect(r)!;
        const img = new ImageData(new Uint8ClampedArray(rect.rgba), rect.width, rect.height);
        rects.push({ x: rect.x, y: rect.y, bmp: await createImageBitmap(img) });
        rect.free();
      }
      const set = { pts: ds.pts, w: ds.width, h: ds.height, rects };
      ds.free();
      // keep sorted by time; a re-read packet (after a seek) replaces the one at the same time
      const at = this.sets.findIndex((s) => s.pts >= set.pts);
      if (at >= 0 && this.sets[at].pts === set.pts) {
        this.sets[at].rects.forEach((r) => r.bmp.close());
        this.sets[at] = set;
      } else if (at < 0) this.sets.push(set);
      else this.sets.splice(at, 0, set);
      if (this.sets.length > 2000) this.sets.shift()?.rects.forEach((r) => r.bmp.close());
    }
  }

  private mountCanvas() {
    const c = document.createElement("canvas");
    c.setAttribute("data-mme-subtitles", "");
    c.style.cssText = "position:absolute;pointer-events:none;z-index:1";
    this.video.insertAdjacentElement("afterend", c);
    this.canvas = c;
    const fit = () => {
      const b = contentBox(this.video);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      Object.assign(c.style, { left: `${b.x}px`, top: `${b.y}px`, width: `${b.w}px`, height: `${b.h}px` });
      c.width = Math.max(1, Math.round(b.w * dpr));
      c.height = Math.max(1, Math.round(b.h * dpr));
      this.shown = null;
    };
    fit();
    this.ro = new ResizeObserver(fit);
    this.ro.observe(this.video);
    this.video.addEventListener("loadedmetadata", fit);
    this.video.addEventListener("seeked", this.drawPgs);
    this.video.addEventListener("timeupdate", this.drawPgs);
  }

  private loop = () => {
    if (this.kind !== "pgs" || !this.canvas) return;
    this.drawPgs();
    this.raf = requestAnimationFrame(this.loop);
  };

  /** Draw the PGS display set active at the current time (also on seek/timeupdate: rAF stops in hidden windows). */
  private drawPgs = () => {
    if (this.kind !== "pgs" || !this.canvas) return;
    const t = this.video.currentTime - this.timeOffset;
    let cur: PgsSet | null = null;
    for (const s of this.sets) {
      if (s.pts <= t + 0.001) cur = s;
      else break;
    }
    if (cur !== this.shown) {
      const ctx = this.canvas.getContext("2d")!;
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      if (cur) {
        const sx = this.canvas.width / cur.w;
        const sy = this.canvas.height / cur.h;
        for (const r of cur.rects) ctx.drawImage(r.bmp, r.x * sx, r.y * sy, r.bmp.width * sx, r.bmp.height * sy);
      }
      this.shown = cur;
    }
  };

  /** Render the subtitles for the current time immediately (for paused frames, captures and tests). */
  async renderNow(): Promise<void> {
    await this.ready;
    if (this.kind === "pgs") {
      this.shown = null;
      this.drawPgs();
    } else if (this.jassub) {
      const v = this.video;
      await this.jassub.manualRender({ mediaTime: v.currentTime, width: v.videoWidth, height: v.videoHeight, expectedDisplayTime: performance.now() }, true);
    }
  }

  /** The canvas subtitles are drawn on (PGS: ours; ASS/text: libass's). */
  get surface(): HTMLCanvasElement | null {
    return this.canvas ?? (this.jassub?._canvas as HTMLCanvasElement | undefined) ?? null;
  }

  /** Hide subtitles and free everything. */
  async clear() {
    cancelAnimationFrame(this.raf);
    this.video.removeEventListener("seeked", this.drawPgs);
    this.video.removeEventListener("timeupdate", this.drawPgs);
    this.ro?.disconnect();
    this.ro = null;
    this.canvas?.remove();
    this.canvas = null;
    for (const s of this.sets) s.rects.forEach((r) => r.bmp.close());
    this.sets = [];
    this.shown = null;
    this.pgs?.free();
    this.pgs = null;
    const j = this.jassub;
    this.jassub = null;
    await j?.destroy().catch(() => undefined);
    this.kind = null;
    this.pending = [];
    this.readOrder = 0;
  }

  destroy() {
    void this.clear();
  }
}
