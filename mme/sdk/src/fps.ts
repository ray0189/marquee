/**
 * Frame rate from packet timestamps (decode order, so sorted first). The average over the whole span is exact for
 * constant-rate video even when the container rounds timestamps to milliseconds (Matroska: 41/42 ms steps at 24 fps);
 * the median frame interval guards against gaps or variable rate, and wins when the two disagree by more than 10 %.
 */
export function frameRate(ts: number[]): number {
  const t = [...ts].sort((a, b) => a - b);
  const d = t.slice(1).map((x, i) => x - t[i]).filter((x) => x > 1e-4).sort((a, b) => a - b);
  if (!d.length) return 0;
  const median = 1 / d[Math.floor(d.length / 2)];
  const span = t[t.length - 1] - t[0];
  const avg = span > 0 ? (t.length - 1) / span : 0;
  const fps = avg && Math.abs(avg - median) / median < 0.1 ? avg : median;
  return fps > 1 && fps < 300 ? Math.round(fps * 1000) / 1000 : 0;
}
