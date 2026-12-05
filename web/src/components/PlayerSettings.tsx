import { useCaptionOptions, useMediaRemote, useMediaState, type MediaPlayerInstance } from "@vidstack/react";
import { Check, ChevronDown, ChevronLeft, ChevronRight, Copy, X } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import type { DevicePrefs, EngineChoice, QualityMode } from "../lib/playback/contracts";
import { diagnosticsText, memoryUsage, type DiagRow } from "../lib/playback/diagnostics";
import { menuSection, resetPrefs, setPrefs, usePrefs } from "../lib/playback/prefs";
import { QUALITY_LABEL } from "../lib/playback/quality";
import { resLabel } from "../lib/format";
import type { StreamsState } from "../lib/useStreams";
import type { StreamItem } from "../types";
import { StreamList } from "./StreamList";
import type { AudioOption } from "./PlayerControls";

/**
 * One settings menu for the player (the cog): source, quality, audio, subtitles, speed, engine, and a collapsed
 * Advanced section with read-only diagnostics. A side panel on wide screens, a bottom sheet on narrow ones.
 * Keyboard: focus stays inside while open, Esc closes (or goes back a level), arrows move between items,
 * Left goes back. Every change is remembered for this device (lib/playback/prefs.ts).
 */

export type Page = "root" | "source" | "quality" | "audio" | "language" | "subs" | "substyle" | "speed" | "engine" | "info" | `adv:${AdvKey}`;
type AdvKey = "buffering" | "bufferSeconds" | "hardwareAcceleration" | "softwareDecoding" | "hdrToSdr" | "downmix" | "providerTranscoding" | "maxRetries";

export interface SourcesApi {
  state: StreamsState;
  activeHash: string | null;
  onPick: (item: StreamItem) => void;
}

interface Props {
  open: boolean;
  page: Page;
  onPage: (p: Page) => void;
  onClose: () => void;
  player: RefObject<MediaPlayerInstance>;
  audio: AudioOption[];
  audioBusy: boolean;
  onAudio: (value: number) => void;
  onScanAudio?: () => void;
  subShift: number;
  onSubShift?: (s: number) => void;
  onSubPick?: (label: string | null, lang: string | null) => void;
  sources?: SourcesApi;
  /** Current source's resolution (for the quality page). */
  currentRes?: number | null;
  /** The current source is above the new quality cap: offer switching now. */
  onApplyQuality?: () => void;
  /** Restart playback at the same position (engine change). */
  onRestart?: () => void;
  engineNow?: string;
  info?: ReactNode;
  diagnostics?: () => DiagRow[];
}

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const RESOLUTIONS = [2160, 1440, 1080, 720, 480];
const LANGS: [string, string][] = [
  ["en", "English"], ["es", "Spanish"], ["fr", "French"], ["de", "German"], ["it", "Italian"], ["pt", "Portuguese"], ["nl", "Dutch"],
  ["sv", "Swedish"], ["no", "Norwegian"], ["da", "Danish"], ["fi", "Finnish"], ["pl", "Polish"], ["ru", "Russian"], ["tr", "Turkish"],
  ["ar", "Arabic"], ["hi", "Hindi"], ["ur", "Urdu"], ["ja", "Japanese"], ["ko", "Korean"], ["zh", "Chinese"],
];
const langName = (c: string) => LANGS.find(([k]) => k === c)?.[1] ?? c.toUpperCase();

interface Opt<T> {
  value: T;
  label: string;
  hint?: string;
}
interface AdvDef<T> {
  label: string;
  hint: string;
  options: Opt<T>[];
}
const ADV: { [K in AdvKey]: AdvDef<DevicePrefs[K]> } = {
  buffering: {
    label: "Buffering strategy",
    hint: "How far ahead the player reads. Conservative saves memory and data; aggressive rides out slow connections.",
    options: [
      { value: "auto", label: "Automatic" },
      { value: "conservative", label: "Conservative" },
      { value: "aggressive", label: "Aggressive" },
    ],
  },
  bufferSeconds: {
    label: "Buffer ahead",
    hint: "Upper limit for transcoded streams. The browser repackager keeps its own memory-based limit.",
    options: [
      { value: 0, label: "Automatic" },
      { value: 30, label: "30 seconds" },
      { value: 60, label: "1 minute" },
      { value: 120, label: "2 minutes" },
      { value: 300, label: "5 minutes" },
      { value: 600, label: "10 minutes" },
    ],
  },
  hardwareAcceleration: {
    label: "Hardware acceleration",
    hint: "Sent to the engine with this device's profile; applies where the engine supports the choice.",
    options: [
      { value: "auto", label: "Automatic" },
      { value: "prefer", label: "Prefer hardware" },
      { value: "avoid", label: "Avoid hardware" },
    ],
  },
  softwareDecoding: {
    label: "Software decoding",
    hint: "Force software decoding in the engine (troubleshooting only: uses much more CPU).",
    options: [
      { value: false, label: "Off" },
      { value: true, label: "Force software" },
    ],
  },
  hdrToSdr: {
    label: "HDR on this screen",
    hint: "Prefer SDR picks SDR sources first, avoiding washed-out HDR on screens that can't show it.",
    options: [
      { value: "auto", label: "Automatic" },
      { value: "prefer_sdr", label: "Prefer SDR sources" },
      { value: "never", label: "Keep HDR" },
    ],
  },
  downmix: {
    label: "Audio downmix",
    hint: "Stereo mixes surround tracks down for headphones and laptop speakers, where the engine converts audio.",
    options: [
      { value: "auto", label: "Automatic" },
      { value: "stereo", label: "Always stereo" },
    ],
  },
  providerTranscoding: {
    label: "Provider transcoding",
    hint: "Whether the provider may convert a file this device can't play. Prefer starts with the conversion.",
    options: [
      { value: "fallback", label: "When needed" },
      { value: "never", label: "Never" },
      { value: "prefer", label: "Prefer" },
    ],
  },
  maxRetries: {
    label: "Automatic retries",
    hint: "How many other sources the player may try by itself before asking you.",
    options: [0, 1, 2, 3, 5].map((n) => ({ value: n, label: n === 0 ? "None" : String(n) })),
  },
};

const TITLES: Record<string, string> = {
  root: "Settings",
  source: "Source",
  quality: "Quality",
  audio: "Audio track",
  language: "Audio language",
  subs: "Subtitles",
  substyle: "Subtitle style",
  speed: "Playback speed",
  engine: "Media engine",
  info: "Playback info",
};

export function PlayerSettings(p: Props) {
  const prefs = usePrefs();
  const remote = useMediaRemote(p.player);
  const rate = useMediaState("playbackRate", p.player);
  const captions = useCaptionOptions();
  const sheet = useRef<HTMLDivElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const [advOpen, setAdvOpen] = useState(false);

  // Focus: into the sheet on open and on every page change; back to where it came from on close.
  useEffect(() => {
    if (p.open) {
      if (!returnTo.current) returnTo.current = document.activeElement as HTMLElement | null;
      const first = sheet.current?.querySelector<HTMLElement>("[data-mitem]:not([disabled])");
      (first ?? sheet.current)?.focus({ preventScroll: true });
    } else if (returnTo.current) {
      returnTo.current.focus?.({ preventScroll: true });
      returnTo.current = null;
    }
  }, [p.open, p.page]);

  useEffect(() => {
    if (p.open && p.page !== "info") menuSection.set(p.page);
  }, [p.open, p.page]);

  const back = () => (p.page.startsWith("adv:") ? (setAdvOpen(true), p.onPage("root")) : p.page === "language" ? p.onPage("audio") : p.page === "substyle" ? p.onPage("subs") : p.onPage("root"));

  const onKey = (e: KeyboardEvent) => {
    // Keys inside the menu never reach the player's own shortcuts (space, arrows seek/pause).
    e.stopPropagation();
    const items = Array.from(sheet.current?.querySelectorAll<HTMLElement>("[data-mitem]:not([disabled])") ?? []);
    const i = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "Escape") {
      e.preventDefault();
      if (p.page === "root") p.onClose();
      else back();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = items.length;
      if (n) items[(i + (e.key === "ArrowDown" ? 1 : -1) + n) % n].focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      items[e.key === "Home" ? 0 : items.length - 1]?.focus();
    } else if (e.key === "ArrowLeft" && p.page !== "root" && (e.target as HTMLElement).tagName !== "INPUT") {
      e.preventDefault();
      back();
    } else if (e.key === "Tab") {
      // Focus trap: cycle through everything focusable inside the sheet.
      const all = Array.from(sheet.current?.querySelectorAll<HTMLElement>("button:not([disabled]), input, [tabindex='0']") ?? []);
      if (!all.length) return;
      const at = all.indexOf(document.activeElement as HTMLElement);
      if (e.shiftKey && at <= 0) {
        e.preventDefault();
        all[all.length - 1].focus();
      } else if (!e.shiftKey && at === all.length - 1) {
        e.preventDefault();
        all[0].focus();
      }
    }
  };

  const subOn = captions.selectedValue !== "off";
  const subLabel = subOn ? captions.find((c) => c.selected)?.label ?? "On" : "Off";
  const audioSel = p.audio.find((a) => a.selected)?.label ?? p.audio[0]?.label ?? "Original";
  const quality = prefs.resolution ? `Up to ${resLabel(prefs.resolution)}` : QUALITY_LABEL[prefs.quality];
  const engineLabel: Record<EngineChoice, string> = { auto: "Automatic", mme: "MME (experimental)", legacy: "Legacy" };
  const title = p.page.startsWith("adv:") ? ADV[p.page.slice(4) as AdvKey].label : TITLES[p.page] ?? "Settings";

  return (
    <div
      ref={sheet}
      role="dialog"
      aria-modal="true"
      aria-label={`Player settings: ${title}`}
      aria-hidden={!p.open}
      tabIndex={-1}
      onKeyDown={onKey}
      onPointerDown={(e) => e.stopPropagation()}
      onPointerUp={(e) => e.stopPropagation()}
      className={`sheet absolute z-40 flex flex-col bg-ink-950/90 outline-none backdrop-blur-xl transition-[transform,opacity,visibility] duration-500 ease-out-expo
        inset-x-0 bottom-0 max-h-[78%] rounded-t-2xl pb-[env(safe-area-inset-bottom)]
        sm:inset-x-auto sm:inset-y-0 sm:right-0 sm:max-h-none sm:w-[min(360px,85%)] sm:rounded-none sm:pb-0
        ${p.open ? "visible translate-y-0 opacity-100 sm:translate-x-0" : "pointer-events-none invisible translate-y-full opacity-0 sm:translate-x-full sm:translate-y-0"}`}
    >
      <div className="mx-auto mt-2 h-1 w-10 rounded-full bg-white/20 sm:hidden" aria-hidden />
      <div className="flex items-center gap-1 px-3 pb-2 pt-3 sm:pt-5">
        {p.page !== "root" && (
          <button aria-label="Back" onClick={back} className="rounded-full p-1.5 text-bone-dim hover:bg-white/10 hover:text-bone">
            <ChevronLeft size={18} />
          </button>
        )}
        <h4 className={`flex-1 text-sm font-semibold text-bone ${p.page === "root" ? "pl-2" : ""}`}>{title}</h4>
        <button aria-label="Close settings" onClick={p.onClose} className="rounded-full p-1.5 text-bone-dim hover:bg-white/10 hover:text-bone">
          <X size={16} />
        </button>
      </div>

      <div role="menu" aria-label={title} className="flex-1 overflow-y-auto overscroll-contain px-3 pb-4">
        {p.open && p.page === "root" && (
          <>
            {p.sources && <Nav label="Source" value={prefs.autoSource ? `Automatic${p.currentRes ? ` · ${resLabel(p.currentRes)}` : ""}` : "Manual"} onClick={() => p.onPage("source")} />}
            <Nav label="Quality" value={quality} onClick={() => p.onPage("quality")} />
            <Nav label="Audio" value={audioSel} onClick={() => p.onPage("audio")} />
            <Nav label="Subtitles" value={subLabel} onClick={() => p.onPage("subs")} />
            <Nav label="Speed" value={rate === 1 ? "Normal" : `${rate}×`} onClick={() => p.onPage("speed")} />
            <Nav label="Media engine" value={engineLabel[prefs.engine]} onClick={() => p.onPage("engine")} />
            {p.info && <Nav label="Playback info" value="" onClick={() => p.onPage("info")} />}
            <button
              data-mitem
              role="menuitem"
              aria-expanded={advOpen}
              onClick={() => setAdvOpen((o) => !o)}
              className="mt-2 flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-left text-xs font-semibold uppercase tracking-wider text-bone-mute transition hover:bg-white/[0.06] focus-visible:bg-white/[0.08] focus-visible:outline-none"
            >
              Advanced <ChevronDown size={15} className={`transition-transform ${advOpen ? "rotate-180" : ""}`} />
            </button>
            {advOpen && (
              <div className="border-t border-white/10 pt-1">
                {(Object.keys(ADV) as AdvKey[]).map((k) => {
                  const def = ADV[k] as AdvDef<unknown>;
                  return <Nav key={k} label={def.label} value={def.options.find((o) => o.value === prefs[k])?.label ?? String(prefs[k])} onClick={() => p.onPage(`adv:${k}`)} />;
                })}
                {p.diagnostics && (
                  <Toggle label="Show diagnostics" checked={prefs.showDiagnostics} onChange={(v) => setPrefs({ showDiagnostics: v })} />
                )}
                {prefs.showDiagnostics && p.diagnostics && <Diagnostics read={p.diagnostics} />}
                <button
                  data-mitem
                  role="menuitem"
                  onClick={() => resetPrefs()}
                  className="mt-2 w-full rounded-xl px-3 py-2.5 text-left text-xs text-bone-mute underline-offset-4 hover:bg-white/[0.06] hover:text-bone hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/40"
                >
                  Reset all player settings on this device
                </button>
              </div>
            )}
          </>
        )}

        {p.open && p.page === "source" && p.sources && (
          <>
            <Toggle label="Choose the best source automatically" checked={prefs.autoSource} onChange={(v) => setPrefs({ autoSource: v })} />
            <Toggle label="Switch automatically if playback fails" checked={prefs.autoSwitch} onChange={(v) => setPrefs({ autoSwitch: v })} />
            <div className="mt-3 border-t border-white/10 px-1 pt-3">
              <StreamList state={p.sources.state} onPick={p.sources.onPick} activeHash={p.sources.activeHash} compact />
            </div>
          </>
        )}

        {p.open && p.page === "quality" && (
          <>
            {(["auto", "max", "balanced", "data_saver"] as QualityMode[]).map((q) => (
              <Item key={q} selected={!prefs.resolution && prefs.quality === q} onClick={() => setPrefs({ quality: q, resolution: null })} hint={q === "auto" ? "Best for this screen and connection" : q === "max" ? "Highest resolution available" : q === "balanced" ? "Up to 1080p" : "Up to 720p, smallest files"}>
                {QUALITY_LABEL[q]}
              </Item>
            ))}
            <div className="mb-1 mt-3 px-3 text-xs font-semibold uppercase tracking-wider text-bone-mute">Up to</div>
            {RESOLUTIONS.map((r) => (
              <Item key={r} selected={prefs.resolution === r} onClick={() => setPrefs({ resolution: r })}>
                {resLabel(r)}
              </Item>
            ))}
            {p.currentRes != null && (
              <p className="px-3 pt-3 text-[11px] leading-snug text-bone-mute">
                Playing {resLabel(p.currentRes)}. Quality picks the source; it applies to the next start
                {p.onApplyQuality ? "." : ", or now if this source is above it."}
              </p>
            )}
            {p.onApplyQuality && (
              <button data-mitem className="btn-ghost mx-3 mt-3 !py-1.5 text-xs" onClick={p.onApplyQuality}>
                Switch to a matching source now
              </button>
            )}
          </>
        )}

        {p.open && p.page === "audio" && (
          <>
            {p.audio.length <= 1 ? (
              <>
                <Item selected onClick={() => undefined}>
                  {p.audio[0]?.label || "Original audio"}
                </Item>
                {p.onScanAudio ? (
                  <>
                    <p className="px-3 pt-3 text-xs leading-relaxed text-bone-mute">
                      Only one track is visible while this file plays directly. Check the file itself to list every track it has; it keeps your place.
                    </p>
                    <button data-mitem onClick={() => (p.onClose(), p.onScanAudio!())} className="mx-3 mt-3 rounded-full bg-white px-4 py-2 text-xs font-semibold text-black hover:bg-bone-dim">
                      Check the file for other tracks
                    </button>
                  </>
                ) : (
                  <p className="px-3 pt-3 text-xs leading-relaxed text-bone-mute">This file has one audio track. For other languages, pick a different source under Source.</p>
                )}
              </>
            ) : (
              p.audio.map((a) => (
                <Item key={a.value} selected={a.selected} disabled={p.audioBusy} onClick={() => p.onAudio(a.value)}>
                  {a.label}
                </Item>
              ))
            )}
            <div className="mt-3 border-t border-white/10 pt-1">
              <Nav label="Preferred language" value={langName(prefs.audioLanguage)} onClick={() => p.onPage("language")} />
            </div>
          </>
        )}

        {p.open && p.page === "language" && (
          <>
            <p className="px-3 pb-2 text-[11px] leading-snug text-bone-mute">Used automatically whenever a file has it.</p>
            {LANGS.map(([code, name]) => (
              <Item key={code} selected={prefs.audioLanguage === code} onClick={() => setPrefs({ audioLanguage: code })}>
                {name}
              </Item>
            ))}
          </>
        )}

        {p.open && p.page === "subs" && (
          <>
            {captions.map((c) => (
              <Item key={c.value} selected={c.selected} onClick={() => (c.select(), p.onSubPick?.(c.value === "off" ? null : c.label, c.value === "off" ? null : (c.track?.language ?? null)))}>
                {c.label}
              </Item>
            ))}
            {captions.length <= 1 && <p className="px-3 pt-2 text-xs text-bone-mute">No subtitles found for this file yet.</p>}
            {subOn && p.onSubShift && <SubSync shift={p.subShift} onShift={p.onSubShift} />}
            <div className="mt-3 border-t border-white/10 pt-1">
              <Nav label="Subtitle style" value={`${cap(prefs.subStyle.size)} · ${cap(prefs.subStyle.colour)}`} onClick={() => p.onPage("substyle")} />
            </div>
          </>
        )}

        {p.open && p.page === "substyle" && (
          <>
            <Group label="Size">
              {(["small", "medium", "large", "xlarge"] as const).map((v) => (
                <Chip key={v} on={prefs.subStyle.size === v} onClick={() => setPrefs({ subStyle: { ...prefs.subStyle, size: v } })}>
                  {v === "xlarge" ? "Extra large" : cap(v)}
                </Chip>
              ))}
            </Group>
            <Group label="Colour">
              {(["white", "yellow", "cyan"] as const).map((v) => (
                <Chip key={v} on={prefs.subStyle.colour === v} onClick={() => setPrefs({ subStyle: { ...prefs.subStyle, colour: v } })}>
                  {cap(v)}
                </Chip>
              ))}
            </Group>
            <Group label="Background">
              {(["none", "shadow", "box"] as const).map((v) => (
                <Chip key={v} on={prefs.subStyle.background === v} onClick={() => setPrefs({ subStyle: { ...prefs.subStyle, background: v } })}>
                  {v === "none" ? "None" : v === "shadow" ? "Outline" : "Box"}
                </Chip>
              ))}
            </Group>
            <Group label="Position">
              {(["bottom", "raised", "top"] as const).map((v) => (
                <Chip key={v} on={prefs.subStyle.position === v} onClick={() => setPrefs({ subStyle: { ...prefs.subStyle, position: v } })}>
                  {cap(v)}
                </Chip>
              ))}
            </Group>
          </>
        )}

        {p.open && p.page === "speed" &&
          SPEEDS.map((s) => (
            <Item key={s} selected={rate === s} onClick={() => (remote.changePlaybackRate(s), setPrefs({ speed: s }))}>
              {s === 1 ? "Normal" : `${s}×`}
            </Item>
          ))}

        {p.open && p.page === "engine" && (
          <>
            {(["auto", "mme", "legacy"] as EngineChoice[]).map((e) => (
              <Item key={e} selected={prefs.engine === e} onClick={() => setPrefs({ engine: e })} hint={e === "auto" ? "The owner's default" : e === "mme" ? "New engine: more formats, experimental" : "The proven browser repackager"}>
                {engineLabel[e]}
              </Item>
            ))}
            <p className="px-3 pt-3 text-[11px] leading-snug text-bone-mute">
              Now playing with: {p.engineNow || "—"}. The engine applies when a file is repackaged in the browser (not to direct play or provider
              transcodes). {prefs.engine === "auto" && "Automatic takes effect from the next page load."}
            </p>
            {p.onRestart && (
              <button data-mitem className="btn-ghost mx-3 mt-3 !py-1.5 text-xs" onClick={() => (p.onClose(), p.onRestart!())}>
                Restart playback here
              </button>
            )}
          </>
        )}

        {p.open && p.page.startsWith("adv:") && <AdvPage k={p.page.slice(4) as AdvKey} prefs={prefs} />}

        {p.open && p.page === "info" && (
          <>
            <div className="space-y-3 px-3 text-xs leading-relaxed text-bone-dim">{p.info}</div>
            {p.diagnostics && (
              <div className="mt-4 border-t border-white/10 pt-3">
                <Diagnostics read={p.diagnostics} />
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function AdvPage({ k, prefs }: { k: AdvKey; prefs: DevicePrefs }) {
  const def = ADV[k] as AdvDef<unknown>;
  return (
    <>
      <p className="px-3 pb-2 text-[11px] leading-snug text-bone-mute">{def.hint}</p>
      {def.options.map((o) => (
        <Item key={String(o.value)} selected={prefs[k] === o.value} onClick={() => setPrefs({ [k]: o.value } as Partial<DevicePrefs>)}>
          {o.label}
        </Item>
      ))}
    </>
  );
}

function SubSync({ shift, onShift }: { shift: number; onShift: (s: number) => void }) {
  const step = (d: number) => onShift(Math.round((shift + d) * 10) / 10);
  return (
    <div className="mt-3 border-t border-white/10 px-3 pt-3">
      <div className="mb-2 text-xs font-semibold uppercase tracking-wider text-bone-mute">Sync</div>
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Subtitle timing">
        <button data-mitem className="btn-ghost !px-2.5 !py-1.5 text-xs" aria-label="Subtitles 0.5 seconds earlier" onClick={() => step(-0.5)}>
          −0.5
        </button>
        <button data-mitem className="btn-ghost !px-2.5 !py-1.5 text-xs" aria-label="Subtitles 0.1 seconds earlier" onClick={() => step(-0.1)}>
          −0.1
        </button>
        <span className="min-w-[4rem] text-center text-sm tabular-nums text-bone" aria-live="polite">
          {shift > 0 ? "+" : ""}
          {shift.toFixed(1)}s
        </span>
        <button data-mitem className="btn-ghost !px-2.5 !py-1.5 text-xs" aria-label="Subtitles 0.1 seconds later" onClick={() => step(0.1)}>
          +0.1
        </button>
        <button data-mitem className="btn-ghost !px-2.5 !py-1.5 text-xs" aria-label="Subtitles 0.5 seconds later" onClick={() => step(0.5)}>
          +0.5
        </button>
      </div>
      <p className="mt-2 text-[11px] leading-snug text-bone-mute">Subtitles too early? Press +. Too late? Press −. Or try another track above.</p>
      {shift !== 0 && (
        <button data-mitem className="mt-1 text-xs text-bone-dim underline underline-offset-4" onClick={() => onShift(0)}>
          Reset
        </button>
      )}
    </div>
  );
}

function Diagnostics({ read }: { read: () => DiagRow[] }) {
  const [rows, setRows] = useState<DiagRow[]>(() => read());
  const [mem, setMem] = useState("…");
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    const t = setInterval(() => setRows(read()), 1000);
    void memoryUsage().then(setMem);
    return () => clearInterval(t);
  }, [read]);
  const copy = async () => {
    const text = diagnosticsText(rows, { Memory: mem, Browser: navigator.userAgent.slice(0, 160), Time: new Date().toISOString() });
    try {
      await navigator.clipboard.writeText(text);
      setCopied("Copied");
    } catch {
      setCopied("Couldn't copy here");
    }
    setTimeout(() => setCopied(null), 2500);
  };
  return (
    <div className="px-3 pb-2 pt-1">
      <div className="mb-2 text-xs font-semibold uppercase tracking-wider text-bone-mute">Diagnostics</div>
      <dl className="space-y-1.5 text-[11px] leading-snug">
        {[...rows, { label: "Memory", value: mem }].map((r) => (
          <div key={r.label} className="flex gap-3">
            <dt className="w-28 shrink-0 text-bone-mute">{r.label}</dt>
            <dd className="min-w-0 flex-1 break-words text-bone-dim">{r.value}</dd>
          </div>
        ))}
      </dl>
      <button data-mitem onClick={() => void copy()} className="btn-ghost mt-3 !px-3 !py-1.5 text-xs">
        <Copy size={13} /> {copied ?? "Copy diagnostics"}
      </button>
      <p className="mt-1.5 text-[10px] text-bone-mute">Links and tokens are removed from the copy.</p>
    </div>
  );
}

function Nav({ label, value, onClick }: { label: string; value: string; onClick: () => void }) {
  return (
    <button
      data-mitem
      role="menuitem"
      aria-haspopup="menu"
      onClick={onClick}
      className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm text-bone transition hover:bg-white/[0.06] focus-visible:bg-white/[0.08] focus-visible:outline-none"
    >
      <span className="flex-1">{label}</span>
      <span className="max-w-[55%] truncate text-xs text-bone-mute">{value}</span>
      <ChevronRight size={15} className="shrink-0 text-bone-mute" />
    </button>
  );
}

function Item({ selected, disabled, onClick, children, hint }: { selected: boolean; disabled?: boolean; onClick: () => void; children: ReactNode; hint?: string }) {
  return (
    <button
      data-mitem
      role="menuitemradio"
      aria-checked={selected}
      disabled={disabled}
      onClick={onClick}
      className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left text-sm transition hover:bg-white/[0.06] focus-visible:bg-white/[0.08] focus-visible:outline-none disabled:opacity-50 ${selected ? "bg-white/[0.08] text-bone" : "text-bone-dim"}`}
    >
      <span className="min-w-0">
        <span className="line-clamp-2 break-words">{children}</span>
        {hint && <span className="mt-0.5 block text-[11px] text-bone-mute">{hint}</span>}
      </span>
      {selected && <Check size={15} className="shrink-0 text-amber-glow" />}
    </button>
  );
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      data-mitem
      role="menuitemcheckbox"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left text-sm text-bone transition hover:bg-white/[0.06] focus-visible:bg-white/[0.08] focus-visible:outline-none"
    >
      <span>{label}</span>
      <span className={`relative h-5 w-9 shrink-0 rounded-full transition ${checked ? "bg-amber" : "bg-white/20"}`} aria-hidden>
        <span className={`absolute top-0.5 size-4 rounded-full bg-white transition-transform ${checked ? "translate-x-[18px]" : "translate-x-0.5"}`} />
      </span>
    </button>
  );
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="px-3 pb-3" role="group" aria-label={label}>
      <div className="mb-2 text-xs font-semibold uppercase tracking-wider text-bone-mute">{label}</div>
      <div className="flex flex-wrap gap-1.5">{children}</div>
    </div>
  );
}

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      data-mitem
      role="menuitemradio"
      aria-checked={on}
      onClick={onClick}
      className={`rounded-full px-3 py-1.5 text-xs font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 ${on ? "bg-white text-black" : "bg-white/[0.08] text-bone-dim hover:bg-white/15 hover:text-bone"}`}
    >
      {children}
    </button>
  );
}
