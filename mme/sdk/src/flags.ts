/**
 * MME feature flags. The engine is experimental and OFF unless the viewer turns it on:
 *
 *   ?mme=1 / ?mme=0        turn the engine on / off (remembered on this device)
 *   ?mme_diag=1 / 0        show / hide the diagnostics overlay (also Alt+Shift+D)
 *   VITE_MME_DEFAULT=1     build-time default (alpha builds only)
 */
export const MME_VERSION = "0.1.0-alpha.2";

const KEY = "mq_mme";
const DIAG_KEY = "mq_mme_diag";

const read = (k: string): string | null => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const write = (k: string, v: string | null) => {
  try {
    if (v === null) localStorage.removeItem(k);
    else localStorage.setItem(k, v);
  } catch {
    /* private mode: the URL flag still works for this page */
  }
};

let urlChecked = false;
const fromUrl: Record<string, string> = {};
function checkUrl() {
  if (urlChecked || typeof location === "undefined") return;
  urlChecked = true;
  const q = new URLSearchParams(location.search);
  for (const [p, k] of [["mme", KEY], ["mme_diag", DIAG_KEY]] as const) {
    const v = q.get(p);
    if (v === "1" || v === "0") {
      fromUrl[k] = v;
      write(k, v);
    }
  }
}

const defaultOn = () => (import.meta.env?.VITE_MME_DEFAULT ?? "") === "1";

/** Profiles (invite-link labels, case-insensitive) that get MME by default. Empty unless set at build time with
 *  VITE_MME_PROFILES="Name1,Name2"; the admin's default engine setting and a device's own choice (?mme=0/1,
 *  player settings) take precedence. No personal default is baked into the public build. */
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
  checkUrl();
  const v = fromUrl[KEY] ?? read(KEY);
  return v === null ? profileOn || defaultOn() : v === "1";
}
export function setMme(on: boolean) {
  fromUrl[KEY] = on ? "1" : "0";
  write(KEY, fromUrl[KEY]);
}
export function diagEnabled(): boolean {
  checkUrl();
  return (fromUrl[DIAG_KEY] ?? read(DIAG_KEY)) === "1";
}
export function setDiag(on: boolean) {
  fromUrl[DIAG_KEY] = on ? "1" : "0";
  write(DIAG_KEY, fromUrl[DIAG_KEY]);
}
