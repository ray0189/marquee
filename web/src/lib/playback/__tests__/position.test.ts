import { describe, expect, it } from "vitest";
import { cutOf, mapPosition } from "../position";

describe("cutOf", () => {
  it("names common cuts", () => {
    expect(cutOf("Film.2010.Extended.Edition.1080p")).toBe("extended");
    expect(cutOf("Film 2010 Directors Cut 2160p")).toBe("directors");
    expect(cutOf("Film.2010.Director's.Cut")).toBe("directors");
    expect(cutOf("Film.2010.UNRATED.720p")).toBe("unrated");
    expect(cutOf("Film.2010.1080p.WEB-DL")).toBe("");
  });
});

describe("mapPosition", () => {
  it("keeps absolute time for the same cut even if durations differ", () => {
    expect(mapPosition({ pos: 3600, fromDur: 7200, toDur: 7600, fromCut: "", toCut: "" })).toEqual({ at: 3600, rule: "absolute" });
  });
  it("maps proportionally between different cuts with >2% difference", () => {
    const r = mapPosition({ pos: 3600, fromDur: 7200, toDur: 9000, fromCut: "", toCut: "extended" });
    expect(r.rule).toBe("proportional");
    expect(r.at).toBeCloseTo(4500);
  });
  it("keeps absolute time between cuts within 2%", () => {
    expect(mapPosition({ pos: 3600, fromDur: 7200, toDur: 7300, fromCut: "", toCut: "imax" }).rule).toBe("absolute");
  });
  it("keeps absolute time when a duration is unknown", () => {
    expect(mapPosition({ pos: 3600, fromDur: null, toDur: 9000, fromCut: "", toCut: "extended" })).toEqual({ at: 3600, rule: "absolute" });
    expect(mapPosition({ pos: 3600, fromDur: 7200, toDur: NaN, fromCut: "", toCut: "extended" })).toEqual({ at: 3600, rule: "absolute" });
  });
  it("clamps to the new file's end", () => {
    expect(mapPosition({ pos: 7190, fromDur: null, toDur: 7000, fromCut: "", toCut: "" }).at).toBe(6995);
  });
});
