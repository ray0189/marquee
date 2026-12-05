import { test } from "node:test";
import assert from "node:assert/strict";
import { frameRate } from "../src/fps";

test("frame rate from decode-order timestamps (B-frames reordered)", () => {
  const f = 1 / 23.976;
  const pts = Array.from({ length: 48 }, (_, i) => 300 + i * f);
  const decodeOrder = pts.map((_, i) => pts[i % 4 === 1 ? i + 2 : i % 4 === 3 ? i - 2 : i] ?? pts[i]);
  assert.equal(Math.round(frameRate(decodeOrder) * 1000) / 1000, 23.976);
  const ms = Array.from({ length: 48 }, (_, i) => Math.round((i * 1000) / 24) / 1000); // Matroska: whole ms
  assert.equal(Math.round(frameRate(ms) * 100) / 100, 24);
  assert.equal(frameRate([]), 0);
  assert.equal(frameRate([5, 5, 5]), 0, "no usable interval");
});
