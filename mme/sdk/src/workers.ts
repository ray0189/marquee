/**
 * One warm pipeline worker kept between plays: starting a film then skips loading mediabunny (and keeps any audio
 * decoder a previous film needed). A worker that failed, or was closed mid-start, is never reused.
 */
let spare: Worker | null = null;

const create = () => new Worker(new URL("./pipeline.worker.ts", import.meta.url), { type: "module", name: "mme-pipeline" });

/** Start a worker and load its code ahead of the first play. */
export function prewarmWorker() {
  if (spare || typeof Worker === "undefined") return;
  try {
    spare = create();
    spare.postMessage({ t: "warm" });
  } catch {
    spare = null;
  }
}

export function takeWorker(): Worker {
  const w = spare ?? create();
  spare = null;
  return w;
}

/** Hand a healthy worker back after its session: it forgets the file and waits for the next one. */
export function returnWorker(w: Worker) {
  w.onmessage = null;
  w.onerror = null;
  if (spare) return w.terminate();
  w.postMessage({ t: "reset" });
  spare = w;
}
