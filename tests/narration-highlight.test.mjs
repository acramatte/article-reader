import test from "node:test";
import assert from "node:assert/strict";
import { NarrationHighlight } from "../narration-highlight.mjs";

function makeHighlight(timings) {
  const container = { addEventListener() {} };
  const highlight = new NarrationHighlight({ container, position: () => 0 });
  highlight.timings = timings;
  return highlight;
}

test("NarrationHighlight.find locates sentences in prefix timings", () => {
  const h = makeHighlight([[0, 2], [2, 5], [5, 8]]);
  assert.equal(h.find(0), 0);
  assert.equal(h.find(1.99), 0);
  assert.equal(h.find(2), 1);
  assert.equal(h.find(4.5), 1);
  assert.equal(h.find(7.9), 2);
  assert.equal(h.find(8.1), -1);
  assert.equal(h.find(-0.5), -1);
});

test("NarrationHighlight.find handles sparse recovered timings with leading holes", () => {
  const timings = [];
  timings[20] = [80, 84];
  timings[21] = [84, 88];
  timings[22] = [88, 92];
  const h = makeHighlight(timings);
  assert.equal(h.find(79.5), -1);
  assert.equal(h.find(81.5), 20);
  assert.equal(h.find(86), 21);
  assert.equal(h.find(90), 22);
  assert.equal(h.find(92.1), -1);
});

test("NarrationHighlight.find handles empty arrays and interior holes", () => {
  assert.equal(makeHighlight([]).find(1), -1);
  assert.equal(makeHighlight(new Array(10)).find(1), -1);

  const interior = [];
  interior[2] = [4, 6];
  interior[5] = [10, 12];
  const h = makeHighlight(interior);
  assert.equal(h.find(5), 2);
  assert.equal(h.find(7), -1);
  assert.equal(h.find(11), 5);
});
