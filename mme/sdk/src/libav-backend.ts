/**
 * FFmpeg (libav.js) backend for the MME pipeline worker: plays what the browser and MME's main demuxer can't.
 *
 * One demuxing pass feeds every lane, so nothing is downloaded twice:
 *   video     copied when the browser can play it as-is (H.264 with avcC), otherwise decoded (WebCodecs first,
 *             then FFmpeg in WASM) and re-encoded to H.264 by the device's (hardware) encoder, then muxed to fMP4
 *             for the same MediaSource lanes as everything else. The <video> element, its controls, seeking and A/V
 *             sync therefore work exactly as for any other file.
 *   audio     decoded by FFmpeg (DTS, WMA, MP2, Vorbis, ... ) and encoded to AAC (or FLAC) stereo.
 *   subtitles every embedded track is forwarded as packets (text for ASS/SRT/WebVTT, bytes for PGS/DVD/DVB).
 *
 * Input is read with HTTP range requests (or from a Blob) through a libav.js block device with read-ahead.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { EncodedVideoPacketSource, Output, VideoSampleSource, AudioSampleSource } from "mediabunny";
import { LEGACY_VIDEO, loadLibav, MODERN_VIDEO, PIX_FMT, secondsToI64, tsSeconds, type LibAV } from "./codecs/libav";
import type { LaneKind, ProbeAudio, ProbeSubtitle, ToMain } from "./protocol";
import type { Presenter } from "./render/presenter";

type MB = typeof import("mediabunny");

export interface BackendHost {
  mb: MB;
  post(m: ToMain, transfer?: Transferable[]): void;
  /** Wait until the main thread lets this lane run. */
  gate(k: LaneKind, gen: number): Promise<void> | void;
  alive(k: LaneKind, gen: number): boolean;
  /** Push muxer output for a lane (the worker copies, counts credit and posts it). */
  send(k: LaneKind, gen: number, data: Uint8Array, until: number): void;
  trace(msg: string): void;
}

interface StreamInfo {
  index: number;
  type: "video" | "audio" | "subtitle" | "other";
  codec: string;
  codecId: number;
  tb: [number, number];
  par: any; // CodecParameters (copied out)
  lang: string;
  title: string;
  /** Attachment tags (Matroska): file name and MIME type. */
  file: string;
  mime: string;
  disposition: number;
}

const READ_CHUNK = 1 << 20; // 1 MiB range requests
const CACHE_CHUNKS = 48; // ~48 MiB read cache

/** Range reader with a small LRU of 1 MiB chunks. */
class RangeReader {
  size = 0;
  private cache = new Map<number, Uint8Array>();
  constructor(private src: string | Blob) {}

  async init() {
    if (typeof this.src !== "string") {
      this.size = this.src.size;
      return;
    }
    const r = await fetch(this.src, { headers: { Range: "bytes=0-0" } });
    const cr = r.headers.get("content-range");
    this.size = cr ? Number(cr.split("/")[1]) : Number(r.headers.get("content-length") ?? 0);
    await r.body?.cancel().catch(() => undefined);
    if (!this.size) throw new Error("network: size unknown (no range support)");
  }

  private async chunk(i: number): Promise<Uint8Array> {
    const hit = this.cache.get(i);
    if (hit) {
      this.cache.delete(i);
      this.cache.set(i, hit);
      return hit;
    }
    const start = i * READ_CHUNK;
    const end = Math.min(this.size, start + READ_CHUNK) - 1;
    let data: Uint8Array;
    if (typeof this.src !== "string") data = new Uint8Array(await this.src.slice(start, end + 1).arrayBuffer());
    else {
      let lastErr: unknown;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const r = await fetch(this.src, { headers: { Range: `bytes=${start}-${end}` } });
          if (!r.ok && r.status !== 206) throw new Error(`network: HTTP ${r.status}`);
          data = new Uint8Array(await r.arrayBuffer());
          break;
        } catch (e) {
          lastErr = e;
          await new Promise((res) => setTimeout(res, 400 * (attempt + 1)));
        }
      }
      if (!data!) throw lastErr;
    }
    this.cache.set(i, data);
    if (this.cache.size > CACHE_CHUNKS) this.cache.delete(this.cache.keys().next().value!);
    return data;
  }

  async read(pos: number, len: number): Promise<Uint8Array> {
    len = Math.max(0, Math.min(len, this.size - pos));
    const out = new Uint8Array(len);
    let o = 0;
    while (o < len) {
      const p = pos + o;
      const i = Math.floor(p / READ_CHUNK);
      const c = await this.chunk(i);
      const off = p - i * READ_CHUNK;
      const n = Math.min(c.length - off, len - o);
      if (n <= 0) break;
      out.set(c.subarray(off, off + n), o);
      o += n;
    }
    return out;
  }
}

/** avcC extradata -> "avc1.PPCCLL" */
function avcCodecString(ex: Uint8Array | undefined): string | null {
  if (!ex || ex.length < 4 || ex[0] !== 1) return null;
  const h = (n: number) => n.toString(16).padStart(2, "0");
  return `avc1.${h(ex[1])}${h(ex[2])}${h(ex[3])}`;
}

/** WebCodecs config for a stream, if this browser's VideoDecoder can take it. */
async function webCodecsConfig(s: StreamInfo): Promise<VideoDecoderConfig | null> {
  if (typeof VideoDecoder === "undefined") return null;
  const ex: Uint8Array | undefined = s.par.extradata;
  const codec =
    s.codec === "h264" ? avcCodecString(ex) : s.codec === "hevc" ? (ex && ex[0] === 1 ? "hvc1.1.6.L153.B0" : null) : s.codec === "vp8" ? "vp8" : s.codec === "vp9" ? "vp09.00.51.08" : s.codec === "av1" ? "av01.0.13M.08" : null;
  if (!codec) return null;
  const cfg: VideoDecoderConfig = { codec, codedWidth: s.par.width, codedHeight: s.par.height, hardwareAcceleration: "prefer-hardware", ...(ex && s.codec !== "vp8" && s.codec !== "vp9" ? { description: ex } : {}) };
  try {
    return (await VideoDecoder.isConfigSupported(cfg)).supported ? cfg : null;
  } catch {
    return null;
  }
}

/** Font attachments: ttf/otf codec, a font MIME type, or a font file name. */
const st_isFont = (s: { codec: string; file: string; mime: string }) => /^(ttf|otf)$/.test(s.codec) || /font|truetype|opentype/i.test(s.mime) || /\.(ttf|otf|ttc)$/i.test(s.file);

const isText = (c: string) => ["ass", "ssa", "subrip", "srt", "webvtt", "mov_text", "text"].includes(c);

export class LibavBackend {
  private demux!: LibAV;
  private fmt = 0;
  private pkt = 0;
  private streams: StreamInfo[] = [];
  private reader: RangeReader;
  private video: StreamInfo | null = null;
  private audios: StreamInfo[] = [];
  private subs: StreamInfo[] = [];
  private duration = 0;
  private readFailures = 0;
  /** Packets were read since the demuxer was (re)opened. */
  private consumed = false;
  private ioError: string | null = null;
  /** Container start time (MPEG-PS/TS often start at 0.5 s or later): subtracted so the timeline starts at 0. */
  private t0 = 0;
  private copyVideo = false;
  private wcConfig: VideoDecoderConfig | null = null;
  private encoder: "aac" | "flac" | null = null;
  private runId = 0;
  private pending: { video?: number; audio?: number; at: number; audioIndex: number } | null = null;
  private scheduled = false;
  private running: Promise<void> = Promise.resolve();
  private swDecoders = new Map<string, LibAV>();
  private audioDec: LibAV | null = null;

  private constructor(private src: string | Blob, private host: BackendHost) {
    this.reader = new RangeReader(src);
  }

  static async open(src: string | Blob, host: BackendHost, opts: { aacMse: boolean; flacMse: boolean; copyVideo: string[] }): Promise<{ backend: LibavBackend; probe: Extract<ToMain, { t: "probe"; ok: true }> }> {
    const t0 = performance.now();
    const b = new LibavBackend(src, host);
    await b.reader.init();
    const lav = (b.demux = await loadLibav("mme-demux"));
    lav.onblockread = (name: string, pos: number, len: number) => {
      void b.reader
        .read(pos, Math.max(len, 64 * 1024))
        .then((d) => {
          b.readFailures = 0;
          return lav.ff_block_reader_dev_send(name, pos, d);
        })
        .catch((e: unknown) => {
          // The reader already retried with backoff. Give FFmpeg end-of-file so it returns, and fail the run so the
          // session's recovery policy (then the player's fallback ladder) takes over instead of spinning forever.
          b.readFailures++;
          b.ioError = `network: ${String((e as Error)?.message ?? e)}`;
          host.trace(`read failed at ${pos} (${b.readFailures}): ${b.ioError}`);
          return lav.ff_block_reader_dev_send(name, pos, null);
        });
    };
    await lav.mkblockreaderdev("input", b.reader.size);
    const [fmt, streams] = await lav.ff_init_demuxer_file("input").catch((e: unknown) => {
      throw new Error(b.ioError ?? String((e as Error)?.message ?? e));
    });
    b.fmt = fmt;
    b.pkt = await lav.av_packet_alloc();
    for (const st of streams as any[]) {
      const par = await lav.ff_copyout_codecpar(st.codecpar);
      const metaPtr = await lav.AVStream_metadata(st.ptr).catch(() => 0);
      const meta: Record<string, string> = (metaPtr ? await lav.ff_copyout_dict(metaPtr).catch(() => null) : null) ?? {};
      const type = st.codec_type === lav.AVMEDIA_TYPE_VIDEO ? "video" : st.codec_type === lav.AVMEDIA_TYPE_AUDIO ? "audio" : st.codec_type === lav.AVMEDIA_TYPE_SUBTITLE ? "subtitle" : "other";
      const disposition = await lav.AVStream_disposition?.(st.ptr).catch(() => 0) ?? 0;
      b.streams.push({ index: st.index, type, codec: await lav.avcodec_get_name(st.codec_id), codecId: st.codec_id, tb: [st.time_base_num, st.time_base_den], par, lang: meta.language ?? "", title: meta.title ?? "", file: meta.filename ?? "", mime: meta.mimetype ?? "", disposition });
    }
    // attached pictures (cover art) are "video" streams too: skip ones with the attached_pic disposition (0x400)
    b.video = b.streams.find((s) => s.type === "video" && !(s.disposition & 0x400)) ?? null;
    b.audios = b.streams.filter((s) => s.type === "audio");
    b.subs = b.streams.filter((s) => s.type === "subtitle");
    // Matroska font attachments (for ASS): their data is the stream's extradata
    const fonts = b.streams
      .filter((s) => s.type === "other" && st_isFont(s) && s.par.extradata?.length)
      .map((s) => (s.par.extradata as Uint8Array).slice().buffer as ArrayBuffer);
    if (!b.video) throw new Error("unsupported: no video track");
    const d = await lav.AVFormatContext_duration(fmt);
    const dhi = await lav.AVFormatContext_durationhi(fmt);
    b.duration = tsSeconds(d, dhi, 1, 1e6) || 0;
    const st0 = tsSeconds(await lav.AVFormatContext_start_time(fmt), await lav.AVFormatContext_start_timehi(fmt), 1, 1e6);
    b.t0 = Number.isFinite(st0) && st0 > 0 ? st0 : 0;

    const v = b.video;
    // Colour tags missing at container level (MPEG-TS, AVI, raw streams): read them from the SPS in the codec record
    // or the first packets, so HDR is recognised (tone mapping) and the right YUV matrix is used.
    if ((v.codec === "h264" || v.codec === "hevc") && (!v.par.color_trc || v.par.color_trc === 2)) {
      const { loadCore } = await import("./core");
      const core = await loadCore();
      if (core) {
        const look = (d: Uint8Array | undefined) => {
          if (!d?.length) return false;
          const c = core.video_color(d, v.codec);
          const hit = c.found;
          if (hit) Object.assign(v.par, { color_primaries: c.primaries, color_trc: c.transfer, color_space: c.matrix, color_range: c.full_range ? 2 : 1 });
          c.free();
          return hit;
        };
        if (!look(v.par.extradata)) {
          for (let i = 0; i < 8; i++) {
            const [res, packets] = await lav.ff_read_frame_multi(fmt, b.pkt, { limit: 256 * 1024 });
            b.consumed = true;
            if (((packets[v.index] ?? []) as any[]).some((pk) => look(pk.data))) break;
            if (res === lav.AVERROR_EOF) break;
          }
        }
        host.trace(`colour from SPS: trc ${v.par.color_trc}, primaries ${v.par.color_primaries}, matrix ${v.par.color_space}`);
      }
    }
    const avc = v.codec === "h264" ? avcCodecString(v.par.extradata) : null;
    b.copyVideo = !!avc && (opts.copyVideo.includes("*") || opts.copyVideo.includes(avc));
    let transcode: { from: string; decoder: "webcodecs" | "software" } | undefined;
    if (!b.copyVideo) {
      b.wcConfig = await webCodecsConfig(v);
      if (!b.wcConfig && !LEGACY_VIDEO.has(v.codec) && !MODERN_VIDEO.has(v.codec)) throw new Error(`unsupported: no decoder for ${v.codec}`);
      transcode = { from: v.codec, decoder: b.wcConfig ? "webcodecs" : "software" };
      if (typeof VideoEncoder === "undefined") throw new Error("unsupported: no video encoder in this browser");
    }
    b.encoder = typeof AudioEncoder !== "undefined" && opts.aacMse ? "aac" : opts.flacMse ? "flac" : null;
    if (b.encoder === "flac") (await import("@mediabunny/flac-encoder")).registerFlacEncoder();

    const w = v.par.width || 0;
    const h = v.par.height || 0;
    const fr = v.par.framerate_num && v.par.framerate_den ? v.par.framerate_num / v.par.framerate_den : 0;
    const probe: Extract<ToMain, { t: "probe"; ok: true }> = {
      t: "probe",
      ok: true,
      backend: "libav",
      codec: b.copyVideo ? avc! : b.outCodec(w, h),
      container: await lav.ff_format_name?.(fmt).catch(() => "") ?? "",
      duration: b.duration,
      width: w,
      height: h,
      fps: fr,
      hdr: v.par.color_trc === 16 || v.par.color_trc === 18,
      audio: b.audios.map(
        (a): ProbeAudio => ({ codec: a.codec, cps: "", name: a.title, lang: a.lang, channels: a.par.ch_layout_nb_channels || a.par.channels || 2 }),
      ),
      subtitles: b.subs.map(
        (s, i): ProbeSubtitle => ({
          track: i,
          codec: s.codec,
          lang: s.lang,
          name: s.title,
          forced: !!(s.disposition & 0x40),
          header: (s.codec === "ass" || s.codec === "ssa") && s.par.extradata ? new TextDecoder().decode(s.par.extradata) : undefined,
        }),
      ),
      transcode,
      fonts,
      encoder: b.encoder,
      ms: performance.now() - t0,
    };
    host.trace(`libav open: ${v.codec} ${w}x${h} ${b.copyVideo ? "copy" : `transcode via ${transcode?.decoder}`}, ${b.audios.length} audio, ${b.subs.length} subs`);
    return { backend: b, probe };
  }

  /** H.264 profile/level the re-encode targets (sized for the picture). */
  private outCodec(w: number, h: number): string {
    const px = w * h;
    return px > 2_073_600 ? "avc1.640033" : px > 921_600 ? "avc1.640028" : "avc1.64001f";
  }

  /** Lanes are (re)started one message at a time; collect them and run one demuxing pass for both. */
  start(lane: LaneKind, gen: number, at: number, audioIndex = 0) {
    this.pending ??= { at, audioIndex };
    this.pending[lane] = gen;
    this.pending.at = at;
    if (lane === "audio") this.pending.audioIndex = audioIndex;
    if (this.scheduled) return;
    this.scheduled = true;
    setTimeout(() => {
      this.scheduled = false;
      const p = this.pending!;
      this.pending = null;
      const id = ++this.runId;
      const prev = this.running;
      this.running = prev.then(() => this.run(id, p)).catch((e) => {
        const msg = String((e as Error)?.message ?? e);
        if (/cancel/i.test(msg)) return;
        const lane: LaneKind = p.video !== undefined ? "video" : "audio";
        const gen = (p as any)[lane] as number;
        if (this.host.alive(lane, gen)) this.host.post({ t: "error", lane, gen, message: msg });
      });
    }, 0);
  }

  stop() {
    this.runId++;
  }

  private async swDecoder(codec: string): Promise<LibAV> {
    const variant = LEGACY_VIDEO.has(codec) ? "mme-video-legacy" : "mme-video-modern";
    let d = this.swDecoders.get(variant);
    if (!d) {
      this.host.trace(`loading ${variant}`);
      d = await loadLibav(variant);
      this.swDecoders.set(variant, d);
    }
    return d;
  }

  private async run(id: number, p: { video?: number; audio?: number; at: number; audioIndex: number }) {
    const { mb, host } = this;
    const lav = this.demux;
    const live = () => id === this.runId;
    const T = (lo: number | undefined, hi: number | undefined, tb: [number, number]) => tsSeconds(lo, hi, tb[0], tb[1]) - this.t0;
    const vGen = p.video;
    const aGen = p.audio;
    const aStream = aGen !== undefined ? this.audios[p.audioIndex] : undefined;
    // Start of file: reopen the demuxer if anything was read since it was opened (seeking "to the start" is
    // demuxer-specific: a time seek to the start time lands at the end of some MPEG-TS files, a byte seek to 0 lands
    // seconds in for AVI). Reads are cached, so reopening is cheap. Elsewhere: time seek backwards to a key frame,
    // and if the demuxer can't, an estimated byte position.
    if (p.at < 0.05) {
      if (this.consumed) {
        await lav.avformat_close_input_js(this.fmt).catch(() => undefined);
        const [fmt] = await lav.ff_init_demuxer_file("input");
        this.fmt = fmt;
      }
    } else {
      const [lo, hi] = secondsToI64(p.at + this.t0);
      const r = await lav.av_seek_frame(this.fmt, -1, lo, hi, 1 /* AVSEEK_FLAG_BACKWARD */);
      if (r < 0 && this.duration > 0) {
        const byte = Math.floor((this.reader.size * Math.max(0, p.at - 2)) / this.duration);
        const bh = Math.floor(byte / 4294967296);
        await lav.av_seek_frame(this.fmt, -1, byte - bh * 4294967296, bh, 2 /* AVSEEK_FLAG_BYTE */);
        host.trace(`time seek failed (${r}), byte seek to ${byte}`);
      }
    }
    host.trace(`libav run ${id} at ${p.at.toFixed(1)} v=${vGen} a=${aGen}`);

    // --- outputs ------------------------------------------------------------------------------------------------
    const mkOut = (k: LaneKind, gen: number, until: { v: number }): Output =>
      new mb.Output({
        format: new mb.Mp4OutputFormat({ fastStart: "fragmented", minimumFragmentDuration: 1 }),
        target: new mb.StreamTarget(new WritableStream({ write: (c) => host.send(k, gen, c.data, until.v) }), { chunked: false }),
      });
    const vUntil = { v: p.at };
    const aUntil = { v: p.at };
    let vOut: Output | null = null;
    let vCopy: EncodedVideoPacketSource | null = null;
    let vEnc: VideoSampleSource | null = null;
    let aOut: Output | null = null;
    let aEnc: AudioSampleSource | null = null;
    const v = this.video!;
    const vtb = v.tb;
    if (vGen !== undefined) {
      vOut = mkOut("video", vGen, vUntil);
      if (this.copyVideo) {
        vCopy = new mb.EncodedVideoPacketSource("avc");
        vOut.addVideoTrack(vCopy);
      } else {
        vEnc = new mb.VideoSampleSource({
          codec: "avc",
          fullCodecString: this.outCodec(v.par.width, v.par.height),
          bitrate: mb.QUALITY_HIGH,
          keyFrameInterval: 2,
          latencyMode: "realtime",
          hardwareAcceleration: "prefer-hardware",
        });
        vOut.addVideoTrack(vEnc);
      }
      await vOut.start();
    }
    if (aGen !== undefined && aStream && this.encoder) {
      aOut = mkOut("audio", aGen, aUntil);
      aEnc = new mb.AudioSampleSource({ codec: this.encoder, bitrate: 192_000, transform: { numberOfChannels: 2 } } as any);
      aOut.addAudioTrack(aEnc);
      await aOut.start();
    }

    // --- decoders -----------------------------------------------------------------------------------------------
    let vBase = NaN; // timestamp of the first video frame/packet (sent as the lane's offset)
    let vLastEnc = NaN;
    let aBase = NaN;
    let firstKeySeen = false; // start every lane on a key frame
    let copyFirst = true;
    const startVideo = (t: number) => {
      if (Number.isNaN(vBase) && vGen !== undefined) {
        vBase = t;
        host.post({ t: "started", lane: "video", gen: vGen, offset: t });
      }
    };
    const startAudio = (t: number) => {
      if (Number.isNaN(aBase) && aGen !== undefined) {
        aBase = t;
        host.post({ t: "started", lane: "audio", gen: aGen, offset: t });
      }
    };

    // video: WebCodecs or FFmpeg software decoder, frames -> VideoSample -> H.264 encoder
    let wc: VideoDecoder | null = null;
    const wcFrames: VideoFrame[] = [];
    let sw: { lib: LibAV; c: number; pkt: number; frame: number } | null = null;
    if (vEnc) {
      if (this.wcConfig) {
        wc = new VideoDecoder({ output: (f) => wcFrames.push(f), error: (e) => host.trace(`webcodecs decode error ${e.message}`) });
        wc.configure(this.wcConfig);
      } else {
        const lib = await this.swDecoder(v.codec);
        const [, c, pkt, frame] = await lib.ff_init_decoder(v.codecId, { codecpar: v.par, time_base: vtb }); // by codec id: decoder names differ (flv1 -> "flv")
        sw = { lib, c, pkt, frame };
      }
    }
    let ad: { c: number; pkt: number; frame: number; tb: [number, number] } | null = null;
    if (aEnc && aStream) {
      this.audioDec ??= await loadLibav("mme-audio");
      const [, c, pkt, frame] = await this.audioDec.ff_init_decoder(aStream.codecId, { codecpar: aStream.par, time_base: aStream.tb });
      ad = { c, pkt, frame, tb: aStream.tb };
    }

    // HDR (PQ / HLG) sources re-encoded to 8-bit SDR H.264 are tone mapped on the GPU first (BT.2390, BT.2020 ->
    // BT.709); without this PQ code values would be shown as BT.709 gamma (washed out, wrong colours).
    let tone: { canvas: OffscreenCanvas; p: Presenter } | null = null;
    const hdrSource = v.par.color_trc === 16 || v.par.color_trc === 18;
    if (vEnc && hdrSource && typeof OffscreenCanvas !== "undefined") {
      try {
        const { createPresenter } = await import("./render/presenter");
        const canvas = new OffscreenCanvas(v.par.width || 1920, v.par.height || 1080);
        const p = await createPresenter(canvas);
        if (p.kind !== "2d") tone = { canvas, p };
        else p.destroy();
        host.trace(`HDR source: tone mapping with ${p.kind}`);
      } catch (e) {
        host.trace(`tone mapping unavailable: ${String((e as Error)?.message ?? e)}`);
      }
    }
    const { colorFromFfmpeg } = hdrSource ? await import("./render/color") : { colorFromFfmpeg: null };

    const encodeFrame = async (f: VideoFrame) => {
      if (tone && !(f as VideoFrame & { __mmeTone?: boolean }).__mmeTone) {
        // WebCodecs-decoded HDR frame: draw (zero-copy) and take the SDR result
        tone.p.drawFrame(f);
        const sdr = new VideoFrame(tone.canvas, { timestamp: f.timestamp });
        f.close();
        f = sdr;
      }
      const t = f.timestamp / 1e6;
      if (!Number.isNaN(vLastEnc) && t <= vLastEnc) {
        f.close(); // a duplicate/backwards time would stall the muxer
        return;
      }
      vLastEnc = t;
      startVideo(t);
      vUntil.v = t;
      const sample = new mb.VideoSample(f, { timestamp: t - vBase });
      await vEnc!.add(sample);
      sample.close();
      f.close();
    };

    // Containers like AVI carry no presentation times for B-frame streams (every frame would be "0"): fill in
    // monotonic times from the frame rate whenever a decoded frame has none or goes backwards.
    const frameDur = v.par.framerate_num && v.par.framerate_den ? v.par.framerate_den / v.par.framerate_num : 1 / 25;
    let lastT = NaN;
    const monotonic = (t: number) => {
      const out = Number.isNaN(t) || (!Number.isNaN(lastT) && t <= lastT) ? (Number.isNaN(lastT) ? Math.max(0, p.at) : lastT + frameDur) : t;
      lastT = out;
      return out;
    };
    const swFrameToVideoFrame = (fr: any): VideoFrame | null => {
      const pf = PIX_FMT[fr.format];
      if (!pf) {
        host.trace(`unsupported pixel format ${fr.format}`);
        return null;
      }
      const t = monotonic(T(fr.pts, fr.ptshi, vtb));
      const layout = fr.layout?.map((l: any) => ({ offset: l.offset, stride: l.stride }));
      if (tone && colorFromFfmpeg && (pf.format.startsWith("I4") || pf.format.startsWith("I420"))) {
        const deep = pf.depth > 8;
        const buf: Uint8Array = fr.data;
        const plane = (i: number, h: number) => {
          const l = layout[i];
          const bytes = l.stride * h;
          return deep
            ? { data: new Uint16Array(buf.buffer, buf.byteOffset + l.offset, bytes / 2), stride: l.stride / 2 }
            : { data: buf.subarray(l.offset, l.offset + bytes), stride: l.stride };
        };
        const ch = (fr.height + (1 << pf.chroma[1]) - 1) >> pf.chroma[1];
        tone.p.drawYuv({
          width: fr.width,
          height: fr.height,
          planes: [plane(0, fr.height), plane(1, ch), plane(2, ch)],
          chroma: pf.chroma,
          color: colorFromFfmpeg(v.par.color_space, v.par.color_trc, v.par.color_primaries, v.par.color_range, pf.depth),
        });
        const out = new VideoFrame(tone.canvas, { timestamp: Math.round(t * 1e6) });
        (out as VideoFrame & { __mmeTone?: boolean }).__mmeTone = true;
        return out;
      }
      return new VideoFrame(fr.data, {
        format: pf.format,
        codedWidth: fr.width,
        codedHeight: fr.height,
        timestamp: Math.round(t * 1e6),
        layout,
        colorSpace: { fullRange: !!pf.full || v.par.color_range === 2 },
      } as VideoFrameBufferInit);
    };

    const audioFramesToSamples = async (frames: any[]) => {
      for (const fr of frames) {
        const t = T(fr.pts, fr.ptshi, ad!.tb);
        if (Number.isNaN(t)) continue;
        startAudio(t);
        aUntil.v = t;
        const ch = fr.channels ?? fr.ch_layout_nb_channels ?? 2;
        const n = fr.nb_samples;
        const planar = Array.isArray(fr.data);
        const fmtName = audioFormat(this.audioDec!, fr.format, planar);
        if (!fmtName) continue;
        let data: ArrayBufferView;
        if (planar) {
          const parts = fr.data as ArrayBufferView[];
          const bytes = parts.reduce((s, p) => s + p.byteLength, 0);
          const out = new Uint8Array(bytes);
          let o = 0;
          for (const p of parts) {
            out.set(new Uint8Array(p.buffer, p.byteOffset, p.byteLength), o);
            o += p.byteLength;
          }
          data = out;
        } else data = fr.data;
        const s = new mb.AudioSample({ data: data as any, format: fmtName as any, numberOfChannels: ch, sampleRate: fr.sample_rate, timestamp: t - aBase });
        void n;
        await aEnc!.add(s);
        s.close();
      }
    };

    // --- demux loop ---------------------------------------------------------------------------------------------
    const subIndex = new Map(this.subs.map((s, i) => [s.index, i]));
    let eof = false;
    let batches = 0;
    let abatches = 0;
    while (live() && !eof) {
      if (vGen !== undefined) await host.gate("video", vGen);
      if (aGen !== undefined && aEnc) await host.gate("audio", aGen);
      if (!live()) break;
      const [res, packets] = await lav.ff_read_frame_multi(this.fmt, this.pkt, { limit: 512 * 1024 });
      this.consumed = true;
      if (this.ioError) {
        const e = this.ioError;
        this.ioError = null;
        throw new Error(e);
      }
      if (res === lav.AVERROR_EOF) eof = true;
      else if (res !== 0 && res !== -lav.EAGAIN) throw new Error(`network: demux error ${res}`);

      // video
      const vp: any[] = (packets[v.index] ?? []) as any[];
      if (vGen !== undefined && vp.length) {
        if (vCopy) {
          for (const pk of vp) {
            const key = !!(pk.flags & 1);
            if (!firstKeySeen && !key) continue;
            firstKeySeen = true;
            const t = T(pk.pts, pk.ptshi, vtb);
            const dts = T(pk.dts, pk.dtshi, vtb);
            const ts = Number.isNaN(t) ? dts : t;
            startVideo(ts);
            vUntil.v = ts;
            const dur = tsSeconds(pk.duration ?? 0, 0, vtb[0], vtb[1]) || 0;
            const meta = copyFirst ? { decoderConfig: { codec: avcCodecString(v.par.extradata)!, description: v.par.extradata, codedWidth: v.par.width, codedHeight: v.par.height } } : undefined;
            copyFirst = false;
            await vCopy.add(new mb.EncodedPacket(pk.data, key ? "key" : "delta", ts - vBase, dur), meta);
          }
        } else if (wc) {
          for (const pk of vp) {
            const t = T(pk.pts, pk.ptshi, vtb);
            const key = !!(pk.flags & 1);
            if (!firstKeySeen && !key) continue;
            wc.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: Math.round((Number.isNaN(t) ? 0 : t) * 1e6), data: pk.data }));
          }
          while (wc.decodeQueueSize > 8) await new Promise((r) => setTimeout(r, 1));
          for (const f of wcFrames.splice(0)) await encodeFrame(f);
        } else if (sw) {
          const frames = await sw.lib.ff_decode_multi(sw.c, sw.pkt, sw.frame, vp, { ignoreErrors: true });
          if (batches++ < 3) host.trace(`video batch: ${vp.length} packets -> ${frames.length} frames${frames[0] ? ` (fmt ${frames[0].format} ${frames[0].width}x${frames[0].height})` : ""}`);
          for (const fr of frames) {
            const f = swFrameToVideoFrame(fr);
            if (f) await encodeFrame(f);
          }
        }
      }
      // audio (selected track only)
      if (ad && aStream) {
        const ap: any[] = (packets[aStream.index] ?? []) as any[];
        if (ap.length) {
          const frames = await this.audioDec!.ff_decode_multi(ad.c, ad.pkt, ad.frame, ap, { ignoreErrors: true });
          if (abatches++ < 2) host.trace(`audio batch: ${ap.length} packets -> ${frames.length} frames${frames[0] ? ` (fmt ${frames[0].format}, ${Array.isArray(frames[0].data) ? "planar" : "packed"}, ${frames[0].sample_rate} Hz)` : ""}`);
          await audioFramesToSamples(frames);
        }
      }
      // subtitles: forward everything (cheap), main keeps what the viewer picks
      for (const [si, track] of subIndex) {
        const sp: any[] = (packets[si] ?? []) as any[];
        const s = this.streams.find((x) => x.index === si)!;
        for (const pk of sp) {
          const start = T(pk.pts, pk.ptshi, s.tb);
          const dur = tsSeconds(pk.duration ?? 0, 0, s.tb[0], s.tb[1]) || 0;
          if (Number.isNaN(start)) continue;
          const bytes = (pk.data as Uint8Array).slice();
          host.post({ t: "sub", track, start, end: start + dur, data: bytes.buffer, ...(isText(s.codec) ? { text: new TextDecoder().decode(bytes) } : {}) }, [bytes.buffer]);
        }
      }
    }
    if (!live()) {
      tone?.p.destroy();
      wc?.close();
      if (sw) await sw.lib.ff_free_decoder(sw.c, sw.pkt, sw.frame);
      if (ad) await this.audioDec!.ff_free_decoder(ad.c, ad.pkt, ad.frame);
      await vOut?.cancel().catch(() => undefined);
      await aOut?.cancel().catch(() => undefined);
      return;
    }
    // end of file: drain decoders, finish outputs
    if (wc) {
      await wc.flush().catch(() => undefined);
      for (const f of wcFrames.splice(0)) await encodeFrame(f);
      wc.close();
    }
    if (sw) {
      const frames = await sw.lib.ff_decode_multi(sw.c, sw.pkt, sw.frame, [], { fin: true, ignoreErrors: true });
      for (const fr of frames) {
        const f = swFrameToVideoFrame(fr);
        if (f) await encodeFrame(f);
      }
      await sw.lib.ff_free_decoder(sw.c, sw.pkt, sw.frame);
    }
    if (ad) {
      await audioFramesToSamples(await this.audioDec!.ff_decode_multi(ad.c, ad.pkt, ad.frame, [], { fin: true, ignoreErrors: true }));
      await this.audioDec!.ff_free_decoder(ad.c, ad.pkt, ad.frame);
    }
    tone?.p.destroy();
    // Never finalise an empty track: an MP4 header without samples makes the MediaSource fail for good.
    if (vGen !== undefined && Number.isNaN(vBase)) throw new Error(`decode: no video decoded (${v.codec}) from ${p.at.toFixed(1)} s`);
    if (vOut && vGen !== undefined) {
      await vOut.finalize();
      host.post({ t: "done", lane: "video", gen: vGen });
    }
    if (aOut && aGen !== undefined) {
      await aOut.finalize();
      host.post({ t: "done", lane: "audio", gen: aGen });
    }
  }

  async dispose() {
    this.runId++;
    await this.running.catch(() => undefined);
    try {
      await this.demux.avformat_close_input_js(this.fmt);
    } catch {
      /* already closed */
    }
    for (const l of [this.demux, this.audioDec, ...this.swDecoders.values()]) l?.terminate?.();
  }

  get mb(): MB {
    return this.host.mb;
  }
}

/** libav.js AVSampleFormat -> mediabunny AudioSampleFormat. */
function audioFormat(lav: LibAV, f: number, planar: boolean): string | null {
  const m: Record<number, string> = {
    [lav.AV_SAMPLE_FMT_U8]: "u8",
    [lav.AV_SAMPLE_FMT_S16]: "s16",
    [lav.AV_SAMPLE_FMT_S32]: "s32",
    [lav.AV_SAMPLE_FMT_FLT]: "f32",
    [lav.AV_SAMPLE_FMT_U8P]: "u8-planar",
    [lav.AV_SAMPLE_FMT_S16P]: "s16-planar",
    [lav.AV_SAMPLE_FMT_S32P]: "s32-planar",
    [lav.AV_SAMPLE_FMT_FLTP]: "f32-planar",
  };
  const name = m[f];
  if (!name) return null;
  return planar === name.endsWith("-planar") ? name : null;
}
