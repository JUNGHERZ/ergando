// The handbook's Markdown reader lives in src/core/markdown.ts, shared with the website build (src/site); the web
// UI imports it from here, and esbuild bundles it into ui/dist/app.js.
export * from "../../src/core/markdown.js";
