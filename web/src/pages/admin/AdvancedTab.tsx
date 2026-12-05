import { Info, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { ApiError, admin, adminSend } from "../../api";

/** Field metadata comes from the server (GET /api/admin/advanced/meta), so labels, ranges and choices mirror the
 *  pydantic validation exactly. The server validates again on save. */
interface FieldMeta {
  key: string;
  path: string;
  label: string;
  help: string;
  default: unknown;
  type: "bool" | "int" | "float" | "str" | "choice";
  choices?: string[];
  min?: number;
  max?: number;
  max_length?: number;
  unit?: string;
  restart_required: boolean;
}
type Section = "playback" | "runtime";
type Values = Record<Section, Record<string, unknown>>;
interface SaveResult extends Values {
  changed: string[];
  restart_required: string[];
}

const SECTION_INFO: Record<Section, { title: string; hint: string }> = {
  playback: { title: "Playback defaults", hint: "What every viewer's player starts with. Each device can still change its own settings." },
  runtime: { title: "Server runtime", hint: "How hard the server works on your behalf. Lower values suit a small (1 vCPU / 2 GB) server." },
};

const CHOICE_LABELS: Record<string, string> = {
  auto: "Auto", mme: "MME engine", legacy: "Legacy player", max: "Max quality", balanced: "Balanced", data_saver: "Data saver",
  off: "Off", forced: "Forced only", always: "Always", never: "Never", fallback: "Only as a fallback", prefer: "Prefer", avoid: "Avoid",
};

const LANG = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

function validate(f: FieldMeta, v: unknown): string | null {
  if (f.type === "int" || f.type === "float") {
    if (typeof v !== "number" || Number.isNaN(v)) return "Enter a number";
    if (f.type === "int" && !Number.isInteger(v)) return "Whole numbers only";
    if (f.min !== undefined && v < f.min) return `At least ${f.min}`;
    if (f.max !== undefined && v > f.max) return `At most ${f.max}`;
  }
  if (f.type === "str") {
    const s = String(v ?? "");
    if (f.max_length !== undefined && s.length > f.max_length) return `At most ${f.max_length} characters`;
    if (f.path === "playback.preferred_audio_language" && !LANG.test(s)) return "A language code such as en or pt-BR";
  }
  if (f.type === "choice" && !f.choices?.includes(String(v))) return "Pick one of the options";
  return null;
}

function FieldInput({ f, value, onChange, error }: { f: FieldMeta; value: unknown; onChange: (v: unknown) => void; error: string | null }) {
  const id = `adv-${f.path}`;
  const head = (
    <div className="flex items-center gap-2">
      <label htmlFor={id} className="text-sm font-medium">{f.label}</label>
      <span title={f.help} aria-label={f.help} className="cursor-help text-bone-mute"><Info size={13} /></span>
      {f.restart_required && <span className="rounded-full bg-ember/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-ember">Restart required</span>}
    </div>
  );
  if (f.type === "bool") {
    return (
      <label className="flex cursor-pointer items-start gap-3">
        <input id={id} type="checkbox" className="mt-1 accent-amber" checked={Boolean(value)} onChange={(e) => onChange(e.target.checked)} />
        <span>{head}<span className="text-xs text-bone-mute">{f.help}</span></span>
      </label>
    );
  }
  return (
    <div>
      {head}
      <p className="mb-1.5 text-xs text-bone-mute">{f.help}</p>
      <div className="flex items-center gap-2">
        {f.type === "choice" ? (
          <select id={id} className="input" value={String(value)} onChange={(e) => onChange(e.target.value)}>
            {f.choices!.map((c) => <option key={c} value={c}>{CHOICE_LABELS[c] ?? c}</option>)}
          </select>
        ) : f.type === "str" ? (
          <input id={id} className="input" value={String(value ?? "")} maxLength={f.max_length} onChange={(e) => onChange(e.target.value.trim())} />
        ) : (
          <input
            id={id}
            className="input"
            type="number"
            min={f.min}
            max={f.max}
            step={f.type === "int" ? 1 : 0.5}
            value={Number.isNaN(value as number) ? "" : String(value)}
            onChange={(e) => onChange(e.target.value === "" ? NaN : Number(e.target.value))}
          />
        )}
        {f.unit && <span className="whitespace-nowrap text-xs text-bone-mute">{f.unit}</span>}
      </div>
      <p className={`mt-1 text-xs ${error ? "text-ember" : "text-bone-mute"}`}>
        {error ?? (f.min !== undefined && f.max !== undefined ? `${f.min}–${f.max} · default ${String(f.default)}` : `Default: ${CHOICE_LABELS[String(f.default)] ?? String(f.default)}`)}
      </p>
    </div>
  );
}

export default function AdvancedTab() {
  const [meta, setMeta] = useState<Record<Section, FieldMeta[]> | null>(null);
  const [vals, setVals] = useState<Values | null>(null);
  const [saved, setSaved] = useState<Values | null>(null);
  const [msg, setMsg] = useState<{ text: string; bad?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    Promise.all([admin<{ sections: Record<Section, FieldMeta[]> }>("/advanced/meta"), admin<Values>("/advanced")])
      .then(([m, v]) => {
        setMeta(m.sections);
        const clean = { playback: v.playback, runtime: v.runtime };
        setVals(clean);
        setSaved(clean);
      })
      .catch((e) => setMsg({ text: (e as Error).message, bad: true }));
  }, []);

  const errors = useMemo(() => {
    const out: Record<string, string> = {};
    if (!meta || !vals) return out;
    for (const s of Object.keys(meta) as Section[]) for (const f of meta[s]) {
      const e = validate(f, vals[s][f.key]);
      if (e) out[f.path] = e;
    }
    return out;
  }, [meta, vals]);

  if (!meta || !vals) return <div className="text-bone-mute">{msg?.text ?? "Loading…"}</div>;
  const dirty = JSON.stringify(vals) !== JSON.stringify(saved);
  const hasErrors = Object.keys(errors).length > 0;

  const apply = (r: SaveResult, what: string) => {
    const clean = { playback: r.playback, runtime: r.runtime };
    setVals(clean);
    setSaved(clean);
    const restart = r.restart_required.length
      ? ` Restart needed for: ${r.restart_required.join(", ")} (docker compose restart api worker).`
      : "";
    setMsg({ text: r.changed.length ? `${what} ${r.changed.length} setting(s).${restart}` : "Nothing changed." });
  };

  const save = async () => {
    setBusy(true);
    try {
      apply(await adminSend<SaveResult>("PUT", "/advanced", vals), "Saved");
    } catch (e) {
      setMsg({ text: e instanceof ApiError ? e.message : String(e), bad: true });
    }
    setBusy(false);
  };

  const reset = async (section?: Section) => {
    const what = section ? SECTION_INFO[section].title : "all advanced settings";
    if (!window.confirm(`Reset ${what} to the defaults?`)) return;
    setBusy(true);
    try {
      apply(await adminSend<SaveResult>("POST", `/advanced/reset${section ? `?section=${section}` : ""}`), "Reset");
    } catch (e) {
      setMsg({ text: (e as Error).message, bad: true });
    }
    setBusy(false);
  };

  return (
    <div className="max-w-3xl space-y-6">
      {(Object.keys(SECTION_INFO) as Section[]).map((s) => (
        <section key={s} className="card space-y-5">
          <div className="flex items-start justify-between gap-4">
            <div>
              <div className="label !mb-1">{SECTION_INFO[s].title}</div>
              <p className="text-xs text-bone-mute">{SECTION_INFO[s].hint}</p>
            </div>
            <button className="btn-quiet !px-3 !py-1.5 text-xs" disabled={busy} onClick={() => reset(s)}>
              <RotateCcw size={13} /> Reset section
            </button>
          </div>
          <div className="grid gap-5 sm:grid-cols-2">
            {meta[s].map((f) => (
              <div key={f.path} className={f.type === "bool" ? "sm:col-span-2" : ""}>
                <FieldInput f={f} value={vals[s][f.key]} error={errors[f.path] ?? null} onChange={(v) => setVals({ ...vals, [s]: { ...vals[s], [f.key]: v } })} />
              </div>
            ))}
          </div>
        </section>
      ))}
      <div className="sticky bottom-4 flex flex-wrap items-center gap-3 rounded-2xl bg-ink-900/90 p-3 backdrop-blur">
        <button className="btn-primary" disabled={busy || !dirty || hasErrors} onClick={save}>Save changes</button>
        <button className="btn-ghost" disabled={busy || !dirty} onClick={() => setVals(saved)}>Discard</button>
        <button className="btn-quiet text-ember" disabled={busy} onClick={() => reset()}>Reset everything</button>
        {hasErrors && <span className="text-sm text-ember">Fix the highlighted values first.</span>}
        {msg && !hasErrors && <span className={`text-sm ${msg.bad ? "text-ember" : "text-bone-dim"}`}>{msg.text}</span>}
      </div>
    </div>
  );
}
