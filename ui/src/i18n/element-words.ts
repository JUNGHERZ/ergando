// The words GlassKit's elements write themselves ("Close" on a sheet, "Page 2", "Remove example.com" on a chip), in
// both languages. They stand in the catalogs like every other text, under gk.<GlassKit's own key> (gk.close,
// gk.pager.next), and are set here once for all elements. An element takes them by the page's language
// (<html lang>, which setLocale() keeps), so it follows a change of language by itself. An attribute on one element
// (`select-all-label` on the table of runs) still wins: only for the one that says something else.
//
// Which words there are, and that none is missing, checks src/ui/element-words.test.ts.

import { setWords, type ElementWords } from "@jungherz-de/glasskit-elements";
import { de } from "./de.js";
import { en } from "./en.js";

const PREFIX = "gk.";

/** A catalog's words for the elements, as GlassKit takes them: { close: "…", pager: { next: "…" } } */
function wordsOf(catalog: Readonly<Record<string, string>>): ElementWords {
  const words: ElementWords = {};
  for (const [key, text] of Object.entries(catalog)) {
    if (!key.startsWith(PREFIX)) continue;
    const [group = "", name] = key.slice(PREFIX.length).split(".");
    if (name === undefined) words[group] = text;
    else words[group] = { ...(words[group] as Record<string, string> | undefined), [name]: text };
  }
  return words;
}

setWords("en", wordsOf(en));
setWords("de", wordsOf(de));
