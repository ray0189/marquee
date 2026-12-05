/**
 * Per-device player preferences (this browser on this device), layered over the server's PlaybackDefaults.
 *
 * Stored in localStorage under one namespaced, versioned key. Only what the viewer changed is stored
 * (overrides), so when the owner changes a server default, every device that never touched that setting follows.
 * Every read and write is guarded: private modes and full storage fall back to defaults silently.
 *
 * Rewire after the MME SDK merge: `applyEngine` should call the SDK's typed preference API instead of writing
 * the `mq_mme` flag key (see docs/progress/player-ui.md).
 */
import { useSyncExternalStore } from "react";
import { setMme } from "@marquee/mme/flags";
import { setPreferences as setEnginePrefs, type MmePreferences } from "@marquee/mme/preferences";
import { SERVER_DEFAULTS, type DevicePrefs, type EngineChoice, type PlaybackDefaults } from "./contracts";

export const PREFS_KEY = "mq_player_prefs";
export const PREFS_VERSION = 1;
const SECTION_KEY = "mq_player_menu";
const LEGACY_AUDIO = "mq_audio_lang_v2";
const LEGACY_MME = "mq_mme";

export interface KV {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

const ls = (): KV | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};
const safeGet = (s: KV | null, k: string) => {
  try {
    return s?.getItem(k) ?? null;
  } catch {
    return null;
  }
};
const safeSet = (s: KV | null, k: string, v: string | null) => {
  try {
    if (!s) return;
    if (v === null) s.removeItem(k);
    else s.setItem(k, v);
  } catch {
    /* private mode / quota: keep working from memory */
  }
};

/** Device prefs as the server's defaults describe them (nothing chosen on this device yet). */
export function fromDefaults(d: PlaybackDefaults): DevicePrefs {
  return {
    engine: d.default_engine,
    autoSource: d.auto_source,
    autoSwitch: d.auto_switch,
    quality: d.quality_mode,
    resolution: d.max_resolution < 2160 ? d.max_resolution : null,
    maxBitrateMbps: d.max_bitrate_mbps,
    audioLanguage: d.preferred_audio_language || "en",
    subtitles: d.subtitles_default,
    subtitleLanguage: null,
    subStyle: { size: "medium", colour: "white", background: "shadow", position: "bottom" },
    speed: 1,
    maxRetries: d.max_retries,
    providerTranscoding: d.provider_transcoding,
    buffering: d.adaptive_buffering ? "auto" : "conservative",
    bufferSeconds: 0,
    hardwareAcceleration: d.hardware_acceleration,
    softwareDecoding: false,
    hdrToSdr: "auto",
    downmix: "auto",
    showDiagnostics: d.diagnostics,
  };
}

const oneOf = <T extends string>(v: unknown, all: readonly T[]): v is T => typeof v === "string" && (all as readonly string[]).includes(v);
const num = (v: unknown, lo: number, hi: number): v is number => typeof v === "number" && isFinite(v) && v >= lo && v <= hi;
const bool = (v: unknown): v is boolean => typeof v === "boolean";
const lang = (v: unknown): v is string => typeof v === "string" && /^[a-z]{2,3}$/.test(v);

/** Keep only well-formed fields (a hand-edited or older/newer document never breaks the player). */
export function sanitise(raw: unknown): Partial<DevicePrefs> {
  if (!raw || typeof raw !== "object") return {};
  const r = raw as Record<string, unknown>;
  const o: Partial<DevicePrefs> = {};
  if (oneOf(r.engine, ["auto", "mme", "legacy"] as const)) o.engine = r.engine;
  if (bool(r.autoSource)) o.autoSource = r.autoSource;
  if (bool(r.autoSwitch)) o.autoSwitch = r.autoSwitch;
  if (oneOf(r.quality, ["auto", "max", "balanced", "data_saver"] as const)) o.quality = r.quality;
  if (r.resolution === null || num(r.resolution, 240, 4320)) o.resolution = r.resolution as number | null;
  if (num(r.maxBitrateMbps, 0, 500)) o.maxBitrateMbps = r.maxBitrateMbps;
  if (lang(r.audioLanguage)) o.audioLanguage = r.audioLanguage;
  if (oneOf(r.subtitles, ["off", "auto", "forced", "always"] as const)) o.subtitles = r.subtitles;
  if (r.subtitleLanguage === null || lang(r.subtitleLanguage)) o.subtitleLanguage = r.subtitleLanguage as string | null;
  if (r.subStyle && typeof r.subStyle === "object") {
    const s = r.subStyle as Record<string, unknown>;
    const st = { ...fromDefaults(SERVER_DEFAULTS).subStyle };
    if (oneOf(s.size, ["small", "medium", "large", "xlarge"] as const)) st.size = s.size;
    if (oneOf(s.colour, ["white", "yellow", "cyan"] as const)) st.colour = s.colour;
    if (oneOf(s.background, ["none", "shadow", "box"] as const)) st.background = s.background;
    if (oneOf(s.position, ["bottom", "raised", "top"] as const)) st.position = s.position;
    o.subStyle = st;
  }
  if (num(r.speed, 0.25, 4)) o.speed = r.speed;
  if (num(r.maxRetries, 0, 10) && Number.isInteger(r.maxRetries)) o.maxRetries = r.maxRetries;
  if (oneOf(r.providerTranscoding, ["never", "fallback", "prefer"] as const)) o.providerTranscoding = r.providerTranscoding;
  if (oneOf(r.buffering, ["auto", "conservative", "aggressive"] as const)) o.buffering = r.buffering;
  if (num(r.bufferSeconds, 0, 900)) o.bufferSeconds = r.bufferSeconds;
  if (oneOf(r.hardwareAcceleration, ["auto", "prefer", "avoid"] as const)) o.hardwareAcceleration = r.hardwareAcceleration;
  if (bool(r.softwareDecoding)) o.softwareDecoding = r.softwareDecoding;
  if (oneOf(r.hdrToSdr, ["auto", "prefer_sdr", "never"] as const)) o.hdrToSdr = r.hdrToSdr;
  if (oneOf(r.downmix, ["auto", "stereo"] as const)) o.downmix = r.downmix;
  if (bool(r.showDiagnostics)) o.showDiagnostics = r.showDiagnostics;
  return o;
}

interface Doc {
  v: number;
  prefs: Partial<DevicePrefs>;
}

/**
 * Read the stored overrides, migrating older shapes:
 *   none (pre-v1)  the old separate keys: `mq_audio_lang_v2` (audio language) and `mq_mme` ("1"/"0" engine flag)
 *   v1             current
 *   v > current    written by a newer build: read what we understand, never overwrite it from here
 */
export function readOverrides(s: KV | null = ls()): { prefs: Partial<DevicePrefs>; newer: boolean } {
  const raw = safeGet(s, PREFS_KEY);
  if (raw) {
    try {
      const doc = JSON.parse(raw) as Doc;
      if (doc && typeof doc.v === "number") return { prefs: sanitise(doc.prefs), newer: doc.v > PREFS_VERSION };
    } catch {
      /* corrupt: fall through to legacy keys / defaults */
    }
  }
  const legacy: Partial<DevicePrefs> = {};
  const a = safeGet(s, LEGACY_AUDIO);
  if (a && lang(a)) legacy.audioLanguage = a;
  const m = safeGet(s, LEGACY_MME);
  if (m === "1" || m === "0") legacy.engine = m === "1" ? "mme" : "legacy";
  return { prefs: legacy, newer: false };
}

export function writeOverrides(p: Partial<DevicePrefs>, s: KV | null = ls()): void {
  const doc: Doc = { v: PREFS_VERSION, prefs: sanitise(p) };
  safeSet(s, PREFS_KEY, JSON.stringify(doc));
  // Keep the legacy audio key in step: older code paths (and a rollback) still read it.
  if (doc.prefs.audioLanguage) safeSet(s, LEGACY_AUDIO, doc.prefs.audioLanguage);
}

export function resolvePrefs(defaults: PlaybackDefaults, overrides: Partial<DevicePrefs>): DevicePrefs {
  const base = fromDefaults(defaults);
  return { ...base, ...overrides, subStyle: { ...base.subStyle, ...(overrides.subStyle ?? {}) } };
}

// --- live store (one per page) ------------------------------------------------------------------------------

let defaults: PlaybackDefaults = SERVER_DEFAULTS;
let overrides: Partial<DevicePrefs> | null = null;
let readOnly = false;
let current: DevicePrefs | null = null;
const listeners = new Set<() => void>();

function ensure(): DevicePrefs {
  if (!current) {
    const r = readOverrides();
    overrides = r.prefs;
    readOnly = r.newer;
    current = resolvePrefs(defaults, overrides);
    syncEngine(current);
  }
  return current;
}

/** The player's advanced settings, in the MME SDK's own preference model (which the engine reads). */
export function toEnginePrefs(p: DevicePrefs): Partial<MmePreferences> {
  return {
    buffering: p.buffering === "conservative" ? "data-saver" : p.buffering === "aggressive" ? "long" : "auto",
    bufferSeconds: p.bufferSeconds > 0 ? p.bufferSeconds : null,
    hardwareAcceleration: p.hardwareAcceleration === "prefer" ? "prefer-hardware" : p.hardwareAcceleration === "avoid" ? "prefer-software" : "auto",
    softwareDecode: p.softwareDecoding ? "always" : "auto",
    hdrToSdr: p.hdrToSdr === "prefer_sdr" ? "always" : p.hdrToSdr === "never" ? "never" : "auto",
    downmix: "auto", // both player choices ("auto", "stereo") mean the BS.775 stereo mix with clipping protection
  };
}

function syncEngine(p: DevicePrefs): void {
  try {
    setEnginePrefs(toEnginePrefs(p));
  } catch {
    /* storage unavailable: the engine keeps its defaults */
  }
}
const emit = () => listeners.forEach((l) => l());

export const getPrefs = (): DevicePrefs => ensure();

export function setPrefs(patch: Partial<DevicePrefs>): void {
  ensure();
  overrides = { ...overrides, ...patch };
  current = resolvePrefs(defaults, overrides);
  if (!readOnly) writeOverrides(overrides);
  if (patch.engine) applyEngine(patch.engine);
  syncEngine(current);
  emit();
}

/** Forget everything chosen on this device (back to the server's defaults). */
export function resetPrefs(): void {
  overrides = {};
  current = resolvePrefs(defaults, overrides);
  safeSet(ls(), PREFS_KEY, null);
  applyEngine(current.engine);
  emit();
}

export function setServerDefaults(d: PlaybackDefaults): void {
  defaults = d;
  ensure();
  current = resolvePrefs(defaults, overrides ?? {});
  emit();
}

export function usePrefs(): DevicePrefs {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    ensure,
    ensure,
  );
}

/**
 * Map the engine choice onto today's MME flag (`mq_mme` in localStorage, read by @marquee/mme/flags).
 * "auto" removes the device override so the build/profile default applies on the next page load.
 * REWIRE: replace with the SDK's typed preference setter once it exists.
 */
export function applyEngine(choice: EngineChoice): void {
  try {
    setEnginePrefs({ engine: choice });
  } catch {
    /* storage unavailable */
  }
  if (choice === "mme") setMme(true);
  else if (choice === "legacy") setMme(false);
  else if (defaults.default_engine !== "auto") setMme(defaults.default_engine === "mme");
  else safeSet(ls(), LEGACY_MME, null);
}

/** Last settings section opened (convenience only). */
export const menuSection = {
  get: (): string | null => safeGet(ls(), SECTION_KEY),
  set: (v: string | null) => safeSet(ls(), SECTION_KEY, v),
};
