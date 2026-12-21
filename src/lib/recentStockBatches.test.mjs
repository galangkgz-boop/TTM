import assert from "node:assert/strict";
import {
  getBatchInputTime,
  getRecentStockBatches,
  hasBatchInputTime,
} from "./recentStockBatches.js";

const products = [
  { id: 1, name: "Sosis Ayam", category: "Frozen", unit: "PACK" },
  { id: 2, name: "Es Kristal", category: "Minuman", unit: "SAK" },
];

// Id batch = Date.now() saat input: 21 Des 2026 14.49, 14.50, 14.51 WIB.
const t1 = Date.UTC(2026, 11, 21, 7, 49);
const t2 = Date.UTC(2026, 11, 21, 7, 50);
const t3 = Date.UTC(2026, 11, 21, 7, 51);

const batches = [
  { id: t1, productId: 1, batchCode: "BATCH-20261221-0001", purchaseDate: "2026-12-21", qtyInitial: 20, qtyRemaining: 20, cost: 20500 },
  { id: t3, productId: 2, batchCode: "BATCH-20261221-0003", purchaseDate: "2026-12-20", qtyInitial: 10, qtyRemaining: 10, cost: 6000 },
  { id: t2, productId: 1, batchCode: "BATCH-20261221-0002", purchaseDate: "2026-12-21", qtyInitial: 5, qtyRemaining: 5, cost: 21000 },
  // Batch seed lama: id kecil, urut dari tanggal masuk.
  { id: 1, productId: 1, batchCode: "BATCH-001", purchaseDate: "2026-06-01", qtyInitial: 20, qtyRemaining: 3, cost: 19000 },
];

const recent = getRecentStockBatches(batches, products, 20);
assert.deepEqual(
  recent.map((batch) => batch.batchCode),
  [
    "BATCH-20261221-0003",
    "BATCH-20261221-0002",
    "BATCH-20261221-0001",
    "BATCH-001",
  ]
);
assert.equal(recent[0].productName, "Es Kristal");
assert.equal(recent[0].productUnit, "SAK");
assert.equal(recent[0].inputTime, t3);
assert.equal(recent[0].hasInputTime, true);
assert.equal(recent[3].hasInputTime, false);

// Batas jumlah dihormati.
assert.equal(getRecentStockBatches(batches, products, 2).length, 2);

// Produk yang sudah dihapus tetap tampil dengan nama cadangan.
const orphan = getRecentStockBatches(
  [{ id: t1, productId: 99, batchCode: "BATCH-X", purchaseDate: "2026-12-21", qtyInitial: 1, qtyRemaining: 1, cost: 1000 }],
  products,
  5
);
assert.equal(orphan[0].productName, "Produk tidak ditemukan");

// Id tidak wajar tidak dianggap waktu input.
assert.equal(hasBatchInputTime({ id: 1 }), false);
assert.equal(hasBatchInputTime({ id: "abc" }), false);
assert.equal(
  getBatchInputTime({ id: 1, purchaseDate: "2026-06-01" }),
  new Date("2026-06-01").getTime()
);

// Data kosong aman.
assert.deepEqual(getRecentStockBatches([], products), []);
assert.deepEqual(getRecentStockBatches(null, null), []);

console.log("recentStockBatches: semua tes lolos");
