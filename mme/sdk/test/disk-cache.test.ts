import { test } from "node:test";
import assert from "node:assert/strict";
import { BLOCK, ReadAheadCache, type SlotStore } from "../src/disk-cache";

const SIZE = 10 * BLOCK + 12345; // last block short
const file = new Uint8Array(SIZE);
for (let i = 0; i < SIZE; i += 4096) file[i] = (i / 4096) & 255;
for (let i = 1; i < SIZE; i += 7919) file[i] = i % 251;

/** A range server over `file` that counts what it sends. */
function server() {
  const s = { sent: 0, requests: [] as string[] };
  const fetchFn = (async (_u: RequestInfo | URL, init?: RequestInit) => {
    const range = (init?.headers as Record<string, string>)?.Range ?? "bytes=0-";
    s.requests.push(range);
    const m = /bytes=(\d+)-(\d*)/.exec(range)!;
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : SIZE - 1;
    const body = file.slice(a, b + 1);
    let off = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (off >= body.length || init?.signal?.aborted) return ctl.close();
        const chunk = body.subarray(off, off + 300000);
        off += chunk.length;
        s.sent += chunk.length;
        ctl.enqueue(chunk);
      },
    });
    return new Response(stream, { status: 206, headers: { "Content-Range": `bytes ${a}-${b}/${SIZE}`, "Content-Length": String(body.length) } });
  }) as typeof fetch;
  return { s, fetchFn };
}

function memStore(): SlotStore & { bytes: () => number } {
  let buf = new Uint8Array(0);
  return {
    read(at, into) {
      const n = Math.max(0, Math.min(into.length, buf.length - at));
      into.set(buf.subarray(at, at + n));
      return n;
    },
    write(at, data) {
      if (at + data.length > buf.length) {
        const nb = new Uint8Array(at + data.length);
        nb.set(buf);
        buf = nb;
      }
      buf.set(data, at);
    },
    close() {},
    bytes: () => buf.length,
  };
}

const read = async (c: ReadAheadCache, a: number, b: number) => new Uint8Array(await (await c.fetch("u", { headers: { Range: `bytes=${a}-${b}` } })).arrayBuffer());
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000) {
  const t = Date.now();
  while (!cond() && Date.now() - t < ms) await settle(5);
}

test("ranges come back byte-exact, from the network the first time and from disk after", async () => {
  const { s, fetchFn } = server();
  const store = memStore();
  const c = new ReadAheadCache("u", store, 64 * BLOCK, fetchFn);
  c.setActive(false); // no read-ahead: only what is read
  await (await c.fetch("u", { headers: { Range: "bytes=0-" } })).body!.cancel(); // learns the size
  assert.equal(c.size, SIZE);
  const a = 3 * BLOCK - 1000;
  const b = 6 * BLOCK + 5000;
  assert.deepEqual(await read(c, a, b), file.slice(a, b + 1));
  const net = s.sent;
  assert.deepEqual(await read(c, 3 * BLOCK, 6 * BLOCK - 1), file.slice(3 * BLOCK, 6 * BLOCK), "whole blocks kept");
  assert.equal(s.sent, net, "second read: no network");
  assert.ok(c.report().diskBytes >= 3 * BLOCK);
  assert.deepEqual(await read(c, SIZE - 100, SIZE + 50), file.slice(SIZE - 100), "clamped to the file's end");
  c.close();
});

test("read-ahead fills the cushion once; reads from both lanes download each byte once", async () => {
  const { s, fetchFn } = server();
  const c = new ReadAheadCache("u", memStore(), 64 * BLOCK, fetchFn);
  await (await c.fetch("u", { headers: { Range: "bytes=0-0" } })).arrayBuffer();
  const before = s.sent;
  await read(c, 0, 1000); // reader at the start: read-ahead runs from there
  await until(() => c.report().stored >= SIZE);
  assert.equal(c.report().stored, SIZE, "whole (small) file held");
  // "video" and "audio" readers over the same stretch, at the same time
  const [v, a] = await Promise.all([read(c, 1000, 8 * BLOCK), read(c, 2000, 8 * BLOCK + 10)]);
  assert.deepEqual(v, file.slice(1000, 8 * BLOCK + 1));
  assert.deepEqual(a, file.slice(2000, 8 * BLOCK + 11));
  assert.ok(s.sent - before <= SIZE + BLOCK, `downloaded ${s.sent - before} for a ${SIZE}-byte file`);
  c.close();
});

test("capacity is never exceeded; blocks behind the reader are given up first", async () => {
  const { s, fetchFn } = server();
  const store = memStore();
  const c = new ReadAheadCache("u", store, 6 * BLOCK, fetchFn); // 6 slots, 1 kept behind the reader
  c.setActive(false);
  await (await c.fetch("u", { headers: { Range: "bytes=0-0" } })).arrayBuffer();
  for (let b = 0; b < 10; b++) await read(c, b * BLOCK, (b + 1) * BLOCK - 1);
  assert.ok(store.bytes() <= 6 * BLOCK, `${store.bytes()} bytes on disk`);
  let net = s.sent;
  await read(c, 8 * BLOCK, 9 * BLOCK - 1);
  assert.equal(s.sent, net, "a recent block is still held");
  net = s.sent;
  assert.deepEqual(await read(c, 0, BLOCK - 1), file.slice(0, BLOCK));
  assert.ok(s.sent > net, "the oldest block was given up");
  c.close();
});

test("read-ahead stops at its target and resumes when the reader moves", async () => {
  const { s, fetchFn } = server();
  const c = new ReadAheadCache("u", memStore(), 16 * BLOCK, fetchFn); // ahead target 13 blocks > file: use 5-block reads
  await (await c.fetch("u", { headers: { Range: "bytes=0-0" } })).arrayBuffer();
  c.setActive(false);
  await read(c, 0, 10);
  await settle();
  const paused = s.sent;
  await settle(50);
  assert.equal(s.sent, paused, "paused: nothing downloads");
  c.setActive(true);
  await until(() => c.report().stored >= SIZE);
  assert.equal(c.report().stored, SIZE);
  c.close();
  assert.equal(c.report().active, false);
});
