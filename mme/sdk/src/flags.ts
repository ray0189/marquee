/**
 * MME feature flags, now a thin layer over the typed preferences (preferences.ts):
 *
 *   ?mme=1 / ?mme=0        engine on / off on this device (remembered; preference `engine`)
 *   ?mme_diag=1 / 0        diagnostics overlay on / off (also Alt+Shift+D; preference `diagnostics`)
 *   VITE_MME_DEFAULT=0     build-time kill switch: engine "auto" then means legacy (default: MME wherever it can run)
 *   setServerDefaults()    server / app defaults, e.g. { engine: "mme" } from the admin's settings
 */
import { getPreferences, setPreference } from "./preferences";

export const MME_VERSION = "0.2.0-alpha.2";

/** MME needs WebAssembly, workers and MediaSource (or iOS 17.1+'s ManagedMediaSource). Where it can't start, the
 *  player falls back to the legacy remux on its own, so "auto" can safely mean MME everywhere it can run. */
const engineCapable = () => {
  const g = globalThis as Record<string, unknown>;
  return typeof WebAssembly === "object" && typeof Worker !== "undefined" && (typeof g.MediaSource === "function" || typeof g.ManagedMediaSource === "function");
};
const defaultOn = () => (import.meta.env?.VITE_MME_DEFAULT ?? "") !== "0" && engineCapable();

/** Profiles (invite-link labels, case-insensitive) that get MME by default when the engine is "auto". Empty unless
 *  set at build time with VITE_MME_PROFILES="Name1,Name2". No personal default is baked into the public build. */
const PROFILES = ((import.meta.env?.VITE_MME_PROFILES as string | undefined) ?? "")
  .split(",")
  .map((x) => x.trim().toLowerCase())
  .filter(Boolean);
let profileOn = false;

/** Tell MME who is signed in (the app calls this once it knows the profile). */
export function applyProfile(label: string) {
  profileOn = PROFILES.includes(label.trim().toLowerCase());
}

export function mmeEnabled(): boolean {
  const e = getPreferences().engine;
  return e === "auto" ? profileOn || defaultOn() : e === "mme";
}
export function setMme(on: boolean) {
  setPreference("engine", on ? "mme" : "legacy");
}
export function diagEnabled(): boolean {
  return getPreferences().diagnostics;
}
export function setDiag(on: boolean) {
  setPreference("diagnostics", on);
}
