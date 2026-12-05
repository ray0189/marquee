/**
 * Read-ahead cache on the local disk (Origin Private File System) under the demuxer's network reader.
 *
 * The browser's SourceBuffer holds ~110 MB of video and the in-memory reserve a few hundred more: under a minute of
 * a 4K remux. The rest of a film's cushion goes to disk: a single connection keeps downloading the file ahead of
 * where the demuxer reads, in 4 MiB blocks, into one OPFS file used as a pool of block slots, and the demuxer's reads
 * are answered from those blocks. That keeps the link busy while the lanes are paced (minutes of 4K instead of
 * seconds), makes every byte download once whichever lane asks for it, and makes going back after a jump a disk read.
 *
 * The file is this session's alone: removed when the session ends, and any file whose owner is gone (a closed tab,
 * a crash) is removed by the next session that starts (each owner holds a Web Lock named after its file).
 */

export const BLOCK = 4 * 1024 * 1024;

/** Random access storage for the block slots (OPFS sync access handle in the worker; memory in tests). */
export interface SlotStore {
  read(at: number, into: Uint8Array): number;
  write(at: number, data: Uint8Array): void;
  close(): void;
}

export interface CacheStats {
  /** Bytes the cache may use on disk. */
  capacity: number;
  /** Bytes held now. */
  stored: number;
  /** Bytes held from the reader's position onward (the disk cushion). */
  ahead: number;
  /** Bytes received over the network (all of it: reads that missed and read-ahead). */
  netBytes: number;
  /** Bytes given to the demuxer from disk. */
  diskBytes: number;
  /** Read-ahead running (false: paused by the session, or at its target). */
  active: boolean;
}

type FetchFn = typeof fetch;

const rangeOf = (init?: RequestInit): [number, number | null] | null => {
  const h = init?.headers;
  const v = h instanceof Headers ? h.get("range") : Array.isArray(h) ? h.find(([k]) => k.toLowerCase() === "range")?.[1] : h ? (h as Record<string, string>).Range ?? (h as Record<string, string>).range : undefined;
  const m = v && /bytes=(\d+)-(\d*)/.exec(v);
  return m ? [Number(m[1]), m[2] ? Number(m[2]) : null] : null;
};

const totalOf = (res: Response): number => {
  const m = /\/(\d+)\s*$/.exec(res.headers.get("content-range") ?? "");
  return m ? Number(m[1]) : -1;
};

/** A block being downloaded: readers take its bytes as they arrive, before it is whole. */
interface Inflight {
  fill: Uint8Array;
  filled: number;
  /** Settles when the block is whole and kept (true) or the download stopped (false). */
  done: Promise<boolean>;
  /** Settles on the next bytes (or the end). */
  progress: Promise<void>;
  bump: () => void;
}

export class ReadAheadCache {
  /** File size, once a response has said. */
  size = -1;
  private slots = new Map<number, number>(); // block -> slot
  private lens = new Map<number, number>(); // block -> bytes held (BLOCK except the file's last block)
  private free: number[] = [];
  private nextSlot = 0;
  private inflight = new Map<number, Inflight>();
  /** Blocks a reader is waiting for right now (how many readers, and when last asked): served before read-ahead,
   *  newest first (after a seek, a read left over from before must not go ahead of the new position). */
  private wanted = new Map<number, { n: number; at: number; seq: number }>();
  private asks = 0;
  /** Reads opened before the playback last moved (a seek) are stale: they don't steer the read-ahead and come last. */
  private streams = 0;
  private epoch = 0;
  private focus = 0; // furthest byte the demuxer has read in its current stretch
  private allowed = true;
  private closed = false;
  private wake: (() => void) | null = null;
  private loop: Promise<void> | null = null;
  private abortRun: (() => void) | null = null;
  private run: { first: number; n: number; demand: boolean; at: number } | null = null;
  private lastDemand = -2;
  private stats = { netBytes: 0, diskBytes: 0 };
  private prefetching = false;
  private readonly maxSlots: number;
  /** Blocks kept behind the reader (for going back), and the read-ahead target, in blocks. */
  private readonly behind: number;
  private readonly ahead: number;

  constructor(
    private readonly url: string,
    private readonly store: SlotStore,
    capacity: number,
    private readonly net: FetchFn = fetch,
    private readonly onClose: () => void = () => undefined,
  ) {
    this.maxSlots = Math.max(4, Math.floor(capacity / BLOCK));
    this.behind = Math.max(1, Math.floor(this.maxSlots * 0.2));
    this.ahead = this.maxSlots - this.behind;
  }

  /** Playback restarted somewhere (a seek): reads already open belong to the old position. */
  newEpoch() {
    this.epoch = this.streams;
    this.kick();
  }

  /** Pause or resume the read-ahead (the session: paused a long time, or the OS asked us to stop streaming). */
  setActive(on: boolean) {
    this.allowed = on;
    this.kick();
  }

  report(): CacheStats {
    const fb = Math.floor(this.focus / BLOCK);
    let stored = 0;
    let ahead = 0;
    for (const [b, n] of this.lens) {
      stored += n;
      if (b >= fb) ahead += n;
    }
    return { capacity: this.maxSlots * BLOCK, stored, ahead, netBytes: this.stats.netBytes, diskBytes: this.stats.diskBytes, active: this.prefetching };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.abortRun?.();
    this.kick();
    for (const f of this.inflight.values()) f.bump();
    try {
      this.store.close();
    } catch {
      /* already closed */
    }
    this.onClose();
  }

  /** `fetch` for the demuxer's reader: ranges answered from disk where held, and from the one download otherwise. */
  readonly fetch: FetchFn = async (input, init) => {
    const r = rangeOf(init);
    if (this.closed || !r || this.size < 0) {
      // Before the size is known (the reader's first request): straight through, learning the size.
      const res = await this.net(input, init);
      if (this.size < 0 && res.status === 206) this.size = totalOf(res);
      this.kick();
      return countBody(res, (n) => (this.stats.netBytes += n));
    }
    const start = r[0];
    const end = Math.min(r[1] ?? this.size - 1, this.size - 1);
    if (start > end) return new Response(new Uint8Array(0), { status: 416 });
    return new Response(this.stream(start, end, init?.signal ?? undefined), {
      status: 206,
      headers: { "Content-Range": `bytes ${start}-${end}/${this.size}`, "Content-Length": String(end - start + 1), "Accept-Ranges": "bytes" },
    });
  };

  /** Bytes [start, end] for the demuxer: from disk, or from the download (asked for first if nobody has it yet). */
  private stream(start: number, end: number, signal?: AbortSignal): ReadableStream<Uint8Array> {
    let pos = start;
    let waitingOn = -1;
    const seq = ++this.streams;
    const stale = () => seq <= this.epoch;
    const unwant = () => {
      if (waitingOn < 0) return;
      const w = this.wanted.get(waitingOn);
      if (w && w.n > 1) w.n--;
      else this.wanted.delete(waitingOn);
      waitingOn = -1;
    };
    // The demuxer gives up on a read (it moved elsewhere): stop asking for it at once, even mid-wait.
    let wakeAbort: () => void = () => undefined;
    const aborted = new Promise<void>((r) => (wakeAbort = r));
    signal?.addEventListener("abort", () => (unwant(), wakeAbort(), this.kick()), { once: true });
    return new ReadableStream<Uint8Array>(
      {
        pull: async (ctl) => {
          try {
            for (;;) {
              if (this.closed || signal?.aborted) return ctl.error(new DOMException("aborted", "AbortError"));
              if (pos > end) return ctl.close();
              const b = Math.floor(pos / BLOCK);
              const blockEnd = Math.min((b + 1) * BLOCK - 1, end);
              const slot = this.slots.get(b);
              if (slot !== undefined) {
                const out = new Uint8Array(blockEnd - pos + 1);
                if (this.store.read(slot * BLOCK + (pos - b * BLOCK), out) === out.byteLength) {
                  unwant();
                  this.stats.diskBytes += out.byteLength;
                  pos += out.byteLength;
                  if (!stale()) this.see(pos);
                  return ctl.enqueue(out);
                }
                this.drop(b); // short read: treat as missing
              }
              const f = this.inflight.get(b);
              if (f && f.filled > pos - b * BLOCK) {
                // Arriving: hand over what's there now.
                unwant();
                const off = pos - b * BLOCK;
                const out = f.fill.slice(off, Math.min(f.filled, blockEnd - b * BLOCK + 1));
                pos += out.byteLength;
                if (!stale()) this.see(pos);
                return ctl.enqueue(out);
              }
              if (waitingOn !== b) {
                unwant();
                waitingOn = b;
                if (!stale()) this.see(pos, true);
                const w = this.wanted.get(b);
                this.wanted.set(b, { n: (w?.n ?? 0) + 1, at: ++this.asks, seq: Math.max(w?.seq ?? 0, seq) });
                this.kick();
              }
              if (f) await Promise.race([f.progress, f.done, aborted]);
              else await Promise.race([this.idle(b), aborted]);
            }
          } catch (e) {
            unwant();
            throw e;
          }
        },
        cancel: () => unwant(),
      },
      { highWaterMark: 0 },
    );
  }

  /** Until block `b` is held or being downloaded (or the cache closes). */
  private idle(b: number): Promise<void> {
    if (this.closed || this.slots.has(b) || this.inflight.has(b)) return Promise.resolve();
    return new Promise((r) => {
      const check = () => (this.closed || this.slots.has(b) || this.inflight.has(b) ? r() : setTimeout(check, 10));
      check();
    });
  }

  /**
   * Where the demuxer is reading, for the read-ahead. Moved by progress through the file (`jump` false: only within a
   * couple of blocks) and by a read waiting on data nobody has (`jump` true: a seek). Quick reads elsewhere that the
   * disk answers (the index at the end of the file) don't move it: that re-aimed the read-ahead over and over.
   */
  private see(pos: number, jump = false) {
    const fb = Math.floor(this.focus / BLOCK);
    const b = Math.floor(pos / BLOCK);
    if (!jump) {
      if (b >= fb && b <= fb + 2 && pos > this.focus) this.focus = pos;
      return;
    }
    if (b === fb) return;
    this.focus = pos;
    const run = this.run;
    if (run && !run.demand && (b >= run.first + run.n || b < run.first)) this.abortRun?.();
    this.kick();
  }

  private drop(b: number) {
    const s = this.slots.get(b);
    if (s === undefined) return;
    this.slots.delete(b);
    this.lens.delete(b);
    this.free.push(s);
  }

  /** Keep a whole block; false if there's no room that isn't worth more than it. */
  private put(b: number, data: Uint8Array): boolean {
    if (this.closed || this.slots.has(b)) return this.slots.has(b);
    let slot = this.free.pop();
    if (slot === undefined && this.nextSlot < this.maxSlots) slot = this.nextSlot++;
    if (slot === undefined) {
      const victim = this.victim(b);
      if (victim === null) return false;
      slot = this.slots.get(victim)!;
      this.slots.delete(victim);
      this.lens.delete(victim);
    }
    try {
      this.store.write(slot * BLOCK, data);
    } catch {
      this.free.push(slot); // disk full or gone: keep going from the network
      return false;
    }
    this.slots.set(b, slot);
    this.lens.set(b, data.byteLength);
    return true;
  }

  /** Block to give up for `incoming`: furthest behind the reader first, then furthest ahead of it beyond `incoming`. */
  private victim(incoming: number): number | null {
    const fb = Math.floor(this.focus / BLOCK);
    let best: number | null = null;
    let score = -Infinity;
    for (const b of this.slots.keys()) {
      // Behind the reader (beyond what's kept for going back) goes first; then whatever is further ahead than the
      // incoming block. Blocks the reader will need sooner than `incoming` are never given up for it.
      const s = b < fb - this.behind ? 1e9 + (fb - b) : b < fb ? fb - b - this.behind : b > incoming ? b - incoming : -Infinity;
      if (s > score) {
        score = s;
        best = b;
      }
    }
    return score > 0 ? best : null;
  }

  private kick() {
    // A reader waiting on a block the current run won't reach: stop the run, the reader goes first.
    const run = this.run;
    if (run) {
      // Only a current reader waiting on a block nobody holds or is fetching, outside this run, and asking later than
      // the read this run is for (two readers must not keep cancelling each other's downloads).
      const urgent = [...this.wanted].filter(([b, w]) => w.seq > this.epoch && w.at > run.at && !this.slots.has(b) && !this.inflight.has(b));
      if (urgent.length && !urgent.some(([b]) => b >= run.first && b < run.first + run.n)) this.abortRun?.();
    }
    const w = this.wake;
    this.wake = null;
    w?.();
    if (!this.loop && !this.closed && this.size > 0) this.loop = this.download().finally(() => (this.loop = null));
  }

  /** Next run to download: what a reader waits for first, otherwise the read-ahead from the reader onward. */
  private next(): { first: number; n: number; demand: boolean; at: number } | null {
    const last = Math.floor((this.size - 1) / BLOCK);
    const missing = (b: number) => b <= last && !this.slots.has(b) && !this.inflight.has(b);
    const pick = (stale: boolean) =>
      [...this.wanted.entries()]
        .filter(([b, w]) => w.seq <= this.epoch === stale && missing(b))
        .sort((a, b) => b[1].at - a[1].at)
        .map(([b]) => b)[0];
    const demand = (first: number) => {
      const at = this.wanted.get(first)?.at ?? 0;
      // A lone read far from the last one (the probe reading the index at the end of the file) takes one block; a
      // reader moving on through the file gets a longer run, as the read-ahead would.
      const sequential = first === this.lastDemand + 1 || Math.abs(first * BLOCK - this.focus) < 2 * BLOCK;
      this.lastDemand = first;
      let n = 1;
      while (sequential && n < 8 && missing(first + n)) n++;
      return { first, n, demand: true, at };
    };
    const now = pick(false);
    if (now !== undefined) return demand(now);
    const ahead = this.readAheadRun(last, missing);
    if (ahead) return ahead;
    // A read from before the last seek, with nothing else to do: still answered (it may yet be used), but last.
    const old = pick(true);
    return old !== undefined ? demand(old) : null;
  }

  private readAheadRun(last: number, missing: (b: number) => boolean): { first: number; n: number; demand: boolean; at: number } | null {
    if (!this.allowed) return null;
    const fb = Math.floor(this.focus / BLOCK);
    for (let b = fb; b <= Math.min(last, fb + this.ahead - 1); b++)
      if (missing(b)) {
        let n = 1;
        while (n < 8 && b + n < fb + this.ahead && missing(b + n)) n++;
        return { first: b, n, demand: false, at: 0 };
      }
    return null;
  }

  /** The one download: runs of up to 8 blocks (32 MB), kept on disk block by block as they complete. */
  private async download() {
    let failures = 0;
    while (!this.closed) {
      const run = this.next();
      if (!run) {
        this.prefetching = false;
        await new Promise<void>((r) => (this.wake = r));
        continue;
      }
      this.prefetching = !run.demand;
      const { first, n } = run;
      const blocks: Inflight[] = [];
      const settles: ((ok: boolean) => void)[] = [];
      for (let i = 0; i < n; i++) {
        const b = first + i;
        let settle!: (ok: boolean) => void;
        const f: Inflight = { fill: new Uint8Array(Math.min(BLOCK, this.size - b * BLOCK)), filled: 0, done: new Promise((r) => (settle = r)), progress: Promise.resolve(), bump: () => undefined };
        const arm = () => (f.progress = new Promise<void>((r) => (f.bump = () => (r(), arm()))));
        arm();
        this.inflight.set(b, f);
        blocks.push(f);
        settles.push((ok) => {
          if (this.inflight.get(b) === f) this.inflight.delete(b);
          settle(ok);
          f.bump();
        });
      }
      const ctl = new AbortController();
      this.run = run;
      this.abortRun = () => ctl.abort();
      let i = 0;
      try {
        const res = await this.net(this.url, { headers: { Range: `bytes=${first * BLOCK}-${Math.min((first + n) * BLOCK, this.size) - 1}` }, signal: ctl.signal });
        if (res.status !== 206 || !res.body) throw new Error(`range request: ${res.status}`);
        const reader = res.body.getReader();
        while (i < n && !this.closed) {
          const { value, done } = await reader.read();
          if (done || !value) break;
          this.stats.netBytes += value.byteLength;
          let v = value;
          while (v.byteLength && i < n) {
            const f = blocks[i];
            const part = v.subarray(0, Math.min(f.fill.byteLength - f.filled, v.byteLength));
            f.fill.set(part, f.filled);
            f.filled += part.byteLength;
            v = v.subarray(part.byteLength);
            f.bump();
            if (f.filled === f.fill.byteLength) {
              const kept = this.put(first + i, f.fill);
              settles[i](kept);
              i++;
              if (!kept && !this.wanted.size) {
                ctl.abort(); // no room worth taking: the cushion is full; wait for the reader to move on
                break;
              }
            }
          }
          if (!run.demand && !this.allowed) ctl.abort();
        }
        failures = 0;
      } catch {
        if (!ctl.signal.aborted) failures++;
      } finally {
        for (; i < n; i++) settles[i](false);
        this.run = null;
        this.abortRun = null;
      }
      if (failures) await new Promise((r) => setTimeout(r, Math.min(10000, 1000 * failures)));
    }
    this.prefetching = false;
  }
}

/** Count a response body's bytes as they're read (the real download, not the Content-Length of an open range). */
export function countBody(res: Response, add: (n: number) => void): Response {
  if (!res.body) return res;
  const counted = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        add(chunk.byteLength);
        ctl.enqueue(chunk);
      },
    }),
  );
  return new Response(counted, { status: res.status, statusText: res.statusText, headers: res.headers });
}

const DIR = "mme-cache";

/**
 * Open a disk cache for `url` with up to `capacity` bytes, or null where OPFS isn't available (private browsing,
 * old browsers, no sync access in this context). Also removes cache files whose sessions have ended.
 */
export async function openDiskCache(url: string, capacity: number, net: FetchFn = fetch): Promise<ReadAheadCache | null> {
  if (capacity < 16 * BLOCK) return null;
  try {
    const nav = navigator as Navigator & { locks?: LockManager };
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(DIR, { create: true });
    await sweep(dir, nav.locks);
    const name = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.bin`;
    const fh = await dir.getFileHandle(name, { create: true });
    const handle = await (fh as FileSystemFileHandle & { createSyncAccessHandle(): Promise<SyncHandle> }).createSyncAccessHandle();
    let release: () => void = () => undefined;
    if (nav.locks) await new Promise<void>((held) => void nav.locks!.request(`${DIR}/${name}`, () => new Promise<void>((r) => ((release = r), held()))));
    const store: SlotStore = {
      read: (at, into) => handle.read(into, { at }),
      write: (at, data) => void handle.write(data, { at }),
      close: () => handle.close(),
    };
    return new ReadAheadCache(url, store, capacity, net, () => {
      release();
      void dir.removeEntry(name).catch(() => undefined);
    });
  } catch {
    return null;
  }
}

interface SyncHandle {
  read(buf: Uint8Array, o: { at: number }): number;
  write(buf: Uint8Array, o: { at: number }): number;
  close(): void;
}

/** Remove cache files no live session holds (a tab closed or crashed before removing its own). */
async function sweep(dir: FileSystemDirectoryHandle, locks?: LockManager) {
  if (!locks) return;
  const held = new Set(((await locks.query()).held ?? []).map((l) => l.name));
  const names: string[] = [];
  for await (const key of (dir as FileSystemDirectoryHandle & { keys(): AsyncIterable<string> }).keys()) names.push(key);
  for (const n of names) if (!held.has(`${DIR}/${n}`)) await dir.removeEntry(n).catch(() => undefined);
}
