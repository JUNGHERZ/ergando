// ESLint checks one specific class of errors here that tsc does not see: promises
// that nobody waits for. Since the store became asynchronous (StateStore), a
// forgotten `await` would otherwise be a silent error — a run that counts as finished
// before it has been written, or a condition that tests a promise and is
// therefore always true. There are deliberately no style rules.

import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/**", "ui/**", "node_modules/**", "data/**"] },
  {
    files: ["src/**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    plugins: { "@typescript-eslint": tseslint.plugin },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: {
      // A promise without await, .catch or an explicit `void`. Exception: test()
      // and describe() from node:test — the test runner waits for them itself.
      "@typescript-eslint/no-floating-promises": [
        "error",
        {
          allowForKnownSafeCalls: [
            { from: "package", name: ["test", "it", "describe", "suite"], package: "node:test" },
          ],
        },
      ],
      // A promise where a value or a void function is expected (if, callbacks, spread)
      "@typescript-eslint/no-misused-promises": "error",
      // `await` on something that is not a promise at all — usually a leftover from the migration
      "@typescript-eslint/await-thenable": "error",
    },
  },
);
