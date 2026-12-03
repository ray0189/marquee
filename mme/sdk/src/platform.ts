/** Platform probes shared by every MME module (no framework, no app code). */

/** MediaSource, or ManagedMediaSource on iPhone (iOS 17.1+). */
export function msConstructor(): typeof MediaSource | undefined {
  const g = globalThis as unknown as { ManagedMediaSource?: typeof MediaSource; MediaSource?: typeof MediaSource };
  return g.ManagedMediaSource ?? g.MediaSource;
}

/** Only the "managed" flavour exists (iPhone): the OS decides buffering, and remote playback must be off. */
export const isManagedMse = () =>
  !!(globalThis as unknown as { ManagedMediaSource?: unknown }).ManagedMediaSource && !(globalThis as unknown as { MediaSource?: unknown }).MediaSource;

/** Can MME's MediaSource engine run here at all? */
export const mseEngineSupported = () => {
  const M = msConstructor();
  return !!M && typeof M.isTypeSupported === "function" && typeof Worker !== "undefined";
};

export const msTypeOk = (t: string) => !!msConstructor()?.isTypeSupported(t);
