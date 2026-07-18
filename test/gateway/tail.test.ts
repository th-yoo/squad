// test/gateway/tail.test.ts
import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readNew } from "../../src/gateway/tail.ts";

const tmp = () => join(mkdtempSync(join(tmpdir(), "gw-tail-")), "t.jsonl");

test("reads complete lines, skips garbage, advances offset", async () => {
  const p = tmp();
  writeFileSync(p, `{"a":1}\nnot json\n{"b":2}\n`);
  const r = await readNew(p, 0);
  expect(r.lines).toEqual([{ a: 1 }, { b: 2 }]);
  const r2 = await readNew(p, r.offset);
  expect(r2.lines).toEqual([]);           // nothing new
  expect(r2.offset).toBe(r.offset);
});

test("partial trailing line is not consumed until its newline arrives", async () => {
  const p = tmp();
  writeFileSync(p, `{"a":1}\n{"half":`);
  const r = await readNew(p, 0);
  expect(r.lines).toEqual([{ a: 1 }]);
  appendFileSync(p, `1}\n`);
  const r2 = await readNew(p, r.offset);
  expect(r2.lines).toEqual([{ half: 1 }]);
});

test("multibyte content around the read boundary survives", async () => {
  const p = tmp();
  writeFileSync(p, `{"t":"한글 텍스트 ❯"}\n`);
  const r = await readNew(p, 0);
  expect(r.lines).toEqual([{ t: "한글 텍스트 ❯" }]);
  appendFileSync(p, `{"t":"두번째 ⚡"}\n`);
  const r2 = await readNew(p, r.offset);
  expect(r2.lines).toEqual([{ t: "두번째 ⚡" }]);
});

test("shrunk file (rotation) resets to 0 and re-reads", async () => {
  const p = tmp();
  writeFileSync(p, `{"a":1}\n{"b":2}\n`);
  const r = await readNew(p, 0);
  writeFileSync(p, `{"c":3}\n`);          // smaller than r.offset
  const r2 = await readNew(p, r.offset);
  expect(r2.lines).toEqual([{ c: 3 }]);
});
