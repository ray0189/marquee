import { AlertTriangle, Download, RefreshCw, Trash2, Upload } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { ApiError, admin, adminSend, adminToken } from "../../api";

type Target = "local" | "nas" | "s3";
interface Counts { [table: string]: number }
interface Run {
  id: number; kind: string; status: string; started_at: string; finished_at: string | null; filename: string; size: number;
  sha256: string; counts: Counts; app_version?: string; schema_version?: number; destinations: { target: string; ok: boolean; error?: string }[];
  error: string; available: boolean;
}
interface Config {
  schedule: { enabled: boolean; interval_hours: number; retention: number; target: Target };
  nas_path: string;
  s3: { endpoint: string; region: string; bucket: string; prefix: string; addressing: "path" | "virtual"; access_key_id: string };
}
interface Preview {
  format_version: number; app_version: string; schema_version: number; created_at: string; kind: string; counts: Counts; size: number;
  sha256: string; secret_matches: boolean; secret_env_managed: boolean; this_app_version: string; this_schema_version: number;
}
interface Pending { id: string; staged_at: string; origin: string; preview: Preview; attempts: number; last_error: string }
interface Status {
  config: Config; password_set: boolean; s3_secret_set: boolean; history: Run[]; alert: { message: string; at: string } | null;
  pending_restore: Pending | null; last_restore: { id: string; ok: boolean; detail: string; at: string } | null;
  disk: { free: number; total: number }; nas_roots: string[]; confirm_phrase: string;
}

const fmtBytes = (n: number) => (n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} kB`);
const when = (s: string | null) => (s ? new Date(s).toLocaleString() : "");
const summary = (c: Counts) => `${c.links ?? 0} links · ${c.devices ?? 0} devices · ${c.history ?? 0} history · ${c.settings ?? 0} settings`;

/** Raw-body admin requests (file upload / download) that the JSON helpers in api.ts don't cover. */
async function adminRaw(path: string, init: RequestInit): Promise<Response> {
  const res = await fetch("/api/admin" + path, { ...init, credentials: "same-origin", headers: { ...(init.headers as Record<string, string>), "X-Admin-Token": adminToken.get() } });
  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    try {
      msg = (await res.json()).detail?.message ?? msg;
    } catch {
      /* not JSON */
    }
    throw new ApiError(res.status, "ERROR", msg);
  }
  return res;
}

function Preview({ p }: { p: Preview }) {
  return (
    <div className="space-y-1 rounded-xl border border-white/10 p-4 text-sm">
      <div className="flex justify-between"><span className="text-bone-dim">Created</span><span>{when(p.created_at)} ({p.kind})</span></div>
      <div className="flex justify-between"><span className="text-bone-dim">Made by</span><span>Marquee {p.app_version} · schema {p.schema_version} (this server: {p.this_app_version} · schema {p.this_schema_version})</span></div>
      <div className="flex justify-between"><span className="text-bone-dim">Contents</span><span>{summary(p.counts)} · {p.counts.audit_log ?? 0} audit</span></div>
      <div className="flex justify-between"><span className="text-bone-dim">File</span><span className="font-mono text-xs">{fmtBytes(p.size)} · sha256 {p.sha256.slice(0, 16)}…</span></div>
      <div className="flex justify-between">
        <span className="text-bone-dim">Signing secret</span>
        <span className={p.secret_matches ? "text-moss" : "text-amber"}>
          {p.secret_matches ? "Same as this server" : "Different: the backup's secret will replace this server's (its invite links and sessions keep working)"}
        </span>
      </div>
      {p.secret_env_managed && !p.secret_matches && <p className="text-ember">SESSION_SECRET is set in .env, so this restore can't change it. Remove it from .env first.</p>}
    </div>
  );
}

function Restore({ st, reload, initial }: { st: Status; reload: () => void; initial?: { run_id: number } }) {
  const [file, setFile] = useState<File | null>(null);
  const [source, setSource] = useState<{ upload_id?: string; run_id?: number } | null>(initial ?? null);
  const [remote, setRemote] = useState<{ target: Target; items: { name: string; size: number }[] } | null>(null);
  const [password, setPassword] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const go = async (fn: () => Promise<void>) => {
    setBusy(true);
    setMsg("");
    try {
      await fn();
    } catch (e) {
      setMsg((e as Error).message);
    }
    setBusy(false);
  };
  const upload = () =>
    go(async () => {
      if (!file) return;
      const r = await adminRaw("/backup/upload", { method: "POST", body: file, headers: { "Content-Type": "application/octet-stream" } });
      setSource({ upload_id: (await r.json()).upload_id });
      setPreview(null);
      setMsg("Uploaded. Enter the backup's password and check it.");
    });
  return (
    <div className="card space-y-4">
      <h2 className="font-display text-xl font-semibold">Restore</h2>
      <p className="text-sm text-bone-dim">
        Restoring replaces every invite link, device, watch history entry, setting and the signing secret with the backup's. Nothing changes
        while Marquee runs: the restore is staged here and applied the next time the api and worker start. A safety backup of the current data is
        made first, sealed with the same password.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <input type="file" accept=".mqbk,.json" className="text-sm text-bone-dim" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        <button className="btn-ghost" disabled={!file || busy} onClick={upload}><Upload size={15} /> Upload</button>
        {(["nas", "s3"] as Target[]).map((t) => (
          <button key={t} className="btn-quiet" disabled={busy} onClick={() => go(async () => setRemote({ target: t, items: await admin(`/backup/remote/${t}`) }))}>
            Browse {t === "nas" ? "NAS" : "S3"}
          </button>
        ))}
      </div>
      {remote && (
        <div className="max-h-48 overflow-y-auto rounded-xl border border-white/10 text-sm">
          {remote.items.length === 0 && <p className="p-3 text-bone-mute">No backups there.</p>}
          {remote.items.map((o) => (
            <button key={o.name} className="flex w-full justify-between px-3 py-2 text-left hover:bg-white/5"
              onClick={() => go(async () => {
                const r = await adminSend<{ upload_id: string }>("POST", "/backup/remote/fetch", { target: remote.target, name: o.name });
                setSource({ upload_id: r.upload_id });
                setRemote(null);
                setPreview(null);
                setMsg(`Fetched ${o.name}.`);
              })}>
              <span className="font-mono text-xs">{o.name}</span><span className="text-bone-mute">{fmtBytes(o.size)}</span>
            </button>
          ))}
        </div>
      )}
      {source && (
        <div className="space-y-3">
          <p className="text-sm text-bone-dim">Selected: {source.run_id ? `backup #${source.run_id} from the list above` : "uploaded file"}</p>
          <input className="input" type="password" autoComplete="off" placeholder="Backup password" value={password} onChange={(e) => setPassword(e.target.value)} />
          <button className="btn-ghost" disabled={busy || password.length < 12}
            onClick={() => go(async () => setPreview(await adminSend<Preview>("POST", "/backup/inspect", { source, password })))}>
            Check backup
          </button>
          {preview && (
            <>
              <Preview p={preview} />
              <label className="label">Type {st.confirm_phrase} to stage this restore</label>
              <input className="input" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
              <button className="btn-primary" disabled={busy || confirm !== st.confirm_phrase}
                onClick={() => go(async () => {
                  await adminSend("POST", "/backup/restore/stage", { source, password, confirm });
                  setSource(null);
                  setPreview(null);
                  setPassword("");
                  setConfirm("");
                  reload();
                })}>
                Stage restore
              </button>
            </>
          )}
        </div>
      )}
      {msg && <p className="text-sm text-bone-dim">{msg}</p>}
    </div>
  );
}

function Schedule({ st, reload }: { st: Status; reload: () => void }) {
  const [c, setC] = useState<Config>(st.config);
  const [password, setPassword] = useState("");
  const [secret, setSecret] = useState("");
  const [msg, setMsg] = useState("");
  const sch = c.schedule;
  const setS = (p: Partial<Config["schedule"]>) => setC({ ...c, schedule: { ...sch, ...p } });
  const setS3 = (p: Partial<Config["s3"]>) => setC({ ...c, s3: { ...c.s3, ...p } });
  const save = async () => {
    try {
      await adminSend("PUT", "/backup/config", { config: c, password: password || null, s3_secret: secret || null });
      setPassword("");
      setSecret("");
      setMsg("Saved.");
      reload();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  const test = async (target: Target) => {
    try {
      const r = await adminSend<{ ok: boolean; backups?: number; error?: string }>("POST", "/backup/test-target", { target });
      setMsg(r.ok ? `${target.toUpperCase()}: reachable, ${r.backups} backup(s) there.` : `${target.toUpperCase()}: ${r.error}`);
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  return (
    <div className="card space-y-4">
      <h2 className="font-display text-xl font-semibold">Automatic backups</h2>
      <label className="flex cursor-pointer items-center gap-3 text-sm">
        <input type="checkbox" className="accent-amber" checked={sch.enabled} onChange={(e) => setS({ enabled: e.target.checked })} /> Make an encrypted backup automatically
      </label>
      <div className="grid gap-4 sm:grid-cols-3">
        <div><label className="label">Every (hours)</label><input className="input" type="number" min={1} max={720} value={sch.interval_hours} onChange={(e) => setS({ interval_hours: Number(e.target.value) })} /></div>
        <div><label className="label">Keep (newest)</label><input className="input" type="number" min={1} max={365} value={sch.retention} onChange={(e) => setS({ retention: Number(e.target.value) })} /></div>
        <div>
          <label className="label">Copy to</label>
          <select className="input" value={sch.target} onChange={(e) => setS({ target: e.target.value as Target })}>
            <option value="local">This server only</option><option value="nas">NAS folder</option><option value="s3">S3 / R2 / B2</option>
          </select>
        </div>
      </div>
      <div>
        <label className="label">Backup password {st.password_set && "· set (leave empty to keep)"}</label>
        <input className="input" type="password" autoComplete="new-password" placeholder="12+ characters; store it in your password manager" value={password} onChange={(e) => setPassword(e.target.value)} />
        <p className="mt-1 text-xs text-bone-mute">Without this password a backup can't be opened. Marquee keeps it encrypted, but if this server is lost it is lost with it.</p>
      </div>
      <div>
        <label className="label">NAS folder (mounted into the api and worker under {st.nas_roots.join(", ")})</label>
        <div className="flex gap-2">
          <input className="input" placeholder="/backups/marquee" value={c.nas_path} onChange={(e) => setC({ ...c, nas_path: e.target.value })} />
          <button className="btn-quiet" onClick={() => test("nas")}>Test</button>
        </div>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="sm:col-span-2"><label className="label">S3 endpoint</label><input className="input" placeholder="https://<account>.r2.cloudflarestorage.com" value={c.s3.endpoint} onChange={(e) => setS3({ endpoint: e.target.value })} /></div>
        <div><label className="label">Bucket</label><input className="input" value={c.s3.bucket} onChange={(e) => setS3({ bucket: e.target.value })} /></div>
        <div><label className="label">Region</label><input className="input" placeholder="auto (R2) · us-east-005 (B2)" value={c.s3.region} onChange={(e) => setS3({ region: e.target.value })} /></div>
        <div><label className="label">Prefix</label><input className="input" value={c.s3.prefix} onChange={(e) => setS3({ prefix: e.target.value })} /></div>
        <div>
          <label className="label">Addressing</label>
          <select className="input" value={c.s3.addressing} onChange={(e) => setS3({ addressing: e.target.value as "path" | "virtual" })}>
            <option value="path">Path style</option><option value="virtual">Virtual-hosted</option>
          </select>
        </div>
        <div><label className="label">Access key ID</label><input className="input" value={c.s3.access_key_id} onChange={(e) => setS3({ access_key_id: e.target.value })} /></div>
        <div><label className="label">Secret access key {st.s3_secret_set && "· set"}</label><input className="input" type="password" autoComplete="off" placeholder={st.s3_secret_set ? "unchanged" : ""} value={secret} onChange={(e) => setSecret(e.target.value)} /></div>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button className="btn-primary" onClick={save}>Save</button>
        <button className="btn-quiet" onClick={() => test("s3")}>Test S3</button>
        {msg && <span className="text-sm text-bone-dim">{msg}</span>}
      </div>
    </div>
  );
}

export default function BackupTab() {
  const [st, setSt] = useState<Status | null>(null);
  const [err, setErr] = useState("");
  const [password, setPassword] = useState("");
  const [targets, setTargets] = useState<Target[]>(["local"]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const load = useCallback(() => admin<Status>("/backup/status").then(setSt).catch((e) => setErr(e.message)), []);
  useEffect(() => {
    load();
  }, [load]);
  if (!st) return <div className="text-bone-mute">{err || "Loading…"}</div>;

  const create = async () => {
    setBusy(true);
    setMsg("");
    try {
      const r = await adminSend<Run>("POST", "/backup/run", { password: password || null, targets });
      setMsg(r.status === "ok" ? `Backup made: ${fmtBytes(r.size)}, ${summary(r.counts)}.` : `Made locally, but: ${r.error}`);
      setPassword("");
    } catch (e) {
      setMsg((e as Error).message);
    }
    setBusy(false);
    load();
  };
  const download = async (r: Run) => {
    try {
      const res = await adminRaw(`/backup/runs/${r.id}/download`, { method: "GET" });
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = r.filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  const pr = st.pending_restore;
  return (
    <div className="space-y-6">
      {st.alert && (
        <div className="card flex items-start gap-3 border-ember/40 text-sm">
          <AlertTriangle size={18} className="mt-0.5 shrink-0 text-ember" />
          <div className="flex-1"><p className="font-medium text-ember">Backup problem</p><p className="text-bone-dim">{st.alert.message} ({when(st.alert.at)})</p></div>
          <button className="btn-quiet" onClick={() => adminSend("DELETE", "/backup/alert").then(load)}>Dismiss</button>
        </div>
      )}
      {pr && (
        <div className="card space-y-3 border-amber/40 text-sm">
          <p className="font-medium text-amber">Restore staged {when(pr.staged_at)}: waiting for a restart</p>
          <Preview p={pr.preview} />
          <p className="text-bone-dim">Apply it by restarting Marquee on the server (anything changed from now on is replaced):</p>
          <pre className="overflow-x-auto rounded-xl bg-ink-800 p-3 text-xs">docker compose stop api worker{"\n"}docker compose up -d</pre>
          {pr.last_error && <p className="text-ember">Last attempt: {pr.last_error}</p>}
          <button className="btn-quiet" onClick={() => adminSend("DELETE", "/backup/restore/pending").then(load)}>Cancel staged restore</button>
        </div>
      )}
      {st.last_restore && !pr && (
        <p className={`text-sm ${st.last_restore.ok ? "text-moss" : "text-ember"}`}>Last restore ({when(st.last_restore.at)}): {st.last_restore.ok ? "applied" : "not applied"} — {st.last_restore.detail}</p>
      )}
      <div className="card space-y-4">
        <h2 className="font-display text-xl font-semibold">Back up now</h2>
        <p className="text-sm text-bone-dim">
          Encrypted (AES-256-GCM, scrypt password). Contains invite links, devices, watch history, all settings (with the encrypted provider keys and the
          admin password hash), the audit log and the signing secret. Redis and the search index are caches and are rebuilt automatically.
          Free space here: {fmtBytes(st.disk.free)}.
        </p>
        <input className="input" type="password" autoComplete="new-password" placeholder={st.password_set ? "Password (empty = the automatic-backup password)" : "Backup password (12+ characters)"}
          value={password} onChange={(e) => setPassword(e.target.value)} />
        <div className="flex flex-wrap gap-4 text-sm">
          {(["nas", "s3"] as Target[]).map((t) => (
            <label key={t} className="flex items-center gap-2">
              <input type="checkbox" className="accent-amber" checked={targets.includes(t)} onChange={(e) => setTargets(e.target.checked ? [...targets, t] : targets.filter((x) => x !== t))} />
              Also copy to {t === "nas" ? "the NAS folder" : "S3"}
            </label>
          ))}
        </div>
        <div className="flex items-center gap-3">
          <button className="btn-primary" disabled={busy || (!st.password_set && password.length < 12)} onClick={create}>
            <RefreshCw size={15} className={busy ? "animate-spin" : ""} /> {busy ? "Backing up…" : "Create backup"}
          </button>
          {msg && <span className="text-sm text-bone-dim">{msg}</span>}
        </div>
      </div>
      <div className="card overflow-x-auto !p-0">
        <table className="w-full text-sm">
          <thead className="text-left text-xs uppercase tracking-wider text-bone-mute">
            <tr><th className="px-5 py-3">When</th><th className="px-3">Kind</th><th className="px-3">Status</th><th className="px-3">Size</th><th className="px-3">Contents</th><th /></tr>
          </thead>
          <tbody className="divide-y divide-white/5">
            {st.history.map((r) => (
              <tr key={r.id}>
                <td className="px-5 py-3 text-bone-dim">{when(r.started_at)}</td>
                <td className="px-3">{r.kind}</td>
                <td className={`px-3 ${r.status === "ok" ? "text-moss" : r.status === "failed" ? "text-ember" : ""}`} title={r.error}>
                  {r.status}{r.destinations.filter((d) => d.target !== "local").map((d) => ` · ${d.target} ${d.ok ? "✓" : "✗"}`).join("")}
                </td>
                <td className="whitespace-nowrap px-3 tabular-nums text-bone-dim">{r.size ? fmtBytes(r.size) : ""}</td>
                <td className="px-3 text-bone-dim">{r.status === "ok" ? summary(r.counts) : r.error}</td>
                <td className="whitespace-nowrap pr-4 text-right">
                  {r.available && (
                    <>
                      <button className="btn-quiet !px-2" title="Download" onClick={() => download(r)}><Download size={15} /></button>
                      <button className="btn-quiet !px-2" title="Restore this backup" onClick={() => document.dispatchEvent(new CustomEvent("mq:restore-run", { detail: r.id }))}>Restore…</button>
                      <button className="btn-quiet !px-2" title="Delete" onClick={() => confirm(`Delete ${r.filename}?`) && adminSend("DELETE", `/backup/runs/${r.id}`).then(load)}><Trash2 size={15} /></button>
                    </>
                  )}
                </td>
              </tr>
            ))}
            {st.history.length === 0 && <tr><td colSpan={6} className="px-5 py-8 text-center text-bone-mute">No backups yet.</td></tr>}
          </tbody>
        </table>
      </div>
      <RestoreFromRun st={st} reload={load} />
      <Schedule st={st} reload={load} />
    </div>
  );
}

/** Restore panel; the "Restore…" buttons in the list re-mount it with that backup pre-selected. */
function RestoreFromRun({ st, reload }: { st: Status; reload: () => void }) {
  const [runId, setRunId] = useState<number | null>(null);
  useEffect(() => {
    const on = (e: Event) => setRunId((e as CustomEvent<number>).detail);
    document.addEventListener("mq:restore-run", on);
    return () => document.removeEventListener("mq:restore-run", on);
  }, []);
  return <Restore key={runId ?? "none"} st={st} reload={reload} initial={runId ? { run_id: runId } : undefined} />;
}
