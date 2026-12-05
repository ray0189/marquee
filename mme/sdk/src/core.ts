/** Loads the Rust/WASM core once. Resolves to null when WebAssembly is unavailable: MME then stays off. */
import type * as Core from "./wasm/mme_core";

export type MmeCore = typeof Core;
let loading: Promise<MmeCore | null> | null = null;
let loaded: MmeCore | null = null;

export function loadCore(): Promise<MmeCore | null> {
  loading ??= (async () => {
    if (typeof WebAssembly === "undefined") return null;
    try {
      const m = await import("./wasm/mme_core");
      await m.default();
      loaded = m;
      return m;
    } catch (e) {
      console.warn("[mme] core failed to load", e);
      return null;
    }
  })();
  return loading;
}

/** The core if it has finished loading (synchronous callers). */
export const coreNow = () => loaded;

/** Non-browser hosts (Node tests, tools): initialise the core from the WASM bytes synchronously. */
export async function initCoreFromBytes(bytes: BufferSource): Promise<MmeCore> {
  const m = await import("./wasm/mme_core");
  m.initSync({ module: bytes });
  loaded = m;
  loading = Promise.resolve(m);
  return m;
}
