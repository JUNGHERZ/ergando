// node:test for a file whose tests run one after the other and can just as well run side by side: started with
// ERGANDO_TEST_PART=2/4 it takes every fourth test, beginning with the second. run-tests.ts --split=4 starts such a file
// once per part, each in a process of its own (the web UI's smoke tests: a browser each); without the variable the file
// takes all of its tests.
//
// Only test(): what the tests of a file share is best opened by the first that needs it (browser.ts), because a part
// may have none to run.

import nodeTest, { type TestFn, type TestOptions } from "node:test";

const [part = 1, parts = 1] = (process.env.ERGANDO_TEST_PART ?? "1/1").split("/").map(Number);
if (!(Number.isInteger(part) && Number.isInteger(parts) && part >= 1 && part <= parts)) throw new Error(`ERGANDO_TEST_PART=${process.env.ERGANDO_TEST_PART}: a part such as 2/4`);

let seen = 0;

/** As node:test's own; its promise is of no use at the top level of a file, so there is none */
export default function test(name: string, fn: TestFn): void;
export default function test(name: string, options: TestOptions, fn: TestFn): void;
export default function test(name: string, ...rest: [TestFn] | [TestOptions, TestFn]): void {
  if (seen++ % parts !== part - 1) return;
  void (rest.length === 1 ? nodeTest(name, rest[0]) : nodeTest(name, rest[0], rest[1]));
}
