import { describe, expect, it } from "vitest";
import { RecoveryLadder, type LadderCtx } from "../recovery";

const all: LadderCtx = { engineAvailable: true, transcodeAvailable: true, refreshAvailable: true, autoSwitch: true, hasNextSource: true, hasLowerQuality: true };
const steps = (l: RecoveryLadder, cls: Parameters<RecoveryLadder["next"]>[0], ctx: LadderCtx, n: number, t0 = 0, gap = 10_000) => {
  const out: (string | null)[] = [];
  for (let i = 0; i < n; i++) {
    const d = l.next(cls, ctx, t0 + i * gap);
    out.push(d.step);
  }
  return out;
};

describe("RecoveryLadder", () => {
  it("decode errors: engine, then another source; the provider's transcode is the last resort", () => {
    const l = new RecoveryLadder({ maxRetries: 3 });
    expect(steps(l, "decode", all, 2)).toEqual(["engine", "source"]);
    const solo = new RecoveryLadder({ maxRetries: 3 });
    expect(steps(solo, "decode", { ...all, hasNextSource: false, hasLowerQuality: false }, 2)).toEqual(["engine", "transcode"]);
  });
  it("expired links refresh before switching source", () => {
    const l = new RecoveryLadder({ maxRetries: 3 });
    expect(steps(l, "expired", all, 4)).toEqual(["refresh", "refresh", "source", "source"]);
  });
  it("respects max_retries for source switches across sources", () => {
    const l = new RecoveryLadder({ maxRetries: 1 });
    expect(l.next("unsupported", { ...all, engineAvailable: false, transcodeAvailable: false }, 0).step).toBe("source");
    l.onSourceChange();
    expect(l.next("unsupported", { ...all, engineAvailable: false, transcodeAvailable: false }, 20_000)).toEqual({ step: null, reason: "exhausted" });
  });
  it("never switches source when auto-switch is off", () => {
    const l = new RecoveryLadder({ maxRetries: 3 });
    const ctx = { ...all, autoSwitch: false, engineAvailable: false, transcodeAvailable: false };
    expect(l.next("decode", ctx, 0)).toEqual({ step: null, reason: "exhausted" });
  });
  it("max_retries 0 still allows path changes (engine/transcode) but no retries or switches", () => {
    const l = new RecoveryLadder({ maxRetries: 0 });
    expect(steps(l, "stall", all, 3)).toEqual(["engine", "transcode", null]);
  });
  it("ignores soft failures inside the cooldown but not hard ones", () => {
    const l = new RecoveryLadder({ maxRetries: 3, cooldownMs: 8000 });
    expect(l.next("stall", all, 0).step).toBe("recover");
    expect(l.next("stall", all, 3000)).toEqual({ step: null, reason: "cooldown" });
    expect(l.next("decode", all, 3000).step).toBe("engine");
  });
  it("backs off reconnects exponentially", () => {
    const l = new RecoveryLadder({ maxRetries: 3 });
    const a = l.next("network", all, 0);
    expect(a).toMatchObject({ step: "reconnect", waitMs: 1000 });
    expect(l.next("network", all, 10_000)).toMatchObject({ step: "reconnect", waitMs: 2000 });
    expect(steps(l, "network", all, 3, 20_000)).toEqual(["refresh", "refresh", "source"]);
  });
  it("stops after too many actions in the window (loop guard)", () => {
    const l = new RecoveryLadder({ maxRetries: 10, windowMax: 3, windowMs: 60_000, cooldownMs: 0 });
    for (let i = 0; i < 3; i++) {
      l.onSourceChange();
      expect(l.next("decode", all, i * 1000).step).not.toBeNull();
    }
    expect(l.next("decode", all, 4000)).toEqual({ step: null, reason: "loop" });
    expect(l.stopped).toBe(true);
  });
  it("aborted and non-actionable signals are ignored", () => {
    const l = new RecoveryLadder({ maxRetries: 3 });
    expect(l.next("aborted", all, 0)).toEqual({ step: null, reason: "ignored" });
    expect(l.next("stall", all, 0, false)).toEqual({ step: null, reason: "ignored" });
  });
  it("healthy playback re-arms the cheap retries only", () => {
    const l = new RecoveryLadder({ maxRetries: 1, cooldownMs: 0 });
    expect(l.next("stall", all, 0).step).toBe("recover");
    expect(l.next("stall", all, 1).step).toBe("reconnect");
    l.onHealthy();
    expect(l.next("stall", all, 2).step).toBe("recover");
    expect(l.next("stall", all, 3).step).toBe("reconnect");
    expect(l.next("stall", all, 4).step).toBe("engine");
  });
  it("overload goes to a lower quality first", () => {
    const l = new RecoveryLadder({ maxRetries: 3 });
    expect(l.next("overload", all, 0).step).toBe("quality");
    expect(l.next("overload", { ...all, hasLowerQuality: false }, 20_000).step).toBe("source");
  });
});
