/**
 * Preferences, capability profile, the FFmpeg path's range reader (read-ahead, cancellation, throughput) and the
 * re-encode output size (anamorphic + governor cap). Browser APIs are faked where needed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PREFERENCES, describePreferences, downmixSettings, getPreferences, bufferScale, onPreferencesChange, resetPreferences, sanitizePreferences, setPreference, setServerDefaults, usePreferenceStore } from "../src/preferences";
import { mmeEnabled, setMme, diagEnabled } from "../src/flags";
import { RangeReader, outputSize } from "../src/libav-backend";
import { getCapabilityProfile, reportThroughput, measuredMbps } from "../src/capabilities";

class MemStore {
  m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

test("preferences: defaults < server < device; invalid values rejected; legacy keys honoured", () => {
  const st = new MemStore();
  usePreferenceStore(st);
  resetPreferences();
  assert.deepEqual(getPreferences(), { ...DEFAULT_PREFERENCES });
  assert.equal(mmeEnabled(), false, "auto engine = off where MME can't run (no Worker/MediaSource here)");
  const g = globalThis as Record<string, unknown>;
  g.Worker = class {};
  g.ManagedMediaSource = class {}; // iPad / iPhone (iOS 17.1+)
  assert.equal(mmeEnabled(), true, "auto engine = MME wherever it can run");
  delete g.Worker;
  delete g.ManagedMediaSource;

  setServerDefaults({ engine: "mme", buffering: "long", bogus: 1, downmix: "loud" } as never);
  assert.equal(getPreferences().engine, "mme");
  assert.equal(getPreferences().buffering, "long");
  assert.equal(getPreferences().downmix, "auto", "invalid server value ignored");
  assert.equal(mmeEnabled(), true);
  assert.equal(describePreferences().engine.source, "server");

  let seen = 0;
  const off = onPreferencesChange(() => seen++);
  setMme(false); // device choice beats the server default
  assert.equal(mmeEnabled(), false);
  assert.equal(getPreferences().engine, "legacy");
  assert.equal(st.getItem("mq_mme"), "0", "legacy key still written for older builds");
  assert.equal(describePreferences().engine.source, "device");
  assert.ok(seen >= 1);
  off();

  assert.throws(() => setPreference("bufferSeconds", 5), /invalid/);
  setPreference("bufferSeconds", 900);
  assert.equal(getPreferences().bufferSeconds, 900);
  setPreference("bufferSeconds", undefined);
  assert.equal(getPreferences().bufferSeconds, null);

  assert.equal(bufferScale({ ...getPreferences(), buffering: "data-saver" }), 0.5);
  assert.deepEqual(downmixSettings({ ...getPreferences(), downmix: "with-lfe" }), { protect: "limiter", lfe: Math.SQRT1_2 });
  assert.deepEqual(sanitizePreferences({ diagnostics: "yes", hdrToSdr: "always" }), { hdrToSdr: "always" });

  // a device that only has the pre-preferences key ("mq_mme"="1") keeps its choice
  const old = new MemStore();
  old.setItem("mq_mme", "1");
  old.setItem("mq_mme_diag", "1");
  usePreferenceStore(old);
  setServerDefaults({});
  assert.equal(mmeEnabled(), true);
  assert.equal(diagEnabled(), true);
  usePreferenceStore(st);
});

test("preferences: ?mme=1 / ?mme=0 URL overrides still work and are remembered", () => {
  const st = new MemStore();
  usePreferenceStore(st);
  resetPreferences();
  setServerDefaults({ engine: "mme" });
  const g = globalThis as { location?: unknown };
  g.location = { search: "?mme=0&mme_diag=1", href: "https://example.com/watch?mme=0&mme_diag=1" };
  assert.equal(mmeEnabled(), false, "?mme=0 beats the server default");
  assert.equal(diagEnabled(), true);
  assert.equal(describePreferences().engine.source, "url");
  assert.equal(st.getItem("mq_mme"), "0", "remembered on the device");
  g.location = { search: "", href: "https://example.com/watch" };
  assert.equal(mmeEnabled(), false, "still off on the next page (remembered)");
  g.location = { search: "?mme=1", href: "https://example.com/watch?mme=1" };
  assert.equal(mmeEnabled(), true);
  setMme(false); // an explicit choice beats this page's URL flag
  assert.equal(mmeEnabled(), false);
  delete g.location;
  setServerDefaults({});
});

test("range reader: sequential reads fetch ahead in parallel, measure throughput, cancel only speculative fetches", async () => {
  const size = 64 << 20;
  const calls: { range: string; aborted: () => boolean }[] = [];
  let concurrent = 0;
  let peak = 0;
  const fakeFetch = (async (_url: string, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    const range = h.get("Range")!;
    const signal = init?.signal;
    calls.push({ range, aborted: () => !!signal?.aborted });
    const [a, b] = range.replace("bytes=", "").split("-").map(Number);
    if (a === 0 && b === 0) return new Response(new Uint8Array(1), { status: 206, headers: { "content-range": `bytes 0-0/${size}` } });
    concurrent++;
    peak = Math.max(peak, concurrent);
    await new Promise((r, rej) => {
      const t = setTimeout(r, 20);
      signal?.addEventListener("abort", () => {
        clearTimeout(t);
        rej(Object.assign(new Error("aborted"), { name: "AbortError" }));
      });
    }).finally(() => concurrent--);
    const body = new Uint8Array(b - a + 1);
    body[0] = (a >> 20) & 0xff; // chunk marker
    return new Response(body, { status: 206 });
  }) as typeof fetch;

  const r = new RangeReader("https://example.com/film.mkv", 48 << 20, fakeFetch);
  await r.init();
  assert.equal(r.size, size);
  const first = await r.read(0, 1 << 20);
  assert.equal(first.length, 1 << 20);
  const before = calls.length;
  await r.read(1 << 20, 1 << 20); // same 2 MiB chunk: cached, and now reading sequentially -> read-ahead 1..4
  await r.read(2 << 20, 64 * 1024); // chunk 1 (already fetching), read-ahead extends to chunk 5
  await new Promise((res) => setTimeout(res, 5));
  assert.ok(peak >= 3, `parallel read-ahead (peak ${peak})`);
  assert.equal(calls.length - before, 5, "chunks 1..5 fetched ahead, none twice");
  // range requests are 2 MiB
  const sizes = calls.slice(1).map((c) => c.range.replace("bytes=", "").split("-").map(Number)).map(([a, b]) => b - a + 1);
  assert.ok(sizes.every((n) => n === 2 << 20));
  // stop/seek: speculative fetches are aborted, the read the demuxer waits on is not
  await r.read(10 << 20, 16); // chunk 5 (cached)
  const demand = r.read(12 << 20, 16); // chunk 6 on demand, 7..10 ahead
  await new Promise((res) => setTimeout(res, 1));
  r.abort();
  const got = await demand;
  assert.equal(got[0], 12, "demand read completed");
  await new Promise((res) => setTimeout(res, 30));
  const aborted = calls.filter((c) => c.aborted()).map((c) => Number(c.range.replace("bytes=", "").split("-")[0]) / (2 << 20));
  assert.deepEqual(aborted, [7, 8, 9, 10], "read-ahead cancelled");
  // a later read of an aborted chunk is fetched again and succeeds
  const again = await r.read(14 << 20, 16);
  assert.equal(again[0], 14);
  assert.ok(r.measuredBps > 0);
  assert.ok(r.bytesFetched >= 6 * (2 << 20));
  // random access (a seek) does not trigger read-ahead
  const n0 = calls.length;
  await r.read(40 << 20, 16);
  await new Promise((res) => setTimeout(res, 30));
  assert.equal(calls.length - n0, 1, "no read-ahead after a jump");
  assert.ok(r.cachedBytes <= 48 << 20);
});

test("re-encode output size: anamorphic sources get square pixels, governor caps the height", () => {
  assert.deepEqual(outputSize(720, 576, [64, 45], 0), { width: 1024, height: 576 }); // PAL DVD 16:9
  assert.deepEqual(outputSize(720, 480, [32, 27], 0), { width: 854, height: 480 }); // NTSC DVD 16:9
  assert.deepEqual(outputSize(1440, 1080, [4, 3], 0), { width: 1920, height: 1080 }); // HDV
  assert.deepEqual(outputSize(3840, 2160, [1, 1], 1620), { width: 2880, height: 1620 });
  assert.deepEqual(outputSize(1920, 1080, [0, 0], 0), { width: 1920, height: 1080 }, "unknown SAR = square");
});

test("capability profile: one cached probe with the documented fields", async () => {
  const store = new MemStore();
  (globalThis as Record<string, unknown>).localStorage = store;
  const supported = new Set(['video/mp4; codecs="avc1.640033"', 'video/mp4; codecs="hvc1.2.4.L153.B0"', 'audio/mp4; codecs="mp4a.40.2"', 'audio/mp4; codecs="flac"', 'audio/mp4; codecs="ec-3"']);
  let mseCalls = 0;
  (globalThis as Record<string, unknown>).MediaSource = { isTypeSupported: (t: string) => (mseCalls++, supported.has(t)) };
  reportThroughput(400e6);
  const p = await getCapabilityProfile();
  assert.equal(p.mse, true);
  assert.equal(p.mms, false);
  assert.equal(p.h264.mse, true);
  assert.equal(p.hevc.mse, true);
  assert.equal(p.av1.mse, false);
  assert.equal(p.eac3.native, true);
  assert.equal(p.ac3.native, false);
  assert.equal(p.ac3.engine, true, "MME decodes AC-3 itself");
  assert.equal(p.truehd.engine, true);
  assert.equal(p.maxRes, 2160);
  assert.equal(p.measuredMbps, 400);
  assert.equal(measuredMbps(), 400);
  for (const k of ["maxRes", "hdr", "dv", "hevc", "av1", "vp9", "h264", "ac3", "eac3", "dts", "truehd", "flac", "mse", "mms", "wcodecs", "cores", "memGB", "downlinkMbps", "measuredMbps"]) assert.ok(k in p, k);
  const calls = mseCalls;
  assert.equal(await getCapabilityProfile(), p, "cached");
  assert.equal(mseCalls, calls);
  await getCapabilityProfile({ refresh: true });
  assert.ok(mseCalls > calls, "refresh re-probes");
  delete (globalThis as Record<string, unknown>).MediaSource;
});
