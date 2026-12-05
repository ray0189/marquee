import { describe, expect, it } from "vitest";
import { capFor, lowerSource, nextSource, orderSources, type QItem } from "../quality";

const it_ = (hash: string, resolution: number, size: number, extra: Partial<QItem> = {}): QItem => ({ hash: hash.padEnd(40, "0"), title: hash, size, cached: true, release: { resolution, hdr: [] }, ...extra });
const A = it_("a", 2160, 40e9);
const B = it_("b", 1080, 8e9);
const C = it_("c", 720, 2e9);
const D = it_("d", 1080, 4e9, { release: { resolution: 1080, hdr: ["HDR10"] } });
const ctx = { deviceMaxRes: 1080, hdrScreen: false, runtimeMin: 120, exclude: new Set<string>(), pathOf: () => "remux" as const };
const P = { quality: "auto" as const, resolution: null, maxBitrateMbps: 0, hdrToSdr: "auto" as const };
const hashes = (l: QItem[]) => l.map((x) => x.title);

describe("capFor", () => {
  it("follows the mode and an explicit resolution wins", () => {
    expect(capFor("auto", null, 1440)).toBe(1440);
    expect(capFor("max", null, 1080)).toBe(4320);
    expect(capFor("balanced", null, 2160)).toBe(1080);
    expect(capFor("data_saver", null, 2160)).toBe(720);
    expect(capFor("max", 720, 2160)).toBe(720);
  });
});

describe("orderSources", () => {
  it("auto keeps the browser ranking but moves over-cap sources to the end", () => {
    expect(hashes(orderSources([A, B, C], P, ctx))).toEqual(["b", "c", "a"]);
  });
  it("max puts the tallest first", () => {
    expect(hashes(orderSources([B, C, A], { ...P, quality: "max" }, ctx))).toEqual(["a", "b", "c"]);
  });
  it("data saver prefers the smallest file within 720p", () => {
    expect(hashes(orderSources([A, B, C], { ...P, quality: "data_saver" }, ctx))[0]).toBe("c");
  });
  it("explicit resolution takes the tallest within the cap", () => {
    expect(hashes(orderSources([C, B, A], { ...P, resolution: 1080 }, { ...ctx, deviceMaxRes: 2160 }))).toEqual(["b", "c", "a"]);
  });
  it("bitrate cap moves heavy files down", () => {
    // B: 8 GB over 120 min ~ 8.9 Mbps
    expect(hashes(orderSources([B, C], { ...P, maxBitrateMbps: 5 }, ctx))).toEqual(["c", "b"]);
  });
  it("prefer SDR puts HDR after SDR", () => {
    expect(hashes(orderSources([D, B], { ...P, hdrToSdr: "prefer_sdr" }, ctx))).toEqual(["b", "d"]);
  });
  it("excluded sources go last but are never dropped", () => {
    const out = orderSources([B, C], P, { ...ctx, exclude: new Set([B.hash]) });
    expect(hashes(out)).toEqual(["c", "b"]);
  });
});

describe("next/lower source", () => {
  it("skips the current and excluded sources", () => {
    expect(nextSource([B, C, A], B.hash, new Set([C.hash]))?.title).toBe("a");
    expect(nextSource([B], B.hash, new Set())).toBeNull();
  });
  it("finds a strictly lower resolution", () => {
    expect(lowerSource([A, B, C], 1080, B.hash, new Set())?.title).toBe("c");
    expect(lowerSource([A, B], 1080, B.hash, new Set())).toBeNull();
  });
});
