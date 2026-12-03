/**
 * Client-side subtitle conversion and retiming (framework-free). SRT, ASS/SSA and WebVTT in, WebVTT out, shifted
 * on the device in WASM, so sync nudges need no server round trip.
 */
import { loadCore } from "./core";

const texts = new Map<string, Promise<string>>();

/** Fetch a subtitle file once per key (cached; failed fetches are forgotten so they can be retried). */
export function fetchSubtitleText(key: string, url: string, init: RequestInit = { credentials: "same-origin" }): Promise<string> {
  let p = texts.get(key);
  if (!p) {
    p = fetch(url, init).then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))));
    texts.set(key, p);
    p.catch(() => texts.delete(key));
  }
  return p;
}

/** Convert SRT / ASS / VTT text to WebVTT shifted by `shift` seconds (positive shows them later). */
export async function retimeSubtitles(text: string, shift: number): Promise<string> {
  const core = await loadCore();
  if (!core) throw new Error("MME core unavailable");
  return core.subs_to_vtt(text, shift);
}

/** Same, returned as a blob: URL for a <track>. Revoke it with URL.revokeObjectURL when done. */
export async function retimedSubtitleUrl(text: string, shift: number): Promise<string> {
  return URL.createObjectURL(new Blob([await retimeSubtitles(text, shift)], { type: "text/vtt" }));
}
