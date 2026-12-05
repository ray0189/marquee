import { AlertTriangle, ArrowRightLeft, Check, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { admin, adminSend } from "../../api";

interface Verification {
  ok?: boolean; problems?: string[]; secret_matches?: boolean; invite_links_checked?: number; credentials_readable?: Record<string, boolean>;
  tables?: Record<string, { count: number }>; health?: { redis?: boolean; disk_free?: number }; public?: { ok: boolean; url: string; error?: string };
  destination?: Verification; destination_at_pairing?: { counts?: Record<string, number>; free_bytes?: number };
}
interface Mig {
  id: string; role: "source" | "destination"; state: string; created_at: string; peer_url: string; peer_instance: string; peer_version: string;
  package_size: number; package_sha256: string; transferred: number; verification: Verification; approved_at: string | null;
  handover_expires_at: string | null; handover_used_at: string | null; code_expires_at: string | null;
  events: { at: string; from: string; to: string; note: string }[]; error: string;
}
interface Overview {
  instance: string; app_version: string; schema_version: number; mode: { mode: string; reason?: string; since?: string };
  disk: { free: number }; migrations: Mig[];
}

const SOURCE = ["paired", "frozen", "transferring", "transferred", "restoring", "verified", "handover_requested", "source_deactivated", "destination_active", "completed"];
const DEST = ["draft", "paired", "transferring", "transferred", "restoring", "verified", "handover_requested", "source_deactivated", "destination_active", "completed"];
const LABEL: Record<string, string> = {
  draft: "Waiting for pairing", paired: "Paired", frozen: "Source frozen", transferring: "Transferring", transferred: "Transferred",
  restoring: "Restore staged", verified: "Verified", handover_requested: "Handover requested", source_deactivated: "Source deactivated",
  destination_active: "Destination active", completed: "Completed", failed: "Failed", rolled_back: "Cancelled",
};
const fmt = (n: number) => (n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} kB`);
const RESTART = "docker compose stop api worker\ndocker compose up -d";

function Steps({ m }: { m: Mig }) {
  const flow = m.role === "source" ? SOURCE : DEST;
  const at = flow.indexOf(m.state);
  return (
    <ol className="flex flex-wrap gap-2 text-xs">
      {flow.map((s, i) => (
        <li key={s} className={`rounded-full px-3 py-1 ${i < at || m.state === "completed" ? "bg-moss/15 text-moss" : i === at ? "bg-amber/15 text-amber" : "bg-white/5 text-bone-mute"}`}>
          {LABEL[s]}
        </li>
      ))}
      {(m.state === "failed" || m.state === "rolled_back") && <li className="rounded-full bg-ember/15 px-3 py-1 text-ember">{LABEL[m.state]}</li>}
    </ol>
  );
}

function Checks({ v }: { v?: Verification }) {
  if (!v || v.ok === undefined) return null;
  return (
    <div className="space-y-1 rounded-xl border border-white/10 p-4 text-sm">
      <p className={v.ok ? "text-moss" : "text-ember"}>{v.ok ? "Restored data matches the source" : "Verification found problems"}</p>
      {v.problems?.map((p) => <p key={p} className="text-ember">• {p}</p>)}
      {v.tables && <p className="text-bone-dim">{Object.entries(v.tables).map(([t, x]) => `${t} ${x.count}`).join(" · ")}</p>}
      <p className="text-bone-dim">
        Signing secret {v.secret_matches ? "matches" : "differs"} · {v.invite_links_checked ?? 0} invite links checked · provider keys readable:{" "}
        {Object.entries(v.credentials_readable ?? {}).map(([k, ok]) => `${k.replace("_key", "")} ${ok ? "yes" : "not set"}`).join(", ")}
        {v.health && ` · Redis ${v.health.redis ? "ok" : "down"}`}
      </p>
      {v.public && <p className={v.public.ok ? "text-moss" : "text-ember"}>Public address {v.public.url}: {v.public.ok ? "reaches this server" : v.public.error}</p>}
    </div>
  );
}

function Active({ m, reload, code }: { m: Mig; reload: () => void; code?: { code: string; expires_at: string } | null }) {
  const [confirm, setConfirm] = useState("");
  const [approve, setApprove] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const act = async (path: string, body?: unknown) => {
    setBusy(true);
    setMsg("");
    try {
      await adminSend("POST", `/migration/${m.id}/${path}`, body);
    } catch (e) {
      setMsg((e as Error).message);
    }
    setBusy(false);
    reload();
  };
  const src = m.role === "source";
  const pct = m.package_size ? Math.round((m.transferred / m.package_size) * 100) : 0;
  const done = ["completed", "failed", "rolled_back"].includes(m.state);
  return (
    <div className="card space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <ArrowRightLeft size={18} className="text-amber" />
        <h2 className="font-display text-xl font-semibold">{src ? "Moving this server to" : "Receiving from"} {src ? m.peer_url : `server ${m.peer_instance || "(not paired yet)"}`}</h2>
        <span className="ml-auto font-mono text-xs text-bone-mute">{m.id.slice(0, 12)}</span>
      </div>
      <Steps m={m} />
      {m.error && <p className="text-sm text-ember">{m.error}</p>}
      {msg && <p className="text-sm text-ember">{msg}</p>}

      {src && m.state === "paired" && (
        <div className="space-y-3 text-sm">
          <p className="text-bone-dim">
            Paired with Marquee {m.peer_version} at {m.peer_url}
            {m.verification.destination_at_pairing?.counts?.links ? ` — warning: it already has ${m.verification.destination_at_pairing.counts.links} invite links, which will be replaced` : ""}.
            Freezing makes this server read-only (viewers see a short "moving" message) while the final copy is made and sent.
          </p>
          <label className="flex items-center gap-2"><input type="checkbox" className="accent-amber" checked={approve} onChange={(e) => setApprove(e.target.checked)} />
            Approve the handover now: once the new server has verified the data, it may switch this server off (valid 24 h)</label>
          <input className="input" placeholder="Type FREEZE" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
          <button className="btn-primary" disabled={busy || confirm !== "FREEZE"} onClick={() => act("freeze", { confirm, approve_handover: approve })}>Freeze and transfer</button>
        </div>
      )}
      {src && ["frozen", "transferring"].includes(m.state) && (
        <div className="space-y-2 text-sm">
          <div className="h-2 overflow-hidden rounded-full bg-white/10"><div className="h-full bg-amber transition-all" style={{ width: `${pct}%` }} /></div>
          <p className="text-bone-dim">{m.package_size ? `${fmt(m.transferred)} of ${fmt(m.package_size)} sent` : "Building the encrypted package…"} The worker continues automatically and resumes after interruptions.</p>
        </div>
      )}
      {src && ["transferred", "restoring"].includes(m.state) && (
        <p className="text-sm text-bone-dim">Sent and checksum-verified. On the new server, restart Marquee to apply the restore, then open its Migration tab.</p>
      )}
      {src && m.state === "verified" && <p className="text-sm text-bone-dim">The new server verified the data. Complete the handover from the new server's Migration tab.</p>}
      {src && !m.approved_at && !done && !["source_deactivated", "destination_active"].includes(m.state) && m.state !== "paired" && (
        <button className="btn-ghost" disabled={busy} onClick={() => act("approve")}><Check size={15} /> Approve handover</button>
      )}
      {src && m.approved_at && !m.handover_used_at && !done && <p className="text-xs text-bone-mute">Handover approved, valid until {new Date(m.handover_expires_at ?? "").toLocaleString()}.</p>}
      {src && ["source_deactivated", "destination_active", "completed"].includes(m.state) && (
        <div className="space-y-2 text-sm text-bone-dim">
          <p className="text-amber">This server is deactivated: it no longer serves viewers or changes data, and stays that way after reboots. Its data is kept.</p>
          <p>If this server ran the Cloudflare tunnel, stop it here so only the new server receives traffic: <code className="rounded bg-ink-800 px-1.5">docker compose stop cloudflared</code></p>
          <p>Emergency only (stop the new server first): <code className="rounded bg-ink-800 px-1.5">docker compose exec api python -m app.cli reactivate --i-understand</code></p>
        </div>
      )}

      {!src && m.state === "draft" && (
        code ? (
          <div className="rounded-xl border border-amber/40 p-4">
            <p className="label">Pairing code</p>
            <p className="font-mono text-2xl tracking-wider">{code.code}</p>
            <p className="text-xs text-bone-mute">Type it, with this server's admin address, in the Migration tab of the old server. Expires {new Date(code.expires_at).toLocaleTimeString()}. Never share it otherwise.</p>
          </div>
        ) : (
          <p className="text-sm text-bone-dim">The pairing code is only shown once. If you lost it, cancel and start again.</p>
        )
      )}
      {!src && m.state === "restoring" && (
        <div className="space-y-2 text-sm">
          <p className="text-bone-dim">The package arrived and is staged. Restart Marquee on this server to apply it (a safety backup of this server's current data is made first, sealed with your recovery password):</p>
          <pre className="overflow-x-auto rounded-xl bg-ink-800 p-3 text-xs">{RESTART}</pre>
          <p className="text-bone-dim">Afterwards sign in with the <b>old server's</b> admin password (it comes with the data).</p>
        </div>
      )}
      {!src && m.state === "verified" && (
        <div className="space-y-2 text-sm">
          <p className="text-bone-dim">Completing the handover asks the old server to deactivate itself. This server starts serving only after the old one confirms.</p>
          <button className="btn-primary" disabled={busy} onClick={() => act("handover")}>Complete handover</button>
        </div>
      )}
      {!src && m.state === "handover_requested" && <p className="text-sm text-bone-dim">Waiting for the old server to confirm (it checks every few seconds).</p>}
      {!src && ["destination_active", "completed"].includes(m.state) && (
        <div className="space-y-2 text-sm">
          <p className="text-moss">This server is now live.</p>
          <p className="text-bone-dim">Point your domain (DNS, or the Cloudflare tunnel) at this server if you haven't, then check:</p>
          <button className="btn-ghost" disabled={busy} onClick={() => act("check-public")}>Check public address</button>
        </div>
      )}
      <Checks v={src ? m.verification.destination : m.verification} />
      <div className="flex flex-wrap gap-3">
        {!done && <button className="btn-quiet" disabled={busy} onClick={() => act("sync")}><RefreshCw size={15} className={busy ? "animate-spin" : ""} /> Check now</button>}
        {!done && !["source_deactivated", "destination_active"].includes(m.state) && (
          <button className="btn-quiet text-ember" disabled={busy} onClick={() => window.confirm("Cancel this migration?") && act("cancel")}>Cancel migration</button>
        )}
      </div>
      <details className="text-xs text-bone-mute">
        <summary className="cursor-pointer">History</summary>
        {m.events.map((e, i) => <p key={i}>{new Date(e.at).toLocaleString()} · {e.from || "—"} → {e.to} {e.note}</p>)}
      </details>
    </div>
  );
}

function Start({ reload, setCode }: { reload: () => void; setCode: (c: { code: string; expires_at: string }) => void }) {
  const [pw, setPw] = useState("");
  const [url, setUrl] = useState("");
  const [pair, setPair] = useState("");
  const [cfId, setCfId] = useState("");
  const [cfSecret, setCfSecret] = useState("");
  const [msg, setMsg] = useState("");
  const run = async (fn: () => Promise<void>) => {
    setMsg("");
    try {
      await fn();
    } catch (e) {
      setMsg((e as Error).message);
    }
    reload();
  };
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="card space-y-3">
        <h2 className="font-display text-lg font-semibold">1 · On the NEW server</h2>
        <p className="text-sm text-bone-dim">Start here first. You get a one-time pairing code (valid 30 minutes). Anything already on this server will be replaced; a safety backup sealed with this password is made first.</p>
        <input className="input" type="password" autoComplete="new-password" placeholder="Recovery password (12+ characters)" value={pw} onChange={(e) => setPw(e.target.value)} />
        <button className="btn-primary" disabled={pw.length < 12} onClick={() => run(async () => setCode(await adminSend("POST", "/migration/destination/start", { recovery_password: pw })))}>
          Receive a migration
        </button>
      </div>
      <div className="card space-y-3">
        <h2 className="font-display text-lg font-semibold">2 · On the OLD server</h2>
        <p className="text-sm text-bone-dim">The new server's admin address must be reachable from here (its admin host, LAN/VPN address of port 8081). Use https wherever possible.</p>
        <input className="input" placeholder="https://admin.new-server.example.com" value={url} onChange={(e) => setUrl(e.target.value)} />
        <input className="input font-mono" placeholder="XXXXX-XXXXX-XXXXX-XXXXX" value={pair} onChange={(e) => setPair(e.target.value)} />
        <details className="text-sm text-bone-dim">
          <summary className="cursor-pointer">Behind Cloudflare Access? Service token</summary>
          <input className="input mt-2" placeholder="CF-Access-Client-Id" value={cfId} onChange={(e) => setCfId(e.target.value)} />
          <input className="input mt-2" type="password" placeholder="CF-Access-Client-Secret" value={cfSecret} onChange={(e) => setCfSecret(e.target.value)} />
        </details>
        <button className="btn-primary" disabled={!url || pair.length < 20}
          onClick={() => run(async () => { await adminSend("POST", "/migration/source/pair", { dest_url: url, code: pair, cf_access_client_id: cfId, cf_access_client_secret: cfSecret }); })}>
          Pair with the new server
        </button>
      </div>
      {msg && <p className="text-sm text-ember lg:col-span-2">{msg}</p>}
    </div>
  );
}

export default function MigrationTab() {
  const [o, setO] = useState<Overview | null>(null);
  const [err, setErr] = useState("");
  const [code, setCode] = useState<{ code: string; expires_at: string } | null>(null);
  const load = useCallback(() => admin<Overview>("/migration").then(setO).catch((e) => setErr(e.message)), []);
  useEffect(() => {
    load();
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [load]);
  if (!o) return <div className="text-bone-mute">{err || "Loading…"}</div>;
  const current = o.migrations.find((m) => !["completed", "failed", "rolled_back"].includes(m.state)) ?? null;
  const recent = o.migrations.filter((m) => m !== current).slice(0, 3);
  return (
    <div className="space-y-6">
      {o.mode.mode !== "normal" && (
        <div className="card flex items-start gap-3 border-amber/40 text-sm">
          <AlertTriangle size={18} className="mt-0.5 shrink-0 text-amber" />
          <p><span className="font-medium text-amber">This server is {o.mode.mode}.</span> <span className="text-bone-dim">{o.mode.reason} — viewers are refused and settings can't be changed until the migration finishes{o.mode.mode === "deactivated" ? " (it stays this way: the new server serves now)" : ""}.</span></p>
        </div>
      )}
      <p className="text-sm text-bone-dim">
        This server: Marquee {o.app_version} · schema {o.schema_version} · id <span className="font-mono">{o.instance}</span> · {fmt(o.disk.free)} free.
        Moves NAS ↔ VPS ↔ VPS between Docker installs: pairing code, encrypted transfer with resume, verification, then a handover that switches
        the old server off before the new one goes live. Nothing is ever deleted on the old server.
      </p>
      {current ? <Active m={current} reload={load} code={code} /> : <Start reload={load} setCode={setCode} />}
      {recent.map((m) => <Active key={m.id} m={m} reload={load} />)}
    </div>
  );
}
