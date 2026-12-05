/**
 * Sources that just failed on this device are skipped for a while (sessionStorage: this tab only, gone when it
 * closes), so the automatic picker and the recovery ladder don't loop back onto them.
 */
import type { KV } from "./prefs";

const KEY = "mq_failed_sources";
export const EXCLUDE_TTL_MS = 30 * 60 * 1000;

const ss = (): KV | null => {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
};

function read(s: KV | null, now: number): Record<string, number> {
  try {
    const raw = JSON.parse(s?.getItem(KEY) ?? "{}") as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [h, t] of Object.entries(raw)) if (typeof t === "number" && t > now && /^[a-f0-9]{40}$/i.test(h)) out[h.toLowerCase()] = t;
    return out;
  } catch {
    return {};
  }
}
const write = (s: KV | null, v: Record<string, number>) => {
  try {
    s?.setItem(KEY, JSON.stringify(v));
  } catch {
    /* storage unavailable: exclusion lasts only as long as this page's memory copy */
  }
};
const memory: Record<string, number> = {};

export function excludeSource(hash: string, ttlMs = EXCLUDE_TTL_MS, now = Date.now(), s: KV | null = ss()): void {
  const v = { ...read(s, now), [hash.toLowerCase()]: now + ttlMs };
  memory[hash.toLowerCase()] = now + ttlMs;
  write(s, v);
}

export function excludedSources(now = Date.now(), s: KV | null = ss()): Set<string> {
  const v = read(s, now);
  for (const [h, t] of Object.entries(memory)) if (t > now) v[h] = t;
  return new Set(Object.keys(v));
}

/** The viewer picked it by hand: let it be tried again. */
export function forgiveSource(hash: string, s: KV | null = ss()): void {
  const v = read(s, Date.now());
  delete v[hash.toLowerCase()];
  delete memory[hash.toLowerCase()];
  write(s, v);
}
