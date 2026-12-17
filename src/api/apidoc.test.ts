// docs/API.md (English) and docs/API.de.md (German) carry the catalog's
// operation table under their language line; both must match the code.

import { strict as assert } from "node:assert";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { OPERATIONS } from "./operations.js";
import { API_DOCS, withCatalogTable, type DocLanguage } from "../scripts/gen-api-doc.js";

for (const lang of Object.keys(API_DOCS) as DocLanguage[]) {
  const { path } = API_DOCS[lang];
  test(`${path}: Sprachzeile oben, die Operationstabelle entspricht dem Katalog (npm run docs:api)`, async () => {
    const doc = await readFile(path, "utf8");
    assert.equal(withCatalogTable(doc, OPERATIONS, lang), doc, `${path} ist veraltet: npm run docs:api`);
  });
}
