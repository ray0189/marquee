import { describe, expect, it } from "vitest";
import { SERVER_DEFAULTS } from "../contracts";
import { PREFS_KEY, readOverrides, resolvePrefs, sanitise, writeOverrides, type KV } from "../prefs";
import { excludedSources, excludeSource, forgiveSource } from "../exclusions";
import { sanitise as clean } from "../diagnostics";

const mem = (init: Record<string, string> = {}): KV & { data: Record<string, string> } => {
  const data = { ...init };
  return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => void (data[k] = v), removeItem: (k) => void delete data[k] };
};
const broken: KV = {
  getItem: () => {
    throw new Error("SecurityError");
  },
  setItem: () => {
    throw new Error("QuotaExceeded");
  },
  removeItem: () => undefined,
};

describe("prefs", () => {
  it("starts from the server defaults", () => {
    const p = resolvePrefs(SERVER_DEFAULTS, {});
    expect(p).toMatchObject({ engine: "auto", autoSource: true, autoSwitch: true, quality: "auto", resolution: null, audioLanguage: "en", maxRetries: 3 });
    expect(resolvePrefs({ ...SERVER_DEFAULTS, max_resolution: 1080, quality_mode: "balanced" }, {})).toMatchObject({ resolution: 1080, quality: "balanced" });
  });
  it("round-trips overrides with a version", () => {
    const s = mem();
    writeOverrides({ quality: "data_saver", subStyle: { size: "large", colour: "yellow", background: "box", position: "raised" } }, s);
    expect(JSON.parse(s.data[PREFS_KEY]).v).toBe(1);
    const r = readOverrides(s);
    expect(r.newer).toBe(false);
    expect(resolvePrefs(SERVER_DEFAULTS, r.prefs)).toMatchObject({ quality: "data_saver", subStyle: { size: "large", colour: "yellow" } });
  });
  it("only stores what changed, so later server defaults still apply", () => {
    const s = mem();
    writeOverrides({ speed: 1.5 }, s);
    const p = resolvePrefs({ ...SERVER_DEFAULTS, max_retries: 7 }, readOverrides(s).prefs);
    expect(p.speed).toBe(1.5);
    expect(p.maxRetries).toBe(7);
  });
  it("migrates the legacy keys", () => {
    const r = readOverrides(mem({ mq_audio_lang_v2: "fr", mq_mme: "1" }));
    expect(r.prefs).toEqual({ audioLanguage: "fr", engine: "mme" });
  });
  it("survives corrupt JSON, bad values and throwing storage", () => {
    expect(readOverrides(mem({ [PREFS_KEY]: "{not json" })).prefs).toEqual({});
    expect(sanitise({ quality: "ultra", speed: 99, maxRetries: 2.5, audioLanguage: "<script>", autoSource: "yes", resolution: 1080 })).toEqual({ resolution: 1080 });
    expect(readOverrides(broken)).toEqual({ prefs: {}, newer: false });
    expect(() => writeOverrides({ speed: 2 }, broken)).not.toThrow();
  });
  it("flags documents from a newer build", () => {
    expect(readOverrides(mem({ [PREFS_KEY]: JSON.stringify({ v: 9, prefs: { speed: 2 } }) }))).toEqual({ prefs: { speed: 2 }, newer: true });
  });
});

describe("source exclusions", () => {
  const h = "a".repeat(40);
  it("expire and can be forgiven", () => {
    const s = mem();
    excludeSource(h, 1000, 0, s);
    expect(excludedSources(500, s).has(h)).toBe(true);
    expect(excludedSources(2000, s).has(h)).toBe(false);
    excludeSource(h, 1000, Date.now(), s);
    forgiveSource(h, s);
    expect(excludedSources(Date.now(), s).has(h)).toBe(false);
  });
});

describe("diagnostics sanitise", () => {
  it("removes URLs, tokens and emails", () => {
    const out = clean("src https://cdn.example.com/f.mkv?token=abc mq_t=xyz user@example.com " + "x".repeat(60));
    expect(out).not.toMatch(/example\.com|abc|xyz|xxxxx/);
    expect(out).toContain("[url]");
    expect(out).toContain("mq_t=[redacted]");
  });
});
