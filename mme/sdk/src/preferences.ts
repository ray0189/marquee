/**
 * MME preferences: typed, with defaults from three places (lowest to highest priority):
 *
 *   1. built-in defaults (DEFAULT_PREFERENCES)
 *   2. server / app defaults, injected with `setServerDefaults()` (e.g. the admin's default engine)
 *   3. this device's own choices, saved in localStorage (`setPreference`, `setPreferences`)
 *   4. URL overrides for this page: ?mme=1 / ?mme=0 (engine, remembered on the device as before),
 *      ?mme_diag=1 / 0 (diagnostics)
 *
 * No framework, no app imports: the player UI reads `getPreferences()` / `describePreferences()` and writes with
 * `setPreference()`; `onPreferencesChange()` notifies open views.
 */

export type EngineChoice = "auto" | "mme" | "legacy";
export type BufferingStrategy = "auto" | "data-saver" | "balanced" | "long";
export type HardwareAcceleration = "auto" | "prefer-hardware" | "prefer-software";
export type SoftwareDecode = "auto" | "always" | "never";
export type HdrToSdr = "auto" | "always" | "never";
export type DownmixPreference = "auto" | "normalize" | "with-lfe" | "off";

export interface MmePreferences {
  /** Which playback engine converts files the browser can't play directly. "auto": the build / server default. */
  engine: EngineChoice;
  /** How much to buffer: "data-saver" ½ the memory/time window, "long" up to 2× time (bytes stay under the
   *  browser's limits), "auto" / "balanced" the device default. */
  buffering: BufferingStrategy;
  /** Upper bound on seconds buffered ahead (null: from the device's memory budget). */
  bufferSeconds: number | null;
  /** WebCodecs decoder/encoder hint on the re-encode path. */
  hardwareAcceleration: HardwareAcceleration;
  /** "always": decode video in software (FFmpeg path) even when the browser could play it (testing, broken
   *  hardware decoders); "never": refuse files that need software decoding (the player falls back to transcoding). */
  softwareDecode: SoftwareDecode;
  /** "auto": native HDR wherever the browser plays it, tone mapped only on the re-encode path; "always": also tone
   *  map HDR on SDR displays instead of trusting the browser; "never": never tone map (debugging). */
  hdrToSdr: HdrToSdr;
  /** Stereo downmix of converted multichannel audio: "auto" (BS.775, limiter, no LFE), "normalize" (no limiter,
   *  quieter), "with-lfe" (LFE at −3 dB), "off" (no clipping protection). */
  downmix: DownmixPreference;
  /** Engine diagnostics overlay and worker tracing. */
  diagnostics: boolean;
}

export const DEFAULT_PREFERENCES: Readonly<MmePreferences> = Object.freeze({
  engine: "auto",
  buffering: "auto",
  bufferSeconds: null,
  hardwareAcceleration: "auto",
  softwareDecode: "auto",
  hdrToSdr: "auto",
  downmix: "auto",
  diagnostics: false,
});

const CHOICES: { [K in keyof MmePreferences]?: readonly MmePreferences[K][] } = {
  engine: ["auto", "mme", "legacy"],
  buffering: ["auto", "data-saver", "balanced", "long"],
  hardwareAcceleration: ["auto", "prefer-hardware", "prefer-software"],
  softwareDecode: ["auto", "always", "never"],
  hdrToSdr: ["auto", "always", "never"],
  downmix: ["auto", "normalize", "with-lfe", "off"],
};

/** Allowed values per key, for building a settings UI. */
export const PREFERENCE_CHOICES = CHOICES as Readonly<typeof CHOICES>;

const KEY = "mq_mme_prefs";
// Keys used before preferences existed (still read, and still written for older builds on the same device).
const LEGACY_ENGINE = "mq_mme";
const LEGACY_DIAG = "mq_mme_diag";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
let store: Store | null = null;
const storage = (): Store | null => {
  if (store) return store;
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null; // private mode / sandboxed iframe: URL overrides still work for this page
  }
};

/** Testing / non-browser hosts: use another key-value store. */
export function usePreferenceStore(s: Store | null) {
  store = s;
  cache = null;
}

function valid<K extends keyof MmePreferences>(k: K, v: unknown): v is MmePreferences[K] {
  if (!(k in DEFAULT_PREFERENCES)) return false;
  const c = CHOICES[k] as readonly unknown[] | undefined;
  if (c) return c.includes(v);
  if (k === "bufferSeconds") return v === null || (typeof v === "number" && Number.isFinite(v) && v >= 10 && v <= 3600);
  if (k === "diagnostics") return typeof v === "boolean";
  return false;
}

/** Keep only known keys with valid values (server payloads and stored JSON are untrusted). */
export function sanitizePreferences(p: unknown): Partial<MmePreferences> {
  const out: Partial<MmePreferences> = {};
  if (!p || typeof p !== "object") return out;
  for (const [k, v] of Object.entries(p as Record<string, unknown>)) {
    if (valid(k as keyof MmePreferences, v)) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

let server: Partial<MmePreferences> = {};
let urlOverrides: Partial<MmePreferences> | null = null;
let cache: MmePreferences | null = null;
const listeners = new Set<(p: MmePreferences) => void>();

/** Defaults from the server or the embedding app (unknown keys and invalid values are ignored). */
export function setServerDefaults(d: Partial<MmePreferences> | null | undefined) {
  server = sanitizePreferences(d);
  changed();
}

function readDevice(): Partial<MmePreferences> {
  const s = storage();
  if (!s) return {};
  let p: Partial<MmePreferences> = {};
  try {
    p = sanitizePreferences(JSON.parse(s.getItem(KEY) ?? "{}"));
  } catch {
    /* corrupt: ignore */
  }
  if (p.engine === undefined) {
    const e = s.getItem(LEGACY_ENGINE);
    if (e === "1" || e === "0") p.engine = e === "1" ? "mme" : "legacy";
  }
  if (p.diagnostics === undefined) {
    const d = s.getItem(LEGACY_DIAG);
    if (d === "1" || d === "0") p.diagnostics = d === "1";
  }
  return p;
}

function writeDevice(p: Partial<MmePreferences>) {
  const s = storage();
  if (!s) return;
  try {
    s.setItem(KEY, JSON.stringify(p));
    if (p.engine === "mme" || p.engine === "legacy") s.setItem(LEGACY_ENGINE, p.engine === "mme" ? "1" : "0");
    else s.removeItem(LEGACY_ENGINE);
    if (p.diagnostics !== undefined) s.setItem(LEGACY_DIAG, p.diagnostics ? "1" : "0");
  } catch {
    /* quota / private mode */
  }
}

/** ?mme=1/0 and ?mme_diag=1/0: apply to this page and are remembered on the device (as they always were). */
let urlSearch: string | null = null;
function readUrl(): Partial<MmePreferences> {
  const search = typeof location === "undefined" ? "" : location.search;
  if (urlOverrides && search === urlSearch) return urlOverrides; // read once per URL (SPA navigations re-read)
  urlSearch = search;
  urlOverrides = {};
  if (!search) return urlOverrides;
  const q = new URLSearchParams(search);
  const m = q.get("mme");
  const d = q.get("mme_diag");
  const dev = readDevice();
  if (m === "1" || m === "0") urlOverrides.engine = dev.engine = m === "1" ? "mme" : "legacy";
  if (d === "1" || d === "0") urlOverrides.diagnostics = dev.diagnostics = d === "1";
  if (m === "1" || m === "0" || d === "1" || d === "0") writeDevice(dev);
  return urlOverrides;
}

/** The preferences in effect on this device now. */
export function getPreferences(): MmePreferences {
  if (cache && typeof location !== "undefined" && location.search !== urlSearch) cache = null;
  cache ??= { ...DEFAULT_PREFERENCES, ...server, ...readDevice(), ...readUrl() };
  return cache;
}

/** Where each value comes from (for a settings UI: "default", "server", "device" or "url"). */
export function describePreferences(): { [K in keyof MmePreferences]: { value: MmePreferences[K]; source: "default" | "server" | "device" | "url" } } {
  const dev = readDevice();
  const url = readUrl();
  const p = getPreferences();
  const out = {} as Record<string, { value: unknown; source: string }>;
  for (const k of Object.keys(DEFAULT_PREFERENCES) as (keyof MmePreferences)[]) {
    out[k] = { value: p[k], source: k in url ? "url" : k in dev ? "device" : k in server ? "server" : "default" };
  }
  return out as ReturnType<typeof describePreferences>;
}

/** Save one choice on this device (null / undefined: forget it, back to the server / built-in default). */
export function setPreference<K extends keyof MmePreferences>(k: K, v: MmePreferences[K] | null | undefined) {
  const dev = readDevice();
  if (v === undefined || (v === null && k !== "bufferSeconds")) delete dev[k];
  else if (valid(k, v)) dev[k] = v;
  else throw new TypeError(`MME preference ${String(k)}: invalid value ${JSON.stringify(v)}`);
  if (urlOverrides && k in urlOverrides) delete urlOverrides[k]; // an explicit choice beats this page's URL flag
  writeDevice(dev);
  changed();
}

export function setPreferences(p: Partial<MmePreferences>) {
  for (const [k, v] of Object.entries(p)) setPreference(k as keyof MmePreferences, v as never);
}

/** Forget every choice made on this device. */
export function resetPreferences() {
  const s = storage();
  try {
    s?.removeItem(KEY);
    s?.removeItem(LEGACY_ENGINE);
    s?.removeItem(LEGACY_DIAG);
  } catch {
    /* ignore */
  }
  urlOverrides = {};
  urlSearch = typeof location === "undefined" ? "" : location.search;
  changed();
}

export function onPreferencesChange(cb: (p: MmePreferences) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function changed() {
  cache = null;
  const p = getPreferences();
  for (const l of listeners) l(p);
}

// --- derived values the engine uses ---------------------------------------------------------------------

/** Scale for the buffer planner's memory/time budget. */
export function bufferScale(p: MmePreferences = getPreferences()): number {
  return p.buffering === "data-saver" ? 0.5 : p.buffering === "long" ? 2 : 1;
}

/** Downmix settings for the audio mixer. */
export function downmixSettings(p: MmePreferences = getPreferences()): { protect: "limiter" | "normalize" | "none"; lfe: number } {
  switch (p.downmix) {
    case "normalize":
      return { protect: "normalize", lfe: 0 };
    case "with-lfe":
      return { protect: "limiter", lfe: Math.SQRT1_2 };
    case "off":
      return { protect: "none", lfe: 0 };
    default:
      return { protect: "limiter", lfe: 0 };
  }
}

/** WebCodecs `hardwareAcceleration` value ("auto" keeps the engine's long-standing choice: prefer hardware). */
export function hardwareHint(p: MmePreferences = getPreferences()): "prefer-hardware" | "prefer-software" {
  return p.hardwareAcceleration === "prefer-software" ? "prefer-software" : "prefer-hardware";
}
