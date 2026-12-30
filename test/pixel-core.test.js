"use strict";

// Run from the repository root with: node --test
const test = require("node:test");
const assert = require("node:assert/strict");
const current = require("../pixel-core.js");
// Unmodified pixel-core.js from commit fd3bd3b.
const original = require("./fixtures/pixel-core-fd3bd3b.js");

const MAX16 = 32768;
const WHITE = { r: 255, g: 255, b: 255 };

function unmix16(rgb, alpha, target8, tolerancePct = 0) {
  const target = current.scaleTargetRGB(target8, MAX16);
  return current.unmixFromTargetRGB(rgb[0], rgb[1], rgb[2], alpha, target, { tolerancePct }, MAX16);
}

// Deterministic generator so a failure can be reproduced.
function makeRandom(seed) {
  let state = seed;
  return (limit) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 4294967296 * limit);
  };
}

test("8-bit: every single-channel, target and tolerance step matches the original", () => {
  for (const tolerancePct of [0, 0.1, 5, 50, 100]) {
    for (let t = 0; t < 256; t++) {
      const target = { r: t, g: 255 - t, b: 128 };
      for (let v = 0; v < 256; v++) {
        const args = [v, v, v, 255, target, { tolerancePct }];
        const a = current.unmixFromTargetRGB(...args);
        const b = original.unmixFromTargetRGB(...args);
        if (a.changed !== b.changed || a.alpha !== b.alpha || a.rgb.some((c, i) => c !== b.rgb[i])) {
          assert.deepStrictEqual(a, b, JSON.stringify(args));
        }
      }
    }
  }
});

test("8-bit: one million random pixels match the original", () => {
  const random = makeRandom(1);
  for (let i = 0; i < 1000000; i++) {
    const args = [random(256), random(256), random(256), random(256),
      { r: random(256), g: random(256), b: random(256) }, { tolerancePct: random(1001) / 10 }];
    const a = current.unmixFromTargetRGB(...args);
    const b = original.unmixFromTargetRGB(...args);
    if (a.changed !== b.changed || a.alpha !== b.alpha || a.rgb.some((c, j) => c !== b.rgb[j])) {
      assert.deepStrictEqual(a, b, JSON.stringify(args));
    }
  }
});

test("8-bit: shadowColorRGB matches the original", () => {
  const random = makeRandom(2);
  for (let i = 0; i < 200000; i++) {
    const args = [random(256), random(256), random(256), random(101)];
    assert.deepStrictEqual(current.shadowColorRGB(...args), original.shadowColorRGB(...args));
  }
});

test("8-bit: the target is not scaled", () => {
  const target = { r: 12, g: 200, b: 255 };
  assert.deepStrictEqual(current.scaleTargetRGB(target, 255), target);
});

test("16-bit: the target scales to 0..32768 integers", () => {
  assert.deepStrictEqual(current.scaleTargetRGB(WHITE, MAX16), { r: 32768, g: 32768, b: 32768 });
  // 128 * 32768 / 255 = 16448.25...; 1 * 32768 / 255 = 128.50...
  assert.deepStrictEqual(current.scaleTargetRGB({ r: 0, g: 128, b: 1 }, MAX16), { r: 0, g: 16448, b: 129 });
});

test("16-bit: a pure target pixel becomes fully transparent", () => {
  for (const target of [WHITE, { r: 0, g: 0, b: 0 }, { r: 12, g: 128, b: 201 }]) {
    const { r, g, b } = current.scaleTargetRGB(target, MAX16);
    assert.deepStrictEqual(unmix16([r, g, b], MAX16, target), { changed: true, rgb: [0, 0, 0], alpha: 0 });
  }
});

test("16-bit: black on a white target stays opaque black", () => {
  assert.deepStrictEqual(unmix16([0, 0, 0], MAX16, WHITE), { changed: false, rgb: [0, 0, 0], alpha: MAX16 });
});

test("16-bit: white on a black target stays opaque white", () => {
  assert.deepStrictEqual(unmix16([MAX16, MAX16, MAX16], MAX16, { r: 0, g: 0, b: 0 }),
    { changed: false, rgb: [MAX16, MAX16, MAX16], alpha: MAX16 });
});

test("16-bit: a half-gray pixel on white becomes half-transparent black", () => {
  assert.deepStrictEqual(unmix16([16384, 16384, 16384], MAX16, WHITE),
    { changed: true, rgb: [0, 0, 0], alpha: 16384 });
});

test("16-bit: steps finer than 8-bit are kept", () => {
  // Both inputs are the same 8-bit gray but must give different alpha.
  assert.equal(unmix16([16384, 16384, 16384], MAX16, WHITE).alpha, 16384);
  assert.equal(unmix16([16385, 16385, 16385], MAX16, WHITE).alpha, 16383);
  // One step below white is almost, but not completely, transparent.
  assert.equal(unmix16([32767, 32767, 32767], MAX16, WHITE).alpha, 1);
});

test("16-bit: partial source alpha multiplies the recovered alpha", () => {
  assert.deepStrictEqual(unmix16([16384, 16384, 16384], 16384, WHITE),
    { changed: true, rgb: [0, 0, 0], alpha: 8192 });
  assert.deepStrictEqual(unmix16([0, 0, 0], 12345, WHITE), { changed: false, rgb: [0, 0, 0], alpha: 12345 });
  assert.deepStrictEqual(unmix16([1000, 2000, 3000], 0, WHITE), { changed: false, rgb: [0, 0, 0], alpha: 0 });
});

test("16-bit: tolerance uses the 16-bit range", () => {
  // 10% tolerance is a radius of 3276.8.
  const near = 32768 - 1000;
  const outside = 32768 - 3277;
  const without = unmix16([near, near, near], MAX16, WHITE);
  const within = unmix16([near, near, near], MAX16, WHITE, 10);
  assert.equal(without.alpha, 1000);
  // match = smoothstep(1 - 1000 / 3276.8), so alpha = 1000 * (1 - match).
  const t = 1 - 1000 / 3276.8;
  assert.equal(within.alpha, Math.round(1000 * (1 - t * t * (3 - 2 * t))));
  assert.ok(within.alpha < without.alpha);
  assert.deepStrictEqual(unmix16([outside, outside, outside], MAX16, WHITE, 10),
    unmix16([outside, outside, outside], MAX16, WHITE, 0));
});

test("16-bit: results are integers in range and rebuild the source over the target", () => {
  const random = makeRandom(3);
  for (let i = 0; i < 200000; i++) {
    const rgb = [random(MAX16 + 1), random(MAX16 + 1), random(MAX16 + 1)];
    const target8 = { r: random(256), g: random(256), b: random(256) };
    const { r, g, b } = current.scaleTargetRGB(target8, MAX16);
    const result = unmix16(rgb, MAX16, target8);
    for (const value of [...result.rgb, result.alpha]) {
      assert.ok(Number.isInteger(value) && value >= 0 && value <= MAX16);
    }
    const alpha = result.alpha / MAX16;
    [r, g, b].forEach((background, c) => {
      const rebuilt = result.rgb[c] * alpha + background * (1 - alpha);
      assert.ok(Math.abs(rebuilt - rgb[c]) <= 1.01, `${rgb} over ${JSON.stringify(target8)}: ${rebuilt}`);
    });
  }
});

test("16-bit: shadowColorRGB keeps 100%, neutralizes at 0% and blends between", () => {
  const color = [30000, 20000, 10000];
  // (2126 * 30000 + 7152 * 20000 + 722 * 10000) / 10000 = 21404
  assert.deepStrictEqual(current.shadowColorRGB(...color, 100, MAX16), color);
  assert.deepStrictEqual(current.shadowColorRGB(...color, 0, MAX16), [21404, 21404, 21404]);
  assert.deepStrictEqual(current.shadowColorRGB(...color, 50, MAX16), [25702, 20702, 15702]);
  assert.deepStrictEqual(current.shadowColorRGB(MAX16, MAX16, MAX16, 0, MAX16), [MAX16, MAX16, MAX16]);
});
