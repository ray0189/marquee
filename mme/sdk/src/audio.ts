/** Audio track choice: which track best fits the viewer's language. */

// Track names that mean "the original / English" in the languages release groups commonly label in.
const ORIGINAL = /\b(original|orig)\b|оригинал|originale/i;
const ENGLISH = /\benglish\b|\beng\b|английск|anglais|inglés|englisch/i;

/** How well a track fits the viewer: a matching language tag first, then names that say so, since many releases
 *  tag every track with the release's language or leave them untagged. */
export function audioScore(a: { lang: string; label: string }, preferredLang: string): number {
  const want = preferredLang.slice(0, 2);
  const tag = a.lang ? langIso3to2(a.lang) || a.lang.slice(0, 2) : "";
  let s = 0;
  if (tag === want) s += 4;
  if (want === "en" && ENGLISH.test(a.label)) s += 5; // the name beats a wrong tag
  if (ORIGINAL.test(a.label)) s += 2;
  if (/commentary|комментар/i.test(a.label)) s -= 6;
  return s;
}

const ISO3: Record<string, string> = { eng: "en", ita: "it", fra: "fr", fre: "fr", deu: "de", ger: "de", spa: "es", por: "pt", rus: "ru", jpn: "ja", kor: "ko", zho: "zh", chi: "zh", ara: "ar", hin: "hi", nld: "nl", dut: "nl", pol: "pl", tur: "tr", swe: "sv" };
export const langIso3to2 = (l: string) => ISO3[l.toLowerCase()] ?? l.slice(0, 2).toLowerCase();
