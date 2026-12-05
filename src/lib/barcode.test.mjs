// Tes otomatis helper barcode: node src/lib/barcode.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeBarcode,
  sameBarcode,
  buildBarcodeIndex,
  findProductByBarcode,
  findBarcodeOwner,
  createKeyboardScanDetector,
} from "./barcode.js";

const products = [
  { id: 1, name: "Sosis Ayam", barcode: "8999999090081" },
  { id: 2, name: "Sosis Sapi", barcode: " 8991234567891 " },
  { id: 3, name: "Produk UPC", barcode: "012345678905" },
  { id: 4, name: "Tanpa barcode", barcode: "" },
];

test("normalisasi buang spasi", () => {
  assert.equal(normalizeBarcode(" 899 123\n"), "899123");
  assert.equal(normalizeBarcode(null), "");
});

test("cari produk per barcode", () => {
  const index = buildBarcodeIndex(products);
  assert.equal(findProductByBarcode(index, "8999999090081").name, "Sosis Ayam");
  assert.equal(findProductByBarcode(index, "8991234567891").name, "Sosis Sapi");
  assert.equal(findProductByBarcode(index, "0000000000000"), null);
  assert.equal(findProductByBarcode(index, ""), null);
});

test("UPC-A 12 digit = EAN-13 berawalan 0", () => {
  const index = buildBarcodeIndex(products);
  assert.equal(findProductByBarcode(index, "0012345678905").name, "Produk UPC");
  assert.ok(sameBarcode("012345678905", "0012345678905"));
});

test("barcode dobel terdeteksi, kecuali produk itu sendiri", () => {
  assert.equal(findBarcodeOwner(products, "8999999090081", 2).name, "Sosis Ayam");
  assert.equal(findBarcodeOwner(products, "8999999090081", 1), null);
  assert.equal(findBarcodeOwner(products, "", 1), null);
});

test("scanner pistol (ketikan cepat + Enter) dikenali", () => {
  const d = createKeyboardScanDetector();
  let t = 1000;
  let result = null;
  for (const ch of "8999999090081") result = d.push(ch, (t += 15));
  assert.equal(result, null);
  assert.equal(d.push("Enter", (t += 15)), "8999999090081");
});

test("ketikan manusia (lambat) tidak dianggap scan", () => {
  const d = createKeyboardScanDetector();
  let t = 1000;
  for (const ch of "8999999090081") d.push(ch, (t += 200));
  assert.equal(d.push("Enter", (t += 200)), null);
});

test("kode terlalu pendek diabaikan", () => {
  const d = createKeyboardScanDetector();
  let t = 1000;
  for (const ch of "123") d.push(ch, (t += 10));
  assert.equal(d.push("Enter", (t += 10)), null);
});
