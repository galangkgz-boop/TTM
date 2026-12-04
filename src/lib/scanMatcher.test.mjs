// Tes logika scan kamera. Jalankan: node --test src/lib/scanMatcher.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  BACKGROUND_ID,
  buildScanIndex,
  createAutoAddController,
  decodeEmbedding,
  encodeEmbedding,
  l2normalize,
  rankProducts,
} from "./scanMatcher.js";

function randomVector(seed, dim = 64) {
  let x = seed * 9301 + 49297;
  const v = new Float32Array(dim);
  for (let i = 0; i < dim; i += 1) {
    x = (x * 9301 + 49297) % 233280;
    v[i] = x / 233280 - 0.5;
  }
  return l2normalize(v);
}

function noisy(base, amount, seed) {
  const n = randomVector(seed, base.length);
  return l2normalize(base.map((value, i) => value + n[i] * amount));
}

test("encode/decode embedding keeps direction (int8)", () => {
  const v = randomVector(3, 1024);
  const back = decodeEmbedding(encodeEmbedding(v));
  let dot = 0;
  for (let i = 0; i < v.length; i += 1) dot += v[i] * back[i];
  assert.ok(dot > 0.999, "cosine " + dot);
  assert.ok(encodeEmbedding(v).length < 1400);
});

test("rankProducts picks the right product", () => {
  const a = randomVector(1);
  const b = randomVector(2);
  const index = buildScanIndex([
    { productId: "A", vector: noisy(a, 0.2, 10) },
    { productId: "A", vector: noisy(a, 0.2, 11) },
    { productId: "B", vector: noisy(b, 0.2, 12) },
    { productId: BACKGROUND_ID, vector: randomVector(99) },
  ]);
  const ranked = rankProducts(index, noisy(a, 0.25, 50), 3);
  assert.equal(ranked[0].productId, "A");
  assert.ok(ranked[0].score > ranked[1].score);
});

const sure = (id, score = 0.9) => [
  { productId: id, score },
  { productId: "lain", score: score - 0.2 },
  { productId: BACKGROUND_ID, score: 0.4 },
];
const empty = () => [
  { productId: BACKGROUND_ID, score: 0.9 },
  { productId: "A", score: 0.5 },
];

test("adds only after holding ~0.8 s, then once per item", () => {
  const c = createAutoAddController({ holdMs: 800, cooldownMs: 2000, releaseMs: 400 });
  const events = [];
  for (let t = 0; t <= 3000; t += 100) events.push(c.update(t, sure("A")).type);
  assert.equal(events.filter((e) => e === "tambah").length, 1);
  assert.equal(events.indexOf("tambah"), 8); // t = 800 ms
});

test("same item again after it left the camera and cooldown passed", () => {
  const c = createAutoAddController({ holdMs: 800, cooldownMs: 2000, releaseMs: 400 });
  let adds = 0;
  let t = 0;
  for (; t <= 1000; t += 100) if (c.update(t, sure("A")).type === "tambah") adds += 1;
  for (; t <= 2600; t += 100) c.update(t, empty());
  for (; t <= 3600; t += 100) if (c.update(t, sure("A")).type === "tambah") adds += 1;
  assert.equal(adds, 2);
});

test("same item NOT re-added while it stays in view (even after cooldown)", () => {
  const c = createAutoAddController({ holdMs: 800, cooldownMs: 2000 });
  let adds = 0;
  for (let t = 0; t <= 8000; t += 100) if (c.update(t, sure("A")).type === "tambah") adds += 1;
  assert.equal(adds, 1);
});

test("a different item can be added right away", () => {
  const c = createAutoAddController({ holdMs: 800 });
  const added = [];
  let t = 0;
  for (; t <= 1000; t += 100) {
    const e = c.update(t, sure("A"));
    if (e.type === "tambah") added.push(e.productId);
  }
  for (; t <= 2000; t += 100) {
    const e = c.update(t, sure("B"));
    if (e.type === "tambah") added.push(e.productId);
  }
  assert.deepEqual(added, ["A", "B"]);
});

test("flickering top-1 never adds", () => {
  const c = createAutoAddController({ holdMs: 800 });
  for (let t = 0; t <= 3000; t += 100) {
    const e = c.update(t, sure(t % 200 === 0 ? "A" : "B"));
    assert.notEqual(e.type, "tambah");
  }
});

test("look-alikes (tiny margin) ask the cashier instead of adding", () => {
  const c = createAutoAddController({ minScore: 0.72, minMargin: 0.04, ambiguousMs: 900 });
  const close = [
    { productId: "pendek", score: 0.8 },
    { productId: "long", score: 0.79 },
    { productId: BACKGROUND_ID, score: 0.4 },
  ];
  const types = [];
  for (let t = 0; t <= 2000; t += 100) types.push(c.update(t, close).type);
  assert.ok(!types.includes("tambah"));
  assert.ok(types.includes("ragu"));
  const ragu = c.update(2100, close);
  assert.deepEqual(ragu.candidates.map((x) => x.productId), ["pendek", "long"]);
});

test("empty scene / low score stays idle", () => {
  const c = createAutoAddController();
  for (let t = 0; t <= 2000; t += 100) assert.equal(c.update(t, empty()).type, "idle");
  const low = [{ productId: "A", score: 0.5 }, { productId: "B", score: 0.3 }];
  assert.equal(c.update(2100, low).type, "idle");
});

test("manual pick from 'ragu' blocks immediate double add", () => {
  const c = createAutoAddController({ holdMs: 800 });
  c.markManualAdd("A", 0);
  for (let t = 0; t <= 1500; t += 100) assert.notEqual(c.update(t, sure("A")).type, "tambah");
});
