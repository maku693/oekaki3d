import assert from "node:assert/strict";
import { test } from "node:test";
import { brickKey, packRecord } from "../src/core/field.ts";
import { parseOp } from "../src/core/op.ts";
import { UndoHistory } from "../src/sculpt/history.ts";

const op = (id: string) => parseOp({ tool: "draw", id, author: "t", sign: 1, strength: 10, radius: 256, stamps: [0, 0, 0] });
/** A packed record holding one whole brick: 16 KB. */
const wholeBrick = () => packRecord(new Map([[brickKey(0, 0, 0), new Int32Array(4096).fill(1)]]));

test("history drops the oldest entries beyond the count limit", () => {
  const h = new UndoHistory(3, Infinity);
  for (const id of ["a", "b", "c", "d"]) h.push([op(id)], null);
  assert.equal(h.length, 3);
  assert.deepEqual([h.pop(), h.pop(), h.pop()].map((e) => e?.ops[0].id), ["d", "c", "b"]);
  assert.equal(h.bytes, 0);
});

test("history drops the oldest entries beyond the size budget", () => {
  const h = new UndoHistory(100, 40_000); // room for two 16 KB records
  for (const id of ["a", "b", "c"]) h.push([op(id)], wholeBrick());
  assert.equal(h.length, 2);
  assert.ok(h.bytes <= 40_000, `${h.bytes} bytes`);
  assert.equal(h.pop()?.ops[0].id, "c");
});

test("history keeps the newest entry even if it alone exceeds the budget", () => {
  const h = new UndoHistory(100, 1000);
  h.push([op("a")], null);
  h.push([op("big")], wholeBrick());
  assert.equal(h.length, 1);
  assert.equal(h.pop()?.ops[0].id, "big");
});
