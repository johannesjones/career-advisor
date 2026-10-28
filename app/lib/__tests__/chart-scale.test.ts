import { test } from "node:test";
import assert from "node:assert/strict";
import { barScale } from "@/app/lib/chart-scale";

test("positive values start at the zero line on the left edge", () => {
  const s = barScale([112.5, 50, 37.5]);
  assert.equal(s.min, 0);
  assert.equal(s.max, 112.5);
  assert.equal(s.zero, 0);
  assert.deepEqual(s.bar(112.5), { left: 0, width: 100 });
  assert.equal(s.bar(37.5).left, 0);
  assert.ok(Math.abs(s.bar(37.5).width - 100 / 3) < 1e-9);
});

test("negative values are drawn left of the zero line", () => {
  const s = barScale([-33.5, -10.2]);
  assert.equal(s.min, -33.5);
  assert.equal(s.max, 0);
  assert.equal(s.zero, 100);
  assert.deepEqual(s.bar(-33.5), { left: 0, width: 100 });
  const b = s.bar(-10.2);
  assert.ok(Math.abs(b.left + b.width - 100) < 1e-9, "a negative bar ends at the zero line");
});

test("mixed values put the zero line inside the chart", () => {
  const s = barScale([87, -24, 12]);
  assert.equal(s.zero, (24 / 111) * 100);
  assert.deepEqual(s.bar(-24), { left: 0, width: s.zero });
  assert.deepEqual(s.bar(87), { left: s.zero, width: 100 - s.zero });
});

test("a single entry fills the chart, on either side of zero", () => {
  assert.deepEqual(barScale([41.2]).bar(41.2), { left: 0, width: 100 });
  assert.deepEqual(barScale([-13.6]).bar(-13.6), { left: 0, width: 100 });
});

test("markers outside the bars are part of the domain", () => {
  // earnings: group value 20, all-occupations marker 25 -> the marker sets the maximum
  const s = barScale([20, 25]);
  assert.equal(s.at(25), 100);
  assert.equal(s.bar(20).width, 80);
});

test("no values or only zeros give zero-width bars instead of NaN", () => {
  assert.deepEqual(barScale([]).bar(0), { left: 0, width: 0 });
  assert.deepEqual(barScale([0, 0]).bar(0), { left: 0, width: 0 });
  assert.equal(barScale([Number.NaN, 5]).max, 5);
});
