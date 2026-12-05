import { isHLSProvider, isVideoProvider, MediaPlayer, MediaProvider, Track, type MediaPlayerInstance, type PlayerSrc } from "@vidstack/react";
import "@vidstack/react/player/styles/default/theme.css";
import { AlertTriangle, ArrowLeft, Info, ListVideo, Loader2, SkipForward, VolumeX, X, Zap } from "lucide-react";
import type { AudioTrack as VAudioTrack } from "@vidstack/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, img, post, sessionHeaders, withSession } from "../api";
import { isSafari, playPath } from "../lib/compat";
import { device } from "../lib/device";
import { epLabel, fmtSize } from "../lib/format";
import { boostOn, boostState, wakeBoost } from "../lib/boost";
import { HlsWarmer } from "../lib/hlsWarm";
import { planFile, type Plan, type Stage } from "../lib/plan";
import { audioScore, remuxSupported, warmRemux } from "../lib/remux";
import { diagnostics, installDiagnostics } from "@marquee/mme/diagnostics";
import { classify, STALL_ACT_S, type Signal } from "../lib/playback/classify";
import type { ErrorClass, RecoveryStep } from "../lib/playback/contracts";
import { bufferedAhead, collect, frameCounts } from "../lib/playback/diagnostics";
import { cutOf, mapPosition } from "../lib/playback/position";
import { getPrefs, setPrefs, usePrefs } from "../lib/playback/prefs";
import { refreshPlay, reportFailure, reportRecovered } from "../lib/playback/playbackClient";
import type { LadderCtx, RecoveryLadder } from "../lib/playback/recovery";
import type { SourcesApi } from "./PlayerSettings";
import type { EngineSession } from "@marquee/mme/types";
import { MME_VERSION, mmeEnabled } from "@marquee/mme/flags";
import { reportThroughput } from "@marquee/mme/capabilities";
import { useMmeSubtitle } from "../lib/useMmeSubtitle";
import { PlayerControls, type AudioOption } from "./PlayerControls";
import type { AudioTrack, MediaType, PlayResult, Release, SubtitleTrack } from "../types";

interface Props {
  type: MediaType;
  id: number;
  season: number | null;
  episode: number | null;
  hash: string;
  release: Release | null;
  waitForRelease: boolean;
  title: string;
  poster: string | null;
  backdrop: string | null;
  resume: number;
  /** Expected length in minutes (films only): a file far off this is probably a different film. */
  runtime: number | null;
  next: { season: number; episode: number } | null;
  onNext: () => void;
  onFail: (message: string) => void;
  onBack: () => void;
  actions?: React.ReactNode;
  /** Release title of the current source (for spotting a different cut when switching). */
  sourceTitle?: string | null;
  /** Recovery state for this title/episode (kept across sources by the watch page). */
  ladder: RecoveryLadder;
  /** Is there another source to switch to automatically (any / strictly lower resolution)? */
  canSwitch: { next: boolean; lower: boolean };
  /** Switch source automatically; returns a short label of the new source, or null when there is none. */
  onAutoSwitch: (kind: "source" | "quality", reason: string, currentRes: number | null) => string | null;
  /** Manual source choice inside the settings menu. */
  sources?: SourcesApi;
  /** Current source is above the chosen quality: switch to one that matches (shown in the quality menu). */
  onApplyQuality?: () => void;
}

// The viewer's audio language (device preference, English unless they picked another; see lib/playback/prefs.ts).
const prefLang = () => getPrefs().audioLanguage || "en";
// Failures where playback is dead (vs. slow): when nothing is left to try, show the error and the source list.
const DEAD: Signal["kind"][] = ["media", "engine", "http", "start_timeout"];
const STEP_NOTE: Record<RecoveryStep, string> = {
  recover: "",
  reconnect: "Connection trouble. Reconnecting…",
  refresh: "The link expired. Getting a fresh one…",
  engine: "Trying another way to play this file…",
  transcode: "Switching to a converted stream…",
  source: "",
  quality: "",
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Restart = { stage: Stage | null; fresh: boolean; engine?: "mme" | "legacy" };
const fmtRuntime = (min: number) => (min >= 60 ? `${Math.floor(min / 60)}h ${Math.round(min % 60)}m` : `${Math.round(min)}m`);
const lang2 = (v?: string) => (v || "").toLowerCase().slice(0, 2);
const audioLabel = (a: AudioTrack, i: number) => a.title || a.name || (a.language ? a.language.toUpperCase() : `Track ${i + 1}`);

export function Player(p: Props) {
  const player = useRef<MediaPlayerInstance>(null);
  const directRef = useRef<PlayResult | null>(null); // the plain file URL, for casting while the browser remuxes
  const [ready, setReady] = useState<PlayResult | null>(null);
  const [status, setStatus] = useState("Finding the fastest route…");
  const [error, setError] = useState<string | null>(null);
  const [subs, setSubs] = useState<SubtitleTrack[]>([]);
  const warmer = useRef<HlsWarmer | null>(null);
  // The browser refused to start with sound (the tap on Play was too long ago by the time the video was ready):
  // play muted instead of sitting paused, and offer one tap for sound.
  const [soundBlocked, setSoundBlocked] = useState(false);
  const [subShift, setSubShift] = useState(0); // seconds; positive shows subtitles later
  const [subPick, setSubPick] = useState<string | null>(null); // label of the chosen track, kept across shifts
  const [audio, setAudio] = useState<number | null>(null);
  const [showNext, setShowNext] = useState(false);
  const [switching, setSwitching] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null); // quiet, non-error message (automatic fixes)
  const noticeT = useRef<number>();
  const say = useCallback((m: string, ms = 4500) => {
    setNotice(m);
    window.clearTimeout(noticeT.current);
    noticeT.current = window.setTimeout(() => setNotice(null), ms);
  }, []);
  const prefs = usePrefs();
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const props = useRef(p);
  props.current = p;
  const readyRef = useRef<PlayResult | null>(null);
  const [restartGen, setRestartGen] = useState(0);
  const restartReq = useRef<Restart | null>(null);
  const triedLegacy = useRef(false);
  const recovering = useRef(false);
  const fixes = useRef<string[]>([]);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      window.clearTimeout(noticeT.current);
    };
  }, []);
  const startedHash = useRef<string | null>(null);
  const prevTitle = useRef<string | null>(null);
  const lastDur = useRef<number | null>(null); // full length of the file that was playing (not a partial transcode)
  const pendingMap = useRef<{ pos: number; fromDur: number | null; fromCut: string } | null>(null);
  const healthyFrom = useRef(0);
  const pendingRecovery = useRef<string | null>(null); // last recovery step taken, reported once playback is healthy again
  const [native, setNative] = useState<{ label: string; lang: string; selected: boolean }[]>([]);
  const [waited, setWaited] = useState(0);
  const [mismatch, setMismatch] = useState<string | null>(null);
  const autoLang = useRef(false);
  const remux = useRef<EngineSession | null>(null);
  const [remuxAudios, setRemuxAudios] = useState<{ label: string; lang: string; copy: boolean }[]>([]);
  const dev = device();
  const dropRemux = () => {
    remux.current?.destroy();
    remux.current = null;
    setRemuxAudios([]);
  };

  useEffect(() => warmRemux(), []);
  useEffect(() => (installDiagnostics(), () => diagnostics.detach()), []);
  const t0 = useRef(Date.now());
  const [startMs, setStartMs] = useState<number | null>(null);
  const resumeAt = useRef(p.resume);
  // Last position actually reached while playing. On a switch (direct -> remux -> TorBox transcode) the failing
  // element's currentTime can read ~0 (a session that had only just started, or one that reset itself), which
  // made the transcode start from the beginning; this one only moves on real progress.
  const lastPos = useRef(0);
  const jumpRetried = useRef(false);
  const progressed = useRef(false); // this element has really played (not just loaded)
  const audioChecked = useRef(false);
  const stallTimer = useRef<number>();
  const stallStart = useRef(0);
  const stallInfo = useRef<{ ahead: number; ready: number; net: number } | null>(null);
  const nudges = useRef(0);
  const startedAtPos = useRef(0);
  const placeNow = () => (lastPos.current > 1 ? lastPos.current : 0) || player.current?.currentTime || resumeAt.current;
  const resumed = useRef(false);
  const playing = useRef(false); // has this source produced a frame yet?
  const tried = useRef<Set<Stage>>(new Set());
  const directRes = useRef<PlayResult | null>(null);
  const startedFor = useRef<string | null>(null);
  readyRef.current = ready;
  const videoEl = () => (player.current?.el?.querySelector("video") as HTMLVideoElement | null) ?? null;

  const playReq = useCallback(
    (mode: "direct" | "hls", audioIndex?: number | null) =>
      post<PlayResult>("/api/play", { media_type: p.type, tmdb_id: p.id, hash: p.hash, season: p.season, episode: p.episode, mode, audio_index: audioIndex ?? undefined }),
    [p.type, p.id, p.hash, p.season, p.episode],
  );

  const fail = useCallback(
    (e: unknown) => {
      const msg = e instanceof ApiError ? e.message : "Playback failed. Try another source.";
      setError(msg);
      p.onFail(msg);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [p.onFail],
  );

  /** Turn a plan into something the player can load. */
  const realise = useCallback(
    async (direct: PlayResult, plan: Plan, isCancelled: () => boolean): Promise<PlayResult | null> => {
      directRef.current = direct;
      if (plan.stage === "direct") {
        tried.current.add("direct");
        return { ...direct, mode: "direct", url: plan.src ?? direct.url, note: plan.note };
      }
      if (plan.stage === "remux" && plan.session) {
        const session = plan.session;
        if (isCancelled()) {
          session.destroy();
          return null;
        }
        tried.current.add("remux");
        session.onError = (e) => problemRef.current({ kind: "engine", message: (e as Error)?.message || String(e) });
        remux.current = session;
        setRemuxAudios(session.audios.map((a) => ({ label: a.label, lang: a.lang, copy: a.copy })));
        setAudio(session.audioIndex);
        resumed.current = true; // the session starts at the right second by itself
        return { ...direct, mode: "remux", url: session.url, mime: "video/mp4", note: plan.note };
      }
      tried.current.add("hls");
      setStatus("Preparing a stream your device can play…");
      return { ...(await playReq("hls")), note: plan.note };
    },
    [playReq],
  );

  // Pick the method for THIS device, ask the server for a link, hand it to the player.
  useEffect(() => {
    if (p.waitForRelease) return;
    const key = `${p.type}:${p.id}:${p.season}:${p.episode}:${p.hash}:${restartGen}`;
    if (startedFor.current === key) return;
    const newSource = startedHash.current !== p.hash;
    if (startedFor.current !== null) resumeAt.current = placeNow(); // switching source (or restarting) mid-film
    if (newSource && startedHash.current !== null && resumeAt.current > 5) {
      // Remember where we were in the old file: a different cut maps by proportion once the new length is known.
      pendingMap.current = { pos: resumeAt.current, fromDur: lastDur.current, fromCut: cutOf(prevTitle.current ?? "") };
    }
    const restart = newSource ? null : restartReq.current;
    restartReq.current = null;
    if (newSource) {
      p.ladder.onSourceChange();
      triedLegacy.current = false;
      lastDur.current = null;
    }
    startedHash.current = p.hash;
    prevTitle.current = p.sourceTitle ?? null;
    startedFor.current = key;
    t0.current = Date.now();
    setStartMs(null);

    let cancelled = false;
    let settled = false; // this run handed the player a source (or failed)
    setReady(null);
    setError(null);
    setShowNext(false);
    setMismatch(null);
    resumed.current = false;
    playing.current = false;
    lastPos.current = 0;
    jumpRetried.current = false;
    progressed.current = false;
    audioChecked.current = false;
    if (!restart) {
      tried.current = new Set();
      directRes.current = null;
    }
    autoLang.current = false;
    setNative([]);
    if (!restart) setAudio(null);
    const args = { media_type: p.type, tmdb_id: p.id, hash: p.hash, season: p.season, episode: p.episode };
    (async () => {
      try {
        dropRemux();
        let res: PlayResult | null;
        if (restart?.stage === "hls") {
          // Same source, same transcode: a fresh link (refresh) or the same one again (reconnect).
          setStatus("Reconnecting…");
          const prev = readyRef.current;
          res = restart.fresh || !prev || prev.mode !== "hls" ? await refreshPlay({ ...args, mode: "hls", audio_index: audio ?? undefined }) : { ...prev };
        } else if (restart?.stage === "direct" || restart?.stage === "remux") {
          setStatus(restart.fresh ? "Getting a fresh link…" : "Reconnecting…");
          const direct = restart.fresh || !directRes.current ? await refreshPlay({ ...args, mode: "direct" }) : directRes.current;
          directRes.current = direct;
          if (cancelled) return;
          if (restart.stage === "direct") res = { ...direct, mode: "direct" };
          else {
            const plan = await planFile(direct, resumeAt.current, prefLang(), { forceRemux: true, engine: restart.engine });
            if (cancelled) {
              plan.session?.destroy();
              return;
            }
            res = await realise(direct, plan, () => cancelled);
          }
        } else if (!restart && prefsRef.current.providerTranscoding === "prefer") {
          // The viewer asked for the provider's conversion first (Advanced > Provider transcoding).
          setStatus("Preparing a transcoded stream…");
          tried.current.add("hls");
          res = await playReq("hls");
        } else if (p.release && !remuxSupported() && playPath(p.release) === "hls") {
          // Old browser that can neither play nor repackage this file: straight to the transcode.
          setStatus("Preparing a transcoded stream…");
          tried.current.add("hls");
          res = await playReq("hls");
        } else {
          setStatus("Preparing the stream…");
          const direct = await playReq("direct");
          directRes.current = direct;
          if (cancelled) return;
          setStatus(p.type === "tv" ? "Opening the episode…" : "Opening the film…");
          const plan = await planFile(direct, resumeAt.current, prefLang());
          if (cancelled) {
            plan.session?.destroy();
            return;
          }
          res = await realise(direct, plan, () => cancelled);
        }
        if (res && !cancelled) setReady(res);
      } catch (e) {
        if (cancelled) return;
        if (e instanceof ApiError && e.status === 401) return fail(e);
        startErr.current = e;
        // A server/network failure may pass; a refusal for this source ("not cached", "not offered") won't:
        // go to the next source. Both go through the recovery ladder (bounded, and only if auto-switch is on).
        const st = e instanceof ApiError ? e.status : 0;
        problemRef.current(st === 0 || st >= 500 || st === 408 || st === 429 ? { kind: "http", status: st } : { kind: "media", code: 4, message: "source refused" });
      } finally {
        settled = !cancelled;
      }
    })();
    return () => {
      cancelled = true;
      // Cancelled before it finished (the source list updated mid-start, or React re-ran the effect): let the next
      // run start again instead of returning early on "already started", which left "Preparing the stream…" up.
      if (!settled && startedFor.current === key) startedFor.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.type, p.id, p.season, p.episode, p.hash, p.waitForRelease, p.release, playReq, fail, realise, restartGen]);
  useEffect(() => () => dropRemux(), []); // eslint-disable-line react-hooks/exhaustive-deps

  // Elapsed seconds while preparing, so a slow transcode doesn't look like a hang.
  useEffect(() => {
    if (ready || error) return setWaited(0);
    const t0 = Date.now();
    const t = setInterval(() => setWaited(Math.floor((Date.now() - t0) / 1000)), 1000);
    return () => clearInterval(t);
  }, [ready, error]);

  // Something didn't work: step down one rung (direct -> browser remux -> TorBox transcode), keeping the position.
  const fallback = useCallback(
    async (from: Stage, reason = "", skipRemux = false) => {
      console.warn("[marquee] falling back from", from, reason);
      tried.current.add(from);
      resumeAt.current = Math.max(placeNow(), resumeAt.current > 5 && lastPos.current < 1 ? resumeAt.current : 0);
      resumed.current = false;
      lastPos.current = 0;
      jumpRetried.current = false;
      progressed.current = false;
      audioChecked.current = false;
      dropRemux();
      setReady(null);
      try {
        const d = directRes.current;
        if (from === "direct" && d && !skipRemux && !tried.current.has("remux") && remuxSupported()) {
          tried.current.add("remux");
          setStatus(reason === "reading every audio track" ? "Reading the file's audio tracks…" : "Direct playback didn't work. Repackaging in your browser…");
          const plan = await planFile(d, resumeAt.current, prefLang(), { preferProxy: true, forceRemux: true });
          if (plan.stage === "remux") {
            const res = await realise(d, plan, () => false);
            if (res) return void setReady(res);
          }
          plan.session?.destroy();
        }
        if (!tried.current.has("hls") && prefsRef.current.providerTranscoding !== "never") {
          tried.current.add("hls");
          setStatus("Switching to a transcoded stream…");
          const res = await playReq("hls", audio);
          return void setReady({ ...res, note: `${from === "remux" ? "Browser remux" : "Direct play"} stopped${reason ? ` (${reason.slice(0, 120)})` : ""}, so TorBox converts it` });
        }
        // Nothing left on this source: the ladder decides (another source, or show the error).
        tried.current.add("hls");
        problemRef.current({ kind: "media", code: 4, message: "no playable path on this device" });
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) return fail(e);
        startErr.current = e;
        problemRef.current({ kind: "media", code: 4, message: "source refused" });
      }
    },
    [playReq, realise, audio, fail],
  );
  const fallbackRef = useRef<(s: Stage, reason?: string, skipRemux?: boolean) => Promise<void>>(async () => undefined);
  fallbackRef.current = fallback;

  // --- automatic recovery ------------------------------------------------------------------------------------
  // Every automatic reaction to a problem goes through here: classify it, ask the ladder for the next step
  // (bounded, see lib/playback/recovery.ts), run it. Seeking, pausing and short blips never get this far.
  const startErr = useRef<unknown>(null);
  const restartWith = (r: Restart) => {
    restartReq.current = r;
    setReady(null);
    setRestartGen((g) => g + 1);
  };
  const giveUp = (cls: ErrorClass) => {
    const e = startErr.current;
    const msg =
      e instanceof ApiError
        ? e.message
        : cls === "expired"
        ? "The link to this file keeps expiring. Try another source."
        : cls === "network"
        ? "The connection to this source keeps dropping. Try another source."
        : "This file won't play on this device. Try another source.";
    startErr.current = null;
    dropRemux();
    setError(msg);
    props.current.onFail(msg);
  };
  const recoverInPlace = () => {
    const v = videoEl();
    const prov = player.current?.provider;
    if (prov && isHLSProvider(prov) && prov.instance) {
      prov.instance.recoverMediaError();
      prov.instance.startLoad(v?.currentTime ?? -1);
      return;
    }
    if (v) {
      wakeBoost(v);
      v.currentTime = v.currentTime + 0.05; // past whatever boundary the decoder is stuck on (re-reads for the remux)
    }
  };
  const problem = (sig: Signal) => {
    if (!alive.current || recovering.current) return;
    const v = classify(sig);
    const pp = props.current;
    const pr = prefsRef.current;
    const mode = readyRef.current?.mode ?? null;
    const ctx: LadderCtx = {
      engineAvailable: (mode === "direct" && remuxSupported() && !tried.current.has("remux")) || (mode === "remux" && remux.current?.engine === "mme" && !triedLegacy.current),
      transcodeAvailable: mode !== null && mode !== "hls" && !tried.current.has("hls") && pr.providerTranscoding !== "never",
      refreshAvailable: mode !== null || !startErr.current,
      autoSwitch: pr.autoSwitch,
      hasNextSource: pp.canSwitch.next,
      hasLowerQuality: pp.canSwitch.lower,
    };
    const d = pp.ladder.next(v.cls, ctx, Date.now(), v.act);
    if (v.act) console.warn("[marquee] playback problem", v.cls, v.detail, "->", d.step ?? d.reason);
    if (!d.step) {
      if (v.act && d.reason !== "cooldown" && DEAD.includes(sig.kind)) giveUp(v.cls);
      return;
    }
    const step = d.step;
    pendingRecovery.current = step;
    healthyFrom.current = lastPos.current;
    fixes.current = [...fixes.current.slice(-7), `${v.cls}: ${step}`];
    reportFailure({ media_type: pp.type, tmdb_id: pp.id, season: pp.season, episode: pp.episode, hash: pp.hash, mode: mode ?? "start", error_class: v.cls, step, detail: v.detail.replace(/https?:\/\/\S+/g, "[url]"), position: Math.round(placeNow()) });
    if (STEP_NOTE[step]) say(STEP_NOTE[step]);
    const hash = pp.hash;
    recovering.current = true;
    void (async () => {
      try {
        if (d.waitMs) await sleep(d.waitMs);
        if (!alive.current || props.current.hash !== hash) return; // navigated away or switched meanwhile
        switch (step) {
          case "recover":
            recoverInPlace();
            break;
          case "reconnect":
          case "refresh":
            restartWith({ stage: mode, fresh: step === "refresh" });
            break;
          case "engine":
            if (mode === "remux") {
              triedLegacy.current = true;
              restartWith({ stage: "remux", fresh: false, engine: "legacy" });
            } else await fallbackRef.current("direct", v.detail);
            break;
          case "transcode":
            await fallbackRef.current(mode ?? "direct", v.detail, true);
            break;
          case "source":
          case "quality": {
            const res = props.current.release?.resolution ?? null;
            const label = props.current.onAutoSwitch(step, v.detail, res);
            if (!label) giveUp(v.cls);
            else say(step === "quality" ? `Playback was struggling here, so it switched to ${label}.` : `That source stopped working, so it switched to ${label}.`, 6000);
            break;
          }
        }
      } finally {
        recovering.current = false;
      }
    })();
  };
  const problemRef = useRef(problem);
  problemRef.current = problem;

  // Persistent buffering while playing (not seeking, not paused, tab visible): after STALL_ACT_S the ladder
  // gets a say. A remux still receiving data counts at half speed (slow, not stuck).
  useEffect(() => {
    if (!ready) return;
    let stalled = 0;
    let lastBytes = -1;
    const t = setInterval(() => {
      const v = videoEl();
      if (!v || !playing.current || document.hidden) return void (stalled = 0);
      const waiting = !v.paused && !v.seeking && !v.ended && v.readyState < 3;
      if (!waiting) return void (stalled = 0);
      const bytes = remux.current?.appended ?? -1;
      stalled += bytes > lastBytes && lastBytes >= 0 ? 0.5 : 1;
      lastBytes = bytes;
      if (stalled >= STALL_ACT_S && Math.floor(stalled) % 4 === 0) problemRef.current({ kind: "stall", seconds: stalled, seeking: v.seeking, paused: v.paused, online: navigator.onLine, hidden: document.hidden });
    }, 1000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  // Measured network throughput, every 5 s while data is moving: the engine's download rate (remux/MME) or hls.js's
  // bandwidth estimate (TorBox transcode). Feeds "Playback info", the server's source planner (measuredMbps in the
  // device profile) and adaptive buffering. Direct play has no reliable measurement and reports nothing.
  useEffect(() => {
    if (!ready) return;
    const t = setInterval(() => {
      if (document.hidden) return;
      // Only while the buffer is filling: with minutes buffered the engine fetches at the playback rate, which says
      // nothing about the connection and would make the planner pick smaller sources than this link can carry.
      const v = videoEl();
      if (!v || bufferedAhead(v) > 45) return;
      const lanes = remux.current?.stats?.()?.lanes ?? [];
      const kBps = lanes.reduce((s, l) => s + (l.rateKBps || 0), 0);
      if (kBps > 0) return reportThroughput(kBps * 8000);
      const prov = player.current?.provider;
      const est = prov && isHLSProvider(prov) ? prov.instance?.bandwidthEstimate : undefined;
      if (est && est > 0) reportThroughput(est);
    }, 5000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  // Decoder overload: a high dropped-frame ratio over ~20 s of normal-speed, visible playback.
  useEffect(() => {
    if (!ready) return;
    let samples: { dropped: number; total: number }[] = [];
    const t = setInterval(() => {
      const v = videoEl();
      if (!v || !progressed.current || v.paused || document.hidden || v.playbackRate > 1.25) return void (samples = []);
      const f = frameCounts(v);
      if (!f) return;
      samples = [...samples.slice(-4), f];
      if (samples.length < 5) return;
      const a = samples[0];
      problemRef.current({ kind: "frames", dropped: f.dropped - a.dropped, total: f.total - a.total, hidden: document.hidden });
    }, 5000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  // Never started? Don't leave the viewer staring at a spinner. A remux that keeps receiving data is slow, not
  // stuck (a 4K file over a modest link), so it gets more time as long as bytes keep arriving.
  useEffect(() => {
    if (!ready || ready.mode === "hls") return;
    const mode = ready.mode as Stage;
    let last = -1;
    let stalls = 0;
    const t = setInterval(() => {
      if (playing.current) return clearInterval(t);
      // A decoded first frame means the file plays here: it may only be waiting for a tap (Safari/iPadOS block
      // autoplay with sound). Treating that as "stuck" switched sources or fell back to TorBox's transcode.
      if ((videoEl()?.readyState ?? 0) >= 2) return clearInterval(t);
      const got = remux.current?.appended ?? 0;
      stalls = mode === "remux" && got > last ? 0 : stalls + 1;
      last = got;
      if (stalls >= 3) {
        clearInterval(t);
        problemRef.current({ kind: "start_timeout", seconds: 15, bytesArriving: false });
      }
    }, 5000);
    return () => clearInterval(t);
  }, [ready]);

  // Audio switching. Browser remux: instant, in place. HLS: the manifest carries every language where TorBox
  // makes one, otherwise a new stream is built while the current one KEEPS PLAYING, then swapped at the same second.
  const rememberLang = (lang?: string) => {
    if (lang && /^[a-z]{2}$/.test(lang2(lang))) setPrefs({ audioLanguage: lang2(lang) });
  };
  const changeAudio = async (index: number) => {
    const pl = player.current;
    const meta = (ready?.audios ?? []).find((a, i) => (a.index ?? i) === index);
    rememberLang(meta?.language);
    if (remux.current) {
      const rs = remux.current;
      rememberLang(rs.audios[index]?.lang);
      setAudio(index);
      setSwitching("Switching audio…");
      try {
        await rs.switchAudio(index);
      } finally {
        setSwitching(null);
      }
      return;
    }
    if (native.length > 1 && pl?.audioTracks[index]) {
      pl.audioTracks[index].selected = true; // instant
      return;
    }
    const at = pl?.currentTime || resumeAt.current;
    const was = audio;
    setAudio(index);
    setSwitching("Switching audio. TorBox is preparing it, the film keeps playing meanwhile…");
    try {
      const res = await playReq("hls", index);
      resumeAt.current = Math.max(0, (player.current?.currentTime ?? at) - 1);
      resumed.current = false;
      tried.current.add("hls");
      setReady(res);
    } catch (e) {
      setAudio(was);
      setToast(e instanceof ApiError ? e.message : "Couldn't switch audio.");
      setTimeout(() => setToast(null), 5000);
    } finally {
      setSwitching(null);
    }
  };

  // Use the viewer's usual language automatically (once per source) when it exists and isn't already selected.
  const applyPreferredAudio = (tracks: { lang: string; selected: boolean }[]) => {
    if (autoLang.current || tracks.length < 2) return;
    autoLang.current = true;
    const want = prefLang();
    const cur = tracks.findIndex((t) => t.selected);
    const i = tracks.findIndex((t) => lang2(t.lang) === want);
    if (i >= 0 && i !== cur && player.current?.audioTracks[i]) player.current.audioTracks[i].selected = true;
  };

  // Transcoded streams: warm TorBox up at the scrub position before the seek happens (see hlsWarm.ts)
  const hlsUrl = ready?.mode === "hls" ? ready.url : null;
  useEffect(() => {
    warmer.current = hlsUrl ? new HlsWarmer(hlsUrl) : null;
    return () => warmer.current?.dispose();
  }, [hlsUrl]);

  // External subtitles, ranked for the file actually playing (same release group/source/cut stay in sync)
  const fileName = ready?.file?.name ?? "";
  useEffect(() => {
    setSubs([]);
    setSubShift(0);
    const qs = new URLSearchParams(p.type === "tv" ? { season: String(p.season), episode: String(p.episode) } : {});
    if (fileName) qs.set("file", fileName);
    api<SubtitleTrack[]>(`/api/subtitles/${p.type}/${p.id}?${qs}`).then(setSubs).catch(() => undefined);
  }, [p.type, p.id, p.season, p.episode, fileName]);

  // Subtitles follow the viewer across files and sources: their last language, or (set to "always") their audio
  // language. Turning them off is remembered too.
  useEffect(() => {
    if (!subs.length || (subPick && subs.some((s) => s.label === subPick))) return;
    const pr = prefsRef.current;
    const want = pr.subtitles === "off" ? null : pr.subtitleLanguage ?? (pr.subtitles === "always" ? pr.audioLanguage : null);
    const hit = want ? subs.find((s) => lang2(s.lang) === want) : undefined;
    if (hit) setSubPick(hit.label);
  }, [subs, subPick]);
  const onSubPick = useCallback((label: string | null, lang: string | null) => {
    setSubPick(label);
    setPrefs({ subtitleLanguage: label && lang && /^[a-z]{2}$/.test(lang2(lang)) ? lang2(lang) : null });
  }, []);

  // Save position every 15s, when hidden, and on exit.
  // Throttled: visibility can flip many times a second (a backgrounded or covered window), which sent dozens of
  // identical saves in a burst. Closing the page always saves.
  const lastSave = useRef({ at: 0, pos: -1 });
  const save = useCallback((force?: unknown) => {
    const pl = player.current;
    if (!pl || !playing.current) return;
    // The file's full length when known: an engine that ended its stream early reports only what's buffered, which
    // would save the episode as finished (and make the next one "up next").
    const duration = Math.max(isFinite(pl.duration) ? pl.duration : 0, lastDur.current ?? 0);
    if (duration <= 0) return;
    const now = Date.now();
    if (force !== true && now - lastSave.current.at < 5000 && Math.abs(pl.currentTime - lastSave.current.pos) < 5) return;
    lastSave.current = { at: now, pos: pl.currentTime };
    void fetch("/api/history", {
      method: "PUT",
      keepalive: true,
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...sessionHeaders() },
      body: JSON.stringify({ media_type: p.type, tmdb_id: p.id, season: p.season, episode: p.episode, position: pl.currentTime, duration, title: p.title, poster: p.poster, backdrop: p.backdrop }),
    });
  }, [p.type, p.id, p.season, p.episode, p.title, p.poster, p.backdrop]);

  useEffect(() => {
    const t = setInterval(save, 15000);
    const onHide = () => document.visibilityState === "hidden" && save();
    document.addEventListener("visibilitychange", onHide);
    const onLeave = () => save(true);
    window.addEventListener("pagehide", onLeave);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onLeave);
      save(true);
    };
  }, [save]);

  // MME: the picked subtitle track, once shifted, is fetched once and retimed on the device (null = server copy).
  const localSub = useMmeSubtitle(subs.find((s) => s.label === subPick) ?? null, subShift, withSession);

  const bg = img(p.backdrop, "w780");
  const audios = ready?.audios ?? [];
  // One audio list for the panel, whichever method is playing.
  const nativeSel = native.findIndex((n) => n.selected);
  const audioOptions: AudioOption[] = !ready
    ? []
    : ready.mode === "remux"
    ? remuxAudios
        .map((a, i) => ({ value: i, label: a.label, selected: (audio ?? 0) === i, score: audioScore(a, prefLang()) }))
        .sort((x, y) => y.score - x.score || x.value - y.value) // the viewer's language first, file order otherwise
    : native.length > 1
    ? native.map((n, i) => ({ value: i, label: n.label || (n.lang ? n.lang.toUpperCase() : `Track ${i + 1}`), selected: (nativeSel < 0 ? 0 : nativeSel) === i }))
    : ready.mode === "hls"
    ? audios.map((a, i) => ({ value: a.index ?? i, label: audioLabel(a, i), selected: (audio ?? audios[0]?.index ?? 0) === (a.index ?? i) }))
    : [];
  // Which engine is really playing (confirms MME vs the legacy remux).
  const eng = remux.current;
  const engineLabel = !ready
    ? ""
    : ready.mode === "remux" && eng?.engine === "mme"
    ? (() => {
        const st = eng.stats?.();
        const path = st?.backend === "libav" ? `FFmpeg${st.transcode ? `, ${st.transcode.from} → H.264` : ""}` : "fast path";
        return `MME ${MME_VERSION} (${path})`;
      })()
    : ready.mode === "remux"
    ? `Legacy remux${mmeEnabled() ? " (MME couldn't start)" : ""}`
    : ready.mode === "direct"
    ? "Direct play (browser)"
    : "TorBox transcode (HLS)";
  const methodLabel = ready ? (ready.mode === "direct" ? "Direct play" : ready.mode === "remux" ? "Browser remux" : "Transcoded by TorBox") : "";
  // REWIRE (providers merge): the play/plan response will name the provider; TorBox is the only one today.
  const providerName = (ready as (PlayResult & { provider?: string }) | null)?.provider ?? "TorBox";
  const readDiag = useCallback(
    () =>
      collect({
        video: videoEl(),
        mode: ready?.mode ?? "",
        engineLabel,
        session: remux.current,
        hints: ready?.hints ?? null,
        file: ready?.file ?? null,
        provider: providerName,
        startMs,
        recoveries: fixes.current,
        snapshot: (() => {
          try {
            const sn = diagnostics.snapshot();
            return { rebuffers: sn.rebuffers, rebufferMs: sn.rebufferMs, heapMB: sn.heapMB };
          } catch {
            return null;
          }
        })(),
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ready, engineLabel, providerName, startMs],
  );

  return (
    <div className="h-full w-full">
      <div className="player relative h-full w-full overflow-hidden bg-black [overflow:clip]">
        {ready && !error && (
          <MediaPlayer
            ref={player}
            key={p.hash + ":" + ready.mode + ":" + ready.url.slice(-24) + ":" + restartGen}
            storage="marquee-player"
            // Where to start: the player applies this once the film can play, and without it re-applied 0:00 over
            // our resume jump, so every resumed film showed its opening seconds first.
            currentTime={resumeAt.current > 5 ? resumeAt.current : 0}
            poster={bg}
            keyTarget="document"
            className="h-full w-full"
            title={p.title}
            src={{ src: ready.url, type: ready.mime } as PlayerSrc}
            crossOrigin={ready.mode === "hls" && !isSafari ? "anonymous" : undefined}
            playsInline
            preload="auto" // let the browser buffer as far ahead as it allows (it held only ~10-25 s on "metadata")
            autoPlay
            onAutoPlayFail={(detail) => {
              const pl = player.current;
              if (!pl || detail.muted) return;
              pl.muted = true;
              void pl.play().then(() => setSoundBlocked(true)).catch(() => undefined);
            }}
            onWaiting={() => {
              // Stuck "loading" with video already buffered right ahead: wake a suspended audio engine (volume
              // boost) and nudge the playhead past whatever boundary the decoder is stuck on.
              window.clearTimeout(stallTimer.current);
              const vw = document.querySelector("video");
              if (vw && !stallStart.current) {
                stallStart.current = performance.now();
                let ahead = 0;
                for (let i = 0; i < vw.buffered.length; i++) if (vw.currentTime >= vw.buffered.start(i) - 0.1 && vw.currentTime <= vw.buffered.end(i)) ahead = vw.buffered.end(i) - vw.currentTime;
                stallInfo.current = { ahead, ready: vw.readyState, net: vw.networkState };
              }
              stallTimer.current = window.setTimeout(() => {
                const v = document.querySelector("video");
                if (!v || v.paused || v.seeking) return;
                let ahead = 0;
                for (let i = 0; i < v.buffered.length; i++) if (v.currentTime >= v.buffered.start(i) - 0.1 && v.currentTime <= v.buffered.end(i)) ahead = v.buffered.end(i) - v.currentTime;
                if (ahead > 3 && v.readyState < 3) {
                  nudges.current++;
                  console.warn("[marquee] stalled with", ahead.toFixed(0), "s buffered: nudging");
                  wakeBoost(v);
                  v.currentTime = v.currentTime + 0.05;
                }
              }, 3000);
            }}
            onPlaying={() => {
              window.clearTimeout(stallTimer.current);
              // Report freezes over 1.5 s (mode, buffer state, boost) so their cause can be found in the server log.
              const secs = stallStart.current ? (performance.now() - stallStart.current) / 1000 : 0;
              stallStart.current = 0;
              const v = document.querySelector("video");
              if (secs > 1.5 && v && stallInfo.current && progressed.current) {
                const body = JSON.stringify({
                  mode: ready.mode, secs: +secs.toFixed(1), at: +v.currentTime.toFixed(1), ahead: +stallInfo.current.ahead.toFixed(1),
                  ready: stallInfo.current.ready, net: stallInfo.current.net, boost: boostOn(v), ctx: boostState(v), nudged: nudges.current,
                  ua: device().label.slice(0, 40),
                });
                nudges.current = 0;
                void fetch("/api/diag/stall", { method: "POST", headers: { "content-type": "application/json", ...sessionHeaders() }, body, keepalive: true }).catch(() => undefined);
              }
            }}
            onVolumeChange={(detail) => {
              if (!detail.muted) setSoundBlocked(false);
            }}
            onProviderSetup={(provider) => {
              if (remux.current && isVideoProvider(provider)) remux.current.bind(provider.video);
              const vid = (provider as { video?: unknown }).video;
              if (vid instanceof HTMLVideoElement) diagnostics.attach(vid, { mode: ready.mode, session: remux.current, startedAt: performance.now() - (Date.now() - t0.current) });
            }}
            onProviderChange={(provider) => {
              if (isHLSProvider(provider)) {
                provider.library = () => import("hls.js");
                // Buffer two minutes ahead (up to ten when the stream is light), capped in bytes so phones stay within
                // their memory; hls.js trims to fit by itself. Safari plays HLS natively and buffers on its own.
                // The viewer's buffering preference (Advanced) adjusts the defaults.
                const pr = prefsRef.current;
                const ahead = pr.bufferSeconds || { auto: 120, conservative: 30, aggressive: 300 }[pr.buffering];
                const bytes = (/iPhone|iPad|Android/i.test(navigator.userAgent) ? 90 : 200) * (pr.buffering === "conservative" ? 0.5 : 1);
                provider.config = { maxBufferLength: ahead, maxMaxBufferLength: Math.max(ahead, pr.buffering === "conservative" ? 60 : 600), maxBufferSize: bytes * 1000 * 1000, backBufferLength: 30, enableWorker: true, capLevelToPlayerSize: true, startFragPrefetch: true, manifestLoadingMaxRetry: 4, levelLoadingMaxRetry: 4, fragLoadingMaxRetry: 6, nudgeMaxRetry: 8 };
              }
            }}
            onLoadedMetadata={() => {
              // Jump to the resume point as soon as the length is known, before the first frame: applying it on
              // play showed (and fetched) the opening seconds first, then jumped, costing a second or two.
              const pl = player.current;
              const d = pl?.duration ?? 0;
              const full = ready.mode !== "hls" && isFinite(d) && d > 60; // a transcode reports only what's converted so far
              const map = pendingMap.current;
              if (pl && map) {
                // Switched source: a different cut of a different length resumes at the same point of the film.
                pendingMap.current = null;
                const m = mapPosition({ ...map, toDur: full ? d : null, toCut: cutOf(p.sourceTitle ?? "") });
                if (m.rule === "proportional" && Math.abs(m.at - resumeAt.current) > 5) {
                  resumeAt.current = m.at;
                  pl.currentTime = m.at;
                  resumed.current = true;
                  say("This source is a different cut, so playback continues from the same scene.");
                }
              }
              if (full) lastDur.current = d;
              if (pl && !resumed.current && resumeAt.current > 5) {
                pl.currentTime = resumeAt.current;
                resumed.current = true;
              }
            }}
            onCanPlay={() => {
              if (!playing.current) {
                // Only a known, full length can say "wrong film": TorBox's transcode reports just the part
                // converted so far (or no length at all), and longer cuts (extended, director's) are fine.
                const d = player.current?.duration ?? 0;
                if (ready.mode !== "hls" && p.runtime && isFinite(d) && d > 60 && d / 60 < p.runtime * 0.7) {
                  setMismatch(`This file runs ${fmtRuntime(d / 60)}, but the film is ${fmtRuntime(p.runtime)}. It may be a different film with the same name.`);
                }
                setStartMs(Date.now() - t0.current);
                console.info("[marquee] started", ready.mode, `${Date.now() - t0.current}ms`);
                const sp = prefsRef.current.speed;
                if (player.current && sp !== 1 && player.current.playbackRate !== sp) player.current.playbackRate = sp;
              }
              playing.current = true;
              const pl = player.current;
              if (pl && !resumed.current && resumeAt.current > 5) pl.currentTime = resumeAt.current;
              resumed.current = true;
            }}
            onSeeking={(t) => {
              if (t > 1) lastPos.current = t; // a deliberate jump is where the viewer is, even before data arrives
            }}
            onTimeUpdate={({ currentTime }) => {
              const pl = player.current;
              // Direct play of a file whose audio this browser can't decode plays silently with no error.
              // Chromium counts decoded audio bytes: none after a few seconds means switch to the remux, which
              // converts the audio, at the same second.
              if (ready.mode === "direct" && !audioChecked.current && progressed.current && currentTime - startedAtPos.current > 4) {
                audioChecked.current = true;
                const v = document.querySelector("video") as (HTMLVideoElement & { webkitAudioDecodedByteCount?: number }) | null;
                if (v && typeof v.webkitAudioDecodedByteCount === "number" && v.webkitAudioDecodedByteCount === 0 && !v.muted && remuxSupported() && !tried.current.has("remux")) {
                  problemRef.current({ kind: "no_audio" });
                  return;
                }
              }
              if (pl && !pl.state.seeking && !pl.state.waiting && currentTime > 0.5) {
                // A player that ignored the resume jump (Safari's own HLS can, when it comes too early) and started
                // near 0: jump again, once.
                if (resumeAt.current > 15 && !jumpRetried.current && !progressed.current && currentTime < resumeAt.current - 10) {
                  jumpRetried.current = true;
                  pl.currentTime = resumeAt.current;
                  return;
                }
                if (!progressed.current) {
                  startedAtPos.current = currentTime;
                  healthyFrom.current = currentTime;
                }
                progressed.current = true;
                lastPos.current = currentTime;
                // A minute of clean playback: the cheap retries are available again for an unrelated hiccup later.
                if (currentTime - healthyFrom.current > 60) {
                  healthyFrom.current = currentTime;
                  p.ladder.onHealthy();
                  if (pendingRecovery.current) {
                    reportRecovered(pendingRecovery.current);
                    pendingRecovery.current = null;
                  }
                }
              }
              const d = player.current?.duration ?? 0;
              if (p.next && d > 300) setShowNext(d - currentTime < 40);
            }}
            onAudioTracksChange={() => {
              const list = (player.current?.audioTracks ? Array.from(player.current.audioTracks as Iterable<VAudioTrack>) : []).map((t) => ({ label: t.label, lang: t.language ?? "", selected: t.selected }));
              setNative(list);
              if (list.length > 1) {
                const sel = list.findIndex((t) => t.selected);
                if (sel >= 0) setAudio(sel);
                applyPreferredAudio(list);
              }
            }}
            onEnded={() => {
              // Only a real end moves on: "ended" short of the file's known length is a stream that stopped early.
              const full = lastDur.current;
              const at = player.current?.currentTime ?? 0;
              if (full && at < full - 60) {
                problemRef.current({ kind: "stall", seconds: STALL_ACT_S, seeking: false, paused: false, online: navigator.onLine, hidden: document.hidden });
                return;
              }
              if (p.next) p.onNext();
            }}
            onError={(detail) => {
              console.error("[marquee] playback error", detail);
              const e = detail?.error as { response?: { code?: number }; data?: { response?: { code?: number } } } | undefined;
              const status = e?.response?.code ?? e?.data?.response?.code;
              problemRef.current({ kind: "media", code: detail?.code, message: detail?.message, status: typeof status === "number" && status >= 400 ? status : undefined });
            }}
          >
            <MediaProvider>
              {subs.map((s) => {
                const src = localSub?.id === s.id ? localSub.url : withSession(subShift ? `${s.url}&shift=${subShift}` : s.url);
                return <Track key={`${s.id}:${src}`} src={src} kind="subtitles" label={s.label} lang={s.lang} default={s.label === subPick} />;
              })}
            </MediaProvider>
            <PlayerControls
              subShift={subShift}
              onSubShift={setSubShift}
              onScrubAt={hlsUrl ? (t) => void warmer.current?.warm(t) : undefined}
              onSubPick={onSubPick}
              player={player}
              title={p.title}
              subtitle={p.type === "tv" && p.season != null && p.episode != null ? epLabel(p.season, p.episode) : undefined}
              audio={audioOptions}
              audioBusy={!!switching}
              onAudio={(v) => void changeAudio(v)}
              onScanAudio={
                ready.mode === "direct" && remuxSupported() && audioOptions.length <= 1
                  ? () => void fallbackRef.current("direct", "reading every audio track")
                  : undefined
              }
              onBack={p.onBack}
              actions={p.actions}
              sources={p.sources}
              currentRes={p.release?.resolution ?? null}
              onApplyQuality={p.onApplyQuality}
              onRestart={() => restartWith({ stage: null, fresh: false })}
              engineNow={engineLabel}
              diagnostics={readDiag}
              cast={
                ready.mode === "hls"
                  ? { url: ready.url, mime: "application/x-mpegURL", title: p.title, poster: bg }
                  : (ready.mode === "direct" ? ready.url : directRef.current?.url)
                    ? { url: (ready.mode === "direct" ? ready.url : directRef.current!.url), mime: "video/mp4", title: p.title, poster: bg }
                    : null
              }
              notice={
                mismatch ? (
                  <div className="flex max-w-full items-center gap-3 rounded-full bg-black/55 py-1.5 pl-4 pr-1.5 text-xs text-bone-dim ring-1 ring-white/10 backdrop-blur-md animate-fade">
                    <AlertTriangle size={14} className="shrink-0 text-amber-glow" />
                    <span className="truncate">{mismatch}</span>
                    <button className="shrink-0 rounded-full bg-white px-3 py-1 font-semibold text-black hover:bg-bone-dim" onClick={() => (player.current?.pause(), p.onFail("That file looked like a different film. Pick another source."))}>
                      Switch
                    </button>
                    <button aria-label="Dismiss" className="shrink-0 rounded-full p-1 text-bone-mute hover:text-bone" onClick={() => setMismatch(null)}>
                      <X size={14} />
                    </button>
                  </div>
                ) : null
              }
              info={
                <>
                  <p>
                    <span className={`chip ${ready.mode === "hls" ? "chip-amber" : "border-moss/40 bg-moss/10 text-moss"}`}>
                      {ready.mode !== "hls" && <Zap size={10} className="mr-1 fill-current" />}
                      {methodLabel}
                    </span>
                  </p>
                  {ready.note && <p className="text-bone">{ready.note}</p>}
                  <p className="break-all">{ready.file.name}{ready.file.size > 0 && <> · {fmtSize(ready.file.size)}</>}</p>
                  {startMs !== null && <p>Started in {(startMs / 1000).toFixed(1)}s</p>}
                  <p>Engine: {engineLabel}</p>
                  <p>Source from {providerName}</p>
                  {fixes.current.length > 0 && <p>Automatic fixes: {fixes.current.slice(-3).join(" → ")}</p>}
                  <p>
                    {dev.label} · screen up to {dev.maxRes >= 2160 ? "4K" : `${dev.maxRes}p`} · {dev.hevc ? "HEVC" : "no HEVC"} · {dev.mse ? "browser remux available" : "no browser remux"} · {[dev.audio.ac3 && "AC-3", dev.audio.eac3 && "E-AC-3"].filter(Boolean).join(" + ") || "no Dolby audio"} · {dev.hdr ? "HDR display" : "SDR display"}
                  </p>
                </>
              }
              extra={
                showNext && p.next ? (
                  <div className="mb-3 flex justify-end">
                    <button onClick={p.onNext} className="btn-primary animate-rise shadow-lift">
                      <SkipForward size={16} className="fill-current" /> Next episode · E{p.next.episode}
                    </button>
                  </div>
                ) : null
              }
            />
          </MediaPlayer>
        )}

        {switching && (
          <div className="pointer-events-none absolute inset-x-0 top-4 z-30 mx-auto flex w-fit max-w-[92%] items-center gap-2.5 rounded-full border border-white/10 bg-black/70 px-4 py-2 text-xs text-bone backdrop-blur-md animate-rise">
            <Loader2 className="animate-spin" size={14} /> {switching}
          </div>
        )}
        {soundBlocked && (
          <button
            onClick={() => {
              if (player.current) player.current.muted = false;
              setSoundBlocked(false);
            }}
            className="absolute inset-x-0 top-20 z-40 mx-auto flex w-fit items-center gap-2 rounded-full bg-white px-5 py-2.5 text-sm font-semibold text-black shadow-lift animate-pop active:scale-95"
          >
            <VolumeX size={17} /> Tap for sound
          </button>
        )}
        {notice && (
          <div role="status" aria-live="polite" className="pointer-events-none absolute inset-x-0 top-4 z-30 mx-auto flex w-fit max-w-[92%] items-center gap-2 rounded-full border border-white/10 bg-black/70 px-4 py-2 text-xs text-bone backdrop-blur-md animate-rise">
            <Info size={14} className="shrink-0 text-amber-glow" /> {notice}
          </div>
        )}
        {toast && <div className="absolute left-1/2 top-4 z-30 -translate-x-1/2 rounded-full border border-ember/40 bg-black/80 px-4 py-2 text-xs text-ember backdrop-blur-md">{toast}</div>}

        {(!ready || error) && (
          <div className="safe-t absolute inset-x-0 top-0 z-20 flex items-center justify-between p-[clamp(10px,2vw,22px)]">
            <button aria-label="Back" onClick={p.onBack} className="grid size-10 place-items-center rounded-full text-bone hover:bg-white/10">
              <ArrowLeft size={22} />
            </button>
            {p.actions}
          </div>
        )}
        {!ready && !error && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 text-center">
            {bg && <img src={bg} alt="" className="absolute inset-0 -z-10 h-full w-full scale-110 object-cover opacity-30 blur-xl" />}
            <Loader2 className="animate-spin text-bone" size={34} />
            <p className="max-w-sm px-6 text-sm text-bone-dim">{status}</p>
            {waited >= 6 && <p className="max-w-sm px-6 text-xs text-bone-mute">{waited}s. Big 4K and HDR files take longer to prepare.</p>}
            {waited >= 16 && (
              <button className="btn-ghost !py-2 text-xs" onClick={() => p.onFail("Pick a lighter (1080p) source for a faster start.")}>
                Try a lighter source
              </button>
            )}
          </div>
        )}

        {error && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-ink-950/90 px-6 text-center">
            <AlertTriangle className="text-ember" size={34} />
            <p className="max-w-md text-sm text-bone">{error}</p>
            <button className="btn-ghost mt-2 !py-2 text-xs" onClick={() => p.onFail(error)}>
              <ListVideo size={15} /> Choose another source
            </button>
          </div>
        )}

      </div>

    </div>
  );
}
