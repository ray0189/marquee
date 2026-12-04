import { describe, expect, it } from "vitest";
import { classify, STALL_ACT_S } from "../classify";

describe("classify", () => {
  it("maps expired links (403/410) to refreshable failures", () => {
    expect(classify({ kind: "http", status: 403 }).cls).toBe("expired");
    expect(classify({ kind: "http", status: 410 }).cls).toBe("expired");
    expect(classify({ kind: "media", code: 2, status: 403 }).cls).toBe("expired");
    expect(classify({ kind: "engine", message: "HTTP 403 Forbidden" }).cls).toBe("expired");
  });
  it("maps server errors and timeouts to network", () => {
    expect(classify({ kind: "http", status: 502 }).cls).toBe("network");
    expect(classify({ kind: "http", status: 0 }).cls).toBe("network");
    expect(classify({ kind: "engine", message: "fetch failed" }).cls).toBe("network");
  });
  it("maps MediaError codes", () => {
    expect(classify({ kind: "media", code: 1 })).toMatchObject({ cls: "aborted", act: false });
    expect(classify({ kind: "media", code: 2 }).cls).toBe("network");
    expect(classify({ kind: "media", code: 3 }).cls).toBe("decode");
    expect(classify({ kind: "media", code: 4 }).cls).toBe("unsupported");
    expect(classify({ kind: "media", message: "PIPELINE_ERROR_DECODE" }).cls).toBe("decode");
  });
  it("never acts on seeking, paused, background or short stalls", () => {
    const base = { kind: "stall" as const, seconds: 60, seeking: false, paused: false, online: true };
    expect(classify({ ...base, seeking: true }).act).toBe(false);
    expect(classify({ ...base, paused: true }).act).toBe(false);
    expect(classify({ ...base, hidden: true }).act).toBe(false);
    expect(classify({ ...base, seconds: STALL_ACT_S - 1 }).act).toBe(false);
    expect(classify({ ...base, seconds: STALL_ACT_S })).toMatchObject({ cls: "stall", act: true });
  });
  it("waits longer while offline (brief blips don't switch source)", () => {
    const off = { kind: "stall" as const, seconds: 20, seeking: false, paused: false, online: false };
    expect(classify(off)).toMatchObject({ cls: "network", act: false });
    expect(classify({ ...off, seconds: 31 }).act).toBe(true);
  });
  it("treats a slow start that is still receiving data as not stuck", () => {
    expect(classify({ kind: "start_timeout", seconds: 15, bytesArriving: true }).act).toBe(false);
    expect(classify({ kind: "start_timeout", seconds: 15, bytesArriving: false }).act).toBe(true);
  });
  it("flags decode overload only with enough frames and a high drop ratio", () => {
    expect(classify({ kind: "frames", dropped: 100, total: 200 }).act).toBe(false); // too few frames
    expect(classify({ kind: "frames", dropped: 20, total: 1000 }).act).toBe(false); // 2 %
    expect(classify({ kind: "frames", dropped: 400, total: 1000 })).toMatchObject({ cls: "overload", act: true });
    expect(classify({ kind: "frames", dropped: 400, total: 1000, hidden: true }).act).toBe(false);
  });
});
