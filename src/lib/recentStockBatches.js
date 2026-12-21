// Riwayat barang masuk terakhir untuk menu Stok.
//
// Id batch dibuat dari Date.now() saat batch diinput (lihat submitStockBatch
// dan createStockBatchInSupabase), jadi id adalah waktu input dalam
// milidetik. Batch lama/seed yang id-nya bukan timestamp wajar memakai
// tanggal masuk (purchaseDate) sebagai waktu urutnya.

const MIN_INPUT_TIMESTAMP = Date.UTC(2020, 0, 1);
const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

export function getBatchInputTime(batch, now = Date.now()) {
  const id = Number(batch?.id);
  if (
    Number.isFinite(id) &&
    id >= MIN_INPUT_TIMESTAMP &&
    id <= now + MAX_FUTURE_SKEW_MS
  ) {
    return id;
  }

  const purchaseTime = new Date(batch?.purchaseDate || "").getTime();
  return Number.isFinite(purchaseTime) ? purchaseTime : 0;
}

export function hasBatchInputTime(batch, now = Date.now()) {
  const id = Number(batch?.id);
  return (
    Number.isFinite(id) &&
    id >= MIN_INPUT_TIMESTAMP &&
    id <= now + MAX_FUTURE_SKEW_MS
  );
}

// Batch paling baru diinput di urutan teratas, lengkap dengan nama produk.
export function getRecentStockBatches(stockBatches, products, limit = 20) {
  const productById = new Map(
    (products || []).map((product) => [product.id, product])
  );
  const now = Date.now();

  return [...(stockBatches || [])]
    .map((batch) => {
      const product = productById.get(batch.productId);
      return {
        ...batch,
        productName: product ? product.name : "Produk tidak ditemukan",
        productCategory: product ? product.category : "-",
        productUnit: product ? product.unit || "PCS" : "PCS",
        inputTime: getBatchInputTime(batch, now),
        hasInputTime: hasBatchInputTime(batch, now),
      };
    })
    .sort((a, b) => {
      if (b.inputTime !== a.inputTime) return b.inputTime - a.inputTime;
      return Number(b.id || 0) - Number(a.id || 0);
    })
    .slice(0, Math.max(0, limit));
}
