import { useCallback, useEffect, useState } from "react";
import { admin, adminSend } from "../../api";

type Tri = "supported" | "unsupported" | "unknown";
type Strategy = "auto" | "preferred" | "priority" | "manual";

interface ProviderInfo {
  name: string;
  label: string;
  docs: string;
  configured: boolean;
  last4: string;
  enabled: boolean;
  source?: string;
  capabilities: Record<string, Tri>;
  breaker: { fails: number; open: boolean; open_until: number | null };
  health: { ok: boolean; ms: number; at: number; kind?: string; code?: string } | null;
  ok?: boolean;
  account?: { premium: boolean | null; expires_at: number | string | null; plan: string | null; quota_used: number | null };
  error?: { kind: string; code: string; message: string };
}

interface Overview {
  strategy: Strategy;
  priority: string[];
  preferred: string | null;
  manual: string | null;
  order: string[];
  providers: ProviderInfo[];
}

const CAP_LABELS: Record<string, string> = {
  cache_check: "Cache check",
  transcoding: "Transcoding",
  usenet: "Usenet",
  range_requests: "Seeking (Range)",
  audio_track_selection: "Audio track choice",
  subtitle_selection: "Subtitle choice",
  ip_independent_urls: "IP-independent links",
  library: "Library",
};

const STRATEGIES: { id: Strategy; label: string; hint: string }[] = [
  { id: "priority", label: "Priority order", hint: "Try providers in the order below." },
  { id: "auto", label: "Automatic", hint: "Healthy providers first, then the order below." },
  { id: "preferred", label: "Preferred first", hint: "One provider first, the rest in order." },
  { id: "manual", label: "Manual", hint: "Only ever use one provider." },
];

function CapBadge({ v }: { v: Tri }) {
  const cls = v === "supported" ? "bg-emerald-500/15 text-emerald-300" : v === "unsupported" ? "bg-white/5 text-bone-mute" : "bg-amber/10 text-amber";
  return <span className={`rounded px-1.5 py-0.5 text-[11px] ${cls}`}>{v === "supported" ? "yes" : v === "unsupported" ? "no" : "unknown"}</span>;
}

function ProviderCard({ p, onChange }: { p: ProviderInfo; onChange: () => void }) {
  const [key, setKey] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    setMsg("");
    try {
      await fn();
      setMsg(ok);
      setKey("");
      onChange();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const health = p.breaker.open ? "Paused after errors" : p.health ? (p.health.ok ? `OK · ${p.health.ms} ms` : `Error: ${p.health.code ?? p.health.kind}`) : "Not checked yet";
  return (
    <div className="card space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="font-display text-lg font-semibold">{p.label}</div>
          <div className="text-xs text-bone-mute">
            {p.configured ? `Key ••••${p.last4}${p.source === "env" ? " (from environment)" : ""}` : "No key"} · {health}
          </div>
        </div>
        {p.configured && (
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input type="checkbox" className="accent-amber" checked={p.enabled} disabled={busy}
              onChange={(e) => run(() => adminSend("PUT", `/providers/${p.name}`, { enabled: e.target.checked }), e.target.checked ? "Enabled." : "Disabled.")} />
            Enabled
          </label>
        )}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-bone-dim">
        {Object.entries(p.capabilities).map(([k, v]) => (
          <span key={k} className="flex items-center gap-1.5">{CAP_LABELS[k] ?? k} <CapBadge v={v} /></span>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input className="input max-w-sm flex-1" type="password" autoComplete="off" placeholder={p.configured ? "Replace API key" : "API key"} value={key} onChange={(e) => setKey(e.target.value)} />
        <button className="btn-primary" disabled={busy || key.trim().length < 8}
          onClick={() => run(() => adminSend("PUT", `/providers/${p.name}/credentials`, { key: key.trim() }), "Key verified and saved.")}>Save</button>
        {p.configured && (
          <>
            <button className="btn-quiet" disabled={busy} onClick={() => run(() => adminSend("POST", `/providers/${p.name}/verify`), "Checked.")}>Check now</button>
            {p.source !== "env" && (
              <button className="btn-quiet" disabled={busy} onClick={() => confirm(`Remove the ${p.label} key?`) && run(() => adminSend("DELETE", `/providers/${p.name}/credentials`), "Removed.")}>Remove</button>
            )}
          </>
        )}
        <a className="text-xs text-bone-mute underline" href={p.docs} target="_blank" rel="noreferrer">API docs</a>
      </div>
      {msg && <p className="text-sm text-bone-dim">{msg}</p>}
    </div>
  );
}

export default function ProvidersTab() {
  const [o, setO] = useState<Overview | null>(null);
  const [msg, setMsg] = useState("");
  const load = useCallback(() => admin<Overview>("/providers").then(setO).catch((e) => setMsg((e as Error).message)), []);
  useEffect(() => {
    load();
  }, [load]);
  if (!o) return msg ? <p className="text-sm text-bone-dim">{msg}</p> : null;

  const names = [...o.priority.filter((n) => o.providers.some((p) => p.name === n)), ...o.providers.map((p) => p.name).filter((n) => !o.priority.includes(n))];
  const label = (n: string) => o.providers.find((p) => p.name === n)?.label ?? n;
  const move = (i: number, d: -1 | 1) => {
    const next = [...names];
    const j = i + d;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j], next[i]];
    setO({ ...o, priority: next });
  };
  const save = async () => {
    try {
      setO(await adminSend<Overview>("PUT", "/providers/config", { strategy: o.strategy, priority: names, preferred: o.preferred, manual: o.manual }));
      setMsg("Saved.");
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  const configured = o.providers.filter((p) => p.configured);

  return (
    <div className="max-w-3xl space-y-6">
      <div className="card space-y-5">
        <div>
          <label className="label">How to pick a provider</label>
          <div className="grid gap-2 sm:grid-cols-2">
            {STRATEGIES.map((s) => (
              <label key={s.id} className="flex cursor-pointer items-start gap-3">
                <input type="radio" name="strategy" className="mt-1 accent-amber" checked={o.strategy === s.id} onChange={() => setO({ ...o, strategy: s.id })} />
                <span><span className="block text-sm font-medium">{s.label}</span><span className="text-xs text-bone-mute">{s.hint}</span></span>
              </label>
            ))}
          </div>
        </div>
        {(o.strategy === "preferred" || o.strategy === "manual") && (
          <div>
            <label className="label">{o.strategy === "manual" ? "Provider" : "Preferred provider"}</label>
            <select className="input max-w-xs" value={(o.strategy === "manual" ? o.manual : o.preferred) ?? ""}
              onChange={(e) => setO(o.strategy === "manual" ? { ...o, manual: e.target.value || null } : { ...o, preferred: e.target.value || null })}>
              <option value="">Choose…</option>
              {configured.map((p) => <option key={p.name} value={p.name}>{p.label}</option>)}
            </select>
          </div>
        )}
        <div>
          <label className="label">Priority order</label>
          <ol className="space-y-1.5">
            {names.map((n, i) => (
              <li key={n} className="flex items-center gap-3 text-sm">
                <span className="w-5 tabular-nums text-bone-mute">{i + 1}.</span>
                <span className="flex-1">{label(n)}{!o.providers.find((p) => p.name === n)?.configured && <span className="ml-2 text-xs text-bone-mute">(no key)</span>}</span>
                <button className="btn-quiet !px-2 !py-0.5" onClick={() => move(i, -1)} aria-label={`Move ${label(n)} up`}>↑</button>
                <button className="btn-quiet !px-2 !py-0.5" onClick={() => move(i, 1)} aria-label={`Move ${label(n)} down`}>↓</button>
              </li>
            ))}
          </ol>
          <p className="mt-2 text-xs text-bone-mute">In use now: {o.order.map(label).join(" → ") || "none"}</p>
        </div>
        <div className="flex items-center gap-3">
          <button className="btn-primary" onClick={save}>Save</button>
          {msg && <span className="text-sm text-bone-dim">{msg}</span>}
        </div>
      </div>
      {o.providers.map((p) => <ProviderCard key={p.name} p={p} onChange={load} />)}
      <p className="text-xs text-bone-mute">Keys are checked with the provider before they are saved, stored encrypted, and never shown again (only the last four characters). Use each account only as its provider's terms allow.</p>
    </div>
  );
}
