import { useEffect, useRef } from "react";

/** Call `fn` now and every `ms` while the page is visible. Polling stops while the tab is hidden (no traffic from
 *  a forgotten background tab) and resumes, with an immediate refresh, when it becomes visible again. */
export function usePoll(fn: () => unknown, ms: number, enabled = true): void {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!enabled) return;
    let t: number | undefined;
    const start = () => {
      if (t !== undefined || document.hidden) return;
      void ref.current();
      t = window.setInterval(() => void ref.current(), ms);
    };
    const stop = () => {
      if (t !== undefined) window.clearInterval(t);
      t = undefined;
    };
    const onVis = () => (document.hidden ? stop() : start());
    start();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [ms, enabled]);
}
