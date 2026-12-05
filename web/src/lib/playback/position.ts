/**
 * Where to resume when the source changes mid-film.
 *
 * Rule (documented in docs/progress/player-ui.md):
 *   - Same cut, or either duration unknown: keep the absolute time (a 2 h film is a 2 h film in every encode;
 *     small differences are intros/credits/frame-rate rounding and seconds of drift are fine).
 *   - Durations differ by more than 2 % AND the new source is a different cut (extended, director's, theatrical,
 *     unrated, IMAX...): map proportionally (same fraction of the film), because absolute time would land in a
 *     different scene. Only when both durations are known.
 *   - Always clamp to the new file: never past its last 5 s.
 * Pure, unit-tested.
 */

const CUTS: [string, RegExp][] = [
  ["extended", /\bextended\b/i],
  ["directors", /\bdirector'?s?\W?cut\b/i],
  ["theatrical", /\btheatrical\b/i],
  ["unrated", /\bunrated\b|\buncut\b/i],
  ["imax", /\bimax\b/i],
  ["final", /\bfinal\W?cut\b/i],
  ["special", /\bspecial\W?edition\b/i],
];

/** The cut named in a release title ("" = standard / unnamed). */
export function cutOf(title: string): string {
  const t = title.replace(/[._]/g, " ");
  for (const [name, re] of CUTS) if (re.test(t)) return name;
  return "";
}

export interface MapIn {
  pos: number;
  fromDur: number | null;
  toDur: number | null;
  fromCut: string;
  toCut: string;
}

export function mapPosition(m: MapIn): { at: number; rule: "absolute" | "proportional" } {
  const known = (d: number | null): d is number => d != null && isFinite(d) && d > 60;
  let at = Math.max(0, m.pos);
  let rule: "absolute" | "proportional" = "absolute";
  if (known(m.fromDur) && known(m.toDur) && m.fromCut !== m.toCut) {
    const diff = Math.abs(m.toDur - m.fromDur) / Math.max(m.toDur, m.fromDur);
    if (diff > 0.02) {
      at = (m.pos / m.fromDur) * m.toDur;
      rule = "proportional";
    }
  }
  if (known(m.toDur)) at = Math.min(at, Math.max(0, m.toDur - 5));
  return { at, rule };
}
