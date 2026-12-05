import type { PlayResult } from "../types";
import { canDirectPlay, containerNative, nativeAudio } from "./compat";
import { device } from "./device";
import { RemuxSession, RemuxUnsupported, remuxSupported } from "./remux";
import { mmeEnabled } from "@marquee/mme/flags";
import { MmeUnsupported } from "@marquee/mme/errors";
import type { EngineSession } from "@marquee/mme/types";

/**
 * Decide HOW this device plays a file, from what is really inside it (not the release name):
 *
 *   direct  the browser plays the CDN file as-is (container, video and the audio track are all native here)
 *   remux   the browser repackages it live (video copied, audio copied or converted, any language switchable)
 *   hls     TorBox transcodes it (last resort: Dolby Vision on non-Apple, video the device cannot decode, unreadable files)
 */

export type Stage = "direct" | "remux" | "hls";
export interface Plan {
  stage: Stage;
  src?: string;
  session?: EngineSession;
  /** Short human reason, shown under the player. */
  note: string;
}

const shortContainer = (mime: string) => (mime.includes("matroska") ? "mkv" : mime.includes("webm") ? "webm" : mime.includes("quicktime") ? "mov" : mime.includes("mp4") ? "mp4" : mime.includes("mp2t") ? "ts" : "");
const upper = (c: string) => ({ eac3: "E-AC-3", ac3: "AC-3", dtshd: "DTS-HD", truehd: "TrueHD" }[c] ?? c.toUpperCase());

/** The experimental engine (MME) when it's switched on, falling back to the legacy remux on the same URL if the
 *  engine itself can't start (no WASM, worker blocked). A file the engine can't play fails the same way in both. */
async function openEngine(src: string, startAt: number, lang: string, engine?: "mme" | "legacy"): Promise<EngineSession> {
  if (engine ? engine === "mme" : mmeEnabled()) {
    try {
      const { MmeSession } = await import("@marquee/mme/session");
      return await MmeSession.open(src, startAt, lang);
    } catch (e) {
      if (e instanceof MmeUnsupported) throw new RemuxUnsupported(e.message); // the file, not the engine
      if (e instanceof RemuxUnsupported) throw e;
      console.warn("[mme] engine unavailable, using the legacy remux", e);
    }
  }
  return RemuxSession.open(src, startAt, lang);
}

const OPEN_DEADLINE_MS = 8000;

async function openSession(sources: string[], startAt: number, lang: string, engine?: "mme" | "legacy"): Promise<EngineSession | null> {
  for (const src of sources) {
    const opening = openEngine(src, startAt, lang, engine);
    // A URL that hasn't produced a session in 8 s is hung (CORS and network errors reject at once): move on to the
    // proxy instead of holding the viewer for 14 s per URL before anything else is tried.
    const late = new Promise<null>((r) => setTimeout(() => r(null), OPEN_DEADLINE_MS));
    try {
      const s = await Promise.race([opening, late]);
      if (s) return s;
      opening.then((x) => x.destroy()).catch(() => undefined); // answered after the deadline: discard
    } catch (e) {
      if (e instanceof RemuxUnsupported) throw e; // the file itself is the problem, another URL won't help
      // network or CORS trouble on this URL: try the same-origin proxy next
    }
  }
  return null;
}

export interface PlanOpts {
  /** Try the same-origin proxy before the CDN (used after the CDN failed). */
  preferProxy?: boolean;
  /** Skip "play as-is": it already failed at runtime. */
  forceRemux?: boolean;
  /** Use this engine for the remux regardless of the MME flag (recovery: MME failed, retry with legacy). */
  engine?: "mme" | "legacy";
}

function obviouslyDirect(h: PlayResult["hints"], dv: ReturnType<typeof device>): boolean {
  if (!["mp4", "m4v", "mov"].includes(h.container)) return false;
  if (!(h.codec === "avc" || (h.codec === "hevc" && dv.hevc))) return false;
  if (h.hdr.length) return false;
  const audio = h.audio.filter((a) => a !== "atmos");
  return audio.length === 0 || (audio.length === 1 && audio[0] === "aac");
}

export async function planFile(res: PlayResult, startAt: number, lang: string, opts: PlanOpts = {}): Promise<Plan> {
  const { preferProxy = false } = opts;
  // Our engine (the remux) is the main path wherever the browser has MediaSource: measured against direct play
  // it starts sooner (3.2 s vs 4.7 s) and keeps minutes buffered instead of seconds. Direct play is the fallback.
  const dv = device();
  // Not on Safari: it plays MP4/HEVC natively and buffers well, and forcing it through MediaSource broke playback.
  const forceRemux = opts.forceRemux || (remuxSupported() && dv.browser !== "safari");
  const hints = res.hints;
  // Dolby Vision with an HDR10 base layer (profile 7/8: "DV HDR") plays as HDR10 in the engine; only DV-only
  // files (profile 5, no fallback layer) need TorBox's conversion outside Safari.
  // With MME the file decides (it reads the Dolby Vision record and only hands profile 5 to the conversion), since
  // release names often say just "DV" for profile 8 files that play fine as HDR10.
  const mmeDecides = (opts.engine ? opts.engine === "mme" : mmeEnabled()) && remuxSupported();
  if (!mmeDecides && hints.hdr.includes("DV") && !hints.hdr.some((h) => h !== "DV") && dv.browser !== "safari") return { stage: "hls", note: "Dolby Vision without an HDR10 layer isn't supported on this device, so TorBox converts it" };

  // Fast path: a file whose name says it plays natively here (MP4 + H.264/HEVC-with-decoder, AAC or unnamed
  // audio, one track) starts at once. Reading the file first cost seconds (a 7.7 MB index through the tunnel)
  // only to conclude "direct". If the guess is wrong (silent audio, or an error) the player falls back to the
  // remux at the same second.
  if (!forceRemux && !preferProxy && obviouslyDirect(hints, dv)) return { stage: "direct", src: res.url, note: "" };

  const urls = [res.url, res.proxy].filter((u, i, a): u is string => !!u && a.indexOf(u) === i);
  const sources = preferProxy ? [...urls].reverse() : urls;

  if (!remuxSupported()) {
    const v = canDirectPlay(hints);
    return v.ok ? { stage: "direct", src: res.url, note: "" } : { stage: "hls", note: `${v.reason ?? "Not playable here"}, so TorBox converts it` };
  }

  let session: EngineSession | null = null;
  try {
    session = await openSession(sources, startAt, lang, opts.engine);
  } catch (e) {
    return { stage: "hls", note: `${(e as Error).message}, so TorBox converts it` };
  }
  if (!session) {
    const v = canDirectPlay(hints);
    return v.ok ? { stage: "direct", src: res.url, note: "" } : { stage: "hls", note: "This file couldn't be read in the browser, so TorBox converts it" };
  }

  const cont = shortContainer(session.container);
  const aud = session.allAudio;
  const directOk =
    !forceRemux &&
    containerNative(cont) &&
    (aud.length === 0 ||
      (aud.length === 1
        ? nativeAudio(aud[0].codec)
        : dv.browser === "safari" && ["mp4", "mov"].includes(cont) && aud.every((a) => nativeAudio(a.codec))));
  if (directOk) {
    session.destroy();
    return { stage: "direct", src: res.url, note: "" };
  }

  if (aud.length === 0 || session.audios.length > 0) {
    const cur = session.audios[session.audioIndex];
    const skipped = aud.filter((a) => !a.decodable).length;
    const bits = [cur && !cur.copy ? `${upper(cur.codec)} audio converted for ${dv.label.split(" · ")[0]}` : "", skipped ? `${skipped} unsupported audio track${skipped > 1 ? "s" : ""} hidden` : ""].filter(Boolean);
    return { stage: "remux", session, src: session.src, note: bits.join(" · ") };
  }

  session.destroy();
  return { stage: "hls", note: `${aud.map((a) => upper(a.codec)).join(" / ")} audio can't play on ${dv.label.split(" · ")[0]}, so TorBox converts it` };
}
