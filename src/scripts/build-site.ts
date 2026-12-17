// Builds the website into _site/: the hand-written pages of site/ plus the docs as pages and as
// Markdown, the search index, sitemap.xml, llms.txt and llms-full.txt. Run after `npm run build`:
//
//   npm run site:build                 into _site/
//   node dist/scripts/build-site.js --out <folder>

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSite } from "../site/build.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const at = process.argv.indexOf("--out");
const out = at >= 0 && process.argv[at + 1] ? resolve(process.argv[at + 1]!) : resolve(root, "_site");
const result = buildSite({ root, out });
const generated = result.pages.filter((p) => p.generated).length;
console.log(
  `Built ${result.pages.length} pages (${generated} from the docs, ${result.pages.length - generated} written by hand) and ${result.markdown.length} Markdown files into ${out}; version ${result.version}, ${result.operations} operations, ${result.chapters} chapters.`,
);
