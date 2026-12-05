import { ArrowLeft, ListVideo, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Navigate, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api } from "../api";
import { Player } from "../components/Player";
import { StreamList } from "../components/StreamList";
import { epLabel, resLabel } from "../lib/format";
import { useStreams } from "../lib/useStreams";
import type { HistoryItem, MediaType, Meta, StreamItem } from "../types";
import { useBack } from "../lib/back";
import { playPath } from "../lib/compat";
import { device } from "../lib/device";
import { excludedSources, excludeSource, forgiveSource } from "../lib/playback/exclusions";
import { capabilityProfile, fetchDefaults, planSources, primeCapabilities } from "../lib/playback/playbackClient";
import { getPrefs, setServerDefaults, usePrefs } from "../lib/playback/prefs";
import { capFor, lowerSource, nextSource, orderSources } from "../lib/playback/quality";
import { RecoveryLadder } from "../lib/playback/recovery";

export default function Watch() {
  const { type, id } = useParams();
  const mt = (type === "tv" ? "tv" : "movie") as MediaType;
  const tid = Number(id);
  const [sp, setSp] = useSearchParams();
  const nav = useNavigate();
  const hash = sp.get("h");
  const season = sp.get("s") != null ? Number(sp.get("s")) : null;
  const episode = sp.get("e") != null ? Number(sp.get("e")) : null;
  const prefs = usePrefs();

  const [meta, setMeta] = useState<Meta | null>(null);
  const [resume, setResume] = useState<number | null>(null);
  const [drawer, setDrawer] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [exVersion, setExVersion] = useState(0); // bumps when a source is excluded, to re-order

  const streams = useStreams(mt, tid, season, episode, mt === "movie" || (season != null && episode != null));

  // Server-side defaults for this viewer (404 until the back end has the route: same defaults client-side).
  useEffect(() => {
    primeCapabilities();
    void fetchDefaults().then(setServerDefaults);
  }, []);

  useEffect(() => {
    api<Meta>(`/api/meta/${mt}/${tid}`).then(setMeta).catch(() => nav("/", { replace: true }));
  }, [mt, tid, nav]);

  useEffect(() => {
    setResume(null);
    api<HistoryItem | null>(`/api/history/${mt}/${tid}`)
      .then((h) => setResume(h && (mt === "movie" || (h.season === season && h.episode === episode)) && h.duration > 0 && h.position / h.duration < 0.94 ? h.position : 0))
      .catch(() => setResume(0));
  }, [mt, tid, season, episode]);

  // The source list in the viewer's quality order (browser ranking first, then quality/bitrate/HDR preferences,
  // recently failed sources last).
  const runtime = mt === "movie" ? meta?.runtime ?? null : null;
  const excluded = useMemo(() => excludedSources(), [exVersion, streams.items]); // eslint-disable-line react-hooks/exhaustive-deps
  const ordered = useMemo(() => {
    const dv = device();
    return orderSources(streams.items, prefs, { deviceMaxRes: dv.maxRes, hdrScreen: dv.hdr, runtimeMin: runtime, exclude: excluded, pathOf: (it) => playPath((it as StreamItem).release) });
  }, [streams.items, prefs, runtime, excluded]);

  // One recovery budget per title/episode, shared by every source tried for it.
  const ladder = useMemo(() => new RecoveryLadder({ maxRetries: getPrefs().maxRetries }), [mt, tid, season, episode]);

  // No source chosen yet and automatic choice is on: take the best one once the indexers have answered. If the best
  // so far is cached and plays here without the provider's transcode, start almost at once; otherwise give slower
  // indexers up to 4 s, since early results are often not the best ones. When the back end offers a plan
  // (POST /api/playback/plan) it orders the candidates for this device's capability profile.
  useEffect(() => {
    if (hash || !ordered.length || !prefs.autoSource) return;
    const top = ordered[0];
    const sure = top.cached && playPath(top.release) !== "hls";
    const wait = streams.final ? 0 : sure ? 1200 : 4000;
    let cancelled = false;
    const t = setTimeout(async () => {
      // No "already picking" guard: a re-run (more sources arrived) cancels this one, and a guard would then make
      // the re-run give up too, leaving the page on "Finding the best source" for good.
      {
        const ex = excludedSources();
        const local = nextSource(ordered, null, ex) ?? ordered[0];
        const server = await planSources({
          media_type: mt,
          tmdb_id: tid,
          season,
          episode,
          capabilities: capabilityProfile(getPrefs()),
          candidates: ordered.map((i) => i.hash),
          exclude: [...ex],
        });
        if (cancelled) return;
        const chosen = server?.find((h) => !ex.has(h.toLowerCase())) ?? local.hash;
        setSp((q) => (q.get("h") ? q : new URLSearchParams({ ...Object.fromEntries(q), h: chosen })), { replace: true });
      }
    }, wait);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [hash, ordered, streams.final, setSp, prefs.autoSource, mt, tid, season, episode]);

  // Manual choice: show the list as soon as there is something to choose from.
  useEffect(() => {
    if (!hash && !prefs.autoSource && streams.items.length) setDrawer(true);
  }, [hash, prefs.autoSource, streams.items.length]);

  const found = hash ? streams.items.find((i) => i.hash === hash) : undefined;
  const [grace, setGrace] = useState(true);
  useEffect(() => {
    setGrace(true);
    const t = setTimeout(() => setGrace(false), 1500);
    return () => clearTimeout(t);
  }, [hash]);
  const waitForRelease = !!hash && !found && !streams.final && grace;

  const next = useMemo(() => {
    if (mt !== "tv" || !meta || season == null || episode == null) return null;
    const cur = meta.seasons.find((s) => s.number === season);
    const nxt = cur && episode < cur.episodes ? { season, episode: episode + 1 } : meta.seasons.some((s) => s.number === season + 1 && s.episodes > 0) ? { season: season + 1, episode: 1 } : null;
    // TMDB counts announced episodes too; never offer one that hasn't aired.
    const last = meta.last_aired;
    if (nxt && last && (nxt.season > last.season || (nxt.season === last.season && nxt.episode > last.episode))) return null;
    return nxt;
  }, [mt, meta, season, episode]);

  const goNext = useCallback(() => next && nav(`/watch/tv/${tid}?s=${next.season}&e=${next.episode}`, { replace: true }), [next, nav, tid]);
  const onFail = useCallback((m: string) => {
    setFailed(m);
    setDrawer(true);
  }, []);

  const setHash = useCallback((h: string) => setSp((q) => new URLSearchParams({ ...Object.fromEntries(q), h }), { replace: true }), [setSp]);
  const pick = (it: StreamItem) => {
    forgiveSource(it.hash); // picked by hand: it may be tried again
    setFailed(null);
    setDrawer(false);
    setHash(it.hash);
  };

  // Automatic switch (recovery ladder "source" / "quality"): skip the failing source for a while, take the next.
  const canSwitch = useMemo(
    () => ({
      next: !!nextSource(ordered, hash, excluded),
      lower: !!(found && lowerSource(ordered, found.release.resolution, hash, excluded)),
    }),
    [ordered, hash, excluded, found],
  );
  const onAutoSwitch = useCallback(
    (kind: "source" | "quality", _reason: string, currentRes: number | null): string | null => {
      if (hash) excludeSource(hash);
      const ex = excludedSources();
      const to = kind === "quality" && currentRes ? lowerSource(ordered, currentRes, hash, ex) : nextSource(ordered, hash, ex);
      setExVersion((v) => v + 1);
      if (!to) return null;
      setHash(to.hash);
      return `${resLabel(to.release.resolution)}${to.release.hdr.length ? ` ${to.release.hdr[0]}` : ""} source`;
    },
    [hash, ordered, setHash],
  );

  // Quality changed in the menu while a heavier source plays: offer the best matching one.
  const cap = capFor(prefs.quality, prefs.resolution, device().maxRes);
  const matching = found && found.release.resolution > cap ? ordered.find((i) => i.hash !== hash && i.release.resolution <= cap) : undefined;
  const onApplyQuality = matching ? () => setHash(matching.hash) : undefined;

  if (mt === "tv" && (season == null || episode == null)) return <Navigate to={`/title/tv/${tid}`} replace />;

  const title = meta?.title ?? "";
  const back = useBack(`/title/${mt}/${tid}`);
  const listState = { ...streams, items: ordered };
  return (
    <div className="fixed inset-0 overflow-hidden bg-black [overflow:clip]">
      <main className="h-full w-full">
        {hash && meta && resume !== null ? (
          <Player
            type={mt}
            id={tid}
            season={season}
            episode={episode}
            hash={hash}
            release={found?.release ?? null}
            sourceTitle={found?.title ?? null}
            waitForRelease={waitForRelease}
            title={title}
            poster={meta.poster}
            backdrop={meta.backdrop}
            runtime={mt === "movie" ? meta.runtime : null}
            resume={resume}
            next={next}
            onNext={goNext}
            onFail={onFail}
            onBack={back}
            ladder={ladder}
            canSwitch={canSwitch}
            onAutoSwitch={onAutoSwitch}
            sources={{ state: listState, activeHash: hash, onPick: pick }}
            onApplyQuality={onApplyQuality}
          />
        ) : (
          <div className="relative flex h-full w-full items-center justify-center">
            <div className="safe-t absolute inset-x-0 top-0 flex items-center justify-between p-[clamp(10px,2vw,22px)]">
              <button aria-label="Back" onClick={back} className="grid size-10 place-items-center rounded-full text-bone hover:bg-white/10">
                <ArrowLeft size={22} />
              </button>
            </div>
            <div className="text-center text-sm text-bone-dim">
              <div className="mx-auto mb-4 h-9 w-9 animate-spin rounded-full border-2 border-bone border-t-transparent" />
              {streams.error ?? (streams.final && !streams.items.length ? "No playable sources found." : prefs.autoSource ? "Finding the best source…" : "Choose a source to start.")}
              {streams.items.length > 0 && (
                <div className="mt-4">
                  <button className="btn-ghost !py-2 text-xs" onClick={() => setDrawer(true)}>
                    <ListVideo size={15} /> Choose a source
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Source list for the moments without a player menu: before playback starts, and after a failure. */}
        <aside
          role="dialog"
          aria-label="Sources"
          aria-hidden={!drawer}
          className={`safe-t absolute inset-y-0 right-0 z-50 sheet flex w-[min(460px,100%)] flex-col bg-ink-950/95 shadow-lift ring-1 ring-white/5 backdrop-blur-xl transition-[transform,visibility] duration-500 ease-out-expo ${drawer ? "visible translate-x-0" : "pointer-events-none invisible translate-x-full"}`}
          onKeyDown={(e) => e.key === "Escape" && setDrawer(false)}
        >
          <div className="flex items-center justify-between px-5 pb-3 pt-5">
            <div className="min-w-0">
              <h2 className="text-base font-bold">Sources</h2>
              <p className="truncate text-xs text-bone-mute">{title}{mt === "tv" && ` · ${epLabel(season, episode)}`}</p>
            </div>
            <button aria-label="Close sources" onClick={() => setDrawer(false)} className="rounded-full p-2 text-bone-dim hover:bg-white/10 hover:text-bone">
              <X size={18} />
            </button>
          </div>
          <div className="flex-1 overflow-y-auto px-4 pb-8">
            {failed && <div className="mb-4 rounded-xl border border-ember/30 bg-ember/10 p-3 text-sm text-ember">{failed}</div>}
            <StreamList state={listState} onPick={pick} activeHash={hash} compact />
          </div>
        </aside>
      </main>
    </div>
  );
}
