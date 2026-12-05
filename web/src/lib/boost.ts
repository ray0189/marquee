/* Volume boost above 100% through Web Audio: video -> gain -> limiter -> speakers.

   Routing a <video> into Web Audio is permanent for that element, and for a cross-origin file the browser
   wasn't given CORS access to, it outputs silence. So the graph is only built when the source is safe
   (same-origin, a MediaSource blob from the browser remux, or fetched with crossOrigin) and only once the
   viewer actually pushes past 100%. */

interface Graph {
  ctx: AudioContext;
  gain: GainNode;
}

const graphs = new WeakMap<HTMLMediaElement, Graph>();

export function canBoost(video: HTMLMediaElement | null | undefined): boolean {
  if (!video || typeof AudioContext === "undefined") return false;
  const src = video.currentSrc || video.src;
  if (!src) return false;
  if (src.startsWith("blob:")) return true; // browser remux (MSE): same-origin by construction
  try {
    return new URL(src, location.href).origin === location.origin || !!video.crossOrigin;
  } catch {
    return false;
  }
}

/** Most the boost adds at the top of the slider (200%): +12 dB, four times the amplitude. */
const MAX_DB = 12;

/**
 * Set the boost (1 = off, up to 2 = top of the slider). Call from a user gesture the first time (autoplay rules).
 *
 * The slider's 100–200% is spread over 0 to +12 dB (measured: +6 dB at 150%, +12 dB at 200% for anything below the
 * peaks). Before it was at most +6 dB into a limiter at -3 dB (12:1), which squashed most of it back off. Only the
 * loudest peaks are held now, by a brick-wall limiter just below full scale.
 */
export function setBoost(video: HTMLMediaElement, factor: number): boolean {
  let g = graphs.get(video);
  if (!g) {
    if (factor <= 1 || !canBoost(video)) return false;
    const ctx = new AudioContext();
    const source = ctx.createMediaElementSource(video);
    const gain = ctx.createGain();
    // Peaks squashed just below full scale instead of clipping into distortion.
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -1.5;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.001;
    limiter.release.value = 0.1;
    source.connect(gain).connect(limiter).connect(ctx.destination);
    g = { ctx, gain };
    graphs.set(video, g);
    // Once the video's sound runs through Web Audio, Chromium paces the video by it: a suspended context (after a
    // seek, a tab switch, a device change) leaves the picture frozen with plenty buffered. Keep it running.
    const wake = () => {
      if (ctx.state === "suspended" && !video.paused) void ctx.resume();
    };
    ctx.addEventListener("statechange", wake);
    for (const ev of ["play", "playing", "seeked", "waiting"]) video.addEventListener(ev, wake);
  }
  if (g.ctx.state === "suspended") void g.ctx.resume();
  const amount = Math.max(0, Math.min(1, factor - 1)); // 0 … 1 across the slider's boost half
  g.gain.gain.setTargetAtTime(10 ** ((MAX_DB * amount) / 20), g.ctx.currentTime, 0.02);
  return true;
}

/** Resume a boosted video's audio engine if it was suspended (a frozen picture with data buffered). */
export function wakeBoost(video: HTMLMediaElement): void {
  const g = graphs.get(video);
  if (g && g.ctx.state === "suspended") void g.ctx.resume();
}

/** For diagnostics: is this video's sound running through the boost, and what state is its audio engine in? */
export function boostOn(video: HTMLMediaElement): boolean {
  return graphs.has(video);
}
export function boostState(video: HTMLMediaElement): string {
  return graphs.get(video)?.ctx.state ?? "";
}
