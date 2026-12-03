/**
 * Player glue for MME's client-side subtitle retiming: when the viewer nudges subtitle timing, the picked track is
 * fetched once and retimed on the device for every further nudge. Only the picked track, and only once shifted:
 * fetching every listed track up front (often 50+) queued the film's own requests and stopped playback starting.
 * Returns null (use the server URL) when MME is off, nothing is shifted, or anything fails.
 */
import { useEffect, useRef, useState } from "react";
import { mmeEnabled } from "@marquee/mme/flags";
import { fetchSubtitleText, retimedSubtitleUrl } from "@marquee/mme/subtitles";

export function useMmeSubtitle(picked: { id: string; url: string } | null, shift: number, resolve: (url: string) => string): { id: string; url: string } | null {
  const [out, setOut] = useState<{ id: string; url: string } | null>(null);
  const made = useRef<string | null>(null);
  const on = mmeEnabled() && !!picked && shift !== 0;

  useEffect(() => {
    if (!on || !picked) return setOut(null);
    let cancelled = false;
    void (async () => {
      try {
        const url = await retimedSubtitleUrl(await fetchSubtitleText(picked.id, resolve(picked.url)), shift);
        if (cancelled) return URL.revokeObjectURL(url);
        const old = made.current;
        made.current = url;
        setOut({ id: picked.id, url });
        if (old) setTimeout(() => URL.revokeObjectURL(old), 5000); // after the player has switched over
      } catch {
        if (!cancelled) setOut(null); // server URL instead
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, picked?.id, shift]);

  useEffect(
    () => () => {
      if (made.current) URL.revokeObjectURL(made.current);
    },
    [],
  );
  return on ? out : null;
}
