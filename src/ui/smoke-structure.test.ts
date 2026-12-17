// The smoke tests of the web UI are one flat list of test() calls. When parallel branches each append a section to
// the end of src/ui/smoke.uitest.ts, a merge can move the closing "}));" of the last test below the sections that
// follow it: type check and lint stay green, but the following tests run
// as subtests of that one, are cancelled when it ends, and their open browser pages keep the suite from finishing.
// This test reads the file with TypeScript's parser and finds every test() inside another one.
import { strict as assert } from "node:assert";
import test from "node:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";

const FILE = resolve("src", "ui", "smoke.uitest.ts");

/** The test() calls of a source file: how many stand at its top level, and where one stands inside another */
function smokeStructure(text: string): { top: number; nested: Array<{ line: number; name: string }> } {
  const sf = ts.createSourceFile(FILE, text, ts.ScriptTarget.Latest, true);
  const isTest = (n: ts.Node): n is ts.CallExpression =>
    ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "test";
  const nested: Array<{ line: number; name: string }> = [];
  const walk = (node: ts.Node, inside: boolean): void => {
    if (inside && isTest(node)) {
      const first = node.arguments[0];
      nested.push({
        line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        name: first && ts.isStringLiteral(first) ? first.text : "?",
      });
    }
    ts.forEachChild(node, (child) => walk(child, inside || isTest(node)));
  };
  let top = 0;
  for (const statement of sf.statements) {
    if (ts.isExpressionStatement(statement) && isTest(statement.expression)) {
      top++;
      for (const arg of statement.expression.arguments) walk(arg, true);
    } else {
      walk(statement, false);
    }
  }
  return { top, nested };
}

test("Rauchtests stehen alle auf oberster Ebene: kein test() steckt in einem anderen", () => {
  const { top, nested } = smokeStructure(readFileSync(FILE, "utf8"));
  assert.ok(top >= 80, `nur ${top} Rauchtests auf oberster Ebene gefunden – liest der Test noch richtig?`);
  assert.deepEqual(nested, [], "ein Rauchtest steht im Körper des Tests davor (eine schließende Klammer ist beim Zusammenführen verrutscht)");
});

test("Die Prüfung erkennt einen Rauchtest im Körper des vorigen", () => {
  const flat = 'test("a", () =>\n  run(async () => {\n    await x();\n  }));\n\ntest("b", () => run(async () => {}));\n';
  const moved = 'test("a", () =>\n  run(async () => {\n    await x();\n\ntest("b", () => run(async () => {}));\n  }));\n';
  assert.deepEqual(smokeStructure(flat), { top: 2, nested: [] });
  const found = smokeStructure(moved);
  assert.equal(found.top, 1);
  assert.deepEqual(found.nested.map((n) => n.name), ["b"]);
});
