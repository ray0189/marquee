import { describe, expect, it } from "vitest";
import { serverProfile } from "../playbackClient";

const v = (mse: boolean, hardware: boolean | null) => ({ mse, webcodecs: true, hardware, smooth: true });
const a = (native: boolean) => ({ native, engine: true });

describe("serverProfile", () => {
  it("flattens the SDK profile into the server's DeviceProfile booleans", () => {
    const p = serverProfile({
      maxRes: 2160, hdr: false, dv: false,
      h264: v(true, true), hevc: v(true, true), vp9: v(true, false), av1: v(false, null),
      ac3: a(false), eac3: a(true), dts: a(false), truehd: a(false), flac: a(true), aac: a(true), opus: a(true),
      mse: true, mms: false, wcodecs: true, cores: 8, memGB: null, downlinkMbps: 10, measuredMbps: null, probeMs: 40,
    });
    expect(p).toMatchObject({ maxRes: 2160, hevc: true, vp9: true, av1: false, ac3: false, eac3: true, mse: true, wcodecs: true, cores: 8, downlinkMbps: 10 });
    expect(p.hw).toEqual(["avc", "hevc"]);
    expect(p.memGB).toBeUndefined();
    for (const k of ["hevc", "av1", "vp9", "ac3", "eac3", "dts", "truehd"]) expect(typeof p[k]).toBe("boolean");
  });
});
