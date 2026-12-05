/**
 * Dolby Vision, read from the file instead of guessed from the release name.
 *
 * The DOVIDecoderConfigurationRecord (ETSI / Dolby "dvcC", "dvvC", "dvwC") says which profile a file is and whether
 * its base layer is something a plain HEVC decoder can show: profile 8.1 = HDR10, 8.2 = SDR, 8.4 = HLG, profile 7 =
 * HDR10 (Blu-ray), profile 5 = none (IPT-PQ, wrong colours without a Dolby Vision decoder). In MP4 it is a box in
 * the sample entry; in Matroska it is the BlockAddIDExtraData of a BlockAdditionMapping whose BlockAddIDType is the
 * same four letters. Both sit near the start of a normal file, so the first 256 KB is searched.
 */

export interface DoviConfig {
  profile: number;
  level: number;
  rpu: boolean;
  el: boolean;
  bl: boolean;
  /** bl_signal_compatibility_id: 0 none, 1 HDR10, 2 SDR, 4 HLG, 6 Blu-ray HDR10. */
  compat: number;
  /** The record itself (24 bytes), copied into the fMP4 sample entry for browsers that decode Dolby Vision. */
  record: Uint8Array;
}

/** Profiles whose base layer a normal HEVC decoder shows correctly. */
export const doviBaseCompatible = (d: DoviConfig) => d.bl && [1, 2, 4, 6].includes(d.compat);

export function parseDoviRecord(r: Uint8Array): DoviConfig | null {
  if (r.length < 5) return null;
  const major = r[0];
  if (major < 1 || major > 3) return null;
  const profile = r[2] >> 1;
  const level = ((r[2] & 1) << 5) | (r[3] >> 3);
  if (profile > 20 || level > 20) return null;
  const record = new Uint8Array(24);
  record.set(r.subarray(0, 24));
  return { profile, level, rpu: !!((r[3] >> 2) & 1), el: !!((r[3] >> 1) & 1), bl: !!(r[3] & 1), compat: r[4] >> 4, record };
}

const u32 = (b: Uint8Array, o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;

/** EBML variable-length size at `o`: value and byte length, or null. */
function vint(b: Uint8Array, o: number): { value: number; len: number } | null {
  const first = b[o];
  if (!first) return null;
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 8 || o + len > b.length) return null;
  let value = first & (0xff >> len);
  for (let i = 1; i < len; i++) value = value * 256 + b[o + i];
  return { value, len };
}

/** The BlockAddIDExtraData (0x41ED) payload within `span` bytes either side of `at`. */
function mkvExtraData(b: Uint8Array, at: number, span: number): Uint8Array | null {
  for (let j = Math.max(0, at - span); j < Math.min(b.length - 3, at + span); j++) {
    if (b[j] !== 0x41 || b[j + 1] !== 0xed) continue;
    const v = vint(b, j + 2);
    if (!v || v.value < 5 || v.value > 64) continue;
    const s = j + 2 + v.len;
    if (s + v.value <= b.length) return b.subarray(s, s + v.value);
  }
  return null;
}

/** Find the Dolby Vision configuration in the first bytes of an MP4 or Matroska file. */
export function findDovi(b: Uint8Array): DoviConfig | null {
  for (let i = 4; i + 4 <= b.length; i++) {
    if (b[i] !== 0x64 || b[i + 1] !== 0x76 || b[i + 3] !== 0x43) continue; // "dv?C"
    if (b[i + 2] !== 0x63 && b[i + 2] !== 0x76 && b[i + 2] !== 0x77) continue; // dvcC / dvvC / dvwC
    const size = u32(b, i - 4);
    const rec = size >= 8 + 5 && size <= 8 + 64 ? b.subarray(i + 4, i - 4 + size) : mkvExtraData(b, i, 96);
    const d = rec && parseDoviRecord(rec);
    if (d) return d;
  }
  return null;
}

/**
 * Add a dvcC/dvvC box (the file's own record) to the video sample entry of an fMP4 init segment, optionally renaming
 * the entry to `dvh1` (profile 5, which has no HEVC-compatible base layer). Returns a new moov, sizes adjusted.
 */
export function addDoviBox(moov: Uint8Array, d: DoviConfig, rename: boolean): Uint8Array {
  const kind = d.profile > 7 ? "dvvC" : "dvcC";
  const path = ["moov", "trak", "mdia", "minf", "stbl", "stsd"];
  const type = (o: number) => String.fromCharCode(moov[o + 4], moov[o + 5], moov[o + 6], moov[o + 7]);
  const parents: number[] = [];
  let o = 0;
  let end = moov.length;
  for (let depth = 0; depth < path.length; depth++) {
    let found = -1;
    while (o + 8 <= end) {
      const size = u32(moov, o);
      if (size < 8) return moov;
      if (type(o) === path[depth]) {
        found = o;
        break;
      }
      o += size;
    }
    if (found < 0) return moov;
    parents.push(found);
    end = found + u32(moov, found);
    o = found + (path[depth] === "stsd" ? 16 : 8); // stsd: full box header + entry count
  }
  const entry = o;
  const t = type(entry);
  if (t !== "hvc1" && t !== "hev1") return moov;
  const entryEnd = entry + u32(moov, entry);
  const box = new Uint8Array(32);
  new DataView(box.buffer).setUint32(0, 32);
  box.set([...kind].map((c) => c.charCodeAt(0)), 4);
  box.set(d.record, 8);
  const out = new Uint8Array(moov.length + 32);
  out.set(moov.subarray(0, entryEnd));
  out.set(box, entryEnd);
  out.set(moov.subarray(entryEnd), entryEnd + 32);
  const dv = new DataView(out.buffer);
  for (const p of [...parents, entry]) dv.setUint32(p, u32(out, p) + 32);
  if (rename) out.set([0x64, 0x76, 0x68, 0x31], entry + 4); // "dvh1"
  return out;
}
