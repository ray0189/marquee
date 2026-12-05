import { useCallback, useState } from "react";
import { admin } from "../../api";
import { usePoll } from "./usePoll";

/* Shapes of GET /api/admin/monitor. Every block may be {status: "unavailable"} (e.g. no /proc on the host). */
type Status = "ok" | "degraded" | "down" | "unavailable" | "unknown" | "unconfigured" | string;
interface Cpu { status: Status; load_avg?: number[]; cores?: number; host_pct?: number; container_pct?: number; container_limit_cpus?: number | null }
interface Mem { status: Status; host?: { total_bytes: number; used_bytes: number; available_bytes: number }; container?: { used_bytes: number; limit_bytes: number | null } }
interface Net { status: Status; rx_bytes_per_s?: number; tx_bytes_per_s?: number }
interface Disk { path: string; status: Status; total_bytes?: number; free_bytes?: number; used_pct?: number }
type Service = { status: Status; error?: string; detail?: string; latency_ms?: number } & Record<string, unknown>;
interface Loop { runs: number; failures: number; last_run_at?: number; last_ok_at?: number; last_ms?: number; interval_s?: number; last_error?: string }
interface Snapshot {
  at: number;
  system: { cpu: Cpu; memory: Mem; network: Net; storage: Disk[] };
  services: Record<"postgres" | "redis" | "meilisearch" | "worker" | "provider", Service>;
  api: { response_times: Record<string, { count: number; p50_ms: number; p95_ms: number; max_ms: number }> };
  playback: { counters: Record<string, { total: number; last_24h: number }> };
}

const REFRESH_MS = 5000;

export function fmtBytes(n?: number | null): string {
  if (n == null) return "–";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}

const tone = (s: Status) =>
  s === "ok" ? "bg-moss" : s === "degraded" ? "bg-amber" : s === "down" ? "bg-ember" : "bg-bone-mute";
const Dot = ({ s }: { s: Status }) => <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${tone(s)}`} title={s} />;

function Bar({ pct }: { pct?: number }) {
  const p = Math.max(0, Math.min(100, pct ?? 0));
  return (
    <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/10">
      <div className={`h-full rounded-full transition-all duration-700 ${p > 90 ? "bg-ember" : "bg-amber"}`} style={{ width: `${p}%` }} />
    </div>
  );
}

function Tile({ title, status, children }: { title: string; status: Status; children: React.ReactNode }) {
  return (
    <div className="card">
      <div className="mb-2 flex items-center gap-2"><Dot s={status} /><span className="label !mb-0">{title}</span></div>
      {status === "unavailable" ? <div className="text-sm text-bone-mute">Unavailable on this host</div> : children}
    </div>
  );
}

const ago = (t?: number) => (t ? `${Math.max(0, Math.round(Date.now() / 1000 - t))}s ago` : "never");

function ServiceRow({ name, s, extra }: { name: string; s: Service; extra?: string }) {
  return (
    <div className="flex items-center gap-3 py-2.5 text-sm">
      <Dot s={s.status} />
      <span className="font-medium">{name}</span>
      <span className="ml-auto text-right text-xs text-bone-mute">
        {s.status}
        {s.latency_ms != null && ` · ${s.latency_ms} ms`}
        {extra && ` · ${extra}`}
        {s.error && ` · ${s.error}`}
        {s.detail && ` · ${s.detail}`}
      </span>
    </div>
  );
}

export default function MonitorTab() {
  const [m, setM] = useState<Snapshot | null>(null);
  const [err, setErr] = useState("");
  const load = useCallback(
    () => admin<Snapshot>("/monitor").then((x) => (setM(x), setErr(""))).catch((e) => setErr((e as Error).message)),
    [],
  );
  usePoll(load, REFRESH_MS);
  if (!m) return <div className="text-bone-mute">{err || "Loading…"}</div>;

  const { cpu, memory, network, storage } = m.system;
  const sv = m.services;
  const memUsed = memory.container?.used_bytes ?? memory.host?.used_bytes;
  const memTotal = memory.container?.limit_bytes ?? memory.host?.total_bytes;
  const loops = (sv.worker.loops ?? {}) as Record<string, Loop>;
  const providers = (sv.provider.providers ?? []) as { name: string; status: Status; error?: string }[];
  const rt = Object.entries(m.api.response_times).sort((a, b) => b[1].p95_ms - a[1].p95_ms);
  const pb = m.playback.counters;

  return (
    <div className="space-y-6">
      <p className="text-xs text-bone-mute">
        Refreshes every {REFRESH_MS / 1000}s while this tab is visible. Figures are for the API container and the services it can reach{err && <span className="text-ember"> · last refresh failed: {err}</span>}
      </p>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Tile title="CPU" status={cpu.status}>
          <div className="font-display text-3xl font-semibold tabular-nums">{cpu.container_pct ?? cpu.host_pct ?? "–"}<span className="text-base text-bone-mute">%</span></div>
          <Bar pct={cpu.container_pct ?? cpu.host_pct} />
          <div className="mt-2 text-xs text-bone-mute">
            {cpu.host_pct != null && `host ${cpu.host_pct}% · `}load {cpu.load_avg?.join(" / ") ?? "–"} · {cpu.container_limit_cpus ?? cpu.cores} CPU
          </div>
        </Tile>
        <Tile title="Memory" status={memory.status}>
          <div className="font-display text-3xl font-semibold tabular-nums">{fmtBytes(memUsed)}</div>
          {memTotal ? <Bar pct={((memUsed ?? 0) / memTotal) * 100} /> : null}
          <div className="mt-2 text-xs text-bone-mute">
            {memTotal ? `of ${fmtBytes(memTotal)}${memory.container ? (memory.container.limit_bytes ? " container limit" : "") : ""}` : "no limit"}
            {memory.host && ` · host ${fmtBytes(memory.host.used_bytes)} / ${fmtBytes(memory.host.total_bytes)}`}
          </div>
        </Tile>
        <Tile title="Network" status={network.status}>
          <div className="text-sm tabular-nums">↓ {fmtBytes(network.rx_bytes_per_s)}/s</div>
          <div className="text-sm tabular-nums">↑ {fmtBytes(network.tx_bytes_per_s)}/s</div>
          <div className="mt-2 text-xs text-bone-mute">API container interfaces</div>
        </Tile>
        <div className="card">
          <div className="label">Storage</div>
          {storage.map((d) => (
            <div key={d.path} className="mb-2 text-sm">
              <div className="flex items-center gap-2"><Dot s={d.status} /><span className="font-mono text-xs">{d.path}</span>
                <span className="ml-auto text-xs text-bone-mute">{d.status === "unavailable" ? "unavailable" : `${fmtBytes(d.free_bytes)} free`}</span></div>
              {d.used_pct != null && <Bar pct={d.used_pct} />}
            </div>
          ))}
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="card">
          <div className="label">Services</div>
          <div className="divide-y divide-white/5">
            <ServiceRow name="PostgreSQL" s={sv.postgres} extra={sv.postgres.connections != null ? `${sv.postgres.connections}/${sv.postgres.max_connections} conns · ${fmtBytes(sv.postgres.size_bytes as number)}` : undefined} />
            <ServiceRow name="Redis" s={sv.redis} extra={sv.redis.used_memory_bytes != null ? `${fmtBytes(sv.redis.used_memory_bytes as number)}${sv.redis.maxmemory_bytes ? ` / ${fmtBytes(sv.redis.maxmemory_bytes as number)}` : ""} · ${sv.redis.evicted_keys ?? 0} evicted` : undefined} />
            <ServiceRow name="Meilisearch" s={sv.meilisearch} extra={sv.meilisearch.database_size_bytes != null ? fmtBytes(sv.meilisearch.database_size_bytes as number) : undefined} />
            <ServiceRow name="Background worker" s={sv.worker} extra={sv.worker.heartbeat_age_s != null ? `heartbeat ${sv.worker.heartbeat_age_s}s ago` : undefined} />
            {providers.length ? providers.map((p) => <ServiceRow key={p.name} name={`Provider · ${p.name}`} s={p as Service} />) : <ServiceRow name="Provider" s={sv.provider} />}
          </div>
          {Object.keys(loops).length > 0 && (
            <div className="mt-4 space-y-1 text-xs text-bone-mute">
              {Object.entries(loops).map(([k, l]) => (
                <div key={k} className="flex justify-between gap-3">
                  <span>{k.replace("_", " ")}</span>
                  <span>{l.runs} runs · {l.failures} failed · last {ago(l.last_run_at)}{l.last_ms != null && ` (${l.last_ms} ms)`}{l.last_error && <span className="text-ember"> · {l.last_error}</span>}</span>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="card">
          <div className="label">Playback</div>
          {Object.keys(pb).length === 0 ? (
            <p className="text-sm text-bone-mute">No playback failures or recoveries recorded.</p>
          ) : (
            <div className="divide-y divide-white/5">
              {Object.entries(pb).map(([k, v]) => (
                <div key={k} className="flex justify-between py-2 text-sm"><span>{k.replace(/[._]/g, " ")}</span><span className="tabular-nums text-bone-dim">{v.last_24h} in 24h · {v.total} total</span></div>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="card !p-0 overflow-hidden">
        <div className="label px-5 pt-4">API response times (last 200 requests per group)</div>
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-bone-mute">
            <tr><th className="px-5 py-2 font-medium">Group</th><th className="px-3 py-2 text-right font-medium">p50</th><th className="px-3 py-2 text-right font-medium">p95</th><th className="px-3 py-2 text-right font-medium">max</th><th className="px-5 py-2 text-right font-medium">samples</th></tr>
          </thead>
          <tbody className="divide-y divide-white/5 tabular-nums">
            {rt.length === 0 && <tr><td colSpan={5} className="px-5 py-3 text-bone-mute">No requests recorded yet.</td></tr>}
            {rt.map(([g, v]) => (
              <tr key={g}>
                <td className="px-5 py-2 font-mono text-xs">{g}</td>
                <td className="px-3 py-2 text-right">{v.p50_ms} ms</td>
                <td className={`px-3 py-2 text-right ${v.p95_ms > 1000 ? "text-ember" : ""}`}>{v.p95_ms} ms</td>
                <td className="px-3 py-2 text-right text-bone-mute">{v.max_ms} ms</td>
                <td className="px-5 py-2 text-right text-bone-mute">{v.count}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="px-5 pb-4 pt-2 text-xs text-bone-mute">Streaming routes (media, hls, streams) show time to first byte.</p>
      </div>
    </div>
  );
}
