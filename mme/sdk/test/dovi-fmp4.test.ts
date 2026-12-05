import { test } from "node:test";
import assert from "node:assert/strict";
import { addDoviBox, doviBaseCompatible, findDovi } from "../src/dovi";
import { SyncFlagFixer } from "../src/fmp4-flags";

const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
const be32 = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const box = (type: string, body: number[]) => [...be32(8 + body.length), ...ascii(type), ...body];
const record = (profile: number, level: number, bl: boolean, compat: number) => {
  const r = new Array(24).fill(0);
  r[0] = 1;
  r[2] = (profile << 1) | (level >> 5);
  r[3] = ((level & 31) << 3) | (1 << 2) | (bl ? 1 : 0); // rpu present, no EL
  r[4] = compat << 4;
  return r;
};

test("Dolby Vision record found in Matroska (BlockAdditionMapping) and MP4 (dvcC box)", () => {
  // Matroska: … BlockAddIDType = "dvcC" (0x41E7, size 4), BlockAddIDExtraData (0x41ED, size 24) …
  const mkv = new Uint8Array([...new Array(40).fill(0xec), 0x41, 0xe7, 0x84, ...ascii("dvcC"), 0x41, 0xed, 0x98, ...record(8, 6, true, 1), 0, 0]);
  const p8 = findDovi(mkv)!;
  assert.deepEqual([p8.profile, p8.level, p8.bl, p8.compat, p8.rpu, p8.el], [8, 6, true, 1, true, false]);
  assert.ok(doviBaseCompatible(p8), "8.1 has an HDR10 layer");

  const mp4 = new Uint8Array([...new Array(16).fill(0), ...box("dvcC", record(5, 9, true, 0))]);
  const p5 = findDovi(mp4)!;
  assert.deepEqual([p5.profile, p5.level, p5.compat], [5, 9, 0]);
  assert.ok(!doviBaseCompatible(p5), "profile 5 has no HDR10 layer");

  assert.equal(findDovi(new Uint8Array(ascii("no dolby vision here at all"))), null);
});

test("dvcC added to the HEVC sample entry; sizes adjusted; profile 5 renamed to dvh1", () => {
  const entry = box("hvc1", [...new Array(78).fill(0), ...box("hvcC", [1, 2, 3])]);
  const stsd = box("stsd", [0, 0, 0, 0, ...be32(1), ...entry]);
  const moov = new Uint8Array(box("moov", box("trak", box("mdia", box("minf", box("stbl", stsd))))));
  const d = findDovi(new Uint8Array(box("dvcC", record(5, 6, true, 0))))!;
  const out = addDoviBox(moov, d, true);
  assert.equal(out.length, moov.length + 32);
  const dv = new DataView(out.buffer);
  assert.equal(dv.getUint32(0), out.length, "moov size");
  const text = String.fromCharCode(...out);
  const e = text.indexOf("dvh1") - 4;
  assert.ok(e > 0, "entry renamed");
  assert.equal(dv.getUint32(e), entry.length + 32, "entry size");
  assert.equal(text.indexOf("dvcC"), e + entry.length + 4, "record box at the end of the entry");
  assert.equal(addDoviBox(moov, d, false).length, moov.length + 32);
});

test("fragments cut at fake key frames get their true sync flags back", () => {
  const KEY = 0x02000000;
  const DELTA = 0x01010000;
  // tfhd: default duration/size/flags (delta) + default-base-is-moof; trun: data offset + first-sample flags (key)
  const tfhd = box("tfhd", [0, 0x02, 0x00, 0x38, ...be32(1), ...be32(1000), ...be32(500), ...be32(DELTA)]);
  const trun = box("trun", [1, 0, 0, 0x05, ...be32(3), ...be32(0), ...be32(KEY)]);
  const moof = box("moof", [...box("mfhd", [0, 0, 0, 0, ...be32(1)]), ...box("traf", [...tfhd, ...trun])]);
  const mdat = box("mdat", [9, 9, 9]);
  const fix = new SyncFlagFixer();
  for (const k of [false, false, false]) fix.push(k); // the first sample was a delta frame marked key for the cut
  const bytes = new Uint8Array([...moof, ...mdat]);
  assert.deepEqual(fix.feed(bytes.subarray(0, 30)), [], "waits for a whole box");
  const [out] = fix.feed(bytes.subarray(30));
  assert.equal(out.length, bytes.length, "moof + mdat in one piece");
  const at = String.fromCharCode(...out).indexOf("trun") + 4 + 4 + 4 + 4; // type, version/flags, count, data offset
  assert.equal(new DataView(out.buffer, out.byteOffset).getUint32(at), DELTA);

  const fix2 = new SyncFlagFixer();
  for (const k of [true, false, false]) fix2.push(k); // a real key frame keeps its flag
  const [out2] = fix2.feed(bytes);
  assert.equal(new DataView(out2.buffer, out2.byteOffset).getUint32(at), KEY);
});
