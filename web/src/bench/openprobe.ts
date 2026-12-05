/**
 * Dev tool: time how MME opens one file. /openprobe.html?src=<url>&at=<seconds>[&seek=<s>,<s>…]. Prints the open
 * timeline and, for each seek target, the time until the picture moves again from there.
 */
import { MmeSession } from "@marquee/mme/session";

const q = new URLSearchParams(location.search);
const src = q.get("src") ?? "";
const at = Number(q.get("at") ?? 0);
const out = document.getElementById("out")!;
const frame = (v: HTMLVideoElement, ms: number) =>
  new Promise<boolean>((r) => {
    const t = setTimeout(() => r(false), ms);
    const ok = () => (clearTimeout(t), r(true));
    if (v.readyState >= 2) return ok();
    v.addEventListener("loadeddata", ok, { once: true });
  });

// Count lane starts (a restart shows up as a second video start).
const starts: number[] = [];
const post = Worker.prototype.postMessage;
Worker.prototype.postMessage = function (this: Worker, m: unknown, ...rest: unknown[]) {
  const x = m as { t?: string; lane?: string; at?: number };
  if (x?.t === "start" && x.lane === "video") starts.push(+(x.at ?? 0).toFixed(2));
  return (post as (...a: unknown[]) => void).call(this, m, ...rest);
} as typeof Worker.prototype.postMessage;

(async () => {
  const v = document.createElement("video");
  v.muted = true;
  v.playsInline = true;
  document.body.appendChild(v);
  const t0 = performance.now();
  const s = await MmeSession.open(new URL(src, location.href).href, at, "en");
  const open = Math.round(performance.now() - t0);
  v.src = s.url;
  s.bind(v);
  // &resume=1: set the position again right away, as the app's player does when it resumes from history.
  if (q.get("resume")) v.addEventListener("loadedmetadata", () => (v.currentTime = at + 0.4), { once: true });
  void v.play().catch(() => undefined);
  const ok = await frame(v, 60000);
  const first = Math.round(performance.now() - t0);
  await new Promise((r) => setTimeout(r, 1500));
  // &pre=<s>: play that long before the seeks (seeking back into what was downloaded).
  const pre = Number(q.get("pre") ?? 0);
  if (pre > 0) await new Promise((r) => setTimeout(r, pre * 1000));
  const seeks: Record<string, number> = {};
  for (const target of (q.get("seek") ?? "").split(",").filter(Boolean).map(Number)) {
    const t1 = performance.now();
    v.currentTime = target;
    // Event-driven (no polling timers): a background tab clamps timers to 1 s and would quantise the result.
    await new Promise<void>((r) => {
      const check = () => {
        if (!v.seeking && v.readyState >= 3 && v.currentTime >= target - 0.5 && v.currentTime < target + 30) {
          for (const e of ["seeked", "canplay", "canplaythrough", "timeupdate", "playing"]) v.removeEventListener(e, check);
          r();
        }
      };
      for (const e of ["seeked", "canplay", "canplaythrough", "timeupdate", "playing"]) v.addEventListener(e, check);
    });
    seeks[target] = Math.round(performance.now() - t1);
    await new Promise((r) => setTimeout(r, 1000));
  }
  // &hold=<s>: keep playing that long before reporting (buffering and download volume over time).
  const hold = Number(q.get("hold") ?? 0);
  const fromT = v.currentTime;
  // Stalls while holding: how often and how long playback waited for data after the last seek.
  let stalls = 0;
  let stallMs = 0;
  let since = 0;
  const onWait = () => ((since ||= performance.now()), stalls++);
  const onGo = () => since && ((stallMs += performance.now() - since), (since = 0));
  v.addEventListener("waiting", onWait);
  v.addEventListener("playing", onGo);
  v.addEventListener("timeupdate", () => v.readyState >= 3 && onGo());
  if (hold > 0) await new Promise((r) => setTimeout(r, hold * 1000));
  onGo();
  const played = +(v.currentTime - fromT).toFixed(1);
  const st = s.stats?.() as { openPhases?: Record<string, number>; audioMix?: unknown } | undefined;
  const res = { ok, open, firstFrame: first, at, seeks, played, stalls, stallMs: Math.round(stallMs), videoStarts: starts, phases: st?.openPhases, audioMix: st?.audioMix, video: (st as { video?: unknown } | undefined)?.video, audio: s.audios.map((a) => `${a.codec}${a.copy ? "" : "→" + a.out}`), lanes: (st as { lanes?: unknown } | undefined)?.lanes, budget: (st as { budget?: unknown } | undefined)?.budget };
  const mem = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
  Object.assign(res, { disk: (st as { disk?: unknown } | undefined)?.disk ?? null, heapMB: mem ? Math.round(mem.usedJSHeapSize / 1048576) : null });
  s.destroy();
  // Cache cleanup: what's left in the disk cache's folder a moment after the session ended.
  await new Promise((r) => setTimeout(r, 1500));
  let left: number | null = null;
  try {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("mme-cache");
    left = 0;
    for await (const _ of (dir as FileSystemDirectoryHandle & { keys(): AsyncIterable<string> }).keys()) left++;
  } catch {
    /* no folder: nothing was ever cached */
  }
  Object.assign(res, { cacheFilesLeft: left });
  (window as unknown as { __res: unknown }).__res = res;
  out.textContent = JSON.stringify(res, null, 1);
})().catch((e) => {
  (window as unknown as { __res: unknown }).__res = { error: String(e) };
  out.textContent = String(e);
});
