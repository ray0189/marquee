/**
 * Small video fragments without lying to the browser about key frames.
 *
 * mediabunny only ends an fMP4 fragment on a key frame, so the first picture (and every seek) waited for a whole
 * group of pictures: 2–10 s of video, 15–50 MB for a 4K remux, before the browser got anything it could show.
 * The video lane therefore tells the muxer that some delta frames are key frames, so it can cut fragments of ~0.3 s.
 * Those frames are anchors only: a frame whose time is later than every frame before it, so the muxer's decode
 * times come out exactly as for the real key frames. This class then puts the true sync flags back into each
 * `moof` before the bytes leave the worker; the browser still only sees the file's real key frames as such.
 */

const KEY = 0x02000000; // sample_depends_on = 2 (I-frame), sync
const DELTA = 0x01010000; // sample_depends_on = 1, sample_is_non_sync_sample

const u32 = (b: Uint8Array, o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const type4 = (b: Uint8Array, o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
const put32 = (b: Uint8Array, o: number, v: number) => {
  b[o] = v >>> 24;
  b[o + 1] = (v >>> 16) & 255;
  b[o + 2] = (v >>> 8) & 255;
  b[o + 3] = v & 255;
};

/** Size and header length of the box at `o`, or null if the header isn't all there yet. */
function boxAt(b: Uint8Array, o: number, end: number): { size: number; head: number } | null {
  if (end - o < 8) return null;
  let size = u32(b, o);
  let head = 8;
  if (size === 1) {
    if (end - o < 16) return null;
    size = u32(b, o + 8) * 2 ** 32 + u32(b, o + 12);
    head = 16;
  } else if (size === 0) size = end - o; // "to the end": only ever the last box
  return { size, head };
}

export class SyncFlagFixer {
  private real: boolean[] = [];
  /** Optional rewrite of the init segment's moov (e.g. adding the Dolby Vision configuration box). */
  onMoov: ((moov: Uint8Array) => Uint8Array) | null = null;
  private pending = new Uint8Array(0);

  /** Record a packet's true key-frame status, in the order the packets are given to the muxer. */
  push(isKey: boolean) {
    this.real.push(isKey);
  }

  /** Feed muxer output; returns the complete top-level boxes so far, with `moof` sample flags corrected. */
  feed(data: Uint8Array): Uint8Array[] {
    const buf = new Uint8Array(this.pending.length + data.length);
    buf.set(this.pending);
    buf.set(data, this.pending.length);
    const out: Uint8Array[] = [];
    let o = 0;
    for (;;) {
      const h = boxAt(buf, o, buf.length);
      if (!h || o + h.size > buf.length) break;
      let box: Uint8Array = buf.subarray(o, o + h.size);
      const t = type4(buf, o + 4);
      if (t === "moof") this.fixMoof(box);
      else if (t === "moov" && this.onMoov) box = this.onMoov(box.slice());
      out.push(box);
      o += h.size;
    }
    this.pending = buf.slice(o);
    if (out.length > 1) {
      // one append per fragment: moof + mdat together
      const all = new Uint8Array(out.reduce((n, x) => n + x.length, 0));
      let at = 0;
      for (const x of out) {
        all.set(x, at);
        at += x.length;
      }
      return [all];
    }
    return out.map((x) => x.slice());
  }

  private fixMoof(moof: Uint8Array) {
    this.walk(moof, 8, moof.length, (type, s, e) => {
      if (type === "traf") this.fixTraf(moof, s, e);
    });
  }

  private walk(b: Uint8Array, from: number, to: number, fn: (type: string, start: number, end: number) => void) {
    let o = from;
    while (o + 8 <= to) {
      const h = boxAt(b, o, to);
      if (!h || h.size < 8) return;
      fn(type4(b, o + 4), o + h.head, o + h.size);
      o += h.size;
    }
  }

  private fixTraf(b: Uint8Array, from: number, to: number) {
    let tfhdFlagsAt = -1;
    let trun = -1;
    this.walk(b, from, to, (type, s) => {
      if (type === "tfhd") {
        const flags = u32(b, s) & 0xffffff;
        if (flags & 0x20) tfhdFlagsAt = s + 8 + (flags & 0x01 ? 8 : 0) + (flags & 0x02 ? 4 : 0) + (flags & 0x08 ? 4 : 0) + (flags & 0x10 ? 4 : 0);
      } else if (type === "trun") trun = s;
    });
    if (trun < 0) return;
    const flags = u32(b, trun) & 0xffffff;
    const n = u32(b, trun + 4);
    const real = this.real.splice(0, n);
    let o = trun + 8 + (flags & 0x01 ? 4 : 0);
    const val = (i: number) => (real[i] ? KEY : DELTA);
    if (flags & 0x400) {
      const per = (flags & 0x100 ? 4 : 0) + (flags & 0x200 ? 4 : 0) + 4 + (flags & 0x800 ? 4 : 0);
      o += flags & 0x04 ? 4 : 0;
      const at = o + (flags & 0x100 ? 4 : 0) + (flags & 0x200 ? 4 : 0);
      for (let i = 0; i < n; i++) put32(b, at + i * per, val(i));
    } else if (flags & 0x04) {
      put32(b, o, val(0)); // first sample; the rest use the tfhd default (delta)
      if (tfhdFlagsAt >= 0 && n > 1) put32(b, tfhdFlagsAt, real.slice(1).every(Boolean) ? KEY : DELTA);
    } else if (tfhdFlagsAt >= 0 && n >= 1) {
      put32(b, tfhdFlagsAt, real.every(Boolean) ? KEY : val(0));
    }
  }
}
