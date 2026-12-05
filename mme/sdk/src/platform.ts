/** Platform probes shared by every MME module (no framework, no app code). */

/**
 * MediaSource where it exists (desktop, Android, iPad, Mac Safari), else ManagedMediaSource (iPhone, iOS 17.1+).
 *
 * Classic MediaSource first: Safari on iPad and Mac has both, and ManagedMediaSource there only opens if the video
 * element's remote playback is off, which the engine did only where ManagedMediaSource was the sole option. iPad and
 * Mac therefore got a source that never opened: the start watchdog fired after 15 s and TorBox transcoded instead.
 */
export function msConstructor(): typeof MediaSource | undefined {
  const g = globalThis as unknown as { ManagedMediaSource?: typeof MediaSource; MediaSource?: typeof MediaSource };
  return g.MediaSource ?? g.ManagedMediaSource;
}

/** The MediaSource in use is the "managed" one (iPhone): the OS decides buffering, and remote playback must be off. */
export const isManagedMse = () => {
  const g = globalThis as unknown as { ManagedMediaSource?: unknown };
  return !!g.ManagedMediaSource && msConstructor() === g.ManagedMediaSource;
};

/** Can MME's MediaSource engine run here at all? */
export const mseEngineSupported = () => {
  const M = msConstructor();
  return !!M && typeof M.isTypeSupported === "function" && typeof Worker !== "undefined";
};

export const msTypeOk = (t: string) => !!msConstructor()?.isTypeSupported(t);
