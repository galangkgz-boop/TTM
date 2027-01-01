import { supabase } from "../lib/supabaseClient";

// ---------------------------------------------------------------------------
// Hemat kuota (egress): ambil hanya kolom yang dipakai aplikasi, dan hanya
// baris yang baru/berubah sejak sinkron terakhir (pakai kolom updated_at).
// ---------------------------------------------------------------------------

const PRODUCT_COLUMNS_FULL =
  "id,name,category,price,cost,unit,active,image_url,short_label,barcode,updated_at";
// Dipakai kalau migrasi barcode belum dijalankan (kolom barcode belum ada).
const PRODUCT_COLUMNS =
  "id,name,category,price,cost,unit,active,image_url,short_label,updated_at";
// Dipakai kalau migrasi foto produk belum dijalankan (kolom image_url belum ada),
// supaya kasir tetap jalan normal.
const PRODUCT_COLUMNS_LEGACY = "id,name,category,price,cost,unit,active,updated_at";
const PRODUCT_IMAGE_BUCKET = "product-images";

// Error Postgres/PostgREST "kolom tidak ada" (migrasi belum dijalankan).
function isMissingColumnError(error) {
  const code = String(error?.code || "");
  const message = String(error?.message || "");
  return (
    code === "42703" ||
    code === "PGRST204" ||
    /image_url|short_label|barcode/i.test(message)
  );
}

function mentionsBarcode(error) {
  return /barcode/i.test(String(error?.message || "") + " " + String(error?.details || ""));
}

let productPhotoColumnsAvailable = true;
let productBarcodeColumnAvailable = true;
const PRODUCT_VARIANT_COLUMNS =
  "id,product_id,name,qty_multiplier,price,active,updated_at";
const STOCK_BATCH_COLUMNS =
  "id,product_id,batch_code,purchase_date,qty_initial,qty_remaining,cost,updated_at";
const STORE_SETTINGS_COLUMNS =
  "id,store_name,address,phone,receipt_note,low_stock_threshold,updated_at";
const TRANSACTION_COLUMNS = `
  id,code,transaction_date,subtotal,discount,total,cash_received,change_amount,
  payment_method,profit,status,original_subtotal,original_discount,original_total,
  original_profit,cancel_reason,cancelled_at,cancelled_by,cashier_name,cashier_role,
  payment_status,paid_amount,debt_amount,customer_name,customer_phone,debt_note,
  due_date,updated_at,
  transaction_items (
    id,product_id,variant_id,name,product_name,variant_name,category,unit,qty,
    qty_multiplier,fifo_qty,price,subtotal,total_cost,profit,
    transaction_item_batches (stock_batch_id,batch_code,purchase_date,qty,cost,total_cost)
  )
`;
const CASHIER_SESSION_COLUMNS = "id,is_open,opened_at,closed_at,opening_cash";
const CASH_FLOW_COLUMNS = "id,cashier_session_id,type,note,amount,created_at";
const CASHIER_CLOSING_COLUMNS = `
  id,cashier_session_id,opened_at,closed_at,opening_cash,sales_total,cash_in_total,
  cash_out_total,discount_total,profit_total,transaction_count,estimated_closing_cash,
  actual_closing_cash,difference,status,updated_at
`;

// Batas baris per permintaan. Supabase memotong di 1000 baris, jadi kita ambil
// bertahap per halaman supaya tidak ada data yang hilang diam-diam.
const PAGE_SIZE = 500;

async function fetchAllPages(buildQuery) {
  const rows = [];
  let from = 0;

  while (true) {
    const { data, error } = await buildQuery().range(from, from + PAGE_SIZE - 1);

    if (error) {
      throw error;
    }

    const page = data || [];
    rows.push(...page);

    if (page.length < PAGE_SIZE) {
      return rows;
    }

    from += PAGE_SIZE;
  }
}

function applySince(query, since) {
  return since ? query.gt("updated_at", since) : query;
}

// Waktu updated_at terbaru di sekumpulan baris (dipakai sebagai "kursor" sinkron).
export function latestUpdatedAt(rows, previous = null) {
  let latest = previous;

  (rows || []).forEach((row) => {
    if (row && row.updated_at && (!latest || row.updated_at > latest)) {
      latest = row.updated_at;
    }
  });

  return latest;
}

export async function fetchProductsFromSupabase(since = null) {
  const fetchWith = (columns) =>
    fetchAllPages(() =>
      applySince(supabase.from("products").select(columns), since).order("id", {
        ascending: true,
      })
    );

  if (productPhotoColumnsAvailable && productBarcodeColumnAvailable) {
    try {
      return await fetchWith(PRODUCT_COLUMNS_FULL);
    } catch (error) {
      if (!isMissingColumnError(error)) {
        throw error;
      }

      console.warn("Kolom barcode belum ada di database. Jalankan migrasi barcode.");
      productBarcodeColumnAvailable = false;
    }
  }

  if (productPhotoColumnsAvailable) {
    try {
      return await fetchWith(PRODUCT_COLUMNS);
    } catch (error) {
      if (!isMissingColumnError(error)) {
        throw error;
      }

      console.warn("Kolom foto produk belum ada di database. Jalankan migrasi foto produk.");
      productPhotoColumnsAvailable = false;
    }
  }

  return fetchWith(PRODUCT_COLUMNS_LEGACY);
}

function productPhotoFields(product) {
  if (!productPhotoColumnsAvailable) {
    return {};
  }

  const fields = {};

  if (product.imageUrl !== undefined) {
    fields.image_url = product.imageUrl || null;
  }

  if (product.shortLabel !== undefined) {
    const label = String(product.shortLabel || "").trim();
    fields.short_label = label ? label : null;
  }

  return fields;
}

function productBarcodeFields(product) {
  if (!productBarcodeColumnAvailable || product.barcode === undefined) {
    return {};
  }

  const code = String(product.barcode || "").trim();
  return { barcode: code ? code : null };
}

// Simpan baris produk; kalau kolom barcode/foto belum ada, ulangi tanpa kolom itu.
async function writeProductRow(write, baseRow, product) {
  const photoFields = productPhotoFields(product);
  const barcodeFields = productBarcodeFields(product);
  const { error } = await write({ ...baseRow, ...photoFields, ...barcodeFields });

  if (!error) {
    return;
  }

  if (!isMissingColumnError(error)) {
    throw error;
  }

  if (Object.keys(barcodeFields).length > 0 && (mentionsBarcode(error) || !Object.keys(photoFields).length)) {
    productBarcodeColumnAvailable = false;
    const retry = await write({ ...baseRow, ...photoFields });

    if (!retry.error) {
      return;
    }

    if (!isMissingColumnError(retry.error)) {
      throw retry.error;
    }
  }

  if (Object.keys(photoFields).length > 0 || Object.keys(barcodeFields).length > 0) {
    productPhotoColumnsAvailable = false;
    productBarcodeColumnAvailable = false;
    const retry = await write(baseRow);

    if (retry.error) {
      throw retry.error;
    }

    return;
  }

  throw error;
}

export function isProductBarcodeAvailable() {
  return productBarcodeColumnAvailable;
}

export function areProductPhotosAvailable() {
  return productPhotoColumnsAvailable;
}

// Upload foto produk ke Supabase Storage (hanya admin; diatur policy database).
// Nama file selalu baru (ada timestamp) supaya browser boleh cache selamanya
// dan ganti foto otomatis = alamat baru.
export async function uploadProductImageToSupabase(productId, blob, extension = "webp") {
  const path =
    "products/" + String(productId) + "-" + String(Date.now()) + "." + extension;

  const { error } = await supabase.storage
    .from(PRODUCT_IMAGE_BUCKET)
    .upload(path, blob, {
      cacheControl: "31536000",
      contentType: blob.type || (extension === "jpg" ? "image/jpeg" : "image/webp"),
      upsert: false,
    });

  if (error) {
    throw error;
  }

  const { data } = supabase.storage.from(PRODUCT_IMAGE_BUCKET).getPublicUrl(path);
  return data.publicUrl;
}

export function productImagePathFromUrl(url) {
  const marker = "/" + PRODUCT_IMAGE_BUCKET + "/";
  const value = String(url || "");
  const index = value.indexOf(marker);

  if (index === -1) {
    return null;
  }

  return decodeURIComponent(value.slice(index + marker.length).split("?")[0]);
}

// Hapus file foto lama (tidak wajib berhasil; gagal hapus tidak mengganggu kasir).
export async function deleteProductImageFromSupabase(url) {
  const path = productImagePathFromUrl(url);

  if (!path) {
    return;
  }

  const { error } = await supabase.storage.from(PRODUCT_IMAGE_BUCKET).remove([path]);

  if (error) {
    throw error;
  }
}

export async function createProductInSupabase(product) {
  const row = {
    id: product.id,
    name: product.name,
    category: product.category,
    price: product.price,
    cost: product.cost,
    unit: product.unit,
    active: product.active,
  };

  await writeProductRow(
    (values) => supabase.from("products").insert(values),
    row,
    product
  );
}

export async function updateProductInSupabase(product) {
  const row = {
    name: product.name,
    category: product.category,
    price: product.price,
    cost: product.cost,
    unit: product.unit,
    active: product.active,
  };

  await writeProductRow(
    (values) => supabase.from("products").update(values).eq("id", product.id),
    row,
    product
  );
}

export async function createProductVariantInSupabase(variant) {
  const row = {
    id: variant.id,
    product_id: variant.productId,
    name: variant.name,
    qty_multiplier: variant.qtyMultiplier,
    price: variant.price,
    active: variant.active,
  };

  const { error } = await supabase.from("product_variants").insert(row);

  if (error) {
    throw error;
  }
}

export async function updateProductVariantInSupabase(variant) {
  const row = {
    product_id: variant.productId,
    name: variant.name,
    qty_multiplier: variant.qtyMultiplier,
    price: variant.price,
    active: variant.active,
  };

  const { error } = await supabase
    .from("product_variants")
    .update(row)
    .eq("id", variant.id);

  if (error) {
    throw error;
  }
}

export async function fetchProductVariantsFromSupabase(since = null) {
  return fetchAllPages(() =>
    applySince(
      supabase.from("product_variants").select(PRODUCT_VARIANT_COLUMNS),
      since
    ).order("id", { ascending: true })
  );
}

export async function fetchStockBatchesFromSupabase(since = null) {
  return fetchAllPages(() =>
    applySince(
      supabase.from("stock_batches").select(STOCK_BATCH_COLUMNS),
      since
    )
      .order("purchase_date", { ascending: true })
      .order("id", { ascending: true })
  );
}

// Daftar id batch yang masih ada di server (ringan: hanya kolom id).
// Dipakai supaya batch yang sudah dihapus di Supabase ikut hilang dari perangkat.
export async function fetchStockBatchIdsFromSupabase() {
  const rows = await fetchAllPages(() =>
    supabase.from("stock_batches").select("id").order("id", { ascending: true })
  );
  return new Set((rows || []).map((row) => Number(row.id)));
}

// Id batch dibuat dari Date.now(). Batch lokal yang lebih tua dari 24 jam
// dan tidak ada di server dianggap sudah dihapus, bukan "belum terunggah".
export const RECENT_LOCAL_BATCH_MS = 24 * 60 * 60 * 1000;
export function isRecentLocalBatchId(id, now = Date.now()) {
  const n = Number(id);
  return Number.isFinite(n) && n > now - RECENT_LOCAL_BATCH_MS && n <= now + 60000;
}

export async function fetchStoreSettingsFromSupabase() {
  const { data, error } = await supabase
    .from("store_settings")
    .select(STORE_SETTINGS_COLUMNS)
    .eq("id", 1)
    .maybeSingle();

  if (error) {
    throw error;
  }

  return data;
}

export async function createStockBatchInSupabase(batch) {
  const row = {
    id: batch.id,
    product_id: batch.productId,
    batch_code: batch.batchCode,
    purchase_date: batch.purchaseDate,
    qty_initial: batch.qtyInitial,
    qty_remaining: batch.qtyRemaining,
    cost: batch.cost,
  };

  const { error } = await supabase.from("stock_batches").insert(row);

  if (error) {
    throw error;
  }
}

export async function updateStoreSettingsInSupabase(settings) {
  const row = {
    id: 1,
    store_name: settings.storeName || "",
    address: settings.address || "",
    phone: settings.phone || "",
    receipt_note: settings.receiptNote || "",
    low_stock_threshold: Number(settings.lowStockThreshold || 10),
    updated_at: new Date().toISOString(),
  };

  const { data, error } = await supabase
    .from("store_settings")
    .upsert(row, { onConflict: "id" })
    .select(STORE_SETTINGS_COLUMNS)
    .single();

  if (error) {
    console.error("UPSERT STORE SETTINGS ERROR:", error);
    throw error;
  }

  return data;
}

// Pastikan setiap batch FIFO yang dipakai transaksi benar-benar ada di Supabase.
// Batch yang cuma ada di perangkat (mis. stok ditambah saat koneksi gagal)
// diunggah dulu dari data lokal, supaya transaksi tidak gagal sinkron
// ("violates foreign key constraint transaction_item_batches_stock_batch_id_fkey").
export async function ensureStockBatchesInSupabase(batchIds, localBatches = []) {
  const ids = [...new Set((batchIds || []).filter(Boolean).map((id) => Number(id)))];
  const valid = new Set();

  if (ids.length === 0) {
    return valid;
  }

  const { data: existing, error } = await supabase
    .from("stock_batches")
    .select("id")
    .in("id", ids);

  if (error) {
    throw error;
  }

  (existing || []).forEach((row) => valid.add(Number(row.id)));

  const missingRows = ids
    .filter((id) => !valid.has(id))
    // Hanya batch yang baru dibuat di perangkat (belum sempat terunggah)
    // yang diunggah ulang. Batch lama yang hilang dari server berarti sudah
    // dihapus dengan sengaja, jadi jangan dihidupkan lagi.
    .filter((id) => isRecentLocalBatchId(id))
    .map((id) => (localBatches || []).find((batch) => Number(batch.id) === id))
    .filter((batch) => batch && batch.productId)
    .map((batch) => ({
      id: Number(batch.id),
      product_id: batch.productId,
      batch_code: batch.batchCode || "BATCH-" + batch.id,
      purchase_date: batch.purchaseDate || new Date().toISOString().slice(0, 10),
      qty_initial: Number(batch.qtyInitial || 0),
      qty_remaining: Number(batch.qtyRemaining || 0),
      cost: Number(batch.cost || 0),
    }));

  if (missingRows.length > 0) {
    const { error: upsertError } = await supabase
      .from("stock_batches")
      .upsert(missingRows, { onConflict: "id" });

    if (upsertError) {
      throw upsertError;
    }

    missingRows.forEach((row) => valid.add(row.id));
  }

  return valid;
}

function buildTransactionItemRows(transaction, transactionId) {
  return transaction.items.map((item) => ({
    transaction_id: transactionId,
    product_id: item.productId || item.id || null,
    variant_id: item.variantId || null,
    name: item.name,
    product_name: item.productName || item.name,
    variant_name: item.variantName || null,
    category: item.category || "",
    unit: item.unit || "pcs",
    qty: item.qty,
    qty_multiplier: item.qtyMultiplier || 1,
    fifo_qty: item.fifoQty || item.qty,
    price: item.price,
    subtotal: item.subtotal,
    total_cost: item.totalCost || 0,
    profit: item.profit || 0,
  }));
}

async function insertTransactionItemBatches(transaction, createdItems, localBatches) {
  const usedIds = [];
  transaction.items.forEach((item) => {
    (item.fifoBatches || []).forEach((batch) => usedIds.push(batch.batchId));
  });

  const validIds = await ensureStockBatchesInSupabase(usedIds, localBatches);
  const itemBatchRows = [];

  transaction.items.forEach((item, itemIndex) => {
    const createdItem = createdItems[itemIndex];

    if (!createdItem || !Array.isArray(item.fifoBatches)) {
      return;
    }

    item.fifoBatches.forEach((batch) => {
      const batchId = batch.batchId ? Number(batch.batchId) : null;
      itemBatchRows.push({
        transaction_item_id: createdItem.id,
        // Batch yang tidak bisa ditemukan di mana pun tetap dicatat
        // (kode, tanggal, modal) tanpa tautan, daripada transaksi gagal.
        stock_batch_id: batchId && validIds.has(batchId) ? batchId : null,
        batch_code: batch.batchCode,
        purchase_date: batch.purchaseDate,
        qty: batch.qty,
        cost: batch.cost,
        total_cost: batch.totalCost,
      });
    });
  });

  if (itemBatchRows.length > 0) {
    const { error: batchesError } = await supabase
      .from("transaction_item_batches")
      .insert(itemBatchRows);

    if (batchesError) {
      throw batchesError;
    }
  }
}

// Transaksi yang dulu gagal di tengah jalan (header sudah masuk, tapi
// barang/batch belum) dilengkapi saat sinkron ulang.
async function completePartialTransaction(transaction, transactionId, localBatches) {
  const { data: items, error } = await supabase
    .from("transaction_items")
    .select("id, transaction_item_batches (id)")
    .eq("transaction_id", transactionId)
    .order("id", { ascending: true });

  if (error) {
    throw error;
  }

  if (!items || items.length === 0) {
    const { data: createdItems, error: itemsError } = await supabase
      .from("transaction_items")
      .insert(buildTransactionItemRows(transaction, transactionId))
      .select("id");

    if (itemsError) {
      throw itemsError;
    }

    await insertTransactionItemBatches(transaction, createdItems, localBatches);
    return;
  }

  const anyBatchRows = items.some(
    (item) => (item.transaction_item_batches || []).length > 0
  );
  const anyFifo = transaction.items.some(
    (item) => Array.isArray(item.fifoBatches) && item.fifoBatches.length > 0
  );

  if (!anyBatchRows && anyFifo && items.length === transaction.items.length) {
    await insertTransactionItemBatches(transaction, items, localBatches);
  }
}

export async function createTransactionInSupabase(transaction, localBatches = []) {
  const { data: existingTransaction, error: existingError } = await supabase
    .from("transactions")
    .select("id")
    .eq("code", transaction.code)
    .maybeSingle();

  if (existingError) {
    throw existingError;
  }

  if (existingTransaction) {
    await completePartialTransaction(transaction, existingTransaction.id, localBatches);
    return existingTransaction;
  }

  const transactionRow = {
  code: transaction.code,
  transaction_date: transaction.date,
  subtotal: transaction.subtotal,
  discount: transaction.discount,
  total: transaction.total,
  cash_received: transaction.cashReceived,
  change_amount: transaction.change,
  payment_method: transaction.paymentMethod,
  profit: transaction.profit,
  cashier_name: transaction.cashierName || "",
  cashier_role: transaction.cashierRole || "",
  payment_status: transaction.paymentStatus || "paid",
  paid_amount: transaction.paidAmount || 0,
  debt_amount: transaction.debtAmount || 0,
  customer_name: transaction.customerName || "",
  customer_phone: transaction.customerPhone || "",
  debt_note: transaction.debtNote || "",
  due_date: transaction.dueDate || null,
};

  const { data: createdTransaction, error: transactionError } = await supabase
    .from("transactions")
    .insert(transactionRow)
    .select("id,code")
    .single();

  if (transactionError) {
    throw transactionError;
  }

  const { data: createdItems, error: itemsError } = await supabase
    .from("transaction_items")
    .insert(buildTransactionItemRows(transaction, createdTransaction.id))
    .select("id");

  if (itemsError) {
    throw itemsError;
  }

  await insertTransactionItemBatches(transaction, createdItems, localBatches);

  return createdTransaction;
}

export async function cancelTransactionInSupabase(transaction) {
  const row = {
    status: "cancelled",

    original_subtotal: Number(
      transaction.originalSubtotal ?? transaction.subtotal ?? 0
    ),
    original_discount: Number(
      transaction.originalDiscount ?? transaction.discount ?? 0
    ),
    original_total: Number(
      transaction.originalTotal ?? transaction.total ?? 0
    ),
    original_profit: Number(
      transaction.originalProfit ?? transaction.profit ?? 0
    ),

    subtotal: 0,
    discount: 0,
    total: 0,
    cash_received: 0,
    change_amount: 0,
    profit: 0,

    payment_status: "cancelled",
    cancel_reason: transaction.cancelReason || "",
    cancelled_at: transaction.cancelledAt || new Date().toISOString(),
    cancelled_by: transaction.cancelledBy || "Admin",
  };

  const { error } = await supabase
    .from("transactions")
    .update(row)
    .eq("code", transaction.code);

  if (error) {
    throw error;
  }
}

export async function updateStockBatchesInSupabase(stockBatches) {
  const updates = stockBatches.map((batch) =>
    supabase
      .from("stock_batches")
      .update({
        qty_initial: batch.qtyInitial,
        qty_remaining: batch.qtyRemaining,
        cost: batch.cost,
      })
      .eq("id", batch.id)
  );

  const results = await Promise.all(updates);

  const failedResult = results.find((result) => result.error);

  if (failedResult) {
    throw failedResult.error;
  }
}

export async function updateUsedStockBatchesInSupabase(transaction, stockBatches) {
  const usedBatchIds = new Set();

  transaction.items.forEach((item) => {
    if (!Array.isArray(item.fifoBatches)) {
      return;
    }

    item.fifoBatches.forEach((batch) => {
      if (batch.batchId) {
        usedBatchIds.add(batch.batchId);
      }
    });
  });

  const usedBatches = stockBatches.filter((batch) => usedBatchIds.has(batch.id));

  if (usedBatches.length === 0) {
    return;
  }

  const updates = usedBatches.map((batch) =>
    supabase
      .from("stock_batches")
      .update({
        qty_initial: batch.qtyInitial,
        qty_remaining: batch.qtyRemaining,
        cost: batch.cost,
      })
      .eq("id", batch.id)
  );

  const results = await Promise.all(updates);

  const failedResult = results.find((result) => result.error);

  if (failedResult) {
    throw failedResult.error;
  }
}

// Ambil transaksi secara terbatas:
// - since: hanya transaksi yang baru/berubah (mis. dibatalkan) sejak sinkron terakhir
// - fromDate / beforeDate: rentang tanggal transaksi (untuk muat awal & riwayat lama)
export async function fetchTransactionsFromSupabase({
  since = null,
  fromDate = null,
  beforeDate = null,
} = {}) {
  return fetchAllPages(() => {
    let query = supabase.from("transactions").select(TRANSACTION_COLUMNS);

    query = applySince(query, since);

    if (fromDate) {
      query = query.gte("transaction_date", fromDate);
    }

    if (beforeDate) {
      query = query.lt("transaction_date", beforeDate);
    }

    return query
      .order("transaction_date", { ascending: false })
      .order("id", { ascending: false });
  });
}

export async function fetchCurrentProfileFromSupabase(userId) {
  const { data, error } = await supabase
    .from("profiles")
    .select("id,name,role,active")
    .eq("id", userId)
    .single();

  if (error) {
    throw error;
  }

  return data;
}

export async function saveCashierSessionToSupabase(session) {
  const row = {
    id: session.id,
    opened_at: session.openedAt,
    closed_at: session.closedAt || null,
    opening_cash: Number(session.openingCash || 0),
    actual_closing_cash:
      session.actualClosingCash === undefined ? null : Number(session.actualClosingCash || 0),
    estimated_closing_cash:
      session.estimatedClosingCash === undefined ? null : Number(session.estimatedClosingCash || 0),
    closing_cash_difference:
      session.closingCashDifference === undefined ? null : Number(session.closingCashDifference || 0),
    closing_cash_status: session.closingCashStatus || null,
    is_open: session.isOpen === true,
  };

  const { error } = await supabase.from("cashier_sessions").upsert(row);

  if (error) {
    throw error;
  }
}

export async function fetchOpenCashierSessionFromSupabase() {
  const { data, error } = await supabase
    .from("cashier_sessions")
    .select(CASHIER_SESSION_COLUMNS)
    .eq("is_open", true)
    .order("opened_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw error;
  }

  return data || null;
}

export async function fetchCashFlowsBySessionFromSupabase(cashierSessionId) {
  if (!cashierSessionId) {
    return [];
  }

  const { data, error } = await supabase
    .from("cash_flows")
    .select(CASH_FLOW_COLUMNS)
    .eq("cashier_session_id", cashierSessionId)
    .order("created_at", { ascending: true });

  if (error) {
    throw error;
  }

  return data || [];
}

export async function createCashFlowInSupabase(cashFlow) {
  const row = {
    id: cashFlow.id,
    cashier_session_id: cashFlow.cashierSessionId || null,
    type: cashFlow.type,
    note: cashFlow.note,
    amount: Number(cashFlow.amount || 0),
    created_at: cashFlow.createdAt,
  };

  const { error } = await supabase.from("cash_flows").upsert(row);

  if (error) {
    throw error;
  }
}

export async function createCashierClosingInSupabase(closing) {
  const row = {
    id: closing.id,
    cashier_session_id: closing.cashierSessionId || null,
    opened_at: closing.openedAt || null,
    closed_at: closing.closedAt,
    opening_cash: Number(closing.openingCash || 0),
    sales_total: Number(closing.salesTotal || 0),
    cash_in_total: Number(closing.cashInTotal || 0),
    cash_out_total: Number(closing.cashOutTotal || 0),
    discount_total: Number(closing.discountTotal || 0),
    profit_total: Number(closing.profitTotal || 0),
    transaction_count: Number(closing.transactionCount || 0),
    estimated_closing_cash: Number(closing.estimatedClosingCash || 0),
    actual_closing_cash: Number(closing.actualClosingCash || 0),
    difference: Number(closing.difference || 0),
    status: closing.status || "Belum dicek",
  };

  const { error } = await supabase.from("cashier_closings").upsert(row);

  if (error) {
    throw error;
  }
}

export async function fetchCashierClosingsFromSupabase(since = null) {
  return fetchAllPages(() =>
    applySince(
      supabase.from("cashier_closings").select(CASHIER_CLOSING_COLUMNS),
      since
    )
      .order("closed_at", { ascending: false })
      .order("id", { ascending: false })
  );
}
// ---------------------------------------------------------------------------
// Scan kamera: foto latih (tabel product_scan_refs)
// Sinkron bertahap pakai updated_at. Kalau migrasi scan kamera belum dijalankan
// (tabel belum ada), fungsi ini mengembalikan [] supaya kasir tetap jalan.
// ---------------------------------------------------------------------------
const SCAN_REF_COLUMNS = "id,product_id,model,embedding,image_url,active,updated_at";
let scanRefsTableAvailable = true;

function isMissingTableError(error) {
  const code = String(error?.code || "");
  const message = String(error?.message || "");
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    code === "PGRST204" ||
    /product_scan_refs/i.test(message)
  );
}

export function areScanRefsAvailable() {
  return scanRefsTableAvailable;
}

export async function fetchScanRefsFromSupabase(since = null) {
  try {
    const rows = await fetchAllPages(() =>
      applySince(supabase.from("product_scan_refs").select(SCAN_REF_COLUMNS), since).order(
        "id",
        { ascending: true }
      )
    );
    scanRefsTableAvailable = true;
    return rows;
  } catch (error) {
    if (isMissingTableError(error)) {
      scanRefsTableAvailable = false;
      console.warn("Tabel product_scan_refs belum ada. Jalankan migrasi scan kamera.");
      return [];
    }

    throw error;
  }
}

export async function uploadScanThumbToSupabase(productId, blob, extension = "webp") {
  const path =
    "scan/" +
    String(productId) +
    "/" +
    String(Date.now()) +
    "-" +
    Math.random().toString(36).slice(2, 7) +
    "." +
    extension;

  const { error } = await supabase.storage.from(PRODUCT_IMAGE_BUCKET).upload(path, blob, {
    cacheControl: "31536000",
    contentType: blob.type || (extension === "jpg" ? "image/jpeg" : "image/webp"),
    upsert: false,
  });

  if (error) {
    throw error;
  }

  const { data } = supabase.storage.from(PRODUCT_IMAGE_BUCKET).getPublicUrl(path);
  return data.publicUrl;
}

export async function createScanRefsInSupabase(rows) {
  if (!rows || rows.length === 0) {
    return [];
  }

  const { data, error } = await supabase
    .from("product_scan_refs")
    .insert(
      rows.map((row) => ({
        product_id: row.productId,
        model: row.model,
        embedding: row.embedding,
        image_url: row.imageUrl || null,
        active: true,
      }))
    )
    .select(SCAN_REF_COLUMNS);

  if (error) {
    throw error;
  }

  return data || [];
}

// Hapus = tandai active=false (supaya HP/laptop lain ikut tahu lewat sinkron bertahap).
export async function deactivateScanRefsInSupabase(ids) {
  if (!ids || ids.length === 0) {
    return [];
  }

  const { data, error } = await supabase
    .from("product_scan_refs")
    .update({ active: false })
    .in("id", ids)
    .select(SCAN_REF_COLUMNS);

  if (error) {
    throw error;
  }

  return data || [];
}

export async function updateTransactionDebtInSupabase(transaction) {
  const { error } = await supabase
    .from("transactions")
    .update({
      payment_status: transaction.paymentStatus || "paid",
      paid_amount: transaction.paidAmount || 0,
      debt_amount: transaction.debtAmount || 0,
    })
    .eq("code", transaction.code);
  if (error) throw error;
}

export async function fetchCashFlowsFromSupabase() {
  const { data, error } = await supabase
    .from("cash_flows")
    .select(CASH_FLOW_COLUMNS)
    .order("created_at", { ascending: false })
    .limit(1000);
  if (error) throw error;
  return data || [];
}
