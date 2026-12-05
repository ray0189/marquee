import { CheckCircle2, CircleDashed, CircleHelp, Copy, ShieldCheck, TriangleAlert, XCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { admin, adminSend } from "../../api";

/** Optional Cloudflare setup. Nothing here is required: Marquee works on a LAN or behind any reverse proxy. */
interface Config {
  enabled: boolean;
  mode: "manual" | "automated";
  watch_hostname: string;
  admin_hostname: string;
  account_id: string;
  tunnel_id: string;
  zone_id: string;
  origin_url: string;
  access_expected: boolean;
  doh_fallback: boolean;
}
type CheckState = "ok" | "warn" | "fail" | "skipped" | "unknown";
interface Check { id: string; label: string; state: CheckState; detail: string }
interface Verify { state: string; configured: boolean; checks: Check[]; at: number }
interface CfState {
  config: Config;
  token: { set: boolean; last4: string };
  configured: boolean;
  state: string;
  last_verify: Verify | null;
  env: string;
  permissions: { scope: string; permission: string; why: string; automated_only: boolean }[];
}
interface Plan { plan_id: string; actions: { kind: string; name?: string; content?: string; ingress?: { hostname?: string; service: string }[] }[]; conflicts: string[] }

const STATE_STYLE: Record<string, { cls: string; text: string }> = {
  verified: { cls: "bg-moss/15 text-moss", text: "Verified" },
  connected: { cls: "bg-moss/10 text-moss", text: "Connected" },
  degraded: { cls: "bg-amber/15 text-amber", text: "Degraded" },
  disconnected: { cls: "bg-ember/15 text-ember", text: "Disconnected" },
  configured: { cls: "bg-white/10 text-bone-dim", text: "Configured · not verified yet" },
  unknown: { cls: "bg-white/10 text-bone-mute", text: "Unknown" },
};
const STATE_HELP: Record<string, string> = {
  verified: "The watch hostname answers through Cloudflare and every check passed.",
  connected: "The tunnel is connected, but this server couldn't confirm the public hostname end to end.",
  degraded: "Traffic flows, but at least one check failed or warned. See below.",
  disconnected: "Cloudflare can't reach Marquee (tunnel down or routing broken).",
  configured: "Settings saved. Press Verify connection to check them.",
  unknown: "Not enough evidence either way (nothing configured, or no network from this server).",
};

function CheckIcon({ s }: { s: CheckState }) {
  if (s === "ok") return <CheckCircle2 size={16} className="text-moss" />;
  if (s === "warn") return <TriangleAlert size={16} className="text-amber" />;
  if (s === "fail") return <XCircle size={16} className="text-ember" />;
  if (s === "skipped") return <CircleDashed size={16} className="text-bone-mute" />;
  return <CircleHelp size={16} className="text-bone-mute" />;
}

const HOST = /^(?=.{1,253}$)(?!-)([a-z0-9-]{1,63}(?<!-)\.)+[a-z]{2,63}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function clientErrors(c: Config): string[] {
  const e: string[] = [];
  if (c.watch_hostname && !HOST.test(c.watch_hostname)) e.push("Watch hostname isn't a valid hostname.");
  if (c.admin_hostname && !HOST.test(c.admin_hostname)) e.push("Admin hostname isn't a valid hostname.");
  if (c.watch_hostname && c.watch_hostname === c.admin_hostname) e.push("Watch and admin hostnames must differ.");
  if (c.account_id && !HEX32.test(c.account_id)) e.push("Account ID is 32 hex characters.");
  if (c.zone_id && !HEX32.test(c.zone_id)) e.push("Zone ID is 32 hex characters.");
  if (c.tunnel_id && !UUID.test(c.tunnel_id)) e.push("Tunnel ID is a UUID (xxxxxxxx-xxxx-…).");
  if (c.mode === "automated" && !(c.account_id && c.zone_id && c.tunnel_id)) e.push("Automated mode needs account, zone and tunnel IDs.");
  return e;
}

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <section className="card space-y-4">
      <div className="flex items-center gap-3">
        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-amber/15 text-sm font-semibold text-amber">{n}</span>
        <h2 className="font-display text-lg font-semibold">{title}</h2>
      </div>
      {children}
    </section>
  );
}

function Text({ label, value, onChange, placeholder, mono, hint }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; mono?: boolean; hint?: string }) {
  return (
    <div>
      <label className="label">{label}</label>
      <input className={`input ${mono ? "font-mono text-xs" : ""}`} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value.trim().toLowerCase())} />
      {hint && <p className="mt-1 text-xs text-bone-mute">{hint}</p>}
    </div>
  );
}

export default function CloudflareTab() {
  const [s, setS] = useState<CfState | null>(null);
  const [c, setC] = useState<Config | null>(null);
  const [token, setToken] = useState("");
  const [msg, setMsg] = useState<{ text: string; bad?: boolean } | null>(null);
  const [busy, setBusy] = useState<string>("");
  const [plan, setPlan] = useState<Plan | null>(null);
  const [applied, setApplied] = useState<{ action: string; ok: boolean; detail: string }[] | null>(null);
  const [copied, setCopied] = useState(false);

  const load = (x: CfState) => {
    setS(x);
    setC(x.config);
  };
  useEffect(() => {
    admin<CfState>("/cloudflare").then(load).catch((e) => setMsg({ text: (e as Error).message, bad: true }));
  }, []);

  const run = async (what: string, f: () => Promise<void>) => {
    setBusy(what);
    setMsg(null);
    try {
      await f();
    } catch (e) {
      setMsg({ text: (e as Error).message, bad: true });
    }
    setBusy("");
  };

  if (!s || !c) return <div className="text-bone-mute">{msg?.text ?? "Loading…"}</div>;
  const set = (p: Partial<Config>) => setC({ ...c, ...p });
  const errs = clientErrors(c);
  const dirty = JSON.stringify(c) !== JSON.stringify(s.config);
  const lv = s.last_verify;
  const st = STATE_STYLE[s.state] ?? STATE_STYLE.unknown;

  return (
    <div className="max-w-3xl space-y-6">
      <div className="card flex flex-wrap items-center gap-3">
        <ShieldCheck size={20} className="text-amber" />
        <span className={`rounded-full px-3 py-1 text-sm font-semibold ${st.cls}`}>{st.text}</span>
        <span className="text-sm text-bone-dim">{STATE_HELP[s.state] ?? ""}</span>
        <p className="w-full text-xs text-bone-mute">
          Cloudflare is optional. Without it, Marquee keeps working on your LAN or behind any other reverse proxy. Nothing on this page changes your Cloudflare account unless you press Apply in automated mode.
        </p>
      </div>

      <Step n={1} title="Choose how to set it up">
        <div className="grid gap-3 sm:grid-cols-2">
          {(["manual", "automated"] as const).map((m) => (
            <label key={m} className={`cursor-pointer rounded-xl border p-4 ${c.mode === m ? "border-amber/60 bg-amber/[0.06]" : "border-white/10"}`}>
              <input type="radio" className="sr-only" checked={c.mode === m} onChange={() => set({ mode: m })} />
              <div className="font-medium">{m === "manual" ? "Manual (recommended)" : "Automated"}</div>
              <p className="mt-1 text-xs text-bone-mute">
                {m === "manual"
                  ? "You create the tunnel, public hostnames and Access app in the Cloudflare dashboard. An API token is optional (read-only, for deeper checks)."
                  : "A narrowly scoped API token lets Marquee add the DNS records and tunnel routes for you, after you review and confirm each change."}
              </p>
            </label>
          ))}
        </div>
      </Step>

      <Step n={2} title="Hostnames">
        <div className="grid gap-4 sm:grid-cols-2">
          <Text label="Watch hostname (friends)" value={c.watch_hostname} onChange={(v) => set({ watch_hostname: v })} placeholder="watch.example.com" />
          <Text label="Admin hostname (you)" value={c.admin_hostname} onChange={(v) => set({ admin_hostname: v })} placeholder="admin.example.com" hint="Optional. Leave empty to keep admin on the local port only." />
        </div>
        <label className="flex items-start gap-3 text-sm">
          <input type="checkbox" className="mt-1 accent-amber" checked={c.access_expected} onChange={(e) => set({ access_expected: e.target.checked })} />
          <span>Protect the admin hostname with Cloudflare Access <span className="block text-xs text-bone-mute">Strongly recommended. Verification fails if the admin page is reachable without Access.</span></span>
        </label>
        <details className="text-sm">
          <summary className="cursor-pointer text-bone-dim">Advanced</summary>
          <div className="mt-3 grid gap-4 sm:grid-cols-2">
            <div>
              <label className="label">Origin URL</label>
              <input className="input font-mono text-xs" value={c.origin_url} onChange={(e) => set({ origin_url: e.target.value.trim() })} />
              <p className="mt-1 text-xs text-bone-mute">Where the tunnel sends traffic. With the bundled cloudflared container: http://web:80.</p>
            </div>
            <label className="flex items-start gap-3 pt-6">
              <input type="checkbox" className="mt-1 accent-amber" checked={c.doh_fallback} onChange={(e) => set({ doh_fallback: e.target.checked })} />
              <span>DNS-over-HTTPS fallback <span className="block text-xs text-bone-mute">Without an API token, check that your hostnames resolve by asking Cloudflare's public resolver (cloudflare-dns.com). Sends only the hostnames.</span></span>
            </label>
          </div>
        </details>
      </Step>

      <Step n={3} title="Tunnel">
        <ol className="list-decimal space-y-1 pl-5 text-sm text-bone-dim">
          <li>Cloudflare dashboard → Zero Trust → Networks → Tunnels → Create a tunnel (type Cloudflared).</li>
          <li>Copy the token from the install command. It goes in <code>.env</code>, never into this page.</li>
          <li>{c.mode === "manual" ? <>Add public hostnames: <code>{c.watch_hostname || "watch…"}</code>{c.admin_hostname && <> and <code>{c.admin_hostname}</code></>} → <code>{c.origin_url}</code>.</> : "Automated mode adds the public hostnames for you (step 5)."}</li>
          {c.access_expected && c.admin_hostname && <li>Zero Trust → Access → Applications → add a self-hosted app for <code>{c.admin_hostname}</code> allowing only your e-mail.</li>}
          <li>Put these lines in <code>.env</code> next to compose.yaml on the server, then run the commands:</li>
        </ol>
        <div className="relative">
          <pre className="overflow-x-auto rounded-xl bg-ink-950 p-4 text-xs leading-relaxed text-bone-dim">{s.env}</pre>
          <button
            className="btn-quiet absolute right-2 top-2 !px-2 !py-1 text-xs"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(s.env);
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              } catch {
                /* clipboard needs HTTPS: select the text instead */
              }
            }}
          >
            <Copy size={13} /> {copied ? "Copied" : "Copy"}
          </button>
        </div>
        <p className="text-xs text-bone-mute">Marquee can't restart containers or edit .env itself (it has no access to Docker), so these steps are yours. Save the hostnames below first: the lines above update.</p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Text label="Account ID" mono value={c.account_id} onChange={(v) => set({ account_id: v })} placeholder="optional" hint="Dashboard → any domain → Overview (right column)." />
          <Text label="Tunnel ID" mono value={c.tunnel_id} onChange={(v) => set({ tunnel_id: v })} placeholder="optional" hint="Shown on the tunnel's page." />
          <Text label="Zone ID" mono value={c.zone_id} onChange={(v) => set({ zone_id: v })} placeholder="optional" hint="The domain's Overview page." />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button className="btn-primary" disabled={!dirty || errs.length > 0 || !!busy}
            onClick={() => run("save", async () => {
              load(await adminSend<CfState>("PUT", "/cloudflare/config", { ...c, enabled: true }));
              setPlan(null);
              setMsg({ text: "Saved." });
            })}>Save settings</button>
          {errs.map((e) => <span key={e} className="text-xs text-ember">{e}</span>)}
        </div>
      </Step>

      <Step n={4} title={`API token (${c.mode === "manual" ? "optional" : "required"})`}>
        <p className="text-sm text-bone-dim">
          Create it at dash.cloudflare.com → My Profile → API Tokens → Create Token → Custom token, with only these permissions.
          A <strong>Global API Key is never accepted</strong>. The token is stored encrypted and never shown again; only its last 4 characters are.
        </p>
        <table className="w-full text-sm">
          <tbody className="divide-y divide-white/5">
            {s.permissions.filter((p) => c.mode === "automated" || !p.automated_only).map((p) => (
              <tr key={p.permission}><td className="py-1.5 pr-3 text-bone-mute">{p.scope}</td><td className="py-1.5 pr-3 font-medium">{p.permission}</td><td className="py-1.5 text-xs text-bone-mute">{p.why}</td></tr>
            ))}
          </tbody>
        </table>
        <p className="text-xs text-bone-mute">Limit the token to your account and the one zone; optionally restrict it to this server's IP and set an expiry.</p>
        {s.token.set && <p className="text-sm">Token saved: <span className="font-mono">••••{s.token.last4}</span></p>}
        <form className="flex flex-wrap gap-2" onSubmit={(e) => {
          e.preventDefault();
          void run("token", async () => {
            const r = await adminSend<{ token: CfState["token"]; detail: string }>("PUT", "/cloudflare/token", { token });
            setToken("");
            setS({ ...s, token: r.token });
            setMsg({ text: `Token verified: ${r.detail}` });
          });
        }}>
          <input className="input flex-1 font-mono" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} placeholder={s.token.set ? "Paste a new token to replace it" : "Paste API token"} />
          <button className="btn-primary" disabled={token.length < 20 || !!busy}>Verify &amp; save</button>
          {s.token.set && (
            <button type="button" className="btn-quiet text-ember" disabled={!!busy}
              onClick={() => run("rm", async () => {
                const r = await adminSend<{ token: CfState["token"] }>("DELETE", "/cloudflare/token");
                setS({ ...s, token: r.token });
              })}>Remove</button>
          )}
        </form>
      </Step>

      {c.mode === "automated" && (
        <Step n={5} title="Review and apply changes">
          <p className="text-sm text-bone-dim">Marquee only adds what's missing: proxied CNAME records to the tunnel and tunnel routes to {c.origin_url}. It never overwrites or deletes an existing record or route.</p>
          <button className="btn-ghost" disabled={!s.token.set || dirty || !!busy}
            onClick={() => run("plan", async () => {
              setApplied(null);
              setPlan(await adminSend<Plan>("POST", "/cloudflare/plan"));
            })}>Review changes</button>
          {plan && (
            <div className="space-y-3 text-sm">
              {plan.actions.length === 0 && <p className="text-bone-mute">Nothing to change.</p>}
              <ul className="list-disc space-y-1 pl-5">
                {plan.actions.map((a, i) => (
                  <li key={i}>{a.kind === "dns_create" ? <>Create proxied CNAME <code>{a.name}</code> → <code>{a.content}</code></> : <>Set tunnel routes: {a.ingress?.map((r) => r.hostname ? `${r.hostname} → ${r.service}` : `otherwise ${r.service}`).join(", ")}</>}</li>
                ))}
              </ul>
              {plan.conflicts.map((x) => <p key={x} className="text-amber">{x}</p>)}
              {plan.actions.length > 0 && (
                <button className="btn-primary" disabled={!!busy}
                  onClick={() => {
                    if (!window.confirm(`Apply ${plan.actions.length} change(s) to your Cloudflare account?`)) return;
                    void run("apply", async () => {
                      const r = await adminSend<{ results: { action: string; ok: boolean; detail: string }[] }>("POST", "/cloudflare/apply", { plan_id: plan.plan_id, confirm: true });
                      setApplied(r.results);
                      setPlan(null);
                    });
                  }}>Apply</button>
              )}
            </div>
          )}
          {applied && applied.map((r) => <p key={r.action} className={`text-sm ${r.ok ? "text-moss" : "text-ember"}`}>{r.action}: {r.ok ? "done" : `failed (${r.detail})`}</p>)}
        </Step>
      )}

      <Step n={c.mode === "automated" ? 6 : 5} title="Verify">
        <div className="flex flex-wrap items-center gap-3">
          <button className="btn-primary" disabled={!s.configured || dirty || !!busy}
            onClick={() => run("verify", async () => {
              const v = await adminSend<Verify>("POST", "/cloudflare/verify");
              setS({ ...s, state: v.state, last_verify: v });
            })}>{busy === "verify" ? "Checking…" : "Verify connection"}</button>
          {lv && <span className="text-xs text-bone-mute">Last checked {new Date(lv.at * 1000).toLocaleString()}</span>}
          <span className="text-xs text-bone-mute">Up to 6 checks a minute.</span>
        </div>
        {lv && lv.checks.length > 0 && (
          <div className="divide-y divide-white/5">
            {lv.checks.map((ch) => (
              <div key={ch.id} className="flex items-start gap-3 py-2.5 text-sm">
                <span className="mt-0.5"><CheckIcon s={ch.state} /></span>
                <span className="w-56 shrink-0 font-medium">{ch.label}</span>
                <span className="text-xs text-bone-mute">{ch.detail || ch.state}</span>
              </div>
            ))}
          </div>
        )}
      </Step>

      {s.configured && (
        <button className="btn-quiet text-ember" disabled={!!busy}
          onClick={() => {
            if (!window.confirm("Forget the Cloudflare settings and token here? Your Cloudflare account and .env are not touched.")) return;
            void run("reset", async () => load(await adminSend<CfState>("DELETE", "/cloudflare")));
          }}>Forget Cloudflare settings</button>
      )}
      {msg && <p className={`text-sm ${msg.bad ? "text-ember" : "text-bone-dim"}`}>{msg.text}</p>}
    </div>
  );
}
