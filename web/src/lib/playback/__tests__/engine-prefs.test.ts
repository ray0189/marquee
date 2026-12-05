import { describe, expect, it } from "vitest";
import { SERVER_DEFAULTS } from "../contracts";
import { resolvePrefs, toEnginePrefs } from "../prefs";

describe("player prefs -> MME engine prefs", () => {
  it("maps defaults to the engine's automatic settings", () => {
    const p = resolvePrefs(SERVER_DEFAULTS, {});
    expect(toEnginePrefs(p)).toEqual({ buffering: "auto", bufferSeconds: null, hardwareAcceleration: "auto", softwareDecode: "auto", hdrToSdr: "auto", downmix: "auto" });
  });
  it("maps each advanced choice", () => {
    const p = resolvePrefs(SERVER_DEFAULTS, { buffering: "aggressive", bufferSeconds: 120, hardwareAcceleration: "avoid", softwareDecoding: true, hdrToSdr: "prefer_sdr" });
    expect(toEnginePrefs(p)).toMatchObject({ buffering: "long", bufferSeconds: 120, hardwareAcceleration: "prefer-software", softwareDecode: "always", hdrToSdr: "always" });
    expect(toEnginePrefs(resolvePrefs(SERVER_DEFAULTS, { buffering: "conservative", hdrToSdr: "never" }))).toMatchObject({ buffering: "data-saver", hdrToSdr: "never" });
  });
});
