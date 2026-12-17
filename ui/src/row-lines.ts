// The words of a run's rows in the UI's language live in src/core/row-lines.ts, shared with the server
// that says them for the API and the streams; the web UI says them again right after its language changes. esbuild
// bundles the module into ui/dist/app.js.
export * from "../../src/core/row-lines.js";
