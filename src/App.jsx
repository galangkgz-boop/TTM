import { useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import "./App.css";
import "./styles/index.css";
import { formatRupiah } from "./lib/format";
import { logoTelonMindi } from "./assets/logoTelonMindi";
import { logoTelonMindiIcon } from "./assets/logoTelonMindiIcon";
import qrWebsiteToko from "./assets/qrWebsiteToko.svg";
import {
  fetchProductsFromSupabase,
  fetchProductVariantsFromSupabase,
  fetchStockBatchesFromSupabase,
  fetchStockBatchIdsFromSupabase,
  isRecentLocalBatchId,
  updateStoreSettingsInSupabase,
  fetchStoreSettingsFromSupabase,
  createTransactionInSupabase,
  cancelTransactionInSupabase,
  updateTransactionDebtInSupabase,
  updateStockBatchesInSupabase,
  fetchTransactionsFromSupabase,
  updateUsedStockBatchesInSupabase,
  createProductInSupabase,
  updateProductInSupabase,
  createProductVariantInSupabase,
  updateProductVariantInSupabase,
  createStockBatchInSupabase,
  fetchCurrentProfileFromSupabase,
  saveCashierSessionToSupabase,
  fetchOpenCashierSessionFromSupabase,
  fetchCashFlowsBySessionFromSupabase,
  createCashFlowInSupabase,
  fetchCashFlowsFromSupabase,
  createCashierClosingInSupabase,
  fetchCashierClosingsFromSupabase,
  latestUpdatedAt,
  uploadProductImageToSupabase,
  deleteProductImageFromSupabase,
  areProductPhotosAvailable,
} from "./services/supabaseDataService";
import {
  compressProductImage,
  productFallbackColor,
  productInitials,
} from "./lib/productImage";
import { supabase } from "./lib/supabaseClient";
import {
  ScanCameraPanel,
  ScanSettingsFields,
  TrainCameraModal,
} from "./components/ScanCamera";
import { useScanRefs } from "./lib/scanSettings";
import { syncScanRefs } from "./lib/scanRefsStore";
import { SCAN_MODEL_ID } from "./lib/scanMatcher";
import { BarcodeScanModal } from "./components/BarcodeScan";
import {
  buildBarcodeIndex,
  createKeyboardScanDetector,
  findBarcodeOwner,
  findProductByBarcode,
  normalizeBarcode,
} from "./lib/barcode";
import { beep } from "./lib/scanModel";
import { createFocusGuard, withFocusRestore } from "./lib/focusGuard";
import { getRecentStockBatches } from "./lib/recentStockBatches";
import { BarChart3, Boxes, ChevronLeft, ChevronRight, History, LayoutDashboard, Lock, Moon, Package, Settings, ShoppingCart, Sun } from "lucide-react";

const SCAN_USED_STORAGE_KEY = "ttm_scan_used";
import {
  printThermalReceiptQz,
  printTestReceiptQz,
} from "./services/qzPrinterService";

const TRANSACTIONS_STORAGE_KEY = "ttm_pos_transactions";
const STOCK_BATCHES_STORAGE_KEY = "ttm_pos_stock_batches";
const PRODUCTS_STORAGE_KEY = "ttm_pos_products";
const PRODUCT_VARIANTS_STORAGE_KEY = "ttm_pos_product_variants";
const SETTINGS_STORAGE_KEY = "ttm_pos_settings";
const CASHIER_CLOSINGS_STORAGE_KEY = "ttm_cashier_closings";
const SYNC_STATE_STORAGE_KEY = "ttm_pos_sync_state";

// Pengaturan sinkron hemat kuota
const SYNC_POLL_INTERVAL_MS = 5 * 60 * 1000; // cek data baru paling sering 5 menit sekali
const SYNC_FOCUS_MIN_GAP_MS = 5 * 60 * 1000; // saat tab dibuka lagi, sinkron hanya kalau sudah >5 menit
const SYNC_OVERLAP_MS = 60 * 1000; // ambil ulang 1 menit terakhir supaya tidak ada yang terlewat
const INITIAL_TRANSACTION_DAYS = 35; // muat awal: transaksi 35 hari terakhir
const SYNC_EPOCH = "1970-01-01T00:00:00.000Z";
const BEST_SELLER_CATEGORY = "__terlaris__";

function currentSupabaseProjectKey() {
  return (import.meta.env.VITE_SUPABASE_URL || "").trim().replace(/\/$/, "");
}

// Status sinkron disimpan per project Supabase. Kalau project berganti
// (mis. pindah ke project baru), sinkron dimulai dari awal lagi.
function readSyncState() {
  const projectKey = currentSupabaseProjectKey();

  try {
    const saved = JSON.parse(localStorage.getItem(SYNC_STATE_STORAGE_KEY) || "null");

    if (saved && saved.project === projectKey) {
      return { cursors: {}, ...saved };
    }
  } catch {
    // abaikan cache rusak
  }

  return { project: projectKey, initialized: false, cursors: {} };
}

function writeSyncState(state) {
  localStorage.setItem(
    SYNC_STATE_STORAGE_KEY,
    JSON.stringify({ ...state, project: currentSupabaseProjectKey() })
  );
}

function isStorageQuotaError(error) {
  return (
    error &&
    (error.name === "QuotaExceededError" ||
      error.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
      error.code === 22 ||
      error.code === 1014)
  );
}

// Riwayat transaksi bisa lebih besar dari batas localStorage (~5 MB).
// Kalau penuh: simpan transaksi N hari terakhir + semua yang belum tersinkron,
// lalu tandai riwayat lama perlu dimuat ulang dari Supabase saat Riwayat/Laporan dibuka.
const TRANSACTION_CACHE_FALLBACK_DAYS = [90, 60, 35, 14, 7];

function persistTransactionsToStorage(transactionList) {
  try {
    localStorage.setItem(TRANSACTIONS_STORAGE_KEY, JSON.stringify(transactionList));
    return;
  } catch (error) {
    if (!isStorageQuotaError(error)) {
      console.error("Gagal menyimpan transaksi lokal:", error);
      return;
    }
  }

  for (const days of TRANSACTION_CACHE_FALLBACK_DAYS) {
    const cutoffIso = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const cutoffTime = new Date(cutoffIso).getTime();
    const trimmed = transactionList.filter(
      (transaction) =>
        transaction.syncStatus !== "synced" ||
        new Date(transaction.date).getTime() >= cutoffTime
    );

    try {
      localStorage.setItem(TRANSACTIONS_STORAGE_KEY, JSON.stringify(trimmed));
      const syncState = readSyncState();

      if (syncState.initialized === true) {
        writeSyncState({
          ...syncState,
          fullHistoryLoaded: false,
          transactionsLoadedFrom: cutoffIso,
        });
      }

      return;
    } catch (error) {
      if (!isStorageQuotaError(error)) {
        console.error("Gagal menyimpan transaksi lokal:", error);
        return;
      }
    }
  }

  console.error("Penyimpanan browser penuh, transaksi lokal tidak tersimpan.");
}

function sinceWithOverlap(cursor, overlapMs = SYNC_OVERLAP_MS) {
  if (!cursor) {
    return null;
  }

  const time = new Date(cursor).getTime();

  if (Number.isNaN(time)) {
    return null;
  }

  return new Date(Math.max(time - overlapMs, 0)).toISOString();
}

function mergeRowsById(currentRows, incomingRows) {
  const byId = new Map();

  (currentRows || []).forEach((row) => byId.set(String(row.id), row));
  (incomingRows || []).forEach((row) =>
    byId.set(String(row.id), { ...(byId.get(String(row.id)) || {}), ...row })
  );

  return Array.from(byId.values());
}

function sortProductsByName(rows) {
  return [...rows].sort((a, b) =>
    String(a.name || "").localeCompare(String(b.name || ""), "id")
  );
}

function sortStockBatches(rows) {
  return [...rows].sort((a, b) => {
    const dateCompare = String(a.purchaseDate || "").localeCompare(
      String(b.purchaseDate || "")
    );

    return dateCompare !== 0 ? dateCompare : Number(a.id) - Number(b.id);
  });
}

function sortClosings(rows) {
  return [...rows].sort((a, b) =>
    String(b.closedAt || "").localeCompare(String(a.closedAt || ""))
  );
}

function isUnsyncedTransaction(transaction) {
  return transaction.syncStatus === "failed" || transaction.syncStatus === "pending";
}

// Gabungkan transaksi dari server ke daftar lokal (kunci: kode transaksi).
// replaceFrom:
//   undefined -> sinkron bertahap: hanya tambah/ganti yang datang dari server
//   null      -> ganti semua transaksi lokal yang sudah tersinkron
//   tanggal   -> ganti transaksi tersinkron mulai tanggal itu (yang lebih lama tetap)
// Transaksi lokal yang belum tersinkron (pending/failed) selalu dipertahankan.
function mergeTransactionsFromSupabase(currentTransactions, incomingTransactions, options = {}) {
  const { replaceFrom } = options;
  const replaceFromTime =
    typeof replaceFrom === "string" ? new Date(replaceFrom).getTime() : null;

  const kept = (currentTransactions || []).filter((transaction) => {
    if (replaceFrom === undefined || isUnsyncedTransaction(transaction)) {
      return true;
    }

    if (replaceFrom === null) {
      return false;
    }

    return new Date(transaction.date).getTime() < replaceFromTime;
  });

  const byCode = new Map();

  kept.forEach((transaction) => byCode.set(transaction.code, transaction));
  (incomingTransactions || []).forEach((transaction) =>
    byCode.set(transaction.code, transaction)
  );

  return Array.from(byCode.values()).sort(
    (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
  );
}

const defaultSettings = {
  storeName: "Toko Telon Mindi",
  address: "",
  phone: "",
  receiptNote: "Terima kasih sudah belanja.",
  lowStockThreshold: 10,
  autoLoadSupabase: true,
  printerName: "EPPOS",
};

const pinLoginUsers = {
  admin: {
    label: "Admin",
    email: import.meta.env.VITE_ADMIN_LOGIN_EMAIL || "",
    password: import.meta.env.VITE_ADMIN_LOGIN_PASSWORD || "",
    pin: import.meta.env.VITE_ADMIN_LOGIN_PIN || "",
  },
  cashier: {
    label: "Kasir",
    email: import.meta.env.VITE_CASHIER_LOGIN_EMAIL || "",
    password: import.meta.env.VITE_CASHIER_LOGIN_PASSWORD || "",
    pin: import.meta.env.VITE_CASHIER_LOGIN_PIN || "",
  },
};

function createTransactionCode() {
  const now = new Date();

  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");

  const hour = String(now.getHours()).padStart(2, "0");
  const minute = String(now.getMinutes()).padStart(2, "0");
  const second = String(now.getSeconds()).padStart(2, "0");
  const millisecond = String(now.getMilliseconds()).padStart(3, "0");

  return (
    "TRX-" +
    year +
    month +
    day +
    "-" +
    hour +
    minute +
    second +
    millisecond
  );
}

function getProductStockFromBatches(productId, stockBatches) {
  return stockBatches
    .filter((batch) => batch.productId === productId)
    .reduce((total, batch) => total + Number(batch.qtyRemaining || 0), 0);
}

function processFifoSale(cartItems, stockBatches) {
  const updatedBatches = stockBatches.map((batch) => ({ ...batch }));
  const fifoResultItems = [];

  for (const cartItem of cartItems) {
    const saleQty = Number(cartItem.qty || 0);
    const qtyMultiplier = Number(cartItem.qtyMultiplier || 1);
    const fifoQtyToSell = saleQty * qtyMultiplier;

    let remainingQtyToSell = fifoQtyToSell;

    const productBatches = updatedBatches
      .filter(
        (batch) =>
          batch.productId === cartItem.id &&
          Number(batch.qtyRemaining || 0) > 0
      )
      .sort((a, b) => {
        const dateA = new Date(a.purchaseDate).getTime();
        const dateB = new Date(b.purchaseDate).getTime();

        if (dateA !== dateB) {
          return dateA - dateB;
        }

        return Number(a.id) - Number(b.id);
      });

    const totalAvailableStock = productBatches.reduce(
      (total, batch) => total + Number(batch.qtyRemaining || 0),
      0
    );

    if (totalAvailableStock < remainingQtyToSell) {
      return {
        success: false,
        message:
          "Stok produk " +
          cartItem.name +
          " tidak cukup. Stok tersedia " +
          totalAvailableStock +
          ", diminta " +
          remainingQtyToSell +
          ".",
      };
    }

    const usedBatches = [];

    for (const batch of productBatches) {
      if (remainingQtyToSell <= 0) {
        break;
      }

      const availableQty = Number(batch.qtyRemaining || 0);
      const takenQty = Math.min(availableQty, remainingQtyToSell);
      const cost = Number(batch.cost || 0);

      batch.qtyRemaining = availableQty - takenQty;
      remainingQtyToSell = remainingQtyToSell - takenQty;

      usedBatches.push({
        batchId: batch.id,
        batchCode: batch.batchCode,
        purchaseDate: batch.purchaseDate,
        qty: takenQty,
        cost: cost,
        totalCost: takenQty * cost,
      });
    }

    const totalCost = usedBatches.reduce(
      (total, batch) => total + batch.totalCost,
      0
    );

    const subtotal = Number(cartItem.price || 0) * saleQty;

    fifoResultItems.push({
      ...cartItem,
      qty: saleQty,
      qtyMultiplier: qtyMultiplier,
      fifoQty: fifoQtyToSell,
      subtotal: subtotal,
      fifoBatches: usedBatches,
      totalCost: totalCost,
      profit: subtotal - totalCost,
    });
  }

  return {
    success: true,
    updatedBatches: updatedBatches,
    items: fifoResultItems,
  };
}

function createStockBatchCode(existingBatches) {
  const now = new Date();

  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");

  const dateCode = String(year) + month + day;
  const prefix = "BATCH-" + dateCode + "-";

  const todayBatches = existingBatches.filter((batch) =>
    batch.batchCode.startsWith(prefix)
  );

  const nextNumber = todayBatches.length + 1;
  const sequence = String(nextNumber).padStart(4, "0");

  return prefix + sequence;
}

function escapeCsvValue(value) {
  const stringValue = String(value ?? "");
  const escapedValue = stringValue.replace(/"/g, '""');

  return '"' + escapedValue + '"';
}

function downloadCsvFile(filename, rows) {
  const csvContent = rows
    .map((row) => row.map(escapeCsvValue).join(","))
    .join("\n");

  const blob = new Blob([csvContent], {
    type: "text/csv;charset=utf-8;",
  });

  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");

  link.href = url;
  link.download = filename;
  link.click();

  URL.revokeObjectURL(url);
}

function formatWhatsAppNumber(phone) {
  if (!phone) {
    return "";
  }

  const cleanedPhone = String(phone).replace(/\D/g, "");

  if (!cleanedPhone) {
    return "";
  }

  if (cleanedPhone.startsWith("62")) {
    return "+" + cleanedPhone;
  }

  if (cleanedPhone.startsWith("0")) {
    return "+62" + cleanedPhone.slice(1);
  }

  return "+62" + cleanedPhone;
}

function mapSupabaseProduct(product) {
  return {
    id: product.id,
    name: product.name,
    category: product.category,
    price: Number(product.price || 0),
    cost: Number(product.cost || 0),
    unit: product.unit,
    active: product.active,
    // Kolom foto hanya ikut kalau ada di data (sebelum migrasi foto, kolomnya belum ada).
    ...("image_url" in product ? { imageUrl: product.image_url || null } : {}),
    ...("short_label" in product ? { shortLabel: product.short_label || "" } : {}),
    ...("barcode" in product ? { barcode: product.barcode || "" } : {}),
  };
}

// Foto produk kecil (lazy). Kalau belum ada foto / gagal dimuat: kotak warna + inisial.
function ProductPhoto({ product, className = "", size = "tile" }) {
  const [failedUrl, setFailedUrl] = useState(null);
  const imageUrl = product?.imageUrl || null;
  const showImage = imageUrl && failedUrl !== imageUrl;
  const classes = ["product-photo", "product-photo-" + size, className]
    .filter(Boolean)
    .join(" ");

  if (showImage) {
    return (
      <span className={classes}>
        <img
          src={imageUrl}
          alt={product?.name || "Foto produk"}
          loading="lazy"
          decoding="async"
          draggable="false"
          onError={() => setFailedUrl(imageUrl)}
        />
      </span>
    );
  }

  return (
    <span
      className={classes + " product-photo-fallback"}
      style={{ backgroundColor: productFallbackColor(product?.name) }}
      aria-hidden="true"
    >
      {productInitials(product?.name)}
    </span>
  );
}

// 20 produk paling sering terjual, dihitung dari transaksi yang sudah ada di HP/laptop.
function getBestSellerProductIds(transactions, limit = 20) {
  const counts = new Map();

  (transactions || []).forEach((transaction) => {
    if (!transaction || transaction.status === "cancelled") {
      return;
    }

    (transaction.items || []).forEach((item) => {
      const productId = item.productId ?? item.id;

      if (productId === null || productId === undefined) {
        return;
      }

      const key = String(productId);
      counts.set(key, (counts.get(key) || 0) + 1);
    });
  });

  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([productId]) => productId);
}

function mapSupabaseProductVariant(variant) {
  return {
    id: variant.id,
    productId: variant.product_id,
    name: variant.name,
    qtyMultiplier: Number(variant.qty_multiplier || 1),
    price: Number(variant.price || 0),
    active: variant.active,
  };
}

function mapSupabaseSettings(row) {
  if (!row) {
    return defaultSettings;
  }

  return {
    ...defaultSettings,

    storeName:
      row.store_name ||
      row.storeName ||
      defaultSettings.storeName,

    address:
      row.address ||
      "",

    phone:
      row.phone ||
      "",

    receiptNote:
      row.receipt_note ||
      row.receiptNote ||
      defaultSettings.receiptNote,

    lowStockThreshold: Number(
      row.low_stock_threshold ||
        row.lowStockThreshold ||
        defaultSettings.lowStockThreshold
    ),

    autoLoadSupabase:
      row.auto_load_supabase ??
      row.autoLoadSupabase ??
      true,
  };
}

function mapSupabaseStockBatch(batch) {
  return {
    id: batch.id,
    productId: batch.product_id,
    batchCode: batch.batch_code,
    purchaseDate: batch.purchase_date,
    qtyInitial: Number(batch.qty_initial || 0),
    qtyRemaining: Number(batch.qty_remaining || 0),
    cost: Number(batch.cost || 0),
  };
}

function mapSupabaseCashierClosing(closing) {
  return {
    id: closing.id,
    cashierSessionId: closing.cashier_session_id,
    openedAt: closing.opened_at,
    closedAt: closing.closed_at,
    openingCash: Number(closing.opening_cash || 0),
    salesTotal: Number(closing.sales_total || 0),
    cashInTotal: Number(closing.cash_in_total || 0),
    cashOutTotal: Number(closing.cash_out_total || 0),
    discountTotal: Number(closing.discount_total || 0),
    profitTotal: Number(closing.profit_total || 0),
    transactionCount: Number(closing.transaction_count || 0),
    estimatedClosingCash: Number(closing.estimated_closing_cash || 0),
    actualClosingCash: Number(closing.actual_closing_cash || 0),
    difference: Number(closing.difference || 0),
    status: closing.status || "Belum dicek",
  };
}

function mapSupabaseCashierSession(session) {
  return {
    id: session.id,
    isOpen: session.is_open === true,
    openedAt: session.opened_at,
    closedAt: session.closed_at,
    openingCash: Number(session.opening_cash || 0),
    cashIn: [],
    cashOut: [],
  };
}

function mapSupabaseCashFlow(cashFlow) {
  return {
    id: cashFlow.id,
    cashierSessionId: cashFlow.cashier_session_id,
    type: cashFlow.type,
    note: cashFlow.note,
    amount: Number(cashFlow.amount || 0),
    createdAt: cashFlow.created_at,
  };
}

function isActiveSalesTransaction(transaction) {
  return transaction && transaction.status !== "cancelled";
}

// Jam header terisolasi: dulu state jam di App membuat SELURUH aplikasi
// (termasuk modal form stok dengan ratusan opsi produk) render ulang tiap
// detik, sehingga ketikan di kolom mana pun kadang hilang/tertahan.
function ClockPill() {
  const [currentTime, setCurrentTime] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setCurrentTime(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);
  const label = currentTime.toLocaleString("id-ID", {
    weekday: "long",
    day: "2-digit",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZone: "Asia/Jakarta",
  });
  return <div className="date-pill">{label}</div>;
}

// Konfirmasi tersimpan tanpa alert yang memblokir kasir (pola gerak UI
// 21 Des 2026): toast singkat di bawah layar, hilang sendiri. Kegagalan
// sinkron ke Supabase tetap memakai alert supaya tidak terlewat.
function showTtmToast(message) {
  window.dispatchEvent(
    new CustomEvent("ttm:toast", { detail: { message: String(message) } })
  );
}

// Sorot baris yang baru disimpan (produk / batch stok) supaya jelas baris
// mana yang berubah. Kelas dilepas lagi; tidak mengubah data apa pun.
function markSavedRow(savedKey) {
  window.setTimeout(() => {
    const row = document.querySelector(
      '[data-saved-key="' + savedKey + '"]'
    );
    if (!row) return;
    row.classList.remove("row-just-saved");
    void row.offsetWidth;
    row.classList.add("row-just-saved");
    row.scrollIntoView({ block: "nearest" });
    window.setTimeout(() => row.classList.remove("row-just-saved"), 1700);
  }, 60);
}

function App() {
  const [activePage, setActivePage] = useState("cashier");
  const [updateAvailable, setUpdateAvailable] = useState(false);
  useEffect(() => {
    let cancelled = false;
    async function checkVersion() {
      try {
        const response = await fetch("/version.json?t=" + Date.now(), { cache: "no-store" });
        if (!response.ok) return;
        const data = await response.json();
        if (!cancelled && data.version && String(data.version) !== String(__APP_VERSION__)) {
          setUpdateAvailable(true);
        }
      } catch {}
    }
    checkVersion();
    const timer = setInterval(checkVersion, 60000);
    const onVisible = () => { if (document.visibilityState === "visible") checkVersion(); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", checkVersion);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", checkVersion);
    };
  }, []);
  const [theme, setTheme] = useState(() => {
    try { return localStorage.getItem("ttm_theme") === "dark" ? "dark" : "light"; } catch { return "light"; }
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem("ttm_theme", theme); } catch {}
  }, [theme]);
  const toggleTheme = (event) => {
    const next = theme === "dark" ? "light" : "dark";
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduce || typeof document.startViewTransition !== "function") { setTheme(next); return; }
    const rect = event.currentTarget.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    document.documentElement.classList.add("theme-transitioning");
    const transition = document.startViewTransition(() => flushSync(() => setTheme(next)));
    transition.ready.then(() => {
      document.documentElement.animate(
        { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
        { duration: 620, easing: "cubic-bezier(.22,.61,.36,1)", pseudoElement: "::view-transition-new(root)" }
      );
    }).catch(() => {});
    transition.finished.finally(() => document.documentElement.classList.remove("theme-transitioning"));
  };

  // Transisi pindah halaman smooth (permintaan Galang 17 Des 2026):
  // View Transitions API bila tersedia, hormati prefers-reduced-motion,
  // fallback ganti halaman langsung + animasi mount CSS di ui-revisi-penuh.css.
  const navigateToPage = (pageId) => {
    if (pageId === activePage) return;
    const reduceMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduceMotion || typeof document.startViewTransition !== "function") {
      setActivePage(pageId);
      return;
    }
    document.startViewTransition(() => {
      flushSync(() => setActivePage(pageId));
    });
  };
  const [isOnline, setIsOnline] = useState(navigator.onLine);

  // Toast konfirmasi singkat (lihat showTtmToast). Maksimal 3 bertumpuk,
  // hilang sendiri dalam 2,6 detik, tidak menangkap klik/ketikan.
  const [ttmToasts, setTtmToasts] = useState([]);
  useEffect(() => {
    const onToast = (event) => {
      const id = Date.now() + Math.random();
      const message = event.detail?.message || "";
      if (!message) return;
      setTtmToasts((current) => [...current.slice(-2), { id, message }]);
      window.setTimeout(
        () =>
          setTtmToasts((current) =>
            current.filter((toast) => toast.id !== id)
          ),
        2600
      );
    };
    window.addEventListener("ttm:toast", onToast);
    return () => window.removeEventListener("ttm:toast", onToast);
  }, []);

  // Penjaga fokus global: berlaku di semua halaman, termasuk form stok.
  // Tanpa ini, sesudah jendela kehilangan fokus keyboard (mis. Electron
  // sesudah alert/modal), klik kolom Qty/Harga tidak menerima ketikan
  // sampai pengguna mengetik di aplikasi lain lalu kembali.
  useEffect(() => {
    const guard = createFocusGuard({
      getFallback: () => null,
      isModalOpen: () => false,
    });
    return guard.attach();
  }, []);

  const [isUnlocked, setIsUnlocked] = useState(false);
  const [selectedLoginRole, setSelectedLoginRole] = useState("cashier");
  const [loginPin, setLoginPin] = useState("");
  const [currentProfile, setCurrentProfile] = useState(null);
  const [isAuthLoading, setIsAuthLoading] = useState(false);
  const [supabaseStatus, setSupabaseStatus] = useState("idle");
  const [products, setProducts] = useState(() => {
    const savedProducts = localStorage.getItem(PRODUCTS_STORAGE_KEY);

  if (!savedProducts) {
  return [];
}

try {
  return JSON.parse(savedProducts);
} catch {
  return [];
}
  });
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const [isSidebarExpanded, setIsSidebarExpanded] = useState(
    () => localStorage.getItem("ttm-sidebar-expanded") === "1"
  );
  const toggleSidebarExpanded = () => {
    setIsSidebarExpanded((prev) => {
      localStorage.setItem("ttm-sidebar-expanded", prev ? "0" : "1");
      return !prev;
    });
  };

  const [productVariants, setProductVariants] = useState(() => {
  const savedVariants = localStorage.getItem(PRODUCT_VARIANTS_STORAGE_KEY);

  if (!savedVariants) {
  return [];
}

try {
  return JSON.parse(savedVariants);
} catch {
  return [];
}
});

  const [settings, setSettings] = useState(() => {
  const savedSettings = localStorage.getItem(SETTINGS_STORAGE_KEY);

  if (!savedSettings) {
    return defaultSettings;
  }

  try {
    return {
      ...defaultSettings,
      ...JSON.parse(savedSettings),
    };
  } catch {
    return defaultSettings;
  }
});

  const [stockBatches, setStockBatches] = useState(() => {
  const savedStockBatches = localStorage.getItem(STOCK_BATCHES_STORAGE_KEY);

  if (!savedStockBatches) {
  return [];
}

try {
  return JSON.parse(savedStockBatches);
} catch {
  return [];
}
});

  const [transactions, setTransactions] = useState(() => {
    const savedTransactions = localStorage.getItem(TRANSACTIONS_STORAGE_KEY);

    if (!savedTransactions) { 
      return []; 
    }

    try {
      return JSON.parse(savedTransactions);
    } catch {
      return [];
    }
});

  const transactionsRef = useRef(transactions);
  const syncInFlightRef = useRef(false);
  const historyLoadInFlightRef = useRef(false);
  const olderHistoryLoadedThisSessionRef = useRef(false);

  useEffect(() => {
    transactionsRef.current = transactions;
  }, [transactions]);

  const unsyncedTransactionCount = transactions.filter(
  (transaction) =>
    transaction.syncStatus === "failed" || transaction.syncStatus === "pending"
).length;

  const currentRole = currentProfile ? currentProfile.role : "cashier";

  const menus = [
  { id: "dashboard", label: "Dashboard", group: "Utama", icon: LayoutDashboard, roles: ["admin", "cashier"] },
  { id: "cashier", label: "Kasir", group: "Utama", icon: ShoppingCart, roles: ["admin", "cashier"] },
  { id: "products", label: "Produk", group: "Kelola", icon: Package, roles: ["admin"] },
  { id: "inventory", label: "Stok", group: "Kelola", icon: Boxes, roles: ["admin"] },
  { id: "transactions", label: "Riwayat", group: "Pantau", icon: History, badge: unsyncedTransactionCount, roles: ["admin", "cashier"] },
  { id: "debts", label: "Hutang", group: "Pantau", icon: History, roles: ["admin", "cashier"] },
  { id: "reports", label: "Laporan", group: "Pantau", icon: BarChart3, roles: ["admin"] },
  { id: "settings", label: "Pengaturan", group: "Sistem", icon: Settings, roles: ["admin"] },
].filter((menu) => menu.roles.includes(currentRole));
  const menuGroups = [...new Set(menus.map((m) => m.group))];

  const activeMenu = menus.find((menu) => menu.id === activePage);
  const pageTitle = activeMenu ? activeMenu.label : "Kasir";


  const supabaseStatusLabel =
  supabaseStatus === "connected"
    ? "Supabase Terhubung"
    : supabaseStatus === "checking"
      ? "Cek Supabase..."
      : supabaseStatus === "failed"
        ? "Supabase Gagal"
        : "Supabase Belum Dites";

  const autoSyncLabel =
  unsyncedTransactionCount > 0
    ? "Auto Sync: " + unsyncedTransactionCount + " menunggu"
    : "Auto Sync Aktif";

const [cashierSession, setCashierSession] = useState({
  id: null,
  isOpen: false,
  openedAt: null,
  closedAt: null,
  openingCash: 0,
  cashIn: [],
  cashOut: [],
});
const [isCloseCashierPreviewOpen, setIsCloseCashierPreviewOpen] = useState(false);
const [actualClosingCash, setActualClosingCash] = useState("");
const [cashFlowModalType, setCashFlowModalType] = useState(null);
const [cashFlowNote, setCashFlowNote] = useState("");
const [cashFlowAmount, setCashFlowAmount] = useState("");
const [isOpenCashierModalOpen, setIsOpenCashierModalOpen] = useState(false);
const [openingCashInput, setOpeningCashInput] = useState("");
const [cashierClosings, setCashierClosings] = useState(() => {
  const savedClosings = localStorage.getItem(CASHIER_CLOSINGS_STORAGE_KEY);

  if (!savedClosings) {
    return [];
  }

  try {
    return JSON.parse(savedClosings);
  } catch {
    return [];
  }
});

useEffect(() => {
  if (!isMobileSidebarOpen) return;

  const handleEscape = (event) => {
    if (event.key === "Escape") {
      setIsMobileSidebarOpen(false);
    }
  };

  document.body.classList.add("mobile-sidebar-open");
  window.addEventListener("keydown", handleEscape);

  return () => {
    document.body.classList.remove("mobile-sidebar-open");
    window.removeEventListener("keydown", handleEscape);
  };
}, [isMobileSidebarOpen]);

useEffect(() => {
  setIsMobileSidebarOpen(false);
}, [activePage]);

  // Simpan riwayat ke browser dengan jeda singkat (JSON ribuan transaksi berat
  // kalau ditulis ulang tiap perubahan). Saat tab ditutup/disembunyikan langsung disimpan.
  const pendingTransactionsPersistRef = useRef(null);

  useEffect(() => {
    pendingTransactionsPersistRef.current = transactions;
    const timer = setTimeout(() => {
      if (pendingTransactionsPersistRef.current) {
        persistTransactionsToStorage(pendingTransactionsPersistRef.current);
        pendingTransactionsPersistRef.current = null;
      }
    }, 800);

    return () => clearTimeout(timer);
  }, [transactions]);

  useEffect(() => {
    function flushTransactionsPersist() {
      if (pendingTransactionsPersistRef.current) {
        persistTransactionsToStorage(pendingTransactionsPersistRef.current);
        pendingTransactionsPersistRef.current = null;
      }
    }

    function handleVisibility() {
      if (document.visibilityState === "hidden") {
        flushTransactionsPersist();
      }
    }

    window.addEventListener("pagehide", flushTransactionsPersist);
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      window.removeEventListener("pagehide", flushTransactionsPersist);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, []);

  useEffect(() => {
  localStorage.setItem(
    STOCK_BATCHES_STORAGE_KEY,
    JSON.stringify(stockBatches)
  );
}, [stockBatches]);

useEffect(() => {
  localStorage.setItem(
    PRODUCTS_STORAGE_KEY,
    JSON.stringify(products)
  );
}, [products]);

useEffect(() => {
  localStorage.setItem(
    PRODUCT_VARIANTS_STORAGE_KEY,
    JSON.stringify(productVariants)
  );
}, [productVariants]);

useEffect(() => {
  localStorage.setItem(
    SETTINGS_STORAGE_KEY,
    JSON.stringify(settings)
  );
}, [settings]);

useEffect(() => {
  if (isUnlocked === true && settings.autoLoadSupabase === true) {
    loadAllDataFromSupabaseSilently();
  }
}, [isUnlocked]);

useEffect(() => {
  if (isUnlocked !== true) {
    return;
  }

  // Hemat kuota: tidak lagi unduh ulang semua data tiap 30 detik.
  // Cek data baru tiap 5 menit, hanya saat aplikasi sedang terlihat di layar.
  function refreshIfStale() {
    if (document.visibilityState === "hidden") {
      return;
    }

    const lastSyncAt = Number(readSyncState().lastSyncAt || 0);

    if (Date.now() - lastSyncAt >= SYNC_FOCUS_MIN_GAP_MS) {
      loadAllDataFromSupabaseSilently();
    }
  }

  window.addEventListener("focus", refreshIfStale);
  document.addEventListener("visibilitychange", refreshIfStale);

  const refreshInterval = setInterval(() => {
    if (document.visibilityState !== "hidden") {
      loadAllDataFromSupabaseSilently();
    }
  }, SYNC_POLL_INTERVAL_MS);

  return () => {
    window.removeEventListener("focus", refreshIfStale);
    document.removeEventListener("visibilitychange", refreshIfStale);
    clearInterval(refreshInterval);
  };
}, [isUnlocked]);

useEffect(() => {
  // Riwayat lama baru diunduh (sekali) saat halaman Riwayat/Laporan dibuka.
  if (isUnlocked === true && (activePage === "transactions" || activePage === "reports" || activePage === "debts")) {
    loadOlderTransactionHistoryOnce();
  }
}, [isUnlocked, activePage]);

useEffect(() => {
  function handleOnline() {
    setIsOnline(true);
    retryFailedTransactionSync(false);
  }

  function handleOffline() {
    setIsOnline(false);
  }

  window.addEventListener("online", handleOnline);
  window.addEventListener("offline", handleOffline);

  return () => {
    window.removeEventListener("online", handleOnline);
    window.removeEventListener("offline", handleOffline);
  };
}, [transactions, stockBatches]);

useEffect(() => {
  if (menus.length === 0) {
    return;
  }

  const canAccessCurrentPage = menus.some((menu) => menu.id === activePage);

  if (canAccessCurrentPage === false) {
    setActivePage("cashier");
  }
}, [currentRole, activePage]);

useEffect(() => {
  localStorage.setItem(
    CASHIER_CLOSINGS_STORAGE_KEY,
    JSON.stringify(cashierClosings)
  );
}, [cashierClosings]);

async function submitLogin(event) {
  event.preventDefault();

  const loginUser = pinLoginUsers[selectedLoginRole];

  if (!loginUser) {
    alert("Pilih user login terlebih dahulu.");
    return;
  }

  if (!loginUser.email || !loginUser.password || !loginUser.pin) {
    alert("Konfigurasi login PIN belum lengkap. Cek file .env.local.");
    return;
  }

  if (!loginPin.trim()) {
    alert("PIN wajib diisi.");
    return;
  }

  if (loginPin.trim() !== loginUser.pin) {
    alert("PIN salah.");
    setLoginPin("");
    return;
  }

  setIsAuthLoading(true);

  const { data, error } = await supabase.auth.signInWithPassword({
    email: loginUser.email,
    password: loginUser.password,
  });

  if (error) {
    setIsAuthLoading(false);
    alert("Login gagal: " + error.message);
    return;
  }

  try {
    const profile = await fetchCurrentProfileFromSupabase(data.user.id);

    if (profile.active !== true) {
      await supabase.auth.signOut();
      setIsAuthLoading(false);
      alert("Akun ini tidak aktif.");
      return;
    }

    if (profile.role !== selectedLoginRole) {
      await supabase.auth.signOut();
      setIsAuthLoading(false);
      setLoginPin("");
      alert("Role akun tidak sesuai dengan tombol login yang dipilih.");
      return;
    }

    setCurrentProfile(profile);
    setIsUnlocked(true);
    setLoginPin("");

    if (profile.role === "admin") {
      setActivePage("dashboard");
    } else {
      setActivePage("dashboard");
    }
  } catch (profileError) {
    await supabase.auth.signOut();
    alert("Gagal membaca role user: " + profileError.message);
  }

  setIsAuthLoading(false);
}

function reduceProductStock(cartItems) {
  setProducts((currentProducts) =>
    currentProducts.map((product) => {
      const soldItem = cartItems.find((item) => item.id === product.id);

      if (!soldItem) {
        return product;
      }

      return {
        ...product,
        stock: Math.max(Number(product.stock || 0) - Number(soldItem.qty || 0), 0),
      };
    })
  );
}

function clearTransactions() {
  const confirmClear = window.confirm(
    "Hapus riwayat transaksi lokal di browser ini? Stok FIFO, produk, varian, pengaturan, dan data Supabase tidak akan dihapus."
  );

  if (confirmClear === false) {
    return;
  }

  setTransactions([]);
  localStorage.removeItem(TRANSACTIONS_STORAGE_KEY);

  // Sinkron berikutnya memuat ulang transaksi terbaru dari database online
  // (seperti sebelumnya), riwayat lama dimuat lagi saat Riwayat/Laporan dibuka.
  const syncState = readSyncState();
  writeSyncState({
    ...syncState,
    initialized: false,
    fullHistoryLoaded: false,
    transactionsLoadedFrom: null,
  });

  alert("Riwayat transaksi lokal berhasil dihapus. Stok dan data produk tetap aman.");
}

async function addProduct(newProduct) {
  setProducts((currentProducts) => [
    ...currentProducts,
    newProduct,
  ]);

  try {
    await createProductInSupabase(newProduct);
  } catch (error) {
    console.error(error);
    alert("Produk tersimpan lokal, tapi gagal masuk Supabase: " + error.message);
  }
}

async function updateProduct(updatedProduct) {
  setProducts((currentProducts) =>
    currentProducts.map((product) =>
      product.id === updatedProduct.id ? updatedProduct : product
    )
  );

  try {
    await updateProductInSupabase(updatedProduct);
  } catch (error) {
    console.error(error);
    alert("Produk tersimpan lokal, tapi gagal update Supabase: " + error.message);
  }
}

async function deactivateProduct(productId) {
  const confirmDeactivate = window.confirm(
    "Nonaktifkan produk ini? Produk tidak akan muncul di kasir."
  );

  if (confirmDeactivate === false) {
    return;
  }

  const productToUpdate = products.find((product) => product.id === productId);

  if (!productToUpdate) {
    return;
  }

  const updatedProduct = {
    ...productToUpdate,
    active: false,
  };

  setProducts((currentProducts) =>
    currentProducts.map((product) =>
      product.id === productId ? updatedProduct : product
    )
  );

  try {
    await updateProductInSupabase(updatedProduct);
  } catch (error) {
    console.error(error);
    alert("Produk dinonaktifkan lokal, tapi gagal update Supabase: " + error.message);
  }
}

async function activateProduct(productId) {
  const productToUpdate = products.find((product) => product.id === productId);

  if (!productToUpdate) {
    return;
  }

  const updatedProduct = {
    ...productToUpdate,
    active: true,
  };

  setProducts((currentProducts) =>
    currentProducts.map((product) =>
      product.id === productId ? updatedProduct : product
    )
  );

  try {
    await updateProductInSupabase(updatedProduct);
  } catch (error) {
    console.error(error);
    alert("Produk diaktifkan lokal, tapi gagal update Supabase: " + error.message);
  }
}

async function addProductVariant(newVariant) {
  setProductVariants((currentVariants) => [
    ...currentVariants,
    newVariant,
  ]);

  try {
    await createProductVariantInSupabase(newVariant);
  } catch (error) {
    console.error(error);
    alert("Varian tersimpan lokal, tapi gagal masuk Supabase: " + error.message);
  }
}

async function updateProductVariant(updatedVariant) {
  setProductVariants((currentVariants) =>
    currentVariants.map((variant) =>
      variant.id === updatedVariant.id ? updatedVariant : variant
    )
  );

  try {
    await updateProductVariantInSupabase(updatedVariant);
  } catch (error) {
    console.error(error);
    alert("Varian tersimpan lokal, tapi gagal update Supabase: " + error.message);
  }
}

async function deactivateProductVariant(variantId) {
  const confirmDeactivate = window.confirm(
    "Nonaktifkan varian ini? Varian tidak akan muncul di kasir."
  );

  if (confirmDeactivate === false) {
    return;
  }

  const variantToUpdate = productVariants.find(
    (variant) => variant.id === variantId
  );

  if (!variantToUpdate) {
    return;
  }

  const updatedVariant = {
    ...variantToUpdate,
    active: false,
  };

  setProductVariants((currentVariants) =>
    currentVariants.map((variant) =>
      variant.id === variantId ? updatedVariant : variant
    )
  );

  try {
    await updateProductVariantInSupabase(updatedVariant);
  } catch (error) {
    console.error(error);
    alert("Varian dinonaktifkan lokal, tapi gagal update Supabase: " + error.message);
  }
}

async function activateProductVariant(variantId) {
  const variantToUpdate = productVariants.find(
    (variant) => variant.id === variantId
  );

  if (!variantToUpdate) {
    return;
  }

  const updatedVariant = {
    ...variantToUpdate,
    active: true,
  };

  setProductVariants((currentVariants) =>
    currentVariants.map((variant) =>
      variant.id === variantId ? updatedVariant : variant
    )
  );

  try {
    await updateProductVariantInSupabase(updatedVariant);
  } catch (error) {
    console.error(error);
    alert("Varian diaktifkan lokal, tapi gagal update Supabase: " + error.message);
  }
}

async function addStockBatch(newBatch) {
  setStockBatches((currentBatches) => [
    ...currentBatches,
    newBatch,
  ]);

  try {
    await createStockBatchInSupabase(newBatch);
  } catch (error) {
    console.error(error);
    alert("Batch stok tersimpan lokal, tapi gagal masuk Supabase: " + error.message);
  }
}

function mapSupabaseTransaction(transaction) {
  const items = (transaction.transaction_items || []).map((item) => ({
    cartItemId:
      String(item.product_id || item.id) +
      "-" +
      (item.variant_id ? "variant-" + item.variant_id : "default"),
    id: item.product_id,
    productId: item.product_id,
    variantId: item.variant_id,
    name: item.name,
    productName: item.product_name,
    variantName: item.variant_name,
    category: item.category,
    unit: item.unit,
    qty: Number(item.qty || 0),
    qtyMultiplier: Number(item.qty_multiplier || 1),
    fifoQty: Number(item.fifo_qty || 0),
    price: Number(item.price || 0),
    subtotal: Number(item.subtotal || 0),
    totalCost: Number(item.total_cost || 0),
    profit: Number(item.profit || 0),
    fifoBatches: (item.transaction_item_batches || []).map((batch) => ({
      batchId: batch.stock_batch_id,
      batchCode: batch.batch_code,
      purchaseDate: batch.purchase_date,
      qty: Number(batch.qty || 0),
      cost: Number(batch.cost || 0),
      totalCost: Number(batch.total_cost || 0),
    })),
  }));

  return {
  id: transaction.id,
  code: transaction.code,
  date: transaction.transaction_date,
  items: items,
  subtotal: Number(transaction.subtotal || 0),
  discount: Number(transaction.discount || 0),
  total: Number(transaction.total || 0),
  cashReceived: Number(transaction.cash_received || 0),
  change: Number(transaction.change_amount || 0),
  paymentMethod: transaction.payment_method || "Cash",
  profit: Number(transaction.profit || 0),

  status: transaction.status || "completed",

originalSubtotal: Number(transaction.original_subtotal || transaction.subtotal || 0),
originalDiscount: Number(transaction.original_discount || transaction.discount || 0),
originalTotal: Number(transaction.original_total || transaction.total || 0),
originalProfit: Number(transaction.original_profit || transaction.profit || 0),

cancelReason: transaction.cancel_reason || "",
cancelledAt: transaction.cancelled_at || "",
cancelledBy: transaction.cancelled_by || "",

  cashierName: transaction.cashier_name || "",
  cashierRole: transaction.cashier_role || "",
  paymentStatus: transaction.payment_status || "paid",
  paidAmount: Number(transaction.paid_amount || transaction.cash_received || 0),
  debtAmount: Number(transaction.debt_amount || 0),
  customerName: transaction.customer_name || "",
  customerPhone: transaction.customer_phone || "",
  debtNote: transaction.debt_note || "",
  dueDate: transaction.due_date || "",
  syncStatus: "synced"
};
}

function applyUnsyncedTransactionsToStockBatches(stockBatches, localTransactions) {
  const updatedBatches = stockBatches.map((batch) => ({ ...batch }));

  const unsyncedTransactions = localTransactions.filter(
    (transaction) =>
      transaction.syncStatus === "failed" || transaction.syncStatus === "pending"
  );

  unsyncedTransactions.forEach((transaction) => {
    transaction.items.forEach((item) => {
      if (!Array.isArray(item.fifoBatches)) {
        return;
      }

      item.fifoBatches.forEach((fifoBatch) => {
        const batchIndex = updatedBatches.findIndex(
          (batch) => batch.id === fifoBatch.batchId
        );

        if (batchIndex === -1) {
          return;
        }

        const currentQty = Number(updatedBatches[batchIndex].qtyRemaining || 0);
        const usedQty = Number(fifoBatch.qty || 0);

        updatedBatches[batchIndex] = {
          ...updatedBatches[batchIndex],
          qtyRemaining: Math.max(0, currentQty - usedQty),
        };
      });
    });
  });

  return updatedBatches;
}

async function addTransaction(transaction, updatedBatches) {
  const localTransaction = {
    ...transaction,
    syncStatus: "pending",
  };

  setTransactions((currentTransactions) => [
    localTransaction,
    ...currentTransactions,
  ]);

  setStockBatches(updatedBatches);

  try {
    await createTransactionInSupabase(transaction, updatedBatches);
    await updateUsedStockBatchesInSupabase(transaction, updatedBatches);

    setTransactions((currentTransactions) =>
      currentTransactions.map((currentTransaction) =>
        currentTransaction.id === transaction.id
          ? {
              ...currentTransaction,
              syncStatus: "synced",
            }
          : currentTransaction
      )
    );
  } catch (error) {
    console.error(error);

    setTransactions((currentTransactions) =>
      currentTransactions.map((currentTransaction) =>
        currentTransaction.id === transaction.id
          ? {
              ...currentTransaction,
              syncStatus: "failed",
              syncError: error.message,
            }
          : currentTransaction
      )
    );

    alert(
      "Transaksi tersimpan lokal, tapi gagal sinkron ke Supabase: " +
        error.message
    );
  }
}

function restoreStockFromCancelledTransaction(transaction, currentStockBatches) {
  const restoredBatches = currentStockBatches.map((batch) => ({ ...batch }));

  transaction.items.forEach((item) => {
    if (!Array.isArray(item.fifoBatches)) {
      return;
    }

    item.fifoBatches.forEach((fifoBatch) => {
      const batchIndex = restoredBatches.findIndex(
        (batch) => Number(batch.id) === Number(fifoBatch.batchId)
      );

      if (batchIndex === -1) {
        return;
      }

      restoredBatches[batchIndex] = {
        ...restoredBatches[batchIndex],
        qtyRemaining:
          Number(restoredBatches[batchIndex].qtyRemaining || 0) +
          Number(fifoBatch.qty || 0),
      };
    });
  });

  return restoredBatches;
}

async function cancelTransaction(transaction, reason) {
  if (currentRole !== "admin") {
    alert("Hanya admin yang bisa membatalkan transaksi.");
    return false;
  }

  if (!transaction) {
    alert("Transaksi tidak ditemukan.");
    return false;
  }

  if (transaction.status === "cancelled") {
    alert("Transaksi ini sudah dibatalkan.");
    return false;
  }

  const cleanReason = String(reason || "").trim();

  if (!cleanReason) {
    alert("Alasan pembatalan wajib diisi.");
    return false;
  }

  const confirmCancel = window.confirm(
    "Batalkan transaksi " +
      transaction.code +
      "?\n\nStok FIFO akan dikembalikan dan omzet transaksi ini tidak dihitung."
  );

  if (confirmCancel === false) {
    return false;
  }

  const cancelledAt = new Date().toISOString();
  const cancelledBy =
    currentProfile?.name ||
    currentProfile?.email ||
    currentProfile?.role ||
    "Admin";

  const cancelledTransaction = {
    ...transaction,

    status: "cancelled",

    originalSubtotal: Number(transaction.originalSubtotal ?? transaction.subtotal ?? 0),
    originalDiscount: Number(transaction.originalDiscount ?? transaction.discount ?? 0),
    originalTotal: Number(transaction.originalTotal ?? transaction.total ?? 0),
    originalProfit: Number(transaction.originalProfit ?? transaction.profit ?? 0),

    subtotal: 0,
    discount: 0,
    total: 0,
    cashReceived: 0,
    change: 0,
    profit: 0,

    paymentStatus: "cancelled",
    cancelReason: cleanReason,
    cancelledAt: cancelledAt,
    cancelledBy: cancelledBy,
    syncStatus: "pending",
    syncError: "",
  };

  const restoredBatches = restoreStockFromCancelledTransaction(
    transaction,
    stockBatches
  );

  setTransactions((currentTransactions) =>
    currentTransactions.map((currentTransaction) =>
      currentTransaction.code === transaction.code
        ? cancelledTransaction
        : currentTransaction
    )
  );

  setStockBatches(restoredBatches);

  try {
    await cancelTransactionInSupabase(cancelledTransaction);
    await updateStockBatchesInSupabase(restoredBatches);

    setTransactions((currentTransactions) =>
      currentTransactions.map((currentTransaction) =>
        currentTransaction.code === transaction.code
          ? {
              ...cancelledTransaction,
              syncStatus: "synced",
              syncError: "",
            }
          : currentTransaction
      )
    );

    alert("Transaksi berhasil dibatalkan dan stok FIFO sudah dikembalikan.");
    return true;
  } catch (error) {
    console.error(error);

    setTransactions((currentTransactions) =>
      currentTransactions.map((currentTransaction) =>
        currentTransaction.code === transaction.code
          ? {
              ...cancelledTransaction,
              syncStatus: "failed",
              syncError: error.message,
            }
          : currentTransaction
      )
    );

    alert(
      "Transaksi dibatalkan lokal, tapi gagal sinkron ke Supabase: " +
        error.message
    );

    return true;
  }
}

async function testSupabaseConnection() {
  setSupabaseStatus("checking");

  try {
    const supabaseProducts = await fetchProductsFromSupabase();
    const supabaseProductVariants = await fetchProductVariantsFromSupabase();
    const supabaseStockBatches = await fetchStockBatchesFromSupabase();
    const supabaseSettings = await fetchStoreSettingsFromSupabase();

    setSupabaseStatus("connected");

    alert(
      "Supabase terkoneksi.\n\n" +
        "Products: " +
        supabaseProducts.length +
        "\nVariants: " +
        supabaseProductVariants.length +
        "\nStock Batches: " +
        supabaseStockBatches.length +
        "\nSettings: " +
        (supabaseSettings ? "ada" : "tidak ada")
    );
  } catch (error) {
    console.error(error);
    setSupabaseStatus("failed");
    alert("Gagal konek ke Supabase: " + error.message);
  }
}

// ---------------------------------------------------------------------------
// Sinkron hemat kuota.
// Dulu: SEMUA produk, stok dan SELURUH riwayat transaksi diunduh ulang tiap
// 30 detik + tiap tab difokuskan  ->  kuota egress Supabase gratis jebol.
// Sekarang:
//  - muat awal hanya transaksi INITIAL_TRANSACTION_DAYS hari terakhir;
//  - riwayat lama diunduh SEKALI per perangkat saat halaman Riwayat/Laporan
//    dibuka, lalu disimpan di browser (localStorage);
//  - setelah itu hanya baris yang baru/berubah (kolom updated_at) yang diambil,
//    paling sering tiap 5 menit dan hanya saat aplikasi sedang dibuka.
// ---------------------------------------------------------------------------
async function loadAllDataFromSupabaseSilently({ force = false } = {}) {
  if (syncInFlightRef.current) {
    return;
  }

  syncInFlightRef.current = true;

  try {
    const syncState = readSyncState();
    const isFirstSync = force || syncState.initialized !== true;
    const cursors = isFirstSync ? {} : { ...syncState.cursors };
    const nowIso = new Date().toISOString();

    const initialFromDate = new Date(
      Date.now() - INITIAL_TRANSACTION_DAYS * 24 * 60 * 60 * 1000
    ).toISOString();

    // Rentang transaksi yang dimuat saat sinkron penuh:
    // tombol "Refresh" manual pada perangkat yang sudah punya riwayat lengkap
    // memuat ulang semuanya; selain itu cukup INITIAL_TRANSACTION_DAYS hari.
    const fullReloadFromDate =
      force && syncState.fullHistoryLoaded === true ? null : initialFromDate;

    // Perangkat/database baru: buang cache transaksi tersinkron yang lama.
    // Refresh manual: pertahankan cache riwayat yang lebih tua dari rentang muat.
    const replaceFrom =
      syncState.initialized !== true ? null : fullReloadFromDate;

    const supabaseProducts = await fetchProductsFromSupabase(
      sinceWithOverlap(cursors.products)
    );
    const supabaseProductVariants = await fetchProductVariantsFromSupabase(
      sinceWithOverlap(cursors.productVariants)
    );
    const supabaseStockBatches = await fetchStockBatchesFromSupabase(
      sinceWithOverlap(cursors.stockBatches)
    );
    const supabaseSettings = await fetchStoreSettingsFromSupabase();
    const supabaseTransactions = isFirstSync
      ? await fetchTransactionsFromSupabase({ fromDate: fullReloadFromDate })
      : await fetchTransactionsFromSupabase({
          since: sinceWithOverlap(cursors.transactions),
        });
    const supabaseCashierClosings = await fetchCashierClosingsFromSupabase(
      sinceWithOverlap(cursors.cashierClosings)
    );
    const supabaseOpenSession = await fetchOpenCashierSessionFromSupabase();

    const mappedProducts = supabaseProducts.map(mapSupabaseProduct);
    const mappedVariants = supabaseProductVariants.map(mapSupabaseProductVariant);
    const mappedTransactions = supabaseTransactions.map(mapSupabaseTransaction);
    const mappedClosings = supabaseCashierClosings.map(mapSupabaseCashierClosing);

    if (isFirstSync) {
      setProducts(sortProductsByName(mappedProducts));
      setProductVariants(mappedVariants);
      setCashierClosings(sortClosings(mappedClosings));
    } else {
      if (mappedProducts.length > 0) {
        setProducts((current) =>
          sortProductsByName(mergeRowsById(current, mappedProducts))
        );
      }

      if (mappedVariants.length > 0) {
        setProductVariants((current) =>
          mergeRowsById(current, mappedVariants).sort(
            (a, b) => Number(a.id) - Number(b.id)
          )
        );
      }

      if (mappedClosings.length > 0) {
        setCashierClosings((current) =>
          sortClosings(mergeRowsById(current, mappedClosings))
        );
      }
    }

    setTransactions((currentTransactions) =>
      mergeTransactionsFromSupabase(currentTransactions, mappedTransactions, {
        replaceFrom: isFirstSync ? replaceFrom : undefined,
      })
    );

    if (supabaseOpenSession) {
      const supabaseCashFlows = await fetchCashFlowsBySessionFromSupabase(
        supabaseOpenSession.id
      );

      const mappedCashFlows = supabaseCashFlows.map(mapSupabaseCashFlow);

      setCashierSession({
        ...mapSupabaseCashierSession(supabaseOpenSession),
        cashIn: mappedCashFlows.filter((flow) => flow.type === "in"),
        cashOut: mappedCashFlows.filter((flow) => flow.type === "out"),
      });
    } else {
      setCashierSession({
        id: null,
        isOpen: false,
        openedAt: null,
        closedAt: null,
        openingCash: 0,
        cashIn: [],
        cashOut: [],
      });
    }

    const mappedStockBatches = supabaseStockBatches.map(mapSupabaseStockBatch);
    const latestLocalTransactions = transactionsRef.current;

    if (isFirstSync) {
      setStockBatches(
        applyUnsyncedTransactionsToStockBatches(
          mappedStockBatches,
          latestLocalTransactions
        )
      );
    } else if (mappedStockBatches.length > 0) {
      // Hanya batch yang berubah di server yang diganti; batch lain sudah
      // memuat potongan stok transaksi lokal yang belum tersinkron.
      const adjustedBatches = applyUnsyncedTransactionsToStockBatches(
        mappedStockBatches,
        latestLocalTransactions
      );

      setStockBatches((current) =>
        sortStockBatches(mergeRowsById(current, adjustedBatches))
      );
    }

    if (!isFirstSync) {
      // Buang batch lokal yang sudah dihapus di Supabase (kecuali batch baru
      // yang mungkin belum sempat terunggah).
      try {
        const serverBatchIds = await fetchStockBatchIdsFromSupabase();
        if (serverBatchIds.size > 0) {
          setStockBatches((current) =>
            current.filter(
              (batch) =>
                serverBatchIds.has(Number(batch.id)) ||
                isRecentLocalBatchId(batch.id)
            )
          );
        }
      } catch (pruneError) {
        console.warn("Gagal cek batch yang dihapus:", pruneError);
      }
    }

    if (supabaseSettings) {
      setSettings((currentSettings) => ({
        ...currentSettings,
        ...mapSupabaseSettings(supabaseSettings),
        autoLoadSupabase: true,
      }));
    }

    const nextState = {
      ...syncState,
      initialized: true,
      lastSyncAt: Date.now(),
      cursors: {
        products: latestUpdatedAt(supabaseProducts, cursors.products || SYNC_EPOCH),
        productVariants: latestUpdatedAt(
          supabaseProductVariants,
          cursors.productVariants || SYNC_EPOCH
        ),
        stockBatches: latestUpdatedAt(
          supabaseStockBatches,
          cursors.stockBatches || SYNC_EPOCH
        ),
        transactions: latestUpdatedAt(
          supabaseTransactions,
          cursors.transactions ||
            (isFirstSync ? sinceWithOverlap(nowIso, 10 * 60 * 1000) : SYNC_EPOCH)
        ),
        cashierClosings: latestUpdatedAt(
          supabaseCashierClosings,
          cursors.cashierClosings || SYNC_EPOCH
        ),
      },
    };

    if (isFirstSync) {
      nextState.transactionsLoadedFrom = fullReloadFromDate;
      nextState.fullHistoryLoaded =
        fullReloadFromDate === null ||
        (replaceFrom !== null && syncState.fullHistoryLoaded === true);
    }

    writeSyncState(nextState);
    setSupabaseStatus("connected");

    // Foto latih scan kamera: hanya di perangkat yang pernah membuka Scan/Latih Kamera.
    if (localStorage.getItem(SCAN_USED_STORAGE_KEY) === "1") {
      syncScanRefs().catch((scanError) =>
        console.warn("Sinkron foto latih scan gagal:", scanError)
      );
    }
  } catch (error) {
    console.error("Gagal auto load Supabase:", error);
    setSupabaseStatus("failed");
  } finally {
    syncInFlightRef.current = false;
  }
}

// Riwayat transaksi lama: diunduh sekali per perangkat (dibagi per halaman),
// hanya saat halaman Riwayat atau Laporan dibuka.
async function loadOlderTransactionHistoryOnce() {
  const syncState = readSyncState();

  if (
    syncState.initialized !== true ||
    syncState.fullHistoryLoaded === true ||
    olderHistoryLoadedThisSessionRef.current ||
    historyLoadInFlightRef.current
  ) {
    return;
  }

  historyLoadInFlightRef.current = true;

  try {
    const olderTransactions = await fetchTransactionsFromSupabase({
      beforeDate: syncState.transactionsLoadedFrom || undefined,
    });

    const mappedOlder = olderTransactions.map(mapSupabaseTransaction);

    if (mappedOlder.length > 0) {
      setTransactions((currentTransactions) =>
        mergeTransactionsFromSupabase(currentTransactions, mappedOlder)
      );
    }

    olderHistoryLoadedThisSessionRef.current = true;
    const latestState = readSyncState();

    writeSyncState({
      ...latestState,
      fullHistoryLoaded: true,
      transactionsLoadedFrom: null,
    });
  } catch (error) {
    console.error("Gagal memuat riwayat transaksi lama:", error);
  } finally {
    historyLoadInFlightRef.current = false;
  }
}

async function refreshAllDataFromSupabase() {
  const confirmRefresh = window.confirm(
    "Refresh data online dari Supabase? Data aplikasi akan diperbarui dari database online."
  );

  if (confirmRefresh === false) {
    return;
  }

  await loadAllDataFromSupabaseSilently({ force: true });

  alert("Data online berhasil direfresh.");
}

async function retryFailedTransactionSync(showAlert = true) {
  const unsyncedTransactions = transactions.filter(
    (transaction) =>
      transaction.syncStatus === "failed" || transaction.syncStatus === "pending"
  );

  if (unsyncedTransactions.length === 0) {
    if (showAlert) {
    alert("Tidak ada transaksi gagal/pending untuk disinkron ulang.");
    }
    
    return;
  }

  if (showAlert) {
  const confirmRetry = window.confirm(
    "Sinkron ulang " +
      unsyncedTransactions.length +
      " transaksi gagal/pending ke Supabase?"
  );

  if (confirmRetry === false) {
    return;
  }
}

  let successCount = 0;
  let failedCount = 0;

  for (const transaction of unsyncedTransactions) {
    try {
      await createTransactionInSupabase(transaction, stockBatches);
      await updateUsedStockBatchesInSupabase(transaction, stockBatches);

      successCount += 1;

      setTransactions((currentTransactions) =>
        currentTransactions.map((currentTransaction) =>
          currentTransaction.id === transaction.id
            ? {
                ...currentTransaction,
                syncStatus: "synced",
                syncError: "",
              }
            : currentTransaction
        )
      );
    } catch (error) {
      failedCount += 1;

      setTransactions((currentTransactions) =>
        currentTransactions.map((currentTransaction) =>
          currentTransaction.id === transaction.id
            ? {
                ...currentTransaction,
                syncStatus: "failed",
                syncError: error.message,
              }
            : currentTransaction
        )
      );

      console.error("Gagal sinkron ulang transaksi:", error);
    }
  }

  if (showAlert) {
  alert(
    "Sinkron ulang selesai.\n\n" +
      "Berhasil: " +
      successCount +
      "\nGagal: " +
      failedCount
  );
}
}

async function syncLocalStockBatchesToSupabase() {
  const syncConfirmation = window.prompt(
  "Sinkron stok FIFO lokal ke Supabase akan menyamakan qty batch online dengan data lokal.\n\nKetik STOK untuk melanjutkan."
);

if (syncConfirmation !== "STOK") {
  return;
}

  try {
    await updateStockBatchesInSupabase(stockBatches);

    alert("Stok FIFO lokal berhasil disinkronkan ke Supabase.");
  } catch (error) {
    console.error(error);
    alert("Gagal sinkron stok ke Supabase: " + error.message);
  }
}

async function retrySingleTransactionSync(transaction) {
  if (!transaction) {
    return;
  }

  try {
    await createTransactionInSupabase(transaction, stockBatches);
    await updateUsedStockBatchesInSupabase(transaction, stockBatches);

    setTransactions((currentTransactions) =>
      currentTransactions.map((currentTransaction) =>
        currentTransaction.id === transaction.id
          ? {
              ...currentTransaction,
              syncStatus: "synced",
              syncError: "",
            }
          : currentTransaction
      )
    );

    alert("Transaksi berhasil disinkronkan.");
  } catch (error) {
    console.error(error);

    setTransactions((currentTransactions) =>
      currentTransactions.map((currentTransaction) =>
        currentTransaction.id === transaction.id
          ? {
              ...currentTransaction,
              syncStatus: "failed",
              syncError: error.message,
            }
          : currentTransaction
      )
    );

    alert("Gagal sinkron ulang transaksi: " + error.message);
  }
}

async function openCashierSession(openingCashInput) {
  if (cashierSession.isOpen) {
    alert("Kasir sudah dibuka.");
    return false;
  }

  const openingCash = Number(openingCashInput || 0);

  if (!Number.isFinite(openingCash) || openingCash <= 0) {
    alert("Modal awal kasir harus lebih dari 0.");
    return false;
  }

  const openedAt = new Date().toISOString();

  const newSession = {
    id: Date.now(),
    isOpen: true,
    openedAt: openedAt,
    closedAt: null,
    openingCash: openingCash,
    cashIn: [],
    cashOut: [],
  };

  setCashierSession(newSession);

  try {
    await saveCashierSessionToSupabase(newSession);
    return true;
  } catch (error) {
    console.error(error);
    alert(
      "Kasir berhasil dibuka lokal, tapi gagal tersimpan ke Supabase: " +
        error.message
    );
    return true;
  }
}

function openOpenCashierModal() {
  if (cashierSession.isOpen) {
    alert("Kasir sudah dibuka.");
    return;
  }

  setOpeningCashInput("");
  setIsOpenCashierModalOpen(true);
}

function closeOpenCashierModal() {
  setOpeningCashInput("");
  setIsOpenCashierModalOpen(false);
}

async function submitOpenCashierModal(event) {
  event.preventDefault();

  const success = await openCashierSession(openingCashInput);

  if (success) {
    closeOpenCashierModal();
  }
}

function openCashFlowModal(type) {
  if (!cashierSession.isOpen) {
    alert("Kasir belum dibuka.");
    return;
  }

  setCashFlowModalType(type);
  setCashFlowNote("");
  setCashFlowAmount("");
}

function closeCashFlowModal() {
  setCashFlowModalType(null);
  setCashFlowNote("");
  setCashFlowAmount("");
}

async function submitCashFlow(event) {
  event.preventDefault();

  const note = cashFlowNote.trim();
  const amount = Number(cashFlowAmount || 0);

  if (!cashierSession.isOpen) {
    alert("Kasir belum dibuka.");
    return;
  }

  if (!note) {
    alert("Keterangan wajib diisi.");
    return;
  }

  if (amount <= 0) {
    alert("Nominal harus lebih dari 0.");
    return;
  }

  const newCashFlow = {
    id: Date.now(),
    cashierSessionId: cashierSession.id,
    type: cashFlowModalType,
    note: note,
    amount: amount,
    createdAt: new Date().toISOString(),
  };

  setCashierSession((currentSession) => {
    if (cashFlowModalType === "in") {
      return {
        ...currentSession,
        cashIn: [...(currentSession.cashIn || []), newCashFlow],
      };
    }

    return {
      ...currentSession,
      cashOut: [...(currentSession.cashOut || []), newCashFlow],
    };
  });

  try {
    await createCashFlowInSupabase(newCashFlow);

    showTtmToast(
      cashFlowModalType === "in"
        ? "Pemasukan tercatat dan tersimpan."
        : "Pengeluaran tercatat dan tersimpan."
    );
  } catch (error) {
    console.error(error);

    alert(
      cashFlowModalType === "in"
        ? "Pemasukan tersimpan lokal, tapi gagal masuk Supabase: " + error.message
        : "Pengeluaran tersimpan lokal, tapi gagal masuk Supabase: " + error.message
    );
  }

  closeCashFlowModal();
}

const cashierOpenTime = cashierSession.openedAt
  ? new Date(cashierSession.openedAt)
  : null;

const cashierSessionTransactions = cashierOpenTime
  ? transactions.filter((transaction) => {
      const transactionDate = new Date(transaction.date);

      return (
        transactionDate >= cashierOpenTime &&
        transaction.status !== "cancelled"
      );
    })
  : [];

const cashierSalesTotal = cashierSessionTransactions.reduce(
  (total, transaction) => total + Number(transaction.total || 0),
  0
);

const cashierProfitTotal = cashierSessionTransactions.reduce(
  (total, transaction) => total + Number(transaction.profit || 0),
  0
);

const cashierDiscountTotal = cashierSessionTransactions.reduce(
  (total, transaction) => total + Number(transaction.discount || 0),
  0
);

const cashierCashInTotal = (cashierSession.cashIn || []).reduce(
  (total, item) => total + Number(item.amount || 0),
  0
);

const cashierCashOutTotal = (cashierSession.cashOut || []).reduce(
  (total, item) => total + Number(item.amount || 0),
  0
);

const estimatedClosingCash =
  Number(cashierSession.openingCash || 0) +
  cashierSalesTotal +
  cashierCashInTotal -
  cashierCashOutTotal;

  const actualClosingCashNumber = Number(actualClosingCash || 0);

const closingCashDifference =
  actualClosingCash === ""
    ? 0
    : actualClosingCashNumber - estimatedClosingCash;

const closingCashStatus =
  actualClosingCash === ""
    ? "Belum dicek"
    : closingCashDifference === 0
      ? "Pas"
      : closingCashDifference > 0
        ? "Lebih"
        : "Kurang";

function closeCashierSession() {
  if (!cashierSession.isOpen) {
    alert("Kasir belum dibuka.");
    return;
  }

  setActualClosingCash("");
  setIsCloseCashierPreviewOpen(true);
}

async function confirmCloseCashierSession() {
  if (actualClosingCash === "") {
    alert("Isi dulu jumlah uang fisik di laci kasir.");
    return;
  }

  const closedAt = new Date().toISOString();

  const closingRecord = {
    id: Date.now(),
    cashierSessionId: cashierSession.id,
    openedAt: cashierSession.openedAt,
    closedAt: closedAt,
    openingCash: Number(cashierSession.openingCash || 0),
    salesTotal: cashierSalesTotal,
    cashInTotal: cashierCashInTotal,
    cashOutTotal: cashierCashOutTotal,
    discountTotal: cashierDiscountTotal,
    profitTotal: cashierProfitTotal,
    transactionCount: cashierSessionTransactions.length,
    estimatedClosingCash: estimatedClosingCash,
    actualClosingCash: actualClosingCashNumber,
    difference: closingCashDifference,
    status: closingCashStatus,
    cashIn: cashierSession.cashIn || [],
    cashOut: cashierSession.cashOut || [],
  };

  const closedSession = {
    ...cashierSession,
    isOpen: false,
    closedAt: closedAt,
    actualClosingCash: actualClosingCashNumber,
    estimatedClosingCash: estimatedClosingCash,
    closingCashDifference: closingCashDifference,
    closingCashStatus: closingCashStatus,
  };

  setCashierClosings((currentClosings) => [
    closingRecord,
    ...currentClosings,
  ]);

  setCashierSession(closedSession);

  try {
    await saveCashierSessionToSupabase(closedSession);
    await createCashierClosingInSupabase(closingRecord);

    alert("Kasir berhasil ditutup dan tersimpan ke Supabase.");
  } catch (error) {
    console.error(error);

    alert(
      "Kasir berhasil ditutup lokal, tapi gagal tersimpan ke Supabase: " +
        error.message
    );
  }

  setIsCloseCashierPreviewOpen(false);
  setActualClosingCash("");
}

function cancelCloseCashierPreview() {
  setIsCloseCashierPreviewOpen(false);
  setActualClosingCash("");
}

if (isUnlocked === false) {
  return (
    <div className="lock-screen">
      <form className="lock-card" onSubmit={submitLogin}>
        <img className="brand-logo-img" src={logoTelonMindi} alt="Toko Telon Mindi" />

        <div>
          <h1>Selamat datang</h1>
          <p>Pilih user, lalu masukkan PIN.</p>
        </div>

        <div className="pin-role-tabs">
          <button
            type="button"
            className={selectedLoginRole === "admin" ? "pin-role-tab active" : "pin-role-tab"}
            onClick={() => {
              setSelectedLoginRole("admin");
              setLoginPin("");
            }}
          >
            Admin
          </button>

          <button
            type="button"
            className={selectedLoginRole === "cashier" ? "pin-role-tab active" : "pin-role-tab"}
            onClick={() => {
              setSelectedLoginRole("cashier");
              setLoginPin("");
            }}
          >
            Kasir
          </button>
        </div>

        <input
          type="password"
          inputMode="numeric"
          pattern="[0-9]*"
          value={loginPin}
          onChange={(event) => setLoginPin(event.target.value.replace(/\D/g, ""))}
          placeholder="Masukkan PIN"
          autoFocus
        />

        <button type="submit" className="finish-button" disabled={isAuthLoading}>
          {isAuthLoading ? "Masuk..." : "Masuk"}
        </button>

        <p className="lock-card-footnote">Buka setiap hari 07.00–21.00<br />Jalan Raya Sugihwaras No. 742</p>
      </form>
    </div>
  );
}

async function lockPos() {
  await supabase.auth.signOut();
  setIsUnlocked(false);
  setCurrentProfile(null);
  setLoginPin("");
  setSelectedLoginRole("cashier");
}

async function handleUpdateSettings(nextSettings) {
  const cleanedSettings = {
    ...defaultSettings,
    ...settings,
    ...nextSettings,
    storeName: String(nextSettings.storeName || "").trim(),
    address: String(nextSettings.address || "").trim(),
    phone: String(nextSettings.phone || "").trim(),
    receiptNote: String(nextSettings.receiptNote || "").trim(),
    lowStockThreshold: Number(nextSettings.lowStockThreshold || 10),
    autoLoadSupabase: true,
  };

  setSettings(cleanedSettings);
  localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(cleanedSettings));

  await updateStoreSettingsInSupabase(cleanedSettings);
}

  return (
    <div className={"app-shell " + (isMobileSidebarOpen ? "is-mobile-sidebar-open " : "") + (isSidebarExpanded ? "is-sidebar-expanded" : "")}>
      {updateAvailable && (
        <div style={{ position: "fixed", top: 0, left: 0, right: 0, zIndex: 9999, background: "#b45309", color: "#fff", padding: "10px 16px", display: "flex", gap: 12, alignItems: "center", justifyContent: "center", fontWeight: 600 }}>
          <span>Versi baru aplikasi tersedia. Muat ulang supaya fitur terbaru dipakai.</span>
          <button type="button" onClick={() => window.location.reload()} style={{ background: "#fff", color: "#92400e", border: 0, borderRadius: 8, padding: "6px 14px", fontWeight: 700, cursor: "pointer" }}>
            Muat Ulang
          </button>
        </div>
      )}
      <button
  type="button"
  className="mobile-sidebar-backdrop"
  aria-label="Tutup menu"
  onClick={() => setIsMobileSidebarOpen(false)}
/>

      <aside className="sidebar sidebar-rail">
        <div className="brand" role="img" aria-label={settings.storeName} data-tooltip={settings.storeName}>
          <img className="brand-logo-icon" src={logoTelonMindiIcon} alt="" aria-hidden="true" />
          <span className="brand-name">Toko Telon Mindi</span>
        </div>
        <button type="button" className="sidebar-toggle" onClick={toggleSidebarExpanded}
          aria-label={isSidebarExpanded ? "Tutup sidebar" : "Buka sidebar"}
          aria-expanded={isSidebarExpanded}
          data-tooltip={isSidebarExpanded ? "Tutup sidebar" : "Buka sidebar"}>
          {isSidebarExpanded ? <ChevronLeft size={18}/> : <ChevronRight size={18}/>}
          <span className="menu-label">{isSidebarExpanded ? "Tutup" : "Buka"}</span>
        </button>

        <nav className="menu-list" aria-label="Menu utama">
          {menuGroups.map((group) => (
            <div className="menu-group" key={group}>
              {menus.filter((m)=>m.group===group).map((menu) => {
                const Icon = menu.icon;
                return (
                  <button key={menu.id} type="button" className={activePage===menu.id?"menu-item active":"menu-item"}
                    aria-label={menu.badge>0 ? `${menu.label}, ${menu.badge} belum sinkron` : menu.label}
                    aria-current={activePage===menu.id ? "page" : undefined}
                    data-tooltip={menu.label}
                    onClick={()=>{ navigateToPage(menu.id); setIsMobileSidebarOpen(false); }}>
                    <Icon size={21} strokeWidth={2.1} aria-hidden="true" />
                    <span className="menu-label">{menu.label}</span>
                    {menu.badge>0 ? <strong className="nav-badge" aria-hidden="true">{menu.badge}</strong> : null}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>
        <div className="sidebar-footer">
          <div className="sidebar-profile" role="img"
            aria-label={`${currentProfile?.name || "Pengguna TTM"}, ${currentProfile?.role === "admin" ? "Admin" : "Kasir"}`}
            data-tooltip={`${currentProfile?.name || "Pengguna TTM"} · ${currentProfile?.role === "admin" ? "Admin" : "Kasir"}`}>
            <span className="profile-avatar" aria-hidden="true">{(currentProfile?.name || "T").trim().slice(0,1).toUpperCase()}</span>
          </div>
          <button type="button" className="theme-toggle" onClick={toggleTheme}
            aria-label={theme==="dark"?"Ganti mode terang":"Ganti mode gelap"}
            data-tooltip={theme==="dark"?"Mode terang":"Mode gelap"}>
            {theme==="dark" ? <Sun size={20}/> : <Moon size={20}/>}
          </button>
        </div>
      </aside>

      <main className="main-content">
        <header className="topbar">
          <button
  type="button"
  className="mobile-menu-button"
  aria-label="Buka menu"
  aria-expanded={isMobileSidebarOpen}
  onClick={() => setIsMobileSidebarOpen(true)}
>
  <span />
  <span />
  <span />
</button>

          <div>
            <p className="eyebrow">POS Toko</p>
            <h2>{pageTitle}</h2>
          </div>

          <div className="topbar-status-group">
            <ClockPill />
            <div className={isOnline ? "connection-pill online" : "connection-pill offline"}>
          {isOnline ? "Online" : "Offline"}
            </div>
            <div className={"supabase-pill " + supabaseStatus}>
           {supabaseStatusLabel}
            </div>

          <div className={
            unsyncedTransactionCount > 0
            ? "auto-sync-pill waiting"
            : "auto-sync-pill active"
          }
        >
          {autoSyncLabel}
          </div>

  <div className="status-pill">POS Online</div>

  <div className="status-pill">
  {currentProfile ? currentProfile.name + " - " + currentProfile.role : "User"}
</div>

  <button type="button" className="lock-button" onClick={lockPos}>
  Lock
</button>
</div>
        </header>

        <section className="page-card" key={activePage}>
          {activePage === "dashboard" ? (
            <DashboardPage
  transactions={transactions}
  products={products}
  stockBatches={stockBatches}
  settings={settings}
  cashierSession={cashierSession}
  onOpenCashierSession={openOpenCashierModal}
  onCloseCashierSession={closeCashierSession}
  onOpenCashierPage={() => navigateToPage("cashier")}
  onOpenCashInModal={() => openCashFlowModal("in")}
  onOpenCashOutModal={() => openCashFlowModal("out")}
  onOpenSettings={() => navigateToPage("settings")}
/>
          ) : null}

          {activePage === "cashier" ? ( 
            <CashierPage 
  products={products}
  productVariants={productVariants}
  stockBatches={stockBatches}
  transactions={transactions}
  settings={settings}
  cashierSession={cashierSession}
  currentProfile={currentProfile}
  onAddTransaction={addTransaction} 
/>
          ) : null}

          {activePage === "products" ? (
            <ProductsPage
              products={products}
              productVariants={productVariants}
              onAddProduct={addProduct}
              onUpdateProduct={updateProduct}
              onDeactivateProduct={deactivateProduct}
              onActivateProduct={activateProduct}
              onAddProductVariant={addProductVariant}
              onUpdateProductVariant={updateProductVariant}
              onDeactivateProductVariant={deactivateProductVariant}
              onActivateProductVariant={activateProductVariant}
            />
          ) : null}

          {activePage === "inventory" ? (
            <InventoryPage
              products={products}
              stockBatches={stockBatches}
              onAddStockBatch={addStockBatch}
              onUpdateStockBatches={setStockBatches}
            /> 
          ) : null}

          {activePage === "transactions" ? (
  <TransactionsPage
    transactions={transactions}
    settings={settings}
    currentRole={currentRole}
    onClearTransactions={clearTransactions}
    onRetrySingleTransactionSync={retrySingleTransactionSync}
    onCancelTransaction={cancelTransaction}
  />
) : null}

          {activePage === "debts" ? (
  <DebtsPage transactions={transactions} onUpdateTransactions={setTransactions} />
          ) : null}

          {activePage === "reports" ? (
  <ReportsPage
    transactions={transactions}
    cashierClosings={cashierClosings}
  />
          ) : null}

          {activePage === "settings" ? (
            <SettingsPage
  settings={settings}
  products={products}
  productVariants={productVariants}
  stockBatches={stockBatches}
  transactions={transactions}
  onUpdateSettings={handleUpdateSettings}
  onRestoreProducts={setProducts}
  onRestoreProductVariants={setProductVariants}
  onRestoreStockBatches={setStockBatches}
  onRestoreTransactions={setTransactions}
  onTestSupabaseConnection={testSupabaseConnection}
  onRetryFailedTransactionSync={retryFailedTransactionSync}
  onSyncLocalStockBatchesToSupabase={syncLocalStockBatchesToSupabase}
  onRefreshAllDataFromSupabase={refreshAllDataFromSupabase}
/>
          ) : null}

{isOpenCashierModalOpen ? (
  <div className="modal-backdrop">
    <form className="cash-flow-modal open-cashier-modal" onSubmit={submitOpenCashierModal}>
      <div className="modal-header">
        <div>
          <h3>Buka Kasir</h3>
          <p>Masukkan modal awal kasir untuk memulai sesi hari ini.</p>
        </div>

        <button type="button" className="modal-close" onClick={closeOpenCashierModal}>
          ×
        </button>
      </div>

      <div className="cash-flow-form">
        <label>
          Modal Awal
          <input
            type="text" inputMode="numeric" pattern="[0-9]*"
            min="1"
            value={openingCashInput}
            onChange={(event) => setOpeningCashInput(event.target.value.replace(/\D/g, ""))}
            placeholder="Contoh: 100000"
            autoFocus
          />
        </label>
      </div>

      <div className="payment-actions">
        <button type="button" className="secondary-button" onClick={closeOpenCashierModal}>
          Batal
        </button>

        <button type="submit" className="finish-button">
          Buka Kasir
        </button>
      </div>
    </form>
  </div>
) : null}

          {cashFlowModalType ? (
  <div className="modal-backdrop">
    <form className="cash-flow-modal" onSubmit={submitCashFlow}>
      <div className="modal-header">
        <div>
          <h3>
            {cashFlowModalType === "in" ? "Tambah Pemasukan" : "Tambah Pengeluaran"}
          </h3>
          <p>
            {cashFlowModalType === "in"
              ? "Catat uang masuk di luar transaksi penjualan."
              : "Catat uang keluar dari kasir."}
          </p>
        </div>

        <button type="button" className="modal-close" onClick={closeCashFlowModal}>
          ×
        </button>
      </div>

      <div className="cash-flow-form">
        <label>
          Keterangan
          <input
            type="text"
            value={cashFlowNote}
            onChange={(event) => setCashFlowNote(event.target.value)}
            placeholder={
              cashFlowModalType === "in"
                ? "Contoh: Tambahan modal"
                : "Contoh: Beli plastik"
            }
            autoFocus
          />
        </label>

        <label>
          Nominal
          <input
            type="text" inputMode="numeric" pattern="[0-9]*"
            min="0"
            value={cashFlowAmount}
            onChange={(event) => setCashFlowAmount(event.target.value.replace(/\D/g, ""))}
            placeholder="0"
          />
        </label>
      </div>

      <div className="payment-actions">
        <button type="button" className="secondary-button" onClick={closeCashFlowModal}>
          Batal
        </button>

        <button type="submit" className="finish-button">
          Simpan
        </button>
      </div>
    </form>
  </div>
) : null}

          {isCloseCashierPreviewOpen ? (
  <div className="modal-backdrop">
    <div className="close-cashier-modal">
      <div className="modal-header">
        <div>
          <h3>Preview Tutup Kasir</h3>
          <p>Periksa rekap kasir sebelum sesi ditutup.</p>
        </div>

        <button
          type="button"
          className="modal-close"
          onClick={cancelCloseCashierPreview}
        >
          ×
        </button>
      </div>

      <div className="close-cashier-summary">
  <div>
    <span>Modal Awal</span>
    <strong>{formatRupiah(cashierSession.openingCash || 0)}</strong>
  </div>

  <div>
    <span>Penjualan Cash</span>
    <strong>{formatRupiah(cashierSalesTotal)}</strong>
  </div>

  <div>
    <span>Pemasukan Lain</span>
    <strong>{formatRupiah(cashierCashInTotal)}</strong>
  </div>

  <div>
    <span>Pengeluaran</span>
    <strong>{formatRupiah(cashierCashOutTotal)}</strong>
  </div>

  <div>
    <span>Diskon</span>
    <strong>{formatRupiah(cashierDiscountTotal)}</strong>
  </div>

  <div>
    <span>Profit FIFO</span>
    <strong>{formatRupiah(cashierProfitTotal)}</strong>
  </div>

  <div>
    <span>Total Transaksi</span>
    <strong>{cashierSessionTransactions.length}</strong>
  </div>
</div>

<div className="closing-cash-total">
  <span>Estimasi Uang Akhir Kasir</span>
  <strong>{formatRupiah(estimatedClosingCash)}</strong>
</div>

<div className="actual-cash-input-box">
  <label>
    Uang Fisik di Laci Kasir
    <input
      type="text" inputMode="numeric" pattern="[0-9]*"
      min="0"
      value={actualClosingCash}
      onChange={(event) => setActualClosingCash(event.target.value.replace(/\D/g, ""))}
      placeholder="Masukkan jumlah uang di laci"
    />
  </label>
</div>

<div
  className={
    closingCashStatus === "Pas"
      ? "cash-difference-box match"
      : closingCashStatus === "Lebih"
        ? "cash-difference-box over"
        : closingCashStatus === "Kurang"
          ? "cash-difference-box short"
          : "cash-difference-box"
  }
>
  <span>Status Selisih</span>
  <strong>{closingCashStatus}</strong>
  <p>
    {actualClosingCash === ""
      ? "Isi jumlah uang fisik untuk melihat selisih."
      : "Selisih: " + formatRupiah(Math.abs(closingCashDifference))}
  </p>
</div>

<div className="close-cashier-note">
  <strong>Catatan:</strong>
  <p>
    Cocokkan angka estimasi ini dengan uang fisik di laci kasir sebelum
    menutup sesi.
  </p>
</div>

      <div className="payment-actions">
        <button
          type="button"
          className="secondary-button"
          onClick={cancelCloseCashierPreview}
        >
          Batal
        </button>

        <button
          type="button"
          className="danger-button"
          onClick={confirmCloseCashierSession}
        >
          Tutup Kasir
        </button>
      </div>
    </div>
  </div>
) : null}
        </section>
      </main>

      {ttmToasts.length > 0 ? (
        <div className="ttm-toast-stack" role="status" aria-live="polite">
          {ttmToasts.map((toast) => (
            <div className="ttm-toast" key={toast.id}>
              <span className="ttm-toast-check" aria-hidden="true">
                ✓
              </span>
              <span>{toast.message}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function CashierPage({
  products,
  productVariants,
  stockBatches,
  transactions,
  settings,
  cashierSession,
  currentProfile,
  onAddTransaction,
}) {
  const [search, setSearch] = useState("");
  const [selectedCategory, setSelectedCategory] = useState("Semua");
  const [cart, setCart] = useState([]);
  const [returData, setReturData] = useState({ 
  transactionId: null, 
  isOpen: false, 
  reason: '' 
});

const [cancelData, setCancelData] = useState({ 
  transactionId: null, 
  isOpen: false, 
  reason: '' 
});
  const [isPaymentOpen, setIsPaymentOpen] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState("Cash");
const [cashReceived, setCashReceived] = useState("");
const [discountAmount, setDiscountAmount] = useState("");
const [customerName, setCustomerName] = useState("");
const [customerPhone, setCustomerPhone] = useState("");
const [debtNote, setDebtNote] = useState("");
const [dueDate, setDueDate] = useState("");
const [completedTransaction, setCompletedTransaction] = useState(null);
const [variantPickerProduct, setVariantPickerProduct] = useState(null);
const [isScanOpen, setIsScanOpen] = useState(false);
const [barcodeNotice, setBarcodeNotice] = useState(null); // { text, ok }
// HP: keranjang tampil sebagai lembar bawah (hanya tampilan)
const [isMobileCartOpen, setIsMobileCartOpen] = useState(false);
const [cartDragY, setCartDragY] = useState(null);
const cartTouchStartY = useRef(null);
const onCartBarTouchStart = (event) => { cartTouchStartY.current = event.touches[0].clientY; };
const onCartBarTouchMove = (event) => {
  if (cartTouchStartY.current === null || cart.length === 0) return;
  const dy = cartTouchStartY.current - event.touches[0].clientY;
  if (dy > 8) setCartDragY(Math.min(dy, 320));
};
const onCartBarTouchEnd = () => {
  if (cartDragY !== null && cartDragY > 56) setIsMobileCartOpen(true);
  setCartDragY(null);
  cartTouchStartY.current = null;
};
const searchInputRef = useRef(null);
const focusGuardRef = useRef(null);
const cashierModalOpenRef = useRef(false);

useEffect(() => {
  cashierModalOpenRef.current =
    isPaymentOpen || Boolean(variantPickerProduct) || Boolean(completedTransaction);
}, [isPaymentOpen, variantPickerProduct, completedTransaction]);

useEffect(() => {
  const guard = createFocusGuard({
    getFallback: () => searchInputRef.current,
    isModalOpen: () => cashierModalOpenRef.current,
  });
  focusGuardRef.current = guard;
  const detach = guard.attach();
  return () => {
    detach();
    if (focusGuardRef.current === guard) focusGuardRef.current = null;
  };
}, []);

// Sesudah modal pembayaran/varian/struk ditutup, fokus keyboard kembali ke
// pencarian. Ini mencegah ketikan hilang karena fokus jatuh ke <body>.
useEffect(() => {
  if (!isPaymentOpen && !variantPickerProduct && !completedTransaction) {
    focusGuardRef.current?.restore();
  }
}, [isPaymentOpen, variantPickerProduct, completedTransaction]);

function showAlert(message) {
  const guard = focusGuardRef.current;
  if (!guard) {
    window.alert(message);
    return;
  }
  withFocusRestore(window.alert.bind(window), guard)(message);
}

  const activeProducts = useMemo(() => {
  return products
    .filter((product) => product.active)
    .map((product) => ({
      ...product,
      stock: getProductStockFromBatches(product.id, stockBatches),
    }))
    .sort((a, b) =>
      String(a.name || "").localeCompare(String(b.name || ""), "id-ID", {
        sensitivity: "base",
        numeric: true,
      })
    );
}, [products, stockBatches]);

  const activeVariantsByProductId = useMemo(() => {
  const result = {};

  productVariants
    .filter((variant) => variant.active)
    .forEach((variant) => {
      if (!result[variant.productId]) {
        result[variant.productId] = [];
      }

      result[variant.productId].push(variant);
    });

  Object.keys(result).forEach((productId) => {
    result[productId].sort((a, b) =>
      String(a.name || "").localeCompare(String(b.name || ""), "id-ID", {
        sensitivity: "base",
        numeric: true,
      })
    );
  });

  return result;
}, [productVariants]);

  // Produk terlaris (dari transaksi yang tersimpan di perangkat ini).
  const bestSellerIds = useMemo(
    () => getBestSellerProductIds(transactions, 20),
    [transactions]
  );

  const productById = useMemo(() => {
    const result = new Map();
    products.forEach((product) => result.set(String(product.id), product));
    return result;
  }, [products]);

  const categories = useMemo(() => {
  const uniqueCategories = activeProducts
    .map((product) => product.category)
    .filter(Boolean);

  return [
    "Semua",
    ...Array.from(new Set(uniqueCategories)).sort((a, b) =>
      a.localeCompare(b, "id-ID")
    ),
    // Tab Terlaris ditaruh paling akhir supaya posisi tab lama tidak bergeser.
    ...(bestSellerIds.length > 0 ? [BEST_SELLER_CATEGORY] : []),
  ];
}, [activeProducts, bestSellerIds]);

  // Kalau belum ada data terlaris, tab "Terlaris" otomatis jadi "Semua".
  const effectiveCategory =
    selectedCategory === BEST_SELLER_CATEGORY && bestSellerIds.length === 0
      ? "Semua"
      : selectedCategory;

  const filteredProducts = useMemo(() => {
    const keyword = search.trim().toLowerCase();

    // Produk stok 0 disembunyikan dari kasir; muncul lagi otomatis sesudah restock.
    const inStockProducts = activeProducts.filter(
      (product) => Number(product.stock || 0) > 0
    );

    const matchSearch = (product) =>
      String(product.name || "").toLowerCase().includes(keyword) ||
      String(product.category || "").toLowerCase().includes(keyword) ||
      String(product.shortLabel || "").toLowerCase().includes(keyword) ||
      (keyword.length >= 4 && String(product.barcode || "").toLowerCase().includes(keyword));

    if (effectiveCategory === BEST_SELLER_CATEGORY) {
      // Saat mencari, cari di semua produk supaya tidak ada yang "hilang".
      if (keyword) {
        return inStockProducts.filter(matchSearch);
      }

      const activeById = new Map(
        inStockProducts.map((product) => [String(product.id), product])
      );

      return bestSellerIds
        .map((productId) => activeById.get(productId))
        .filter(Boolean);
    }

    return inStockProducts.filter((product) => {
      const matchCategory =
        effectiveCategory === "Semua" || product.category === effectiveCategory;

      return matchCategory && matchSearch(product);
    });
  }, [activeProducts, search, effectiveCategory, bestSellerIds]);

  const cartSubtotal = useMemo(() => {
    return cart.reduce((total, item) => total + item.price * item.qty, 0);
  }, [cart]);

  const numericDiscountAmount = Number(discountAmount || 0);
  const isDiscountTooLarge = numericDiscountAmount > cartSubtotal;
  const safeDiscountAmount = isDiscountTooLarge ? 0 : numericDiscountAmount;
  const cartTotal = Math.max(cartSubtotal - safeDiscountAmount, 0);

  const isCashierOpen = cashierSession?.isOpen === true;

useEffect(() => {
  if (isCashierOpen === false) {
    setCart([]);
    setDiscountAmount("");
    setPaymentMethod("Cash");
    setCashReceived("");
    setCustomerName("");
    setCustomerPhone("");
    setDebtNote("");
    setDueDate("");
    setVariantPickerProduct(null);
    setIsPaymentOpen(false);
  }
}, [isCashierOpen]);

  const numericCashReceived = Number(cashReceived || 0);
const isDebtPayment = paymentMethod === "Hutang";
const debtAmount = isDebtPayment
  ? Math.max(cartTotal - numericCashReceived, 0)
  : 0;
const changeAmount = isDebtPayment ? 0 : numericCashReceived - cartTotal;

const isPaymentValid =
  cart.length > 0 &&
  !isDiscountTooLarge &&
  numericCashReceived >= 0 &&
  (isDebtPayment ? customerName.trim() !== "" : numericCashReceived >= cartTotal);

    const paymentQuickAmounts = useMemo(() => {
  const total = Number(cartTotal || 0);

  if (total <= 0) {
    return [];
  }

  const candidates = [
    total,
    Math.ceil(total / 5000) * 5000,
    Math.ceil(total / 10000) * 10000,
    Math.ceil(total / 50000) * 50000,
    Math.ceil(total / 100000) * 100000,
  ];

  const uniqueAmounts = [];

  candidates.forEach((amount) => {
    if (amount >= total && !uniqueAmounts.includes(amount)) {
      uniqueAmounts.push(amount);
    }
  });

  let nextAmount = uniqueAmounts[uniqueAmounts.length - 1] || total;

  while (uniqueAmounts.length < 4) {
    nextAmount = nextAmount + 5000;

    if (!uniqueAmounts.includes(nextAmount)) {
      uniqueAmounts.push(nextAmount);
    }
  }

  return uniqueAmounts.slice(0, 4);
}, [cartTotal]);

function getCartReservedQty(productId) {
  return cart
    .filter((item) => item.productId === productId || item.id === productId)
    .reduce(
      (total, item) =>
        total + Number(item.qty || 0) * Number(item.qtyMultiplier || 1),
      0
    );
}

function getDisplayStock(productId) {
  const realStock = getProductStockFromBatches(productId, stockBatches);
  const reservedStock = getCartReservedQty(productId);
  return Math.max(0, realStock - reservedStock);
}

function formatProductStockLabel(stock) {
  const numericStock = Number(stock || 0);
  return numericStock <= 0 ? "0" : String(numericStock);
}

function formatVariantShortLabel(variant) {
  const multiplier = Number(variant.qtyMultiplier || 1);

  if (multiplier > 1) {
    return multiplier + " PCS";
  }

  const rawName = String(variant.name || "").trim();

  if (!rawName) {
    return "1 PCS";
  }

  return rawName
    .replace(/(\d+)\s*pcs/gi, "$1 pc")
    .replace(/(\d+)\s*pc/gi, "$1 PCS")
    .toUpperCase();
}

// Dipanggil mode Scan Kamera. Mengembalikan hasil (tanpa alert, supaya tangan bebas).
function addFromScan(scannedProduct) {
  if (isCashierOpen === false) {
    return { ok: false, message: "Kasir belum dibuka. Buka kasir dari Dashboard dulu." };
  }

  const product = activeProducts.find(
    (item) => String(item.id) === String(scannedProduct.id)
  );

  if (!product) {
    return { ok: false, message: "Produk ini tidak aktif." };
  }

  const productVariantsForCashier = activeVariantsByProductId[product.id] || [];

  if (productVariantsForCashier.length > 0) {
    setVariantPickerProduct(product);
    return { ok: true, variant: true };
  }

  const reservedQty = cart
    .filter((item) => item.productId === product.id)
    .reduce(
      (total, item) => total + Number(item.qty || 0) * Number(item.qtyMultiplier || 1),
      0
    );

  if (Number(product.stock || 0) - reservedQty < 1) {
    return { ok: false, message: "Stok " + product.name + " habis." };
  }

  addToCart(product, null);
  return { ok: true, cartItemId: String(product.id) + "-default" };
}

function openScan() {
  localStorage.setItem(SCAN_USED_STORAGE_KEY, "1");
  setIsScanOpen(true);
}


function handleProductClick(product) {
  if (isCashierOpen === false) {
    showAlert("Kasir belum dibuka. Buka kasir dari Dashboard terlebih dahulu.");
    return;
  }

  const productVariantsForCashier = activeVariantsByProductId[product.id] || [];

  if (productVariantsForCashier.length > 0) {
    setVariantPickerProduct(product);
    return;
  }

  addToCart(product, null);
}

function handleVariantClick(product, variant) {
  if (isCashierOpen === false) {
    showAlert("Kasir belum dibuka. Buka kasir dari Dashboard terlebih dahulu.");
    return;
  }

  addToCart(product, variant);
  setVariantPickerProduct(null);
}

function addToCart(product, variant) {
  if (isCashierOpen === false) {
    showAlert("Kasir belum dibuka. Buka kasir dari Dashboard terlebih dahulu.");
    return;
  }

  const selectedVariant = variant || null;
  const qtyMultiplier = selectedVariant ? Number(selectedVariant.qtyMultiplier || 1) : 1;

  if (Number(product.stock || 0) < qtyMultiplier) {
    showAlert("Stok tidak cukup untuk pilihan ini.");
    return;
  }

  const cartItemId = selectedVariant
    ? String(product.id) + "-variant-" + String(selectedVariant.id)
    : String(product.id) + "-default";

  const displayName = selectedVariant
    ? product.name + " - " + selectedVariant.name
    : product.name;

  const salePrice = selectedVariant ? selectedVariant.price : product.price;

  setCart((currentCart) => {
    const existingItem = currentCart.find((item) => item.cartItemId === cartItemId);
    const currentFifoQty = currentCart
  .filter((item) => item.productId === product.id)
  .reduce(
    (total, item) =>
      total + Number(item.qty || 0) * Number(item.qtyMultiplier || 1),
    0
  );

const nextFifoQty = currentFifoQty + qtyMultiplier;
const displayStock = getDisplayStock(product.id, product.stock);

if (nextFifoQty > Number(product.stock || 0)) {
  showAlert("Stok tidak cukup untuk pilihan ini.");
  return currentCart;
}

if (existingItem) {
      return currentCart.map((item) =>
        item.cartItemId === cartItemId
          ? {
              ...item,
              qty: item.qty + 1,
            }
          : item
      );
}

    return [
      ...currentCart,
      {
        cartItemId: cartItemId,
        id: product.id,
        productId: product.id,
        variantId: selectedVariant ? selectedVariant.id : null,
        name: displayName,
        productName: product.name,
        variantName: selectedVariant ? selectedVariant.name : null,
        category: product.category,
        price: salePrice,
        cost: product.cost,
        unit: product.unit,
        qty: 1,
        qtyMultiplier: qtyMultiplier,
      },
    ];
  });
}

// ---------- Barcode (scanner pistol USB / ketik di kotak cari) ----------
const barcodeIndex = useMemo(() => buildBarcodeIndex(activeProducts), [activeProducts]);

function showBarcodeNotice(text, ok) {
  setBarcodeNotice((prev) => ({ text, ok, seq: (prev?.seq || 0) + 1 }));
}

// Hasil: true kalau nomor ini barcode produk terdaftar (berhasil/gagal masuk).
function handleBarcodeInput(rawCode, { silentUnknown = false } = {}) {
  const code = normalizeBarcode(rawCode);
  if (!code) return false;
  const product = findProductByBarcode(barcodeIndex, code);

  if (!product) {
    if (!silentUnknown) {
      showBarcodeNotice("Barcode belum terdaftar: " + code, false);
      beep(330, 250);
    }
    return false;
  }

  const result = addFromScan(product) || {};

  if (result.ok) {
    beep();
    showBarcodeNotice(
      result.variant ? product.name + " — pilih varian" : "✓ " + product.name + " +1",
      true
    );
  } else {
    beep(330, 250);
    showBarcodeNotice(result.message || "Gagal menambah produk.", false);
  }

  return true;
}

const handleBarcodeInputRef = useRef(handleBarcodeInput);
useEffect(() => {
  handleBarcodeInputRef.current = handleBarcodeInput;
});

const keyboardBlockedRef = useRef(false);
useEffect(() => {
  keyboardBlockedRef.current = isPaymentOpen || Boolean(variantPickerProduct);
}, [isPaymentOpen, variantPickerProduct]);

// Scanner pistol USB "mengetik" angka sangat cepat lalu Enter.
useEffect(() => {
  const detector = createKeyboardScanDetector();

  function onKeyDown(event) {
    const target = event.target;
    const tag = String(target?.tagName || "").toLowerCase();
    const typingInField =
      tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable;

    // Kotak cari & kolom lain menangani ketikannya sendiri.
    if (typingInField || keyboardBlockedRef.current || event.ctrlKey || event.altKey || event.metaKey) {
      detector.reset();
      return;
    }

    const code = detector.push(event.key, performance.now());

    if (event.key === "Enter" && code) {
      // Jangan sampai Enter "mengklik" tombol produk yang sedang fokus.
      event.preventDefault();
      event.stopPropagation();
      handleBarcodeInputRef.current(code);
    }
  }

  window.addEventListener("keydown", onKeyDown, true);
  return () => window.removeEventListener("keydown", onKeyDown, true);
}, []);

useEffect(() => {
  if (!barcodeNotice) return undefined;
  const timer = setTimeout(() => setBarcodeNotice(null), 3000);
  return () => clearTimeout(timer);
}, [barcodeNotice]);

function increaseQty(cartItemId) {
  if (isCashierOpen === false) {
    return;
  }

  setCart((currentCart) => {
    const selectedItem = currentCart.find(
      (item) => item.cartItemId === cartItemId
    );

    if (!selectedItem) {
      return currentCart;
    }

    const product = activeProducts.find(
      (item) => item.id === selectedItem.productId
    );

    const availableStock = product ? Number(product.stock || 0) : 0;
    const currentFifoQty = currentCart
      .filter((item) => item.productId === selectedItem.productId)
      .reduce(
        (total, item) =>
          total + Number(item.qty || 0) * Number(item.qtyMultiplier || 1),
        0
      );

    const nextFifoQty =
      currentFifoQty + Number(selectedItem.qtyMultiplier || 1);

    if (nextFifoQty > availableStock) {
      showAlert("Stok tidak cukup untuk menambah qty.");
      return currentCart;
    }

    return currentCart.map((item) =>
      item.cartItemId === cartItemId
        ? {
            ...item,
            qty: item.qty + 1,
          }
        : item
    );
  });
}

function decreaseQty(cartItemId) {
  setCart((currentCart) =>
    currentCart
      .map((item) =>
        item.cartItemId === cartItemId
          ? {
              ...item,
              qty: item.qty - 1,
            }
          : item
      )
      .filter((item) => item.qty > 0)
  );
}

function clearCart() {
  setCart([]);
  setDiscountAmount("");
  setPaymentMethod("Cash");
  setCashReceived("");
  setCustomerName("");
  setCustomerPhone("");
  setDebtNote("");
  setDueDate("");
}

function openPaymentModal() {
   if (!cashierSession.isOpen) {
    showAlert("Kasir belum dibuka. Buka kasir dari Dashboard terlebih dahulu.");
    return;
  }

  if (cart.length === 0) return;
  if (isDiscountTooLarge) return;

  setPaymentMethod("Cash");
setCashReceived(String(cartTotal));
setCustomerName("");
setCustomerPhone("");
setDebtNote("");
setDueDate("");
setIsPaymentOpen(true);
}

function closePaymentModal() {
  setIsPaymentOpen(false);
  setPaymentMethod("Cash");
  setCashReceived("");
  setCustomerName("");
  setCustomerPhone("");
  setDebtNote("");
  setDueDate("");
}

function finishTransaction() {
  if (!isPaymentValid) {
    showAlert("Pembayaran belum valid. Cek uang diterima atau diskon.");
    return;
  }

  const fifoResult = processFifoSale(cart, stockBatches);

  if (!fifoResult.success) {
    showAlert(fifoResult.message);
    return;
  }

  const now = new Date();
  const transactionId = "TRX-" + now.getTime();
  const transactionCode = createTransactionCode();

  const totalProfitBeforeDiscount = fifoResult.items.reduce(
    (total, item) => total + item.profit,
    0
  );

  const paidAmount = isDebtPayment
  ? Math.min(numericCashReceived, cartTotal)
  : cartTotal;

const cashTendered = isDebtPayment
  ? paidAmount
  : numericCashReceived;

const finalChangeAmount = isDebtPayment
  ? 0
  : Math.max(numericCashReceived - cartTotal, 0);

const finalDebtAmount = isDebtPayment
  ? Math.max(cartTotal - paidAmount, 0)
  : 0;

const paymentStatus =
  finalDebtAmount > 0
    ? paidAmount > 0
      ? "partial"
      : "unpaid"
    : "paid";

const transaction = {
  id: transactionId,
  code: transactionCode,
  date: now.toISOString(),
  items: fifoResult.items,
  subtotal: cartSubtotal,
  discount: safeDiscountAmount,
  total: cartTotal,

  // uang yang benar-benar diberikan pembeli
  cashReceived: cashTendered,

  // kembalian yang diberikan ke pembeli
  change: finalChangeAmount,

  paymentMethod: paymentMethod,
  profit: totalProfitBeforeDiscount - safeDiscountAmount,
  cashierName: currentProfile ? currentProfile.name : "",
  cashierRole: currentProfile ? currentProfile.role : "",
  paymentStatus: paymentStatus,

  // uang bersih yang masuk ke kas
  paidAmount: paidAmount,

  debtAmount: finalDebtAmount,
  customerName: customerName.trim(),
  customerPhone: customerPhone.trim(),
  debtNote: debtNote.trim(),
  dueDate: dueDate || "",
};

  onAddTransaction(transaction, fifoResult.updatedBatches);

  setCompletedTransaction(transaction);

  setCart([]);
setPaymentMethod("Cash");
setCashReceived("");
setDiscountAmount("");
setCustomerName("");
setCustomerPhone("");
setDebtNote("");
setDueDate("");
setIsPaymentOpen(false);
}

  const cartQtyTotal = cart.reduce(
    (total, item) => total + Number(item.qty || 0),
    0
  );

  return (
  <div
    className={
      "cashier-page" +
      (isMobileCartOpen && cart.length > 0 ? " mobile-cart-open" : "")
    }
  >
    {!cashierSession.isOpen ? (
      <div className="cashier-closed-alert">
        <div>
          <strong>Kasir belum dibuka</strong>
          <p>Buka kasir dari Dashboard sebelum melakukan transaksi.</p>
        </div>
      </div>
    ) : null}

    <div className="cashier-header-card">
      <div>
        <p className="cashier-eyebrow">POS TOKO</p>
        <h3>Kasir</h3>
        <p>Pilih produk, masukkan ke keranjang, lalu cek total belanja.</p>
      </div>

      <div className="cashier-total-card">
        <span>Total Setelah Diskon</span>
        <strong>{formatRupiah(cartTotal)}</strong>
      </div>
    </div>

    <div className="cashier-workspace">
      <section className="cashier-products-panel">
        <div className="cashier-search-row has-scan-button">
          <input
            ref={searchInputRef}
            type="text"
            value={search}
            placeholder="Cari produk / scan barcode..."
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              const typed = normalizeBarcode(search);
              if (typed.length >= 4 && handleBarcodeInput(typed, { silentUnknown: !/^\d{6,}$/.test(typed) })) {
                event.preventDefault();
                setSearch("");
              } else if (/^\d{6,}$/.test(typed)) {
                event.preventDefault();
                setSearch("");
              }
            }}
          />
          <button
            type="button"
            className={"scan-open-button" + (isScanOpen ? " active" : "")}
            onClick={() => (isScanOpen ? setIsScanOpen(false) : openScan())}
          >
            {isScanOpen ? "Tutup Scan" : "Scan Kamera"}
          </button>
        </div>

        {barcodeNotice ? (
          <div className={"barcode-notice" + (barcodeNotice.ok ? " is-ok" : " is-error")}>
            {barcodeNotice.text}
          </div>
        ) : null}

        {isScanOpen ? (
          <ScanCameraPanel
            products={activeProducts}
            onAddProduct={addFromScan}
            onUndo={decreaseQty}
            onClose={() => setIsScanOpen(false)}
            paused={isPaymentOpen || Boolean(variantPickerProduct)}
            renderPhoto={(item) => <ProductPhoto product={item} size="thumb" />}
          />
        ) : null}

        <div
          className="cashier-category-tabs"
          style={{ "--tab-cols": Math.max(6, Math.ceil(categories.length / 2)) }}
        >
          {categories.map((category) => (
            <button
              key={category}
              type="button"
              className={[
                effectiveCategory === category ? "active" : "",
                category === BEST_SELLER_CATEGORY ? "best-seller-tab" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              onClick={() => setSelectedCategory(category)}
            >
              {category === BEST_SELLER_CATEGORY
                ? "★ TERLARIS"
                : String(category || "").toUpperCase()}
            </button>
          ))}
        </div>

        <div className="cashier-product-grid">
          {filteredProducts.map((product) => {
            const productVariantsForCashier =
              activeVariantsByProductId[product.id] || [];

            const reservedQty = cart
              .filter((item) => item.productId === product.id)
              .reduce(
                (total, item) =>
                  total +
                  Number(item.qty || 0) * Number(item.qtyMultiplier || 1),
                0
              );

            const displayStock = Math.max(
              0,
              Number(product.stock || 0) - reservedQty
            );

            return (
              <button
  key={product.id}
  type="button"
  className={[
    "product-card",
    product.imageUrl ? "photo-tile" : "",
    productVariantsForCashier.length > 0 ? "has-variants" : "no-variants",
    isCashierOpen === false ? "is-cashier-closed" : "",
    displayStock <= 0 ? "is-out-of-stock" : "",
  ]
    .filter(Boolean)
    .join(" ")}
  disabled={isCashierOpen === false || displayStock <= 0}
  onClick={() => handleProductClick(product)}
>
                {product.imageUrl ? (
                  <ProductPhoto product={product} size="tile" />
                ) : null}

                {product.shortLabel ? (
                  <em className="product-short-label">
                    {String(product.shortLabel).toUpperCase()}
                  </em>
                ) : null}

                <div className="product-card-content">
                  <strong>{String(product.name || "").toUpperCase()}</strong>
                </div>

                <div className="product-card-footer">
                  <span>
                    {productVariantsForCashier.length > 0
                      ? productVariantsForCashier.length + " VARIAN"
                      : formatRupiah(product.price)}
                  </span>

                  <small>{formatProductStockLabel(displayStock)}</small>
                </div>
              </button>
            );
          })}

          {filteredProducts.length === 0 ? (
            <div className="product-empty">Produk tidak ditemukan.</div>
          ) : null}
        </div>
      </section>

      <button
        type="button"
        className="mobile-cart-backdrop"
        aria-label="Tutup keranjang"
        onClick={() => setIsMobileCartOpen(false)}
      />

      <aside className="cashier-cart-panel" style={cartDragY !== null ? { transform: "translateY(calc(105% - " + cartDragY + "px))", transition: "none" } : undefined}>
        <div className="cart-header">
          <div>
            <h3>Keranjang</h3>
            <p>{cart.length} jenis produk</p>
          </div>

          <button
            type="button"
            className="mobile-cart-close"
            onClick={() => setIsMobileCartOpen(false)}
          >
            Tutup
          </button>

          {cart.length > 0 ? (
            <button
              type="button"
              className="cart-clear-button"
              onClick={clearCart}
            >
              Kosongkan
            </button>
          ) : null}
        </div>

        <div className="cart-items-scroll">
          {cart.length === 0 ? (
            <div className="empty-cart">
              Keranjang masih kosong
              <span className="empty-state-hint">
                Ketuk produk atau pindai barcode untuk mulai transaksi.
              </span>
            </div>
          ) : (
            cart.map((item) => {
              const cartProduct =
                productById.get(String(item.productId ?? item.id)) || item;

              return (
              <div key={item.cartItemId} className="cart-item">
                <div className="cart-item-main has-thumb">
                  <ProductPhoto product={cartProduct} size="thumb" />

                  <div className="cart-item-text">
                    {cartProduct.shortLabel ? (
                      <em className="cart-short-label">
                        {String(cartProduct.shortLabel).toUpperCase()}
                      </em>
                    ) : null}
                    <h4>{String(item.name || "").toUpperCase()}</h4>
                    <p>
                      {formatRupiah(item.price)} /{" "}
                      {String(item.unit || "PCS").toUpperCase()}
                      {Number(item.qtyMultiplier || 1) > 1
                        ? " • FIFO " +
                          item.qtyMultiplier +
                          " " +
                          String(item.unit || "PCS").toUpperCase()
                        : ""}
                    </p>
                  </div>

                  <strong>{formatRupiah(item.price * item.qty)}</strong>
                </div>

                <div className="cart-qty-row">
                  <button
                    type="button"
                    onClick={() => decreaseQty(item.cartItemId)}
                  >
                    -
                  </button>

                  <span>{item.qty}</span>

                  <button
                    type="button"
                    onClick={() => increaseQty(item.cartItemId)}
                  >
                    +
                  </button>
                </div>
              </div>
              );
            })
          )}
        </div>

        <div className="cart-summary-sticky">
          <label>
            Diskon Rupiah
            <input
              type="text" inputMode="numeric" pattern="[0-9]*"
              min="0"
              value={discountAmount}
              onChange={(event) => setDiscountAmount(event.target.value.replace(/\D/g, ""))}
              placeholder="0"
              disabled={isCashierOpen === false || cart.length === 0}
            />
          </label>

          <div className="cart-summary-line">
            <span>Subtotal</span>
            <strong>{formatRupiah(cartSubtotal)}</strong>
          </div>

          <div className="cart-summary-line">
            <span>Diskon</span>
            <strong>{formatRupiah(safeDiscountAmount)}</strong>
          </div>

          {isDiscountTooLarge ? (
            <div className="discount-error">
              Diskon tidak boleh lebih besar dari subtotal. Silakan periksa
              kembali.
            </div>
          ) : null}

          <button
            type="button"
            className="finish-button cart-pay-button"
            onClick={openPaymentModal}
            disabled={isCashierOpen === false || cart.length === 0 || isDiscountTooLarge}
          >
            Bayar
          </button>
        </div>
      </aside>
    </div>

    <div className={"mobile-cart-bar" + (cart.length === 0 ? " is-empty" : "")}
      onTouchStart={onCartBarTouchStart}
      onTouchMove={onCartBarTouchMove}
      onTouchEnd={onCartBarTouchEnd}
      onTouchCancel={onCartBarTouchEnd}>
      <button
        type="button"
        className="mobile-cart-bar-info"
        onClick={() => setIsMobileCartOpen(true)}
        disabled={cart.length === 0}
      >
        <span>
          {cart.length === 0
            ? "Keranjang kosong"
            : "Keranjang • " + cartQtyTotal + " barang"}
        </span>
        <strong>{formatRupiah(cartTotal)}</strong>
      </button>

      <button
        type="button"
        className="mobile-cart-bar-pay"
        onClick={() => {
          setIsMobileCartOpen(false);
          openPaymentModal();
        }}
        disabled={isCashierOpen === false || cart.length === 0 || isDiscountTooLarge}
      >
        Bayar
      </button>
    </div>

    {variantPickerProduct ? (() => {
      const variantOptions =
        activeVariantsByProductId[variantPickerProduct.id] || [];
      const displayStock = getDisplayStock(variantPickerProduct.id);

      return (
        <div
          className="modal-backdrop"
          onClick={() => setVariantPickerProduct(null)}
        >
          <div
            className="variant-picker-modal"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="variant-picker-header">
              <div>
                <span>Pilih Varian</span>
                <h3>{String(variantPickerProduct.name || "").toUpperCase()}</h3>
                <p>Stok tersedia {displayStock}</p>
              </div>

              <button
                type="button"
                className="modal-close"
                onClick={() => setVariantPickerProduct(null)}
              >
                ×
              </button>
            </div>

            <div className="variant-picker-list">
              {variantOptions.map((variant) => {
                const variantStockNeeded = Number(variant.qtyMultiplier || 1);
                const isVariantOutOfStock =
                  Number(displayStock || 0) < variantStockNeeded;

                return (
                  <button
                    key={variant.id}
                    type="button"
                    className="variant-picker-item"
                    disabled={isCashierOpen === false || isVariantOutOfStock}
                    onClick={() => handleVariantClick(variantPickerProduct, variant)}
                  >
                    <div>
                      <strong>{String(variant.name || "").toUpperCase()}</strong>
                      <span>
                        Ambil stok {variant.qtyMultiplier}{" "}
                        {String(variantPickerProduct.unit || "PCS").toUpperCase()}
                      </span>
                    </div>

                    <strong>{formatRupiah(variant.price)}</strong>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      );
    })() : null}

    {isPaymentOpen ? (
      <div className="modal-backdrop">
        <div className="payment-modal">
          <div className="modal-header">
            <div>
              <h3>Pembayaran</h3>
              <p>Masukkan uang yang diterima dari pembeli.</p>
            </div>

            <button
              type="button"
              className="modal-close"
              onClick={closePaymentModal}
            >
              ×
            </button>
          </div>

          <div className="payment-check-items">
            <span className="payment-check-title">Cek barang sebelum bayar</span>
            <div className="payment-check-list">
              {cart.map((item) => {
                const cartProduct =
                  productById.get(String(item.productId ?? item.id)) || item;

                return (
                  <div key={item.cartItemId} className="payment-check-item">
                    <ProductPhoto product={cartProduct} size="thumb" />
                    <div>
                      {cartProduct.shortLabel ? (
                        <em className="cart-short-label">
                          {String(cartProduct.shortLabel).toUpperCase()}
                        </em>
                      ) : null}
                      <strong>{String(item.name || "").toUpperCase()}</strong>
                    </div>
                    <span>×{item.qty}</span>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="payment-side">
          <div className="payment-total-box">
            <div>
              <span>Subtotal</span>
              <strong>{formatRupiah(cartSubtotal)}</strong>
            </div>

            <div>
              <span>Diskon</span>
              <strong>{formatRupiah(safeDiscountAmount)}</strong>
            </div>

            <div className="payment-grand-total">
              <span>Total Belanja</span>
              <strong>{formatRupiah(cartTotal)}</strong>
            </div>
          </div>

          <div className="payment-method-tabs">
            <button
              type="button"
              className={paymentMethod === "Cash" ? "active" : ""}
              onClick={() => {
                setPaymentMethod("Cash");
                setCashReceived(String(cartTotal));
                setCustomerName("");
                setCustomerPhone("");
                setDebtNote("");
                setDueDate("");
              }}
            >
              Cash
            </button>

            <button
              type="button"
              className={paymentMethod === "Hutang" ? "active" : ""}
              onClick={() => {
                setPaymentMethod("Hutang");
                setCashReceived("0");
              }}
            >
              Hutang
            </button>
          </div>

          <label className="payment-cash-field">
            {paymentMethod === "Hutang" ? "Dibayar Sekarang" : "Uang Diterima"}
            <input
              type="text" inputMode="numeric" pattern="[0-9]*"
              min="0"
              value={cashReceived}
              onChange={(event) => setCashReceived(event.target.value.replace(/\D/g, ""))}
              onKeyDown={(event) => {
                if (event.key === "Enter" && isPaymentValid) {
                  event.preventDefault();
                  finishTransaction();
                }
              }}
              autoFocus
            />
          </label>

          {paymentMethod === "Hutang" ? (
            <div className="payment-form-grid">
              <label>
                Nama Pelanggan
                <input
                  type="text"
                  value={customerName}
                  onChange={(event) => setCustomerName(event.target.value)}
                  placeholder="Contoh: Bu Siti"
                />
              </label>

              <label>
                No WA Pelanggan
                <input
                  type="text"
                  value={customerPhone}
                  onChange={(event) => setCustomerPhone(event.target.value)}
                  placeholder="Opsional"
                />
              </label>

              <label>
                Jatuh Tempo
                <input
                  type="date"
                  value={dueDate}
                  onChange={(event) => setDueDate(event.target.value)}
                />
              </label>

              <div>
                <span>Sisa Hutang</span>
                <strong className={debtAmount > 0 ? "danger-text" : ""}>
                  {formatRupiah(debtAmount)}
                </strong>
              </div>

              <label className="payment-note-field">
                Catatan
                <textarea
                  value={debtNote}
                  onChange={(event) => setDebtNote(event.target.value)}
                  placeholder="Opsional"
                  rows="3"
                />
              </label>
            </div>
          ) : null}

          {paymentMethod === "Cash" ? (
            <div className="quick-amounts">
              {paymentQuickAmounts.map((amount) => (
                <button
                  key={amount}
                  type="button"
                  onClick={() => setCashReceived(String(amount))}
                >
                  {formatRupiah(amount)}
                </button>
              ))}
            </div>
          ) : null}

          {paymentMethod === "Cash" ? (
            <div className="change-box">
              <span>Kembalian</span>
              <strong>{formatRupiah(changeAmount)}</strong>
            </div>
          ) : null}

          {paymentMethod === "Cash" && changeAmount < 0 ? (
            <div className="payment-error">
              Uang diterima masih kurang {formatRupiah(Math.abs(changeAmount))}.
            </div>
          ) : null}

          <div className="modal-actions">
            <button
              type="button"
              className="secondary-button"
              onClick={closePaymentModal}
            >
              Batal
            </button>

            <button
              type="button"
              className="finish-button"
              onClick={finishTransaction}
              disabled={!isPaymentValid}
            >
              Selesaikan Transaksi
            </button>
          </div>
          </div>
        </div>
      </div>
    ) : null}

    {completedTransaction ? (
      <ReceiptModal
        transaction={completedTransaction}
        settings={settings}
        onClose={() => setCompletedTransaction(null)}
      />
    ) : null}
  </div>
);
}

function DashboardPage({
  transactions,
  products,
  stockBatches,
  settings,
  cashierSession,
  onOpenCashierSession,
  onCloseCashierSession,
  onOpenCashierPage,
  onOpenCashInModal,
  onOpenCashOutModal,
  onOpenSettings,
}) {
  const [productSearchToday, setProductSearchToday] = useState("");
  const [showAllProductsToday, setShowAllProductsToday] = useState(false);
  const today = new Date();

  const startOfToday = new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate()
  );

  const startOfTomorrow = new Date(startOfToday);
  startOfTomorrow.setDate(startOfTomorrow.getDate() + 1);

  const todayTransactions = transactions.filter((transaction) => {
  const transactionDate = new Date(transaction.date);

  return (
    isActiveSalesTransaction(transaction) &&
    transactionDate >= startOfToday &&
    transactionDate < startOfTomorrow
  );
});

  const todayRevenue = todayTransactions.reduce(
    (total, transaction) => total + Number(transaction.total || 0),
    0
  );

  const todayProfit = todayTransactions.reduce(
    (total, transaction) => total + Number(transaction.profit || 0),
    0
  );

  const todayDiscount = todayTransactions.reduce(
    (total, transaction) => total + Number(transaction.discount || 0),
    0
  );

  const todayFifoQty = todayTransactions.reduce((total, transaction) => {
    const transactionFifoQty = transaction.items.reduce(
      (itemTotal, item) =>
        itemTotal + Number(item.fifoQty || item.qty || 0),
      0
    );

    return total + transactionFifoQty;
  }, 0);

  const productSalesMap = {};

  todayTransactions.forEach((transaction) => {
    transaction.items.forEach((item) => {
      const key = item.name;

      if (!productSalesMap[key]) {
        productSalesMap[key] = {
          name: item.name,
          qty: 0,
          fifoQty: 0,
          revenue: 0,
        };
      }

      productSalesMap[key].qty =
        productSalesMap[key].qty + Number(item.qty || 0);

      productSalesMap[key].fifoQty =
        productSalesMap[key].fifoQty + Number(item.fifoQty || item.qty || 0);

      productSalesMap[key].revenue =
        productSalesMap[key].revenue + Number(item.subtotal || 0);
    });
  });

  const allProductsToday = Object.values(productSalesMap).sort(
    (a, b) => b.qty - a.qty
  );
  const searchedProductsToday = productSearchToday.trim()
    ? allProductsToday.filter((product) =>
        product.name.toLowerCase().includes(productSearchToday.trim().toLowerCase())
      )
    : allProductsToday;
  const topProductsToday =
    productSearchToday.trim() || showAllProductsToday
      ? searchedProductsToday
      : searchedProductsToday.slice(0, 5);

  const lowStockProducts = products
    .filter((product) => product.active)
    .map((product) => {
      const totalStock = getProductStockFromBatches(product.id, stockBatches);

      return {
        id: product.id,
        name: product.name,
        category: product.category,
        stock: totalStock,
        unit: product.unit,
      };
    })
    .filter((product) => product.stock <=
    Number(settings.lowStockThreshold || 10))
    .sort((a, b) => a.stock - b.stock)
    .slice(0, 8);

const unsyncedTransactions = transactions.filter(
  (transaction) =>
    transaction.syncStatus === "failed" || transaction.syncStatus === "pending"
);

const failedTransactions = transactions.filter(
  (transaction) => transaction.syncStatus === "failed"
);

const pendingTransactions = transactions.filter(
  (transaction) => transaction.syncStatus === "pending"
);

const dashboardCashierOpenTime = cashierSession.openedAt
  ? new Date(cashierSession.openedAt)
  : null;

const dashboardCashierTransactions = dashboardCashierOpenTime
  ? transactions.filter((transaction) => {
      const transactionDate = new Date(transaction.date);

      return (
        isActiveSalesTransaction(transaction) &&
        transactionDate >= dashboardCashierOpenTime
      );
    })
  : [];

const dashboardCashierSalesTotal = dashboardCashierTransactions.reduce(
  (total, transaction) =>
    total + Number(transaction.paidAmount || transaction.total || 0),
  0
);

const dashboardCashierProfitTotal = dashboardCashierTransactions.reduce(
  (total, transaction) => total + Number(transaction.profit || 0),
  0
);

const dashboardCashInTotal = (cashierSession.cashIn || []).reduce(
  (total, item) => total + Number(item.amount || 0),
  0
);

const dashboardCashOutTotal = (cashierSession.cashOut || []).reduce(
  (total, item) => total + Number(item.amount || 0),
  0
);

const dashboardEstimatedCash =
  Number(cashierSession.openingCash || 0) +
  dashboardCashierSalesTotal +
  dashboardCashInTotal -
  dashboardCashOutTotal;

// Ringkasan gaya dashboard prototipe, dihitung hanya dari data yang sudah
// dimuat aplikasi. Tidak ada query/migrasi baru dan data Supabase tidak diubah.
const activeStockProducts = products
  .filter((product) => product.active)
  .map((product) => ({
    ...product,
    stock: getProductStockFromBatches(product.id, stockBatches),
  }));
const activeProductIds = new Set(
  activeStockProducts.map((product) => String(product.id))
);
const totalStockUnits = activeStockProducts.reduce(
  (total, product) => total + Number(product.stock || 0),
  0
);
const inventoryValue = stockBatches.reduce((total, batch) => {
  if (!activeProductIds.has(String(batch.productId))) return total;
  return total + Number(batch.qtyRemaining || 0) * Number(batch.cost || 0);
}, 0);
const lowStockThreshold = Number(settings.lowStockThreshold || 10);
const emptyStockCount = activeStockProducts.filter(
  (product) => Number(product.stock || 0) <= 0
).length;
const lowStockCount = activeStockProducts.filter((product) => {
  const stock = Number(product.stock || 0);
  return stock > 0 && stock <= lowStockThreshold;
}).length;
const healthyStockCount = Math.max(
  activeStockProducts.length - emptyStockCount - lowStockCount,
  0
);
const stockHealthPercent =
  activeStockProducts.length > 0
    ? Math.round((healthyStockCount / activeStockProducts.length) * 100)
    : 0;
const healthyStockShare =
  activeStockProducts.length > 0
    ? (healthyStockCount / activeStockProducts.length) * 100
    : 0;
const lowStockShare =
  activeStockProducts.length > 0
    ? (lowStockCount / activeStockProducts.length) * 100
    : 0;
const todayMarginPercent =
  todayRevenue > 0 ? (todayProfit / todayRevenue) * 100 : 0;
const lastSevenDaysSales = Array.from({ length: 7 }, (_, index) => {
  const dayStart = new Date(startOfToday);
  dayStart.setDate(dayStart.getDate() - (6 - index));
  const dayEnd = new Date(dayStart);
  dayEnd.setDate(dayEnd.getDate() + 1);
  const revenue = transactions.reduce((total, transaction) => {
    const transactionDate = new Date(transaction.date);
    if (
      !isActiveSalesTransaction(transaction) ||
      transactionDate < dayStart ||
      transactionDate >= dayEnd
    ) {
      return total;
    }
    return total + Number(transaction.total || 0);
  }, 0);
  return {
    key: dayStart.toISOString(),
    label: dayStart.toLocaleDateString("id-ID", { weekday: "short" }),
    revenue,
    isToday: index === 6,
  };
});
const maxSevenDaysRevenue = Math.max(
  ...lastSevenDaysSales.map((day) => day.revenue),
  0
);
const compactRupiah = (value) =>
  "Rp" +
  new Intl.NumberFormat("id-ID", {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(Number(value || 0));

  return (
    <div className="dashboard-page">
      <div className="dashboard-header">
  <div className="dashboard-hero-grid">
    <div className="cashier-command-panel">
      <div>
        <span>Status Kasir</span>
        <strong>{cashierSession.isOpen ? "Kasir Dibuka" : "Kasir Ditutup"}</strong>
        <p>
          {cashierSession.isOpen && cashierSession.openedAt
            ? "Dibuka " +
              new Date(cashierSession.openedAt).toLocaleTimeString("id-ID", {
                hour: "2-digit",
                minute: "2-digit",
                timeZone: "Asia/Jakarta",
              })
            : "Buka kasir sebelum mulai transaksi."}
        </p>
      </div>

      <div className="cashier-command-actions">
        <button
          type="button"
          className="primary-action-button"
          onClick={onOpenCashierSession}
          disabled={cashierSession.isOpen}
        >
          Buka Kasir
        </button>

        <button
          type="button"
          className="secondary-button"
          onClick={onOpenCashierPage}
          disabled={!cashierSession.isOpen}
        >
          Ke Kasir
        </button>

        <button
          type="button"
          className="secondary-button"
          onClick={onOpenCashInModal}
          disabled={!cashierSession.isOpen}
        >
          Pemasukan
        </button>

        <button
          type="button"
          className="secondary-button"
          onClick={onOpenCashOutModal}
          disabled={!cashierSession.isOpen}
        >
          Pengeluaran
        </button>

        <button
          type="button"
          className="danger-button"
          onClick={onCloseCashierSession}
          disabled={!cashierSession.isOpen}
        >
          Tutup Kasir
        </button>
      </div>
    </div>

    <div className="cashier-today-panel">
      <div className="cashier-today-panel-header">
        <div>
          <span>Ringkasan Kasir Hari Ini</span>
          <strong>{formatRupiah(dashboardEstimatedCash)}</strong>
          <p>Estimasi uang akhir kasir saat ini.</p>
        </div>

        <div className={cashierSession.isOpen ? "cashier-today-status open" : "cashier-today-status closed"}>
          {cashierSession.isOpen ? "Aktif" : "Tutup"}
        </div>
      </div>

      <div className="cashier-today-metrics">
        <div>
          <span>Modal Awal</span>
          <strong>{formatRupiah(cashierSession.openingCash || 0)}</strong>
        </div>

        <div>
          <span>Kas Diterima</span>
          <strong>{formatRupiah(dashboardCashierSalesTotal)}</strong>
        </div>

        <div>
          <span>Pemasukan</span>
          <strong>{formatRupiah(dashboardCashInTotal)}</strong>
        </div>

        <div>
          <span>Pengeluaran</span>
          <strong>{formatRupiah(dashboardCashOutTotal)}</strong>
        </div>

        <div>
          <span>Transaksi Sesi</span>
          <strong>{dashboardCashierTransactions.length}</strong>
        </div>

        <div>
          <span>Profit Sesi</span>
          <strong>{formatRupiah(dashboardCashierProfitTotal)}</strong>
        </div>
      </div>
    </div>
  </div>

</div>

      <div className="dashboard-summary dashboard-summary-primary">
        <div className="kpi-hero">
          <span>Omzet Hari Ini</span>
          <strong>{formatRupiah(todayRevenue)}</strong>
          <small>{todayTransactions.length} transaksi hari ini</small>
        </div>
        <div>
          <span>Profit FIFO Hari Ini</span>
          <strong>{formatRupiah(todayProfit)}</strong>
          <small>Margin {todayMarginPercent.toFixed(1).replace(".", ",")}% dari omzet</small>
        </div>
        <div>
          <span>Transaksi Hari Ini</span>
          <strong>{todayTransactions.length}</strong>
          <small>{todayFifoQty} qty FIFO keluar</small>
        </div>
        <div className={lowStockCount + emptyStockCount > 0 ? "kpi-alert" : ""}>
          <span>Produk Stok Rendah / Habis</span>
          <strong>{lowStockCount + emptyStockCount}</strong>
          <small>Batas stok {settings.lowStockThreshold} atau kurang</small>
        </div>
      </div>

      <div className="dashboard-insights">
        <section className="dashboard-insight-card">
          <div className="section-title">
            <h4>Penjualan 7 Hari Terakhir</h4>
            <p>Omzet harian dari transaksi aktif yang sudah dimuat.</p>
          </div>
          <div className="dashboard-sales-chart" aria-label="Grafik penjualan tujuh hari terakhir">
            {lastSevenDaysSales.map((day) => (
              <div
                key={day.key}
                className={"dashboard-sales-day" + (day.isToday ? " is-today" : "")}
                title={day.label + ": " + formatRupiah(day.revenue)}
              >
                <span className="dashboard-sales-value">{compactRupiah(day.revenue)}</span>
                <div className="dashboard-sales-track">
                  <div
                    className="dashboard-sales-bar"
                    style={{
                      height:
                        (maxSevenDaysRevenue > 0
                          ? Math.max((day.revenue / maxSevenDaysRevenue) * 100, day.revenue > 0 ? 6 : 2)
                          : 2) + "%",
                    }}
                  />
                </div>
                <span className="dashboard-sales-label">{day.label}</span>
              </div>
            ))}
          </div>
        </section>

        <section className="dashboard-insight-card">
          <div className="section-title">
            <h4>Kesehatan Stok</h4>
            <p>Produk aktif berdasarkan batas stok rendah saat ini.</p>
          </div>
          <div className="dashboard-stock-health">
            <div
              className="dashboard-stock-donut"
              style={{
                background:
                  "conic-gradient(#059669 0 " + healthyStockShare + "%, #d97706 " +
                  healthyStockShare + "% " + (healthyStockShare + lowStockShare) +
                  "%, #dc2626 " + (healthyStockShare + lowStockShare) + "% 100%)",
              }}
              aria-label={"Kesehatan stok " + stockHealthPercent + " persen"}
            >
              <div>
                <strong>{stockHealthPercent}%</strong>
                <span>sehat</span>
              </div>
            </div>
            <div className="dashboard-stock-legend">
              <div><span className="is-healthy" />Sehat<strong>{healthyStockCount}</strong></div>
              <div><span className="is-low" />Stok rendah<strong>{lowStockCount}</strong></div>
              <div><span className="is-empty" />Habis<strong>{emptyStockCount}</strong></div>
            </div>
          </div>
        </section>
      </div>

      <div className="dashboard-summary dashboard-summary-secondary">
        <div><span>Nilai Stok FIFO</span><strong>{formatRupiah(inventoryValue)}</strong></div>
        <div><span>Total Unit Stok</span><strong>{totalStockUnits.toLocaleString("id-ID")}</strong><small>{activeStockProducts.length} produk aktif</small></div>
        <div><span>Qty FIFO Keluar</span><strong>{todayFifoQty}</strong></div>
        <div><span>Diskon Hari Ini</span><strong>{formatRupiah(todayDiscount)}</strong></div>
        <div><span>Total Riwayat Transaksi</span><strong>{transactions.length}</strong></div>
        <div>
          <span>Status Supabase</span>
          <strong>{settings.autoLoadSupabase ? "Auto Load ON" : "Auto Load OFF"}</strong>
          <small>{unsyncedTransactions.length > 0 ? failedTransactions.length + " gagal, " + pendingTransactions.length + " pending" : "Semua transaksi lokal aman"}</small>
        </div>
      </div>

      {unsyncedTransactions.length > 0 ? (
  <div className="sync-warning-box">
    <div>
      <strong>Ada transaksi belum tersinkron</strong>
      <p>
        Klik tombol di bawah untuk masuk ke Pengaturan lalu jalankan Sinkron
        Ulang Gagal.
      </p>
    </div>

    <button
      type="button"
      className="secondary-button"
      onClick={onOpenSettings}
    >
      Buka Pengaturan
    </button>
  </div>
) : null}

      <div className="dashboard-grid">
        <div className="dashboard-section">
          <div className="section-title">
            <h4>Penjualan Produk Hari Ini</h4>
            <p>Cari nama barang, misalnya es kristal, untuk lihat laku berapa hari ini.</p>
          </div>
          <input type="search" value={productSearchToday} onChange={(event) => setProductSearchToday(event.target.value)} placeholder="Cari produk hari ini..." aria-label="Cari produk yang terjual hari ini" style={{ width: "100%", padding: "10px 12px", marginBottom: 10, borderRadius: 10 }} />

          <div className="dashboard-list">
            {topProductsToday.map((product, index) => (
              <div key={product.name} className="dashboard-list-item">
                <div>
                  <strong>
                    {index + 1}. {product.name}
                  </strong>
                  <p>
                    Qty jual {product.qty} • FIFO keluar {product.fifoQty}
                  </p>
                </div>

                <span>{formatRupiah(product.revenue)}</span>
              </div>
            ))}

            {topProductsToday.length === 0 ? (
              <div className="empty-state">
                {productSearchToday.trim() ? "Produk itu belum ada yang laku hari ini." : "Belum ada penjualan hari ini."}
              </div>
            ) : null}
            {!productSearchToday.trim() && allProductsToday.length > 5 ? (
              <button type="button" className="secondary-button" onClick={() => setShowAllProductsToday(!showAllProductsToday)}>
                {showAllProductsToday ? "Tampilkan 5 teratas saja" : "Lihat semua " + allProductsToday.length + " produk laku hari ini"}
              </button>
            ) : null}
          </div>
        </div>

        <div className="dashboard-section">
          <div className="section-title">
            <h4>Stok Rendah</h4>
            <p>Produk aktif dengan stok FIFO {settings.lowStockThreshold} atau kurang.</p>
          </div>

          <div className="dashboard-list">
            {lowStockProducts.map((product) => (
              <div key={product.id} className="dashboard-list-item">
                <div>
                  <strong>{product.name}</strong>
                  <p>{product.category}</p>
                </div>

                <span>
                  {product.stock} {product.unit}
                </span>
              </div>
            ))}

            {lowStockProducts.length === 0 ? (
              <div className="empty-state">
                Tidak ada stok rendah.
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <div className="dashboard-section">
        <div className="section-title">
          <h4>Transaksi Terbaru Hari Ini</h4>
          <p>5 transaksi terakhir dari hari ini.</p>
        </div>

        <div className="dashboard-table-wrap">
          <table className="dashboard-table">
            <thead>
              <tr>
                <th>Kode</th>
                <th>Waktu</th>
                <th>Item</th>
                <th>Total</th>
                <th>Profit</th>
              </tr>
            </thead>

            <tbody>
              {todayTransactions.slice(0, 5).map((transaction) => (
                <tr key={transaction.id}>
                  <td>
                    <strong>{transaction.code}</strong>
                  </td>
                  <td>
                    {new Date(transaction.date).toLocaleTimeString("id-ID", {
                      hour: "2-digit",
                      minute: "2-digit",
                      timeZone: "Asia/Jakarta",
                    })}
                  </td>
                  <td>{transaction.items.length}</td>
                  <td>{formatRupiah(transaction.total || 0)}</td>
                  <td>{formatRupiah(transaction.profit || 0)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          {todayTransactions.length === 0 ? (
            <div className="empty-state">
              Belum ada transaksi hari ini.
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function ProductsPage({
  products,
  productVariants,
  onAddProduct,
  onUpdateProduct,
  onDeactivateProduct,
  onActivateProduct,
  onAddProductVariant,
  onUpdateProductVariant,
  onDeactivateProductVariant,
  onActivateProductVariant,
}) {
  const [isProductFormOpen, setIsProductFormOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState(null);
  const [productName, setProductName] = useState("");
  const [productCategory, setProductCategory] = useState("");
  const [productPrice, setProductPrice] = useState("");
  const [productUnit, setProductUnit] = useState("pcs");
  const [productBarcode, setProductBarcode] = useState("");
  const [isBarcodeScanOpen, setIsBarcodeScanOpen] = useState(false);
  const [selectedVariantProduct, setSelectedVariantProduct] = useState(null);
  const [editingVariant, setEditingVariant] = useState(null);
  const [variantName, setVariantName] = useState("");
  const [variantQtyMultiplier, setVariantQtyMultiplier] = useState("");
  const [variantPrice, setVariantPrice] = useState("");
const [productSearch, setProductSearch] = useState("");
  const [photoProduct, setPhotoProduct] = useState(null);
  const [trainProduct, setTrainProduct] = useState(null);
  const scanRefsState = useScanRefs();
  const scanRefCountByProduct = useMemo(() => {
    const counts = {};
    scanRefsState.rows.forEach((row) => {
      if (row.model === SCAN_MODEL_ID) {
        const key = String(row.product_id);
        counts[key] = (counts[key] || 0) + 1;
      }
    });
    return counts;
  }, [scanRefsState.rows]);
  const [photoDraft, setPhotoDraft] = useState(null); // { blob, extension, previewUrl, size }
  const [photoRemoved, setPhotoRemoved] = useState(false);
  const [photoLabel, setPhotoLabel] = useState("");
  const [isPhotoBusy, setIsPhotoBusy] = useState(false);
  const [photoMessage, setPhotoMessage] = useState("");

  useEffect(() => {
    return () => {
      if (photoDraft?.previewUrl) {
        URL.revokeObjectURL(photoDraft.previewUrl);
      }
    };
  }, [photoDraft]);

  function openPhotoModal(product) {
    setPhotoProduct(product);
    setPhotoDraft(null);
    setPhotoRemoved(false);
    setPhotoLabel(product.shortLabel || "");
    setPhotoMessage("");
  }

  function closePhotoModal() {
    if (isPhotoBusy) {
      return;
    }

    setPhotoProduct(null);
    setPhotoDraft(null);
    setPhotoRemoved(false);
    setPhotoLabel("");
    setPhotoMessage("");
  }

  async function handlePhotoFileChange(event) {
    const file = event.target.files && event.target.files[0];
    event.target.value = "";

    if (!file) {
      return;
    }

    setIsPhotoBusy(true);
    setPhotoMessage("Mengecilkan foto...");

    try {
      const result = await compressProductImage(file);
      setPhotoDraft({
        blob: result.blob,
        extension: result.extension,
        previewUrl: URL.createObjectURL(result.blob),
        size: result.blob.size,
      });
      setPhotoRemoved(false);
      setPhotoMessage(
        "Foto siap (" + Math.max(1, Math.round(result.blob.size / 1024)) + " KB). Tekan Simpan."
      );
    } catch (error) {
      console.error(error);
      setPhotoMessage(error.message || "Foto gagal diproses.");
    } finally {
      setIsPhotoBusy(false);
    }
  }

  async function savePhotoChanges() {
    if (!photoProduct) {
      return;
    }

    const oldImageUrl = photoProduct.imageUrl || null;
    const needsUpload = Boolean(photoDraft);
    const needsRemove = !needsUpload && photoRemoved && Boolean(oldImageUrl);

    if ((needsUpload || needsRemove) && navigator.onLine === false) {
      setPhotoMessage("Sedang offline. Foto hanya bisa disimpan saat ada internet.");
      return;
    }

    if ((needsUpload || needsRemove) && !areProductPhotosAvailable()) {
      setPhotoMessage(
        "Database belum siap untuk foto. Jalankan migrasi foto produk dulu (lihat SETUP.md)."
      );
      return;
    }

    setIsPhotoBusy(true);
    setPhotoMessage(needsUpload ? "Mengupload foto..." : "Menyimpan...");

    try {
      let nextImageUrl = oldImageUrl;

      if (needsUpload) {
        nextImageUrl = await uploadProductImageToSupabase(
          photoProduct.id,
          photoDraft.blob,
          photoDraft.extension
        );
      } else if (needsRemove) {
        nextImageUrl = null;
      }

      await onUpdateProduct({
        ...photoProduct,
        imageUrl: nextImageUrl,
        shortLabel: photoLabel.trim().slice(0, 12),
      });

      // Hapus file lama (kalau diganti/dihapus). Gagal hapus tidak masalah.
      if (oldImageUrl && oldImageUrl !== nextImageUrl) {
        deleteProductImageFromSupabase(oldImageUrl).catch((error) =>
          console.warn("Foto lama gagal dihapus:", error)
        );
      }

      setIsPhotoBusy(false);
      setPhotoProduct(null);
      setPhotoDraft(null);
      setPhotoRemoved(false);
      setPhotoLabel("");
      setPhotoMessage("");
    } catch (error) {
      console.error(error);
      setIsPhotoBusy(false);
      setPhotoMessage("Gagal menyimpan foto: " + (error.message || "coba lagi."));
    }
  }

const sortedProducts = [...products].sort((a, b) =>
  String(a.name || "").localeCompare(String(b.name || ""), "id-ID", {
    sensitivity: "base",
    numeric: true,
  })
);

const filteredProducts = sortedProducts.filter((product) => {
  const keyword = productSearch.trim().toLowerCase();

  if (!keyword) {
    return true;
  }

  return (
    product.name.toLowerCase().includes(keyword) ||
    product.category.toLowerCase().includes(keyword) ||
    product.unit.toLowerCase().includes(keyword)
  );
});

  const activeProductCount = products.filter((product) => product.active).length;
  const inactiveProductCount = products.length - activeProductCount;

  function resetProductForm() {
    setEditingProduct(null);
    setProductName("");
    setProductCategory("");
    setProductPrice("");
    setProductUnit("pcs");
    setProductBarcode("");
    setIsBarcodeScanOpen(false);
  }

  function openAddProductForm() {
    resetProductForm();
    setIsProductFormOpen(true);
  }

  function openEditProductForm(product) {
    setEditingProduct(product);
    setProductName(product.name);
    setProductCategory(product.category);
    setProductPrice(String(product.price));
    setProductUnit(product.unit);
    setProductBarcode(product.barcode || "");
    setIsProductFormOpen(true);
  }

  function closeProductForm() {
    setIsProductFormOpen(false);
    resetProductForm();
  }

  function submitProductForm(event) {
    event.preventDefault();

    const name = productName.trim();
    const category = productCategory.trim();
    const price = Number(productPrice || 0);
    const unit = productUnit.trim();
    const barcode = normalizeBarcode(productBarcode);
    const barcodeOwner = barcode
      ? findBarcodeOwner(products, barcode, editingProduct ? editingProduct.id : null)
      : null;

    if (barcodeOwner) {
      alert(
        "Barcode " + barcode + " sudah dipakai produk \"" + barcodeOwner.name +
          "\". Satu barcode hanya boleh untuk satu produk."
      );
      return;
    }

    if (!name) {
      alert("Nama produk wajib diisi.");
      return;
    }

    if (!category) {
      alert("Kategori produk wajib diisi.");
      return;
    }

    if (price <= 0) {
      alert("Harga jual harus lebih dari 0.");
      return;
    }

    if (!unit) {
      alert("Satuan wajib diisi.");
      return;
    }

    if (editingProduct) {
      const updatedProduct = {
        ...editingProduct,
        name: name,
        category: category,
        price: price,
        unit: unit,
        barcode: barcode,
      };

      onUpdateProduct(updatedProduct);
      showTtmToast("Produk tersimpan: " + name);
      closeProductForm();
      markSavedRow("product-" + updatedProduct.id);
      return;
    }

    const newProduct = {
      id: Date.now(),
      name: name,
      category: category,
      price: price,
      cost: 0,
      stock: 0,
      unit: unit,
      barcode: barcode,
      active: true,
    };

    onAddProduct(newProduct);
    showTtmToast("Produk ditambahkan: " + name);
    closeProductForm();
    markSavedRow("product-" + newProduct.id);
  }

  function resetVariantForm() {
  setEditingVariant(null);
  setVariantName("");
  setVariantQtyMultiplier("");
  setVariantPrice("");
}

function openVariantModal(product) {
  setSelectedVariantProduct(product);
  resetVariantForm();
}

function closeVariantModal() {
  setSelectedVariantProduct(null);
  resetVariantForm();
}

function openEditVariantForm(variant) {
  setEditingVariant(variant);
  setVariantName(variant.name);
  setVariantQtyMultiplier(String(variant.qtyMultiplier));
  setVariantPrice(String(variant.price));
}

function submitVariantForm(event) {
  event.preventDefault();

  if (!selectedVariantProduct) {
    alert("Produk belum dipilih.");
    return;
  }

  const name = variantName.trim();
  const qtyMultiplier = Number(variantQtyMultiplier || 0);
  const price = Number(variantPrice || 0);

  if (!name) {
    alert("Nama varian wajib diisi.");
    return;
  }

  if (qtyMultiplier <= 0) {
    alert("Qty multiplier harus lebih dari 0.");
    return;
  }

  if (price <= 0) {
    alert("Harga varian harus lebih dari 0.");
    return;
  }

  if (editingVariant) {
    const updatedVariant = {
      ...editingVariant,
      name: name,
      qtyMultiplier: qtyMultiplier,
      price: price,
    };

    onUpdateProductVariant(updatedVariant);
    showTtmToast("Varian tersimpan: " + name);
    resetVariantForm();
    return;
  }

  const newVariant = {
    id: Date.now(),
    productId: selectedVariantProduct.id,
    name: name,
    qtyMultiplier: qtyMultiplier,
    price: price,
    active: true,
  };

  onAddProductVariant(newVariant);
  showTtmToast("Varian ditambahkan: " + name);
  resetVariantForm();
}

  return (
    <div>
      <div className="products-header">
  <div>
    <h3>Produk</h3>
    <p className="muted">
      Kelola data produk. Stok tetap dikelola dari batch FIFO di menu Stok.
    </p>
  </div>
</div>

      <div className="products-summary">
  <div>
    <span>Total Produk</span>
    <strong>{products.length}</strong>
  </div>

  <div>
    <span>Produk Aktif</span>
    <strong>{activeProductCount}</strong>
  </div>

  <div>
    <span>Produk Nonaktif</span>
    <strong>{inactiveProductCount}</strong>
  </div>
</div>

<div className="products-sticky-tools">
  <div className="products-search-box">
    <span>🔎</span>
    <input
      type="text"
      value={productSearch}
      onChange={(event) => setProductSearch(event.target.value)}
      placeholder="Cari nama produk, kategori, atau satuan..."
    />
  </div>

  <div className="products-tool-actions">
    <span className="products-result-count">
      {filteredProducts.length} dari {products.length} produk
    </span>

    <button
      type="button"
      className="primary-action-button"
      onClick={openAddProductForm}
    >
      Tambah Produk
    </button>
  </div>
</div>

<div className="products-table-wrap">
        <table className="products-table">
          <thead>
            <tr>
              <th>Produk</th>
              <th>Kategori</th>
              <th>Harga Jual</th>
              <th>Satuan</th>
              <th>Varian</th>
              <th>Status</th>
              <th>Aksi</th>
            </tr>
          </thead>

          <tbody>
            {filteredProducts.map((product) => {
  const activeVariantCount = productVariants.filter(
    (variant) => variant.productId === product.id && variant.active
  ).length;

  return (
    <tr key={product.id} data-saved-key={"product-" + product.id} className={product.active ? "" : "inactive-product-row"}>
                <td>
                  <div className="product-name-with-photo">
                    <ProductPhoto product={product} size="thumb" />
                    <div>
                      <strong>{product.name}</strong>
                      {product.shortLabel ? (
                        <em className="cart-short-label">
                          {String(product.shortLabel).toUpperCase()}
                        </em>
                      ) : null}
                    </div>
                  </div>
                </td>
                <td>{product.category}</td>
                <td>{formatRupiah(product.price)}</td>
                <td>{product.unit}</td>
                <td>
                  <span className="variant-count-pill">
                    {activeVariantCount} varian
                  </span>
                </td>
                <td>
                  <span className={product.active ? "product-status active" : "product-status inactive"}>
                    {product.active ? "Aktif" : "Nonaktif"}
                  </span>
                </td>
                <td>
  <div className="table-actions">
    <button
      type="button"
      className="small-edit-button"
      onClick={() => openEditProductForm(product)}
    >
      Edit
    </button>

    <button
      type="button"
      className="small-variant-button"
      onClick={() => openVariantModal(product)}
    >
      Varian
    </button>

    <button
      type="button"
      className="small-photo-button"
      onClick={() => openPhotoModal(product)}
    >
      {product.imageUrl ? "Ganti Foto" : "Foto"}
    </button>

    <button
      type="button"
      className="small-photo-button small-scan-button"
      onClick={() => {
        localStorage.setItem(SCAN_USED_STORAGE_KEY, "1");
        setTrainProduct(product);
      }}
    >
      Latih Kamera
      {scanRefCountByProduct[String(product.id)]
        ? " (" + scanRefCountByProduct[String(product.id)] + ")"
        : ""}
    </button>

    {product.active ? (
      <button
        type="button"
        className="small-danger-button"
        onClick={() => onDeactivateProduct(product.id)}
      >
        Nonaktifkan
      </button>
    ) : (
      <button
        type="button"
        className="small-activate-button"
        onClick={() => onActivateProduct(product.id)}
      >
        Aktifkan
      </button>
    )}
  </div>
</td>
              </tr>
              );
            })}
          </tbody>
        </table>

        {products.length === 0 ? (
  <div className="empty-state">
    Belum ada produk.
    <span className="empty-state-hint">
      Tekan tombol Tambah Produk untuk membuat produk pertama.
    </span>
  </div>
) : null}

{products.length > 0 && filteredProducts.length === 0 ? (
  <div className="empty-state">
    Tidak ada produk yang cocok dengan pencarian.
    <span className="empty-state-hint">
      Coba kata lain, atau kosongkan kolom pencarian.
    </span>
  </div>
) : null}
      </div>

      {trainProduct ? (
        <TrainCameraModal
          product={trainProduct}
          products={products}
          onClose={() => setTrainProduct(null)}
          renderPhoto={(item) => <ProductPhoto product={item} size="thumb" />}
        />
      ) : null}

      {photoProduct ? (
        <div className="modal-backdrop" onClick={closePhotoModal}>
          <div
            className="product-modal product-photo-modal"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="modal-header">
              <div>
                <h3>Foto & Label Produk</h3>
                <p>{photoProduct.name}</p>
              </div>

              <button
                type="button"
                className="modal-close"
                onClick={closePhotoModal}
                disabled={isPhotoBusy}
              >
                ×
              </button>
            </div>

            <div className="product-photo-editor">
              <div className="product-photo-preview">
                {photoDraft ? (
                  <span className="product-photo product-photo-large">
                    <img src={photoDraft.previewUrl} alt="Pratinjau foto baru" />
                  </span>
                ) : (
                  <ProductPhoto
                    product={
                      photoRemoved ? { ...photoProduct, imageUrl: null } : photoProduct
                    }
                    size="large"
                  />
                )}

                {photoLabel.trim() ? (
                  <em className="product-short-label preview">
                    {photoLabel.trim().toUpperCase()}
                  </em>
                ) : null}
              </div>

              <p className="product-photo-help">
                Foto bagian depan kemasan, dari dekat, dengan cahaya terang.
                Foto otomatis dikecilkan supaya hemat kuota. Bapak/Ibu kasir akan
                melihat foto ini di tombol produk.
              </p>

              <div className="product-photo-actions">
                <label className={isPhotoBusy ? "photo-pick-button disabled" : "photo-pick-button"}>
                  {photoProduct.imageUrl || photoDraft ? "Ambil / Pilih Foto Lain" : "Ambil / Pilih Foto"}
                  <input
                    type="file"
                    accept="image/*"
                    capture="environment"
                    onChange={handlePhotoFileChange}
                    disabled={isPhotoBusy}
                  />
                </label>

                {(photoProduct.imageUrl && !photoRemoved) || photoDraft ? (
                  <button
                    type="button"
                    className="small-danger-button"
                    disabled={isPhotoBusy}
                    onClick={() => {
                      setPhotoDraft(null);
                      setPhotoRemoved(true);
                      setPhotoMessage("Foto akan dihapus setelah Simpan.");
                    }}
                  >
                    Hapus Foto
                  </button>
                ) : null}
              </div>

              <label className="product-photo-label-input">
                Label besar (opsional)
                <input
                  type="text"
                  maxLength={12}
                  value={photoLabel}
                  onChange={(event) => setPhotoLabel(event.target.value)}
                  placeholder="Contoh: PENDEK, LONG, 8cm, 10cm"
                />
                <small>
                  Tulisan tebal di tombol kasir untuk membedakan produk yang mirip.
                  Maks 12 huruf.
                </small>
              </label>

              {photoMessage ? (
                <div className="product-photo-message">{photoMessage}</div>
              ) : null}

              <div className="modal-actions">
                <button
                  type="button"
                  className="secondary-button"
                  onClick={closePhotoModal}
                  disabled={isPhotoBusy}
                >
                  Batal
                </button>
                <button
                  type="button"
                  className="primary-action-button"
                  onClick={savePhotoChanges}
                  disabled={isPhotoBusy}
                >
                  {isPhotoBusy ? "Menyimpan..." : "Simpan"}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {isProductFormOpen ? (
        <div className="modal-backdrop">
          <div className="product-modal">
            <div className="modal-header">
              <div>
                <h3>{editingProduct ? "Edit Produk" : "Tambah Produk"}</h3>
                <p>Isi data produk. Batch stok ditambahkan dari menu Stok.</p>
              </div>

              <button type="button" className="modal-close" onClick={closeProductForm}>
                ×
              </button>
            </div>

            <form className="product-form" onSubmit={submitProductForm}>
              <label>
                Nama Produk
                <input
                  type="text"
                  value={productName}
                  onChange={(event) => setProductName(event.target.value)}
                  placeholder="Contoh: Sosis Champ 375gr"
                />
              </label>

              <label>
                Kategori
                <input
                  type="text"
                  value={productCategory}
                  onChange={(event) => setProductCategory(event.target.value)}
                  placeholder="Contoh: Sosis"
                />
              </label>

              <label>
                Harga Jual
                <input
                  type="text" inputMode="numeric" pattern="[0-9]*"
                  min="1"
                  value={productPrice}
                  onChange={(event) => setProductPrice(event.target.value.replace(/\D/g, ""))}
                  placeholder="Contoh: 24500"
                />
              </label>

              <label>
                Satuan
                <input
                  type="text"
                  value={productUnit}
                  onChange={(event) => setProductUnit(event.target.value)}
                  placeholder="pcs, pack, ball"
                />
              </label>

              <label>
                Barcode (opsional)
                <div className="barcode-field-row">
                  <input
                    type="text"
                    inputMode="numeric"
                    value={productBarcode}
                    onChange={(event) => setProductBarcode(event.target.value)}
                    onKeyDown={(event) => {
                      // Scanner pistol mengetik angka lalu Enter: jangan langsung simpan form.
                      if (event.key === "Enter") event.preventDefault();
                    }}
                    placeholder="Scan atau ketik nomor barcode"
                  />
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => setIsBarcodeScanOpen(true)}
                  >
                    Scan Barcode
                  </button>
                </div>
                {(() => {
                  const code = normalizeBarcode(productBarcode);
                  const owner = code
                    ? findBarcodeOwner(products, code, editingProduct ? editingProduct.id : null)
                    : null;
                  return owner ? (
                    <small className="barcode-warning">
                      Barcode ini sudah dipakai: {owner.name}
                    </small>
                  ) : (
                    <small className="barcode-hint">
                      Bisa diisi pakai kamera (tombol Scan Barcode) atau scanner pistol.
                    </small>
                  );
                })()}
              </label>

              <div className="product-form-actions">
                <button type="button" className="secondary-button" onClick={closeProductForm}>
                  Batal
                </button>

                <button type="submit" className="finish-button">
                  {editingProduct ? "Simpan Perubahan" : "Simpan Produk"}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {isProductFormOpen && isBarcodeScanOpen ? (
        <BarcodeScanModal
          onClose={() => setIsBarcodeScanOpen(false)}
          onDetected={(code) => {
            setProductBarcode(code);
            setIsBarcodeScanOpen(false);
          }}
        />
      ) : null}

      {selectedVariantProduct ? (
  <div className="modal-backdrop">
    <div className="variant-modal">
      <div className="modal-header">
        <div>
          <h3>Varian Produk</h3>
          <p>{selectedVariantProduct.name}</p>
        </div>

        <button type="button" className="modal-close" onClick={closeVariantModal}>
          ×
        </button>
      </div>

      <div className="variant-list">
        {productVariants
          .filter((variant) => variant.productId === selectedVariantProduct.id)
          .map((variant) => (
            <div
              key={variant.id}
              className={variant.active ? "variant-item" : "variant-item inactive"}
            >
              <div>
                <strong>{variant.name}</strong>
                <p>
                  Mengurangi stok {variant.qtyMultiplier} {selectedVariantProduct.unit} •{" "}
                  {formatRupiah(variant.price)}
                </p>
              </div>

              <div className="variant-actions">
                <span className={variant.active ? "product-status active" : "product-status inactive"}>
                  {variant.active ? "Aktif" : "Nonaktif"}
                </span>

                <button
                  type="button"
                  className="small-edit-button"
                  onClick={() => openEditVariantForm(variant)}
                >
                  Edit
                </button>

                {variant.active ? (
                  <button
                    type="button"
                    className="small-danger-button"
                    onClick={() => onDeactivateProductVariant(variant.id)}
                  >
                    Nonaktifkan
                  </button>
                ) : (
                  <button
                    type="button"
                    className="small-activate-button"
                    onClick={() => onActivateProductVariant(variant.id)}
                  >
                    Aktifkan
                  </button>
                )}
              </div>
            </div>
          ))}

        {productVariants.filter((variant) => variant.productId === selectedVariantProduct.id).length === 0 ? (
          <div className="empty-state">
            Produk ini belum memiliki varian.
          </div>
        ) : null}
      </div>

      <form className="variant-form" onSubmit={submitVariantForm}>
        <h4>{editingVariant ? "Edit Varian" : "Tambah Varian"}</h4>

        <label>
          Nama Varian
          <input
            type="text"
            value={variantName}
            onChange={(event) => setVariantName(event.target.value)}
            placeholder="Contoh: Paket 10 pcs"
          />
        </label>

        <label>
          Qty Multiplier
          <input
            type="text" inputMode="numeric" pattern="[0-9]*"
            min="1"
            value={variantQtyMultiplier}
            onChange={(event) => setVariantQtyMultiplier(event.target.value.replace(/\D/g, ""))}
            placeholder="Contoh: 10"
          />
        </label>

        <label>
          Harga Jual Varian
          <input
            type="text" inputMode="numeric" pattern="[0-9]*"
            min="1"
            value={variantPrice}
            onChange={(event) => setVariantPrice(event.target.value.replace(/\D/g, ""))}
            placeholder="Contoh: 9000"
          />
        </label>

        <div className="variant-form-actions">
          {editingVariant ? (
            <button type="button" className="secondary-button" onClick={resetVariantForm}>
              Batal Edit
            </button>
          ) : (
            <button type="button" className="secondary-button" onClick={closeVariantModal}>
              Tutup
            </button>
          )}

          <button type="submit" className="finish-button">
            {editingVariant ? "Simpan Varian" : "Tambah Varian"}
          </button>
        </div>
      </form>
    </div>
  </div>
) : null}
    </div>
  );
}

const INVENTORY_PAGE_SIZE = 50;
const INVENTORY_DATE_FORMATTER = new Intl.DateTimeFormat("id-ID", {
  dateStyle: "medium",
});
const INVENTORY_COLLATOR = new Intl.Collator("id-ID", {
  sensitivity: "base",
  numeric: true,
});
const INVENTORY_RECENT_LIMIT = 20;
const INVENTORY_RECENT_PAGE_SIZE = 5;
const INVENTORY_INPUT_TIME_FORMATTER = new Intl.DateTimeFormat("id-ID", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Asia/Jakarta",
});

function InventoryPage({ products, stockBatches, onAddStockBatch, onUpdateStockBatches }) {

  const [isBatchFormOpen, setIsBatchFormOpen] = useState(false);
  const [adjustProduct, setAdjustProduct] = useState(null);
  const [adjustPhysicalQty, setAdjustPhysicalQty] = useState("");
  const [isAdjustSaving, setIsAdjustSaving] = useState(false);
  const [batchProductId, setBatchProductId] = useState("");
  const [batchPurchaseDate, setBatchPurchaseDate] = useState(() => {
    return new Date().toISOString().slice(0, 10);
  });
  const [batchQty, setBatchQty] = useState("");
  const [batchCost, setBatchCost] = useState("");
  const batchQtyInputRef = useRef(null);
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [visibleSummaryCount, setVisibleSummaryCount] = useState(INVENTORY_PAGE_SIZE);
  const [visibleBatchCount, setVisibleBatchCount] = useState(INVENTORY_PAGE_SIZE);
  const [visibleRecentCount, setVisibleRecentCount] = useState(
    INVENTORY_RECENT_PAGE_SIZE
  );

  // Debounce pencarian: tabel tidak dihitung ulang tiap ketikan.
  useEffect(() => {
    const timer = setTimeout(() => setSearchQuery(searchInput.trim().toLowerCase()), 200);
    return () => clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    setVisibleSummaryCount(INVENTORY_PAGE_SIZE);
    setVisibleBatchCount(INVENTORY_PAGE_SIZE);
  }, [searchQuery]);

  const activeProducts = useMemo(
    () => products.filter((product) => product.active),
    [products]
  );

  // Satu lintasan atas batch (dulu: filter seluruh batch untuk tiap produk,
  // dihitung ulang setiap render termasuk saat mengetik Qty/Harga di modal).
  const productStockSummary = useMemo(() => {
    const aggregateByProductId = new Map();
    for (const batch of stockBatches) {
      const qtyRemaining = Number(batch.qtyRemaining || 0);
      const aggregate = aggregateByProductId.get(batch.productId) || {
        totalStock: 0,
        totalStockValue: 0,
        batchCount: 0,
      };
      aggregate.totalStock += qtyRemaining;
      aggregate.totalStockValue += qtyRemaining * Number(batch.cost || 0);
      aggregate.batchCount += 1;
      aggregateByProductId.set(batch.productId, aggregate);
    }

    return activeProducts
      .map((product) => {
        const aggregate = aggregateByProductId.get(product.id) || {
          totalStock: 0,
          totalStockValue: 0,
          batchCount: 0,
        };
        return {
          id: product.id,
          name: product.name,
          category: product.category,
          totalStock: aggregate.totalStock,
          totalStockValue: aggregate.totalStockValue,
          batchCount: aggregate.batchCount,
        };
      })
      .sort((a, b) =>
        INVENTORY_COLLATOR.compare(String(a.name || ""), String(b.name || ""))
      );
  }, [activeProducts, stockBatches]);

  const sortedBatches = useMemo(() => {
    const productById = new Map(products.map((product) => [product.id, product]));
    return stockBatches
      .map((batch) => {
        const product = productById.get(batch.productId);
        return {
          ...batch,
          productName: product ? product.name : "Produk tidak ditemukan",
          productCategory: product ? product.category : "-",
        };
      })
      .sort((a, b) => {
        const productCompare = INVENTORY_COLLATOR.compare(
          String(a.productName || ""),
          String(b.productName || "")
        );
        if (productCompare !== 0) {
          return productCompare;
        }
        const dateA = new Date(a.purchaseDate).getTime();
        const dateB = new Date(b.purchaseDate).getTime();
        if (dateA !== dateB) {
          return dateA - dateB;
        }
        return Number(a.id) - Number(b.id);
      });
  }, [products, stockBatches]);

  const filteredSummary = useMemo(() => {
    if (!searchQuery) return productStockSummary;
    return productStockSummary.filter((product) =>
      `${product.name} ${product.category}`.toLowerCase().includes(searchQuery)
    );
  }, [productStockSummary, searchQuery]);

  const filteredBatches = useMemo(() => {
    if (!searchQuery) return sortedBatches;
    return sortedBatches.filter((batch) =>
      `${batch.productName} ${batch.productCategory} ${batch.batchCode}`
        .toLowerCase()
        .includes(searchQuery)
    );
  }, [sortedBatches, searchQuery]);

  const totalAllStock = productStockSummary.reduce(
    (total, product) => total + product.totalStock,
    0
  );

  const totalInventoryValue = productStockSummary.reduce(
    (total, product) => total + product.totalStockValue,
    0
  );

  const activeBatchCount = stockBatches.filter(
    (batch) => Number(batch.qtyRemaining || 0) > 0
  ).length;

  // Barang masuk terakhir: urut waktu input batch, terbaru di atas, supaya
  // tidak perlu cek Supabase untuk tahu input sudah sampai mana.
  const recentBatches = useMemo(
    () => getRecentStockBatches(stockBatches, products, INVENTORY_RECENT_LIMIT),
    [stockBatches, products]
  );

function openAdjustStock(product) {
  setAdjustProduct(product);
  setAdjustPhysicalQty(String(Number(product.totalStock || 0)));
}

async function submitAdjustStock(event) {
  event.preventDefault();
  const product = adjustProduct;
  if (!product) return;
  const current = Number(product.totalStock || 0);
  const physical = Number(String(adjustPhysicalQty).replace(/[^0-9]/g, ""));
  if (adjustPhysicalQty === "" || Number.isNaN(physical) || physical < 0) { alert("Isi jumlah stok fisik dulu."); return; }
  if (physical === current) { alert("Stok sudah sama dengan fisik."); return; }
  if (physical > current) {
    alert("Stok fisik lebih banyak dari sistem. Tambahkan lewat tombol Tambah Batch supaya harga modalnya tercatat.");
    return;
  }
  let toRemove = current - physical;
  const changed = [];
  const nextBatches = stockBatches.map((batch) => ({ ...batch }));
  nextBatches
    .filter((batch) => String(batch.productId) === String(product.id) && Number(batch.qtyRemaining || 0) > 0)
    .sort((a, b) => new Date(a.purchaseDate) - new Date(b.purchaseDate) || Number(a.id) - Number(b.id))
    .forEach((batch) => {
      if (toRemove <= 0) return;
      const take = Math.min(Number(batch.qtyRemaining || 0), toRemove);
      batch.qtyRemaining = Number(batch.qtyRemaining || 0) - take;
      toRemove -= take;
      changed.push(batch);
    });
  setIsAdjustSaving(true);
  try {
    await updateStockBatchesInSupabase(changed);
    onUpdateStockBatches(nextBatches);
    setAdjustProduct(null);
    showTtmToast("Stok " + product.name + " disesuaikan menjadi " + physical + ".");
  } catch (error) {
    alert("Gagal menyimpan penyesuaian stok: " + (error?.message || error));
  } finally {
    setIsAdjustSaving(false);
  }
}

function resetBatchForm() {
  setBatchProductId("");
  setBatchPurchaseDate(new Date().toISOString().slice(0, 10));
  setBatchQty("");
  setBatchCost("");
}

function submitStockBatch(event) {
  event.preventDefault();

  const selectedProductId = Number(batchProductId);
  const qty = Number(batchQty || 0);
  const cost = Number(batchCost || 0);

  if (!selectedProductId) {
    alert("Pilih produk terlebih dahulu.");
    return;
  }

  if (qty <= 0) {
    alert("Qty masuk harus lebih dari 0.");
    return;
  }

  if (cost <= 0) {
    alert("Harga modal harus lebih dari 0.");
    return;
  }

  const newBatch = {
    id: Date.now(),
    productId: selectedProductId,
    batchCode: createStockBatchCode(stockBatches),
    purchaseDate: batchPurchaseDate,
    qtyInitial: qty,
    qtyRemaining: qty,
    cost: cost,
  };

  onAddStockBatch(newBatch);

  showTtmToast("Batch stok tersimpan: " + newBatch.batchCode);

  closeBatchForm();
  markSavedRow("batch-" + newBatch.id);
}

function closeBatchForm() {
  setIsBatchFormOpen(false);
  resetBatchForm();
}

function exportStockBatchesCsv() {
  if (stockBatches.length === 0) {
    alert("Belum ada batch stok untuk diexport.");
    return;
  }

  const rows = [
    [
      "Produk",
      "Kategori",
      "Kode Batch",
      "Tanggal Masuk",
      "Harga Modal",
      "Qty Awal",
      "Qty Sisa",
      "Nilai Stok Sisa",
      "Status",
    ],
  ];

  stockBatches.forEach((batch) => {
    const product = products.find((item) => item.id === batch.productId);
    const qtyRemaining = Number(batch.qtyRemaining || 0);
    const cost = Number(batch.cost || 0);

    rows.push([
      product ? product.name : "Produk tidak ditemukan",
      product ? product.category : "-",
      batch.batchCode,
      batch.purchaseDate,
      cost,
      batch.qtyInitial,
      qtyRemaining,
      qtyRemaining * cost,
      qtyRemaining > 0 ? "Aktif" : "Habis",
    ]);
  });

  const now = new Date();
  const filename =
    "stok-fifo-ttm-" +
    now.getFullYear() +
    "-" +
    String(now.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(now.getDate()).padStart(2, "0") +
    ".csv";

  downloadCsvFile(filename, rows);
}

  return (
    <div>
      <div className="inventory-header">
  <div>
    <h3>Stok FIFO</h3>
    <p className="muted">
      Semua stok produk dihitung dari batch FIFO yang masih memiliki qty sisa.
    </p>
  </div>

  <div className="inventory-header-actions">
    <button
      type="button"
      className="secondary-button"
      onClick={exportStockBatchesCsv}
    >
      Export CSV
    </button>

    <button
      type="button"
      className="primary-action-button"
      onClick={() => setIsBatchFormOpen(true)}
    >
      Tambah Batch
    </button>
  </div>
</div>

      <div className="inventory-summary">
        <div>
          <span>Total Produk Aktif</span>
          <strong>{activeProducts.length}</strong>
        </div>

        <div>
          <span>Total Qty Stok</span>
          <strong>{totalAllStock}</strong>
        </div>

        <div>
          <span>Batch Aktif</span>
          <strong>{activeBatchCount}</strong>
        </div>

        <div>
          <span>Nilai Stok FIFO</span>
          <strong>{formatRupiah(totalInventoryValue)}</strong>
        </div>
      </div>

      <div className="inventory-section inventory-recent">
        <div className="section-title">
          <h4>Terakhir Dimasukkan</h4>
          <p>Barang masuk paling baru di urutan teratas.</p>
        </div>

        {recentBatches.length === 0 ? (
          <div className="empty-state">
            Belum ada barang masuk.
            <span className="empty-state-hint">
              Batch stok yang baru ditambahkan akan muncul di sini.
            </span>
          </div>
        ) : (
          <ol className="inventory-recent-list">
            {recentBatches.slice(0, visibleRecentCount).map((batch, index) => (
              <li
                key={batch.id}
                data-saved-key={"batch-" + batch.id}
                className={
                  index === 0
                    ? "inventory-recent-item is-latest"
                    : "inventory-recent-item"
                }
              >
                <div className="inventory-recent-main">
                  <strong>
                    {batch.productName}
                    {index === 0 ? (
                      <span className="inventory-recent-badge">Terbaru</span>
                    ) : null}
                  </strong>
                  <span>
                    {batch.batchCode} • {batch.productCategory}
                  </span>
                </div>

                <div className="inventory-recent-meta">
                  <strong>
                    +{batch.qtyInitial} {String(batch.productUnit).toUpperCase()}
                  </strong>
                  <span>Modal {formatRupiah(batch.cost)}</span>
                </div>

                <div className="inventory-recent-time">
                  <strong>
                    {batch.hasInputTime
                      ? INVENTORY_INPUT_TIME_FORMATTER.format(
                          new Date(batch.inputTime)
                        )
                      : INVENTORY_DATE_FORMATTER.format(
                          new Date(batch.purchaseDate)
                        )}
                  </strong>
                  <span>
                    {batch.hasInputTime ? "Waktu diinput" : "Tanggal masuk"}
                    {batch.hasInputTime
                      ? " • Tanggal masuk " +
                        INVENTORY_DATE_FORMATTER.format(
                          new Date(batch.purchaseDate)
                        )
                      : ""}
                  </span>
                </div>
              </li>
            ))}
          </ol>
        )}

        {recentBatches.length > visibleRecentCount ? (
          <button
            type="button"
            className="secondary-button"
            onClick={() =>
              setVisibleRecentCount((count) => count + INVENTORY_RECENT_PAGE_SIZE)
            }
          >
            Tampilkan lebih banyak ({visibleRecentCount} dari {recentBatches.length}{" "}
            input terakhir)
          </button>
        ) : null}
      </div>

      <div className="inventory-search">
        <input
          type="search"
          value={searchInput}
          onChange={(event) => setSearchInput(event.target.value)}
          placeholder="Cari produk, kategori, atau kode batch..."
          aria-label="Cari stok"
        />
      </div>

      <div className="inventory-section">
        <div className="section-title">
          <h4>Ringkasan Stok per Produk</h4>
          <p>Total stok dihitung dari seluruh batch produk tersebut.</p>
        </div>

        <div className="inventory-table-wrap">
          <table className="inventory-table">
            <thead>
              <tr>
                <th>Produk</th>
                <th>Kategori</th>
                <th>Jumlah Batch</th>
                <th>Total Stok</th>
                <th>Nilai Stok</th>
                <th>Aksi</th>
              </tr>
            </thead>

            <tbody>
              {filteredSummary.slice(0, visibleSummaryCount).map((product) => (
                <tr key={product.id}>
                  <td>{product.name}</td>
                  <td>{product.category}</td>
                  <td>{product.batchCount}</td>
                  <td>
                    <strong>{product.totalStock}</strong>
                  </td>
                  <td>{formatRupiah(product.totalStockValue)}</td>
                  <td><button type="button" className="secondary-button" onClick={() => openAdjustStock(product)}>Sesuaikan Stok Fisik</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {filteredSummary.length > visibleSummaryCount ? (
          <button
            type="button"
            className="secondary-button"
            onClick={() => setVisibleSummaryCount((count) => count + INVENTORY_PAGE_SIZE)}
          >
            Tampilkan lebih banyak ({visibleSummaryCount} dari {filteredSummary.length} produk)
          </button>
        ) : null}
      </div>

      <div className="inventory-section">
        <div className="section-title">
          <h4>Daftar Batch FIFO</h4>
          <p>Batch paling lama akan dipakai lebih dulu saat transaksi.</p>
        </div>

        <div className="inventory-table-wrap">
          <table className="inventory-table">
            <thead>
              <tr>
                <th>Produk</th>
                <th>Kode Batch</th>
                <th>Tanggal Masuk</th>
                <th>Modal</th>
                <th>Qty Awal</th>
                <th>Qty Sisa</th>
                <th>Status</th>
              </tr>
            </thead>

            <tbody>
              {filteredBatches.slice(0, visibleBatchCount).map((batch) => {
                const qtyRemaining = Number(batch.qtyRemaining || 0);
                const isEmpty = qtyRemaining <= 0;

                return (
                  <tr key={batch.id} className={isEmpty ? "empty-batch-row" : ""}>
                    <td>
                      <strong>{batch.productName}</strong>
                      <span>{batch.productCategory}</span>
                    </td>
                    <td>{batch.batchCode}</td>
                    <td>
                      {INVENTORY_DATE_FORMATTER.format(new Date(batch.purchaseDate))}
                    </td>
                    <td>{formatRupiah(batch.cost)}</td>
                    <td>{batch.qtyInitial}</td>
                    <td>
                      <strong>{batch.qtyRemaining}</strong>
                    </td>
                    <td>
                      <span className={isEmpty ? "batch-status empty" : "batch-status active"}>
                        {isEmpty ? "Habis" : "Aktif"}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {filteredBatches.length === 0 ? (
          <div className="empty-state">
            {searchQuery ? "Tidak ada batch yang cocok dengan pencarian." : "Belum ada batch stok."}
          </div>
        ) : null}

        {filteredBatches.length > visibleBatchCount ? (
          <button
            type="button"
            className="secondary-button"
            onClick={() => setVisibleBatchCount((count) => count + INVENTORY_PAGE_SIZE)}
          >
            Tampilkan lebih banyak ({visibleBatchCount} dari {filteredBatches.length} batch)
          </button>
        ) : null}
      </div>

      {adjustProduct ? (
        <div className="modal-backdrop">
          <form className="stock-batch-modal" onSubmit={submitAdjustStock}>
            <div className="modal-header">
              <div>
                <h3>Sesuaikan Stok Fisik</h3>
                <p>{adjustProduct.name} — stok di sistem {adjustProduct.totalStock}. Isi stok fisik sebenarnya, 0 kalau habis. Selisihnya mengurangi batch FIFO tertua lebih dulu.</p>
              </div>
              <button type="button" className="modal-close" onClick={() => setAdjustProduct(null)}>×</button>
            </div>
            <label>
              Stok fisik sebenarnya
              <input type="text" inputMode="numeric" pattern="[0-9]*" value={adjustPhysicalQty} onChange={(event) => setAdjustPhysicalQty(event.target.value.replace(/\D/g, ""))} autoFocus />
            </label>
            <div className="modal-actions">
              <button type="button" className="secondary-button" onClick={() => setAdjustProduct(null)}>Batal</button>
              <button type="submit" className="primary-action-button" disabled={isAdjustSaving}>{isAdjustSaving ? "Menyimpan..." : "Simpan Penyesuaian"}</button>
            </div>
          </form>
        </div>
      ) : null}

      {isBatchFormOpen ? (
        <div className="modal-backdrop">
          <div className="stock-batch-modal">
            <div className="modal-header">
              <div>
                <h3>Tambah Batch FIFO</h3>
                <p>Input pembelian barang masuk untuk menambah stok.</p>
              </div>

              <button type="button" className="modal-close" onClick={closeBatchForm}>
                ×
              </button>
            </div>

            <form className="batch-form" onSubmit={submitStockBatch}>
              <label>
                Produk
                <select
                  value={batchProductId}
                  onChange={(event) => {
                    setBatchProductId(event.target.value);
                    // Sesudah pilih produk, kursor langsung ke Qty supaya
                    // ketikan angka tidak hilang karena fokus masih di select.
                    requestAnimationFrame(() => batchQtyInputRef.current?.focus());
                  }}
                >
                  <option value="">Pilih produk</option>
                  {activeProducts.map((product) => (
                    <option key={product.id} value={product.id}>
                      {product.name}
                    </option>
                  ))}
                </select>
              </label>
              
              <label>
                Tanggal Masuk
                <input
                  type="date"
                  value={batchPurchaseDate}
                  onChange={(event) => setBatchPurchaseDate(event.target.value)}
                />
              </label>

              <label>
                Qty Masuk
                <input
                  ref={batchQtyInputRef}
                  type="text" inputMode="numeric" pattern="[0-9]*"
                  min="1"
                  value={batchQty}
                  onChange={(event) => setBatchQty(event.target.value.replace(/\D/g, ""))}
                  placeholder="Contoh: 20"
                />
              </label>

              <label>
                Harga Modal per Unit
                <input
                  type="text" inputMode="numeric" pattern="[0-9]*"
                  min="1"
                  value={batchCost}
                  onChange={(event) => setBatchCost(event.target.value.replace(/\D/g, ""))}
                  placeholder="Contoh: 20500"
                />
              </label>

              <div className="stock-batch-actions">
                <button type="button" className="secondary-button" onClick={closeBatchForm}>
                  Batal
                </button>

                <button type="submit" className="finish-button">
                  Simpan Batch
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

    </div>
  );
}

const HISTORY_PAGE_SIZE = 50;
const HISTORY_DATE_FORMATTER = new Intl.DateTimeFormat("id-ID", {
  dateStyle: "medium",
  timeStyle: "short",
});

function TransactionsPage({
  transactions,
  settings,
  currentRole,
  onClearTransactions,
  onRetrySingleTransactionSync,
  onCancelTransaction,
}) {
  const [selectedTransaction, setSelectedTransaction] = useState(null);
  // Default Harian: dulu "Semua" bikin ribuan kartu transaksi dirender sekaligus (berat).
  const [historyPeriod, setHistoryPeriod] = useState("daily");
  const [visibleCount, setVisibleCount] = useState(HISTORY_PAGE_SIZE);
  const [cancelTarget, setCancelTarget] = useState(null);

  useEffect(() => {
    setVisibleCount(HISTORY_PAGE_SIZE);
  }, [historyPeriod]);
  const [cancelReason, setCancelReason] = useState("");

  function exportTransactionsCsv() {
  if (transactions.length === 0) {
    alert("Belum ada transaksi untuk diexport.");
    return;
  }

  const rows = [
    [
      "Kode Transaksi",
      "Tanggal",
      "Metode Bayar",
      "Nama Item",
      "Qty Jual",
      "Qty FIFO Keluar",
      "Harga",
      "Subtotal Item",
      "Modal FIFO Item",
      "Profit Item",
      "Subtotal Transaksi",
      "Diskon",
      "Total",
      "Uang Diterima",
      "Kembalian",
      "Profit Transaksi",
    ],
  ];

  transactions.forEach((transaction) => {
    transaction.items.forEach((item) => {
      rows.push([
        transaction.code,
        new Date(transaction.date).toLocaleString("id-ID"),
        transaction.paymentMethod,
        item.name,
        item.qty,
        item.fifoQty || item.qty,
        item.price,
        item.subtotal,
        item.totalCost || 0,
        item.profit || 0,
        transaction.subtotal || 0,
        transaction.discount || 0,
        transaction.total || 0,
        transaction.cashReceived || 0,
        transaction.change || 0,
        transaction.profit || 0,
      ]);
    });
  });

  const now = new Date();
  const filename =
    "transaksi-ttm-" +
    now.getFullYear() +
    "-" +
    String(now.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(now.getDate()).padStart(2, "0") +
    ".csv";

  downloadCsvFile(filename, rows);
}

function openCancelModal(transaction) {
  setCancelTarget(transaction);
  setCancelReason("");
}

function closeCancelModal() {
  setCancelTarget(null);
  setCancelReason("");
}

async function submitCancelTransaction(event) {
  event.preventDefault();

  const success = await onCancelTransaction(cancelTarget, cancelReason);

  if (success) {
    closeCancelModal();
  }
}

  function isHistoryTransactionInPeriod(transactionDate, period) {
  const date = new Date(transactionDate);
  const now = new Date();

  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate()
  );

  const startOfTomorrow = new Date(startOfToday);
  startOfTomorrow.setDate(startOfTomorrow.getDate() + 1);

  if (period === "daily") {
    return date >= startOfToday && date < startOfTomorrow;
  }

  if (period === "weekly") {
    const startOfWeek = new Date(startOfToday);
    const day = startOfWeek.getDay();
    const diff = day === 0 ? 6 : day - 1;
    startOfWeek.setDate(startOfWeek.getDate() - diff);

    const endOfWeek = new Date(startOfWeek);
    endOfWeek.setDate(endOfWeek.getDate() + 7);

    return date >= startOfWeek && date < endOfWeek;
  }

  if (period === "monthly") {
    return (
      date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth()
    );
  }

  if (period === "yearly") {
    return date.getFullYear() === now.getFullYear();
  }

  return true;
}

function openEditTransaction(transaction) {
  alert(
    "Edit transaksi " +
      transaction.code +
      " akan dibuat pada tahap berikutnya.\n\nKonsep aman: transaksi lama dibatalkan lalu dibuat transaksi pengganti."
  );
}

const { filteredTransactions, totalOmzet, totalProfit } = useMemo(() => {
  const filtered = transactions.filter((transaction) =>
    isHistoryTransactionInPeriod(transaction.date, historyPeriod)
  );
  let omzet = 0;
  let profit = 0;

  filtered.forEach((transaction) => {
    if (transaction.status !== "cancelled") {
      omzet += Number(transaction.total || 0);
      profit += Number(transaction.profit || 0);
    }
  });

  return { filteredTransactions: filtered, totalOmzet: omzet, totalProfit: profit };
}, [transactions, historyPeriod]);

// Kartu yang dirender dibatasi per halaman; ringkasan tetap menghitung semua.
const visibleTransactions = filteredTransactions.slice(0, visibleCount);
const hiddenTransactionCount = filteredTransactions.length - visibleTransactions.length;

  return (
    <div>
      <div className="history-header">
        <div>
          <h3>Riwayat Transaksi</h3>
          <p className="muted">
            Transaksi sementara tersimpan di browser selama tahap development.
          </p>
        </div>

        <div className="transaction-header-actions">
  {transactions.length > 0 ? (
    <div className="history-export-actions">
      <button
        type="button"
        className="secondary-button"
        onClick={exportTransactionsCsv}
      >
        Export CSV
      </button>

      {currentRole === "admin" ? (
  <button
    type="button"
    className="danger-button"
    onClick={onClearTransactions}
  >
    Hapus Riwayat
  </button>
) : null}
    </div>
  ) : null}
</div>
      </div>

      <div className="history-summary">
  <div>
    <span>Total Transaksi</span>
    <strong>{filteredTransactions.length}</strong>
  </div>

  <div>
    <span>Total Omzet</span>
    <strong>{formatRupiah(totalOmzet)}</strong>
  </div>

  <div>
    <span>Total Profit</span>
    <strong>{formatRupiah(totalProfit)}</strong>
  </div>

  <div className="history-period-card">
    <span>Filter Periode</span>

    <div className="history-filter">
      <button
        type="button"
        className={historyPeriod === "daily" ? "active" : ""}
        onClick={() => setHistoryPeriod("daily")}
      >
        Harian
      </button>

      <button
        type="button"
        className={historyPeriod === "weekly" ? "active" : ""}
        onClick={() => setHistoryPeriod("weekly")}
      >
        Mingguan
      </button>

      <button
        type="button"
        className={historyPeriod === "monthly" ? "active" : ""}
        onClick={() => setHistoryPeriod("monthly")}
      >
        Bulanan
      </button>

      <button
        type="button"
        className={historyPeriod === "yearly" ? "active" : ""}
        onClick={() => setHistoryPeriod("yearly")}
      >
        Tahunan
      </button>

      <button
        type="button"
        className={historyPeriod === "all" ? "active" : ""}
        onClick={() => setHistoryPeriod("all")}
      >
        Semua
      </button>
    </div>
  </div>
</div>

      <div className="transaction-list">
        {visibleTransactions.map((transaction) => (
          <div key={transaction.id} className="transaction-card">
            <div className="transaction-card-header">
              <div>
                <h4>{transaction.code}</h4>

                <span
                      className={
                        transaction.syncStatus === "synced"
                          ? "sync-badge synced"
                          : transaction.syncStatus === "failed"
                            ? "sync-badge failed"
                            : "sync-badge pending"
                      }
                    >
                      {transaction.syncStatus === "synced"
                        ? "Tersinkron"
                        : transaction.syncStatus === "failed"
                          ? "Gagal Sinkron"
                          : "Menunggu Sinkron"}
                    </span>
                <p>
                  {HISTORY_DATE_FORMATTER.format(new Date(transaction.date))}
                </p>
              </div>

              <div className="transaction-header-actions">
                <strong>{formatRupiah(transaction.total)}</strong>

                <button
  className="detail-button"
  onClick={() => setSelectedTransaction(transaction)}
>
  Detail
</button>

{currentRole === "admin" && transaction.status !== "cancelled" ? (
  <>
    <button
      className="action-button edit"
      onClick={() => openEditTransaction(transaction)}
    >
      Edit
    </button>

    <button
      className="action-button cancel"
      onClick={() => openCancelModal(transaction)}
    >
      Batalkan
    </button>
  </>
) : null}
              </div>
            </div>

            <div className="transaction-items">
              {transaction.items.map((item) => (
  <li key={item.cartItemId || item.id}>
    <span>
      {item.name} x {item.qty}
      {Number(item.qtyMultiplier || 1) > 1
        ? " (" + Number(item.fifoQty || 0) + " " + item.unit + " keluar)"
        : ""}
    </span>

    <strong>{formatRupiah(item.subtotal)}</strong>
  </li>
))}
            </div>

            <div className="transaction-payment">
              <div>
                <span>Bayar</span>
                <strong>{formatRupiah(transaction.cashReceived)}</strong>
              </div>

              <div>
                <span>Kembalian</span>
                <strong>{formatRupiah(transaction.change)}</strong>
              </div>

              <div>
                <span>Profit</span>
                <strong>{formatRupiah(transaction.profit)}</strong>
              </div>
            </div>
          </div>
        ))}

        {hiddenTransactionCount > 0 ? (
          <button
            type="button"
            className="secondary-button history-load-more"
            onClick={() => setVisibleCount((count) => count + HISTORY_PAGE_SIZE)}
          >
            Tampilkan {Math.min(HISTORY_PAGE_SIZE, hiddenTransactionCount)} lagi (sisa{" "}
            {hiddenTransactionCount})
          </button>
        ) : null}

        {transactions.length === 0 ? (
  <div className="empty-state">
    Belum ada transaksi. Coba lakukan transaksi dari halaman Kasir.
  </div>
) : null}

{transactions.length > 0 && filteredTransactions.length === 0 ? (
  <div className="empty-state">
    Tidak ada transaksi pada periode ini.
  </div>
) : null}
      </div>

      {selectedTransaction ? (
        <TransactionDetailModal
          transaction={selectedTransaction}
          settings={settings}
          onClose={() => setSelectedTransaction(null)}
          onRetrySingleTransactionSync={onRetrySingleTransactionSync}
        />
      ) : null}

      {cancelTarget ? (
  <div className="modal-backdrop">
    <form className="cancel-modal" onSubmit={submitCancelTransaction}>
      <div className="modal-header">
        <div>
          <h3>Batalkan Transaksi</h3>
          <p>{cancelTarget.code}</p>
        </div>

        <button type="button" onClick={closeCancelModal}>
          ×
        </button>
      </div>

      <div className="cancel-summary-box">
        <div>
          <span>Total Awal</span>
          <strong>
            {formatRupiah(cancelTarget.originalTotal || cancelTarget.total || 0)}
          </strong>
        </div>

        <div>
          <span>Profit Awal</span>
          <strong>
            {formatRupiah(cancelTarget.originalProfit || cancelTarget.profit || 0)}
          </strong>
        </div>
      </div>

      <div className="cancel-reason">
        <label>
          Alasan Pembatalan
          <textarea
            value={cancelReason}
            onChange={(event) => setCancelReason(event.target.value)}
            placeholder="Contoh: salah input qty, transaksi double, customer batal..."
            autoFocus
          />
        </label>
      </div>

      <div className="modal-actions">
        <button type="button" className="cancel" onClick={closeCancelModal}>
          Kembali
        </button>

        <button type="submit" className="confirm danger">
          Batalkan Transaksi
        </button>
      </div>
    </form>
  </div>
) : null}
    </div>
  );
}

function TransactionDetailModal({ transaction, settings, onClose, onRetrySingleTransactionSync }) {
  const [isReceiptOpen, setIsReceiptOpen] = useState(false);

  return (
    <div className="modal-backdrop">
      <div className="transaction-detail-modal">
        <div className="modal-header">
          <div>
            <h3>Detail Transaksi</h3>
            <p>{transaction.code}</p>
          </div>

          <button type="button" className="modal-close" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="detail-info-grid">
          <div>
            <span>Tanggal</span>
            <strong>
              {new Date(transaction.date).toLocaleString("id-ID", {
                dateStyle: "medium",
                timeStyle: "short",
              })}
            </strong>
          </div>

          <div>
            <span>Metode Bayar</span>
            <strong>{transaction.paymentMethod}</strong>
          </div>
        </div>

        <div className="detail-item-list">
          <h4>Item Transaksi</h4>

          {transaction.items.map((item) => (
  <div key={item.cartItemId || item.id} className="detail-item">
    <div>
      <strong>{item.name}</strong>

      {item.variantName ? (
        <p>
          Produk utama: {item.productName}
        </p>
      ) : null}

      <p>
        Qty jual: {item.qty} x {formatRupiah(item.price)}
      </p>

      <p>
        Qty FIFO keluar: {Number(item.fifoQty || item.qty)} {item.unit}
      </p>

      <p>
        Modal FIFO: {formatRupiah(item.totalCost || 0)}
      </p>

      <p>
        Profit item: {formatRupiah(item.profit || 0)}
      </p>

      {item.fifoBatches && item.fifoBatches.length > 0 ? (
        <div className="fifo-batch-list">
          <span>Batch FIFO:</span>

          {item.fifoBatches.map((batch) => (
            <small key={batch.batchId}>
              {batch.batchCode} - {batch.qty} {item.unit} x {formatRupiah(batch.cost)}
            </small>
          ))}
        </div>
      ) : null}
    </div>

    <strong>{formatRupiah(item.subtotal)}</strong>
  </div>
))}
        </div>

        <div className="detail-total-list">
          <div>
            <span>Subtotal</span>
            <strong>{formatRupiah(transaction.subtotal)}</strong>
          </div>

          <div>
            <span>Diskon</span>
            <strong>{formatRupiah(transaction.discount)}</strong>
          </div>

          <div>
            <span>Total</span>
            <strong>{formatRupiah(transaction.total)}</strong>
          </div>

          <div>
            <span>Uang Diterima</span>
            <strong>{formatRupiah(transaction.cashReceived)}</strong>
          </div>

          <div>
            <span>Kembalian</span>
            <strong>{formatRupiah(transaction.change)}</strong>
          </div>

          <div>
            <span>Profit</span>
            <strong>{formatRupiah(transaction.profit)}</strong>
          </div>
        </div>

        {transaction.syncStatus === "failed" ? (
  <div className="sync-error-box">
    <div>
      <strong>Gagal Sinkron Supabase</strong>
      <p>{transaction.syncError || "Tidak ada detail error."}</p>
    </div>

    <button
      type="button"
      className="secondary-button"
      onClick={() => onRetrySingleTransactionSync(transaction)}
    >
      Sinkron Ulang
    </button>
  </div>
) : null}

        <div className="detail-actions">
  <button
    type="button"
    className="secondary-button"
    onClick={() => setIsReceiptOpen(true)}
  >
    Lihat Struk
  </button>

  <button type="button" className="finish-button" onClick={onClose}>
    Tutup
  </button>
</div>
      </div>

      {isReceiptOpen ? (
  <ReceiptModal
    transaction={transaction}
    settings={settings}
    onClose={() => setIsReceiptOpen(false)}
  />
) : null}
    </div>
  );
}

function ReceiptModal({ transaction, settings, onClose }) {
  return (
    <div className="modal-backdrop">
      <div className="receipt-modal">
        <div className="modal-header">
  <div>
    <h3>Transaksi Berhasil</h3>
    <p>{transaction.code} • cetak atau lewati struk</p>
  </div>

          <button type="button" className="modal-close" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="receipt-paper printable-receipt">
          <div className="receipt-store">
  <p className="receipt-business-type">AGEN SOSIS DAN ES KRISTAL</p>
  <h4>{settings.storeName}</h4>

  {settings.address ? <p>{settings.address}</p> : null}
          </div>

          <div className="receipt-line" />

          <div className="receipt-meta">
            <div>
              <span>No</span>
              <strong>{transaction.code}</strong>
            </div>

            <div>
              <span>Tgl</span>
              <strong>
                {new Date(transaction.date).toLocaleString("id-ID", {
                  dateStyle: "short",
                  timeStyle: "short",
                })}
              </strong>
            </div>

            <div>
              <span>Bayar</span>
              <strong>{transaction.paymentMethod}</strong>
            </div>

            {transaction.cashierName ? (
  <div>
    <span>Kasir</span>
    <strong>{transaction.cashierName}</strong>
  </div>
) : null}
          </div>

          <div className="receipt-line" />

          <div className="receipt-items">
            {transaction.items.map((item) => (
              <div key={item.cartItemId || item.id} className="receipt-item">
                <div>
                  <strong>{item.name}</strong>
                  <span>
                    {item.qty} x {formatRupiah(item.price)}
                  </span>
                </div>

                <strong>{formatRupiah(item.subtotal)}</strong>
              </div>
            ))}
          </div>

          <div className="receipt-line" />

          <div className="receipt-total">
            <div>
              <span>Subtotal</span>
              <strong>{formatRupiah(transaction.subtotal || 0)}</strong>
            </div>

            <div>
              <span>Diskon</span>
              <strong>{formatRupiah(transaction.discount || 0)}</strong>
            </div>

            <div className="receipt-grand-total">
              <span>Total</span>
              <strong>{formatRupiah(transaction.total || 0)}</strong>
            </div>

            {Number(transaction.debtAmount || 0) > 0 ? (
              <>
                <div><span>Dibayar</span><strong>{formatRupiah(transaction.paidAmount || 0)}</strong></div>
                <div className="receipt-grand-total"><span>SISA HUTANG</span><strong>{formatRupiah(transaction.debtAmount || 0)}</strong></div>
                <div><span>Status</span><strong>BELUM LUNAS</strong></div>
                {transaction.customerName ? <div><span>Pelanggan</span><strong>{transaction.customerName}</strong></div> : null}
                {transaction.debtNote ? <div><span>Catatan</span><strong>{transaction.debtNote}</strong></div> : null}
              </>
            ) : (
              <>
                <div><span>Tunai</span><strong>{formatRupiah(transaction.cashReceived || 0)}</strong></div>
                <div><span>Kembali</span><strong>{formatRupiah(transaction.change || 0)}</strong></div>
              </>
            )}
          </div>

          <div className="receipt-line" />

          <div className="receipt-note">
  <p>{settings.receiptNote || "Terima kasih sudah belanja."}</p>

  {settings.phone ? (
    <>
      <p>Pemesanan / info produk:</p>
      <p>{formatWhatsAppNumber(settings.phone)}</p>
    </>
  ) : null}

  <div className="receipt-website-qr">
    <p>Belanja online: scan QR</p>
    <img
      src={qrWebsiteToko}
      alt="QR code website Toko Telon Mindi"
      width="132"
      height="132"
    />
    <p className="receipt-website-url">toko-telon-mindi.vercel.app</p>
  </div>
</div>
        </div>

        <div className="receipt-actions">
  <button type="button" className="secondary-button" onClick={onClose}>
    Lewati Struk
  </button>

  <button
  type="button"
  className="finish-button"
  onClick={async () => {
    try {
      await printThermalReceiptQz(transaction, settings);
      onClose();
    } catch (error) {
      alert("Gagal cetak QZ: " + (error?.message || error));
    }
  }}
>
  Cetak Struk
</button>
</div>
      </div>
    </div>
  );
}


function DebtsPage({ transactions, onUpdateTransactions }) {
  const [search, setSearch] = useState("");
  const [savingCode, setSavingCode] = useState("");
  const debts = transactions
    .filter((t) => isActiveSalesTransaction(t) && Number(t.debtAmount || 0) > 0)
    .filter((t) => !search.trim() || (t.customerName || "").toLowerCase().includes(search.trim().toLowerCase()) || (t.code || "").toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a, b) => new Date(a.date) - new Date(b.date));
  const totalDebt = debts.reduce((sum, t) => sum + Number(t.debtAmount || 0), 0);
  const byCustomer = {};
  debts.forEach((t) => { const k = t.customerName || "Tanpa nama"; byCustomer[k] = (byCustomer[k] || 0) + Number(t.debtAmount || 0); });

  async function payDebt(transaction, payAll) {
    const owed = Number(transaction.debtAmount || 0);
    let amount = owed;
    if (!payAll) {
      const input = window.prompt("Bayar berapa untuk " + (transaction.customerName || transaction.code) + "? Sisa hutang " + formatRupiah(owed), String(owed));
      if (input === null) return;
      amount = Number(String(input).replace(/[^0-9]/g, ""));
      if (!amount || amount <= 0) { alert("Nominal bayar tidak valid."); return; }
      amount = Math.min(amount, owed);
    } else if (!window.confirm("Lunasi hutang " + (transaction.customerName || "") + " sebesar " + formatRupiah(owed) + "?")) return;
    const updated = { ...transaction, debtAmount: owed - amount, paidAmount: Number(transaction.paidAmount || 0) + amount, paymentStatus: owed - amount > 0 ? "partial" : "paid" };
    setSavingCode(transaction.code);
    try {
      await updateTransactionDebtInSupabase(updated);
      onUpdateTransactions((prev) => prev.map((t) => (t.code === transaction.code ? updated : t)));
    } catch (error) {
      alert("Gagal menyimpan pembayaran hutang: " + (error?.message || error));
    } finally { setSavingCode(""); }
  }

  return (
    <div>
      <div className="reports-header"><div><h3>Hutang Pelanggan</h3>
      <p className="muted">Semua transaksi kasir yang dibayar Hutang dan belum lunas. Total belum lunas: <strong>{formatRupiah(totalDebt)}</strong> dari {debts.length} transaksi.</p></div></div>
      <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Cari nama pelanggan..." aria-label="Cari hutang pelanggan" style={{ width: "100%", maxWidth: 420, padding: "10px 12px", marginBottom: 12, borderRadius: 10 }} />
      {Object.keys(byCustomer).length ? (
        <div className="reports-summary">{Object.entries(byCustomer).sort((a,b)=>b[1]-a[1]).map(([name,total]) => (
          <div key={name}><span>{name}</span><strong>{formatRupiah(total)}</strong></div>))}</div>
      ) : null}
      <div className="reports-section"><div className="reports-table-wrap"><table className="reports-table">
        <thead><tr><th>Tanggal</th><th>Pelanggan</th><th>Kode</th><th>Total Belanja</th><th>Sudah Dibayar</th><th>Sisa Hutang</th><th>Catatan</th><th>Aksi</th></tr></thead>
        <tbody>{debts.map((t) => (
          <tr key={t.code}>
            <td>{new Date(t.date).toLocaleDateString("id-ID", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Jakarta" })}</td>
            <td><strong>{t.customerName || "Tanpa nama"}</strong>{t.customerPhone ? <><br /><span>{t.customerPhone}</span></> : null}</td>
            <td>{t.code}</td><td>{formatRupiah(t.total || 0)}</td><td>{formatRupiah(t.paidAmount || 0)}</td>
            <td><strong>{formatRupiah(t.debtAmount || 0)}</strong></td><td>{t.debtNote || "-"}</td>
            <td><button type="button" className="secondary-button" disabled={savingCode === t.code} onClick={() => payDebt(t, false)}>Bayar Sebagian</button>{" "}
            <button type="button" className="secondary-button" disabled={savingCode === t.code} onClick={() => payDebt(t, true)}>Lunasi</button></td>
          </tr>))}</tbody></table>
        {debts.length === 0 ? <div className="empty-state">Tidak ada hutang belum lunas.</div> : null}
      </div></div>
    </div>
  );
}

function ReportsPage({ transactions, cashierClosings }) {
  const [reportPeriod, setReportPeriod] = useState("all")
  const todayInputValue = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jakarta" });
  const [reportStartDate, setReportStartDate] = useState(todayInputValue);
  const [reportEndDate, setReportEndDate] = useState(todayInputValue);
  const [reportProductSearch, setReportProductSearch] = useState("");
  const [cashFlows, setCashFlows] = useState([]);
  const [cashFlowsError, setCashFlowsError] = useState("");
  useEffect(() => {
    fetchCashFlowsFromSupabase()
      .then((rows) => setCashFlows(rows.map((row) => ({ id: row.id, type: row.type, note: row.note || "", amount: Number(row.amount || 0), createdAt: row.created_at }))))
      .catch((error) => setCashFlowsError(error?.message || String(error)));
  }, []);
  function isTransactionInPeriod(transactionDate, period) {
  const date = new Date(transactionDate);
  const now = new Date();

  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate()
  );

  const startOfTomorrow = new Date(startOfToday);
  startOfTomorrow.setDate(startOfTomorrow.getDate() + 1);

  if (period === "today") {
    return date >= startOfToday && date < startOfTomorrow;
  }

  if (period === "week") {
    const day = now.getDay();
    const diffToMonday = day === 0 ? -6 : 1 - day;

    const startOfWeek = new Date(startOfToday);
    startOfWeek.setDate(startOfWeek.getDate() + diffToMonday);

    const endOfWeek = new Date(startOfWeek);
    endOfWeek.setDate(endOfWeek.getDate() + 7);

    return date >= startOfWeek && date < endOfWeek;
  }

  if (period === "month") {
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const startOfNextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);

    return date >= startOfMonth && date < startOfNextMonth;
  }

  if (period === "custom") {
    if (!reportStartDate || !reportEndDate) return false;
    const start = new Date(reportStartDate + "T00:00:00+07:00");
    const end = new Date(reportEndDate + "T00:00:00+07:00");
    end.setDate(end.getDate() + 1);
    return date >= start && date < end;
  }

  if (period === "year") {
    const startOfYear = new Date(now.getFullYear(), 0, 1);
    const startOfNextYear = new Date(now.getFullYear() + 1, 0, 1);

    return date >= startOfYear && date < startOfNextYear;
  }

  return true;
}

const filteredTransactions = transactions.filter((transaction) => {
  return (
    isActiveSalesTransaction(transaction) &&
    isTransactionInPeriod(transaction.date, reportPeriod)
  );
});

const filteredCashierClosings = (cashierClosings || []).filter((closing) =>
  isTransactionInPeriod(closing.closedAt, reportPeriod)
);

const filteredCashFlows = cashFlows.filter((flow) => isTransactionInPeriod(flow.createdAt, reportPeriod));
const totalCashInDetail = filteredCashFlows.filter((f) => f.type === "in").reduce((sum, f) => sum + f.amount, 0);
const totalCashOutDetail = filteredCashFlows.filter((f) => f.type === "out").reduce((sum, f) => sum + f.amount, 0);

const totalClosingCashIn = filteredCashierClosings.reduce(
  (total, closing) => total + Number(closing.cashInTotal || 0),
  0
);

const totalClosingCashOut = filteredCashierClosings.reduce(
  (total, closing) => total + Number(closing.cashOutTotal || 0),
  0
);

const totalClosingDifference = filteredCashierClosings.reduce(
  (total, closing) => total + Number(closing.difference || 0),
  0
);

  const totalRevenue = filteredTransactions.reduce(
    (total, transaction) => total + Number(transaction.total || 0),
    0
  );

  const totalSubtotal = filteredTransactions.reduce(
    (total, transaction) => total + Number(transaction.subtotal || 0),
    0
  );

  const totalDiscount = filteredTransactions.reduce(
    (total, transaction) => total + Number(transaction.discount || 0),
    0
  );

  const totalProfit = filteredTransactions.reduce(
    (total, transaction) => total + Number(transaction.profit || 0),
    0
  );

  const totalItemsSold = filteredTransactions.reduce((total, transaction) => {
    const transactionQty = transaction.items.reduce(
      (itemTotal, item) => itemTotal + Number(item.qty || 0),
      0
    );

    return total + transactionQty;
  }, 0);

  const totalFifoQtySold = filteredTransactions.reduce((total, transaction) => {
    const transactionFifoQty = transaction.items.reduce(
      (itemTotal, item) =>
        itemTotal + Number(item.fifoQty || item.qty || 0),
      0
    );

    return total + transactionFifoQty;
  }, 0);

  const productSalesMap = {};

  filteredTransactions.forEach((transaction) => {
    transaction.items.forEach((item) => {
      const key = item.name;

      if (!productSalesMap[key]) {
        productSalesMap[key] = {
          name: item.name,
          qty: 0,
          fifoQty: 0,
          revenue: 0,
          profit: 0,
        };
      }

      productSalesMap[key].qty =
        productSalesMap[key].qty + Number(item.qty || 0);

      productSalesMap[key].fifoQty =
        productSalesMap[key].fifoQty + Number(item.fifoQty || item.qty || 0);

      productSalesMap[key].revenue =
        productSalesMap[key].revenue + Number(item.subtotal || 0);

      productSalesMap[key].profit =
        productSalesMap[key].profit + Number(item.profit || 0);
    });
  });

  const allSoldProducts = Object.values(productSalesMap).sort((a, b) => b.qty - a.qty);
  const topProducts = reportProductSearch.trim()
    ? allSoldProducts.filter((product) => product.name.toLowerCase().includes(reportProductSearch.trim().toLowerCase()))
    : allSoldProducts;

  const averageTransactionValue =
    filteredTransactions.length > 0 ? totalRevenue / filteredTransactions.length : 0;

  return (
    <div>
      <div className="reports-header">
  <div>
    <h3>Laporan</h3>
    <p className="muted">
      Ringkasan transaksi lokal berdasarkan riwayat penjualan dan modal FIFO.
    </p>
  </div>

  <div className="report-filter-tabs">
    <button
      type="button"
      className={reportPeriod === "today" ? "active" : ""}
      onClick={() => setReportPeriod("today")}
    >
      Hari Ini
    </button>

    <button
      type="button"
      className={reportPeriod === "week" ? "active" : ""}
      onClick={() => setReportPeriod("week")}
    >
      Minggu Ini
    </button>

    <button
      type="button"
      className={reportPeriod === "month" ? "active" : ""}
      onClick={() => setReportPeriod("month")}
    >
      Bulan Ini
    </button>

    <button
      type="button"
      className={reportPeriod === "year" ? "active" : ""}
      onClick={() => setReportPeriod("year")}
    >
      Tahun Ini
    </button>

    <button
      type="button"
      className={reportPeriod === "all" ? "active" : ""}
      onClick={() => setReportPeriod("all")}
    >
      Semua
    </button>
    <button type="button" className={reportPeriod === "custom" ? "active" : ""} onClick={() => setReportPeriod("custom")}>
      Pilihan Tanggal
    </button>
  </div>
  {reportPeriod === "custom" ? (
    <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "end", marginTop: 12 }}>
      <label>Dari tanggal<input type="date" value={reportStartDate} max={reportEndDate || undefined} onChange={(event) => setReportStartDate(event.target.value)} style={{ display: "block", padding: "9px 11px", borderRadius: 10, marginTop: 4 }} /></label>
      <label>Sampai tanggal<input type="date" value={reportEndDate} min={reportStartDate || undefined} onChange={(event) => setReportEndDate(event.target.value)} style={{ display: "block", padding: "9px 11px", borderRadius: 10, marginTop: 4 }} /></label>
      <span className="muted">Laporan di bawah mengikuti tanggal ini.</span>
    </div>
  ) : null}
</div>

      <div className="reports-summary">
        <div>
          <span>Total Omzet</span>
          <strong>{formatRupiah(totalRevenue)}</strong>
        </div>

        <div>
          <span>Total Profit FIFO</span>
          <strong>{formatRupiah(totalProfit)}</strong>
        </div>

        <div>
          <span>Total Diskon</span>
          <strong>{formatRupiah(totalDiscount)}</strong>
        </div>

        <div>
          <span>Jumlah Transaksi</span>
          <strong>{filteredTransactions.length}</strong>
        </div>

        <div>
          <span>Subtotal Sebelum Diskon</span>
          <strong>{formatRupiah(totalSubtotal)}</strong>
        </div>

        <div>
          <span>Rata-rata Transaksi</span>
          <strong>{formatRupiah(averageTransactionValue)}</strong>
        </div>

        <div>
          <span>Qty Jual</span>
          <strong>{totalItemsSold}</strong>
        </div>

        <div>
          <span>Qty FIFO Keluar</span>
          <strong>{totalFifoQtySold}</strong>
        </div>
        <div>
  <span>Sesi Kasir Ditutup</span>
  <strong>{filteredCashierClosings.length}</strong>
</div>

<div>
  <span>Pemasukan Kasir</span>
  <strong>{formatRupiah(totalClosingCashIn)}</strong>
</div>

<div>
  <span>Pengeluaran Kasir</span>
  <strong>{formatRupiah(totalClosingCashOut)}</strong>
</div>

<div>
  <span>Total Selisih Kasir</span>
  <strong>{formatRupiah(Math.abs(totalClosingDifference))}</strong>
</div>
      </div>

      <div className="reports-section">
  <div className="section-title">
    <h4>Pemasukan & Pengeluaran Uang Kas</h4>
    <p>Semua uang masuk/keluar yang diinput lewat tombol Pemasukan dan Pengeluaran, mengikuti periode laporan di atas. Masuk {formatRupiah(totalCashInDetail)} • Keluar {formatRupiah(totalCashOutDetail)}.</p>
  </div>
  {cashFlowsError ? <div className="empty-state">Gagal memuat data uang kas: {cashFlowsError}</div> : null}
  <div className="reports-table-wrap">
    <table className="reports-table">
      <thead><tr><th>Tanggal & Jam</th><th>Jenis</th><th>Keterangan</th><th>Nominal</th></tr></thead>
      <tbody>
        {filteredCashFlows.map((flow) => (
          <tr key={flow.id}>
            <td>{new Date(flow.createdAt).toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Jakarta" })}</td>
            <td><strong>{flow.type === "in" ? "Pemasukan" : "Pengeluaran"}</strong></td>
            <td>{flow.note || "-"}</td>
            <td>{flow.type === "in" ? "+" : "-"}{formatRupiah(flow.amount)}</td>
          </tr>
        ))}
      </tbody>
    </table>
    {filteredCashFlows.length === 0 && !cashFlowsError ? <div className="empty-state">Belum ada pemasukan/pengeluaran pada periode ini.</div> : null}
  </div>
</div>

      <div className="reports-section">
  <div className="section-title">
    <h4>Riwayat Tutup Kasir</h4>
    <p>Rekap sesi kasir berdasarkan periode laporan yang dipilih.</p>
  </div>

  <div className="reports-table-wrap">
    <table className="reports-table">
      <thead>
        <tr>
          <th>Tanggal</th>
          <th>Jam</th>
          <th>Modal Awal</th>
          <th>Penjualan</th>
          <th>Pemasukan</th>
          <th>Pengeluaran</th>
          <th>Estimasi</th>
          <th>Fisik</th>
          <th>Status</th>
        </tr>
      </thead>

      <tbody>
        {filteredCashierClosings.slice(0, 20).map((closing) => (
          <tr key={closing.id}>
            <td>
              {new Date(closing.closedAt).toLocaleDateString("id-ID", {
                day: "2-digit",
                month: "short",
                year: "numeric",
                timeZone: "Asia/Jakarta",
              })}
            </td>

            <td>
              {new Date(closing.openedAt).toLocaleTimeString("id-ID", {
                hour: "2-digit",
                minute: "2-digit",
                timeZone: "Asia/Jakarta",
              })}
              {" - "}
              {new Date(closing.closedAt).toLocaleTimeString("id-ID", {
                hour: "2-digit",
                minute: "2-digit",
                timeZone: "Asia/Jakarta",
              })}
            </td>

            <td>{formatRupiah(closing.openingCash || 0)}</td>
            <td>{formatRupiah(closing.salesTotal || 0)}</td>
            <td>{formatRupiah(closing.cashInTotal || 0)}</td>
            <td>{formatRupiah(closing.cashOutTotal || 0)}</td>
            <td>{formatRupiah(closing.estimatedClosingCash || 0)}</td>
            <td>{formatRupiah(closing.actualClosingCash || 0)}</td>

            <td>
              <strong>{closing.status}</strong>
              <br />
              <span>
                Selisih {formatRupiah(Math.abs(closing.difference || 0))}
              </span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>

    {filteredCashierClosings.length === 0 ? (
      <div className="empty-state">
        Belum ada riwayat tutup kasir pada periode ini.
      </div>
    ) : null}
  </div>
</div>

<div className="reports-section">
  <div className="section-title">
    <h4>Penjualan per Produk / Varian</h4>
    <p>Semua produk yang laku pada periode ini ({allSoldProducts.length} produk), diurutkan berdasarkan qty jual. Cari nama barang untuk lihat laku berapa.</p>
  </div>
  <input type="search" value={reportProductSearch} onChange={(event) => setReportProductSearch(event.target.value)} placeholder="Cari produk, misalnya es kristal..." aria-label="Cari produk pada laporan" style={{ width: "100%", maxWidth: 420, padding: "10px 12px", marginBottom: 12, borderRadius: 10 }} />

  <div className="reports-table-wrap">
    <table className="reports-table">
      <thead>
        <tr>
          <th>Produk / Varian</th>
          <th>Qty Jual</th>
          <th>Qty FIFO Keluar</th>
          <th>Omzet</th>
          <th>Profit FIFO</th>
        </tr>
      </thead>

      <tbody>
        {topProducts.map((product) => (
          <tr key={product.name}>
            <td>
              <strong>{product.name}</strong>
            </td>
            <td>{product.qty}</td>
            <td>{product.fifoQty}</td>
            <td>{formatRupiah(product.revenue)}</td>
            <td>{formatRupiah(product.profit)}</td>
          </tr>
        ))}
      </tbody>
    </table>

    {topProducts.length === 0 ? (
      <div className="empty-state">
        {reportProductSearch.trim() ? "Produk itu tidak ada yang laku pada periode ini." : "Belum ada data transaksi pada periode ini."}
      </div>
    ) : null}
  </div>
</div>

      <div className="reports-section">
        <div className="section-title">
          <h4>Transaksi Terbaru</h4>
          <p>Ringkasan transaksi terakhir dari riwayat penjualan.</p>
        </div>

        <div className="reports-table-wrap">
          <table className="reports-table">
            <thead>
              <tr>
                <th>Kode</th>
                <th>Tanggal</th>
                <th>Item</th>
                <th>Diskon</th>
                <th>Total</th>
                <th>Profit</th>
              </tr>
            </thead>

            <tbody>
              {filteredTransactions.slice(0, 10).map((transaction) => (
                <tr key={transaction.id}>
                  <td>
                    <strong>{transaction.code}</strong>
                  </td>
                  <td>
                    {new Date(transaction.date).toLocaleString("id-ID", {
                      dateStyle: "medium",
                      timeStyle: "short",
                    })}
                  </td>
                  <td>{transaction.items.length}</td>
                  <td>{formatRupiah(transaction.discount || 0)}</td>
                  <td>{formatRupiah(transaction.total || 0)}</td>
                  <td>{formatRupiah(transaction.profit || 0)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          {filteredTransactions.length === 0 ? (
            <div className="empty-state">
              Belum ada transaksi.
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function SettingsPage({
  settings,
  products,
  productVariants,
  stockBatches,
  transactions,
  onUpdateSettings,
  onRestoreProducts,
  onRestoreProductVariants,
  onRestoreStockBatches,
  onRestoreTransactions,
  onTestSupabaseConnection,
  onRetryFailedTransactionSync,
  onSyncLocalStockBatchesToSupabase,
  onRefreshAllDataFromSupabase,
}) {
  const [storeName, setStoreName] = useState(settings.storeName);
  const [address, setAddress] = useState(settings.address);
  const [phone, setPhone] = useState(settings.phone);
  const [receiptNote, setReceiptNote] = useState(settings.receiptNote);
  const [lowStockThreshold, setLowStockThreshold] = useState(String(settings.lowStockThreshold));

  useEffect(() => {
  setStoreName(settings.storeName || "");
  setAddress(settings.address || "");
  setPhone(settings.phone || "");
  setReceiptNote(settings.receiptNote || "");
  setLowStockThreshold(String(settings.lowStockThreshold || 10));
}, [settings]);

  async function submitSettings(event) {
  event.preventDefault();

  const threshold = Number(lowStockThreshold || 0);

  if (!storeName.trim()) {
    alert("Nama toko wajib diisi.");
    return;
  }

  if (threshold < 0) {
    alert("Batas stok rendah tidak boleh minus.");
    return;
  }

  const nextSettings = {
    ...defaultSettings,
    ...settings,
    storeName: storeName.trim(),
    address: address.trim(),
    phone: phone.trim(),
    receiptNote: receiptNote.trim(),
    lowStockThreshold: Number(lowStockThreshold || 10),
    autoLoadSupabase: true,
  };

  try {
    const savedRow = await updateStoreSettingsInSupabase(nextSettings);

    await onUpdateSettings(nextSettings);

    showTtmToast("Pengaturan tersimpan.");
  } catch (error) {
    console.error("SAVE SETTINGS ERROR:", error);
    alert(
      "Pengaturan gagal disimpan ke Supabase: " +
        (error?.message || "Error tidak diketahui")
    );
  }
}

  function exportLocalBackupJson() {
  const backupData = {
    version: "1.0.0",
    exportedAt: new Date().toISOString(),
    appName: "TTM POS",
    settings: settings,
    products: products,
    productVariants: productVariants,
    stockBatches: stockBatches,
    transactions: transactions,
  };

  const jsonContent = JSON.stringify(backupData, null, 2);

  const blob = new Blob([jsonContent], {
    type: "application/json;charset=utf-8;",
  });

  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");

  const now = new Date();
  const filename =
    "backup-ttm-pos-" +
    now.getFullYear() +
    "-" +
    String(now.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(now.getDate()).padStart(2, "0") +
    ".json";

  link.href = url;
  link.download = filename;
  link.click();

  URL.revokeObjectURL(url);
}

function importLocalBackupJson(event) {
  const file = event.target.files[0];

  if (!file) {
    return;
  }

  const importConfirmation = window.prompt(
  "Import backup akan mengganti data lokal saat ini.\n\nKetik IMPORT untuk melanjutkan."
);

if (importConfirmation !== "IMPORT") {
  event.target.value = "";
  return;
}

  const reader = new FileReader();

  reader.onload = function () {
    try {
      const backupData = JSON.parse(reader.result);

      if (!backupData || typeof backupData !== "object") {
        alert("File backup tidak valid.");
        event.target.value = "";
        return;
      }

      if (!Array.isArray(backupData.products)) {
        alert("File backup tidak memiliki data products yang valid.");
        event.target.value = "";
        return;
      }

      if (!Array.isArray(backupData.productVariants)) {
        alert("File backup tidak memiliki data productVariants yang valid.");
        event.target.value = "";
        return;
      }

      if (!Array.isArray(backupData.stockBatches)) {
        alert("File backup tidak memiliki data stockBatches yang valid.");
        event.target.value = "";
        return;
      }

      if (!Array.isArray(backupData.transactions)) {
        alert("File backup tidak memiliki data transactions yang valid.");
        event.target.value = "";
        return;
      }

      onUpdateSettings({
        ...defaultSettings,
        ...(backupData.settings || {}),
      });

      onRestoreProducts(backupData.products);
      onRestoreProductVariants(backupData.productVariants);
      onRestoreStockBatches(backupData.stockBatches);
      onRestoreTransactions(backupData.transactions);

      alert("Backup berhasil diimport.");
      event.target.value = "";
    } catch {
      alert("Gagal membaca file backup. Pastikan file berupa JSON backup TTM POS.");
      event.target.value = "";
    }
  };

  reader.readAsText(file);
}

  return (
    <div>
      <div className="settings-header">
        <div>
          <h3>Pengaturan</h3>
          <p className="muted">
            Atur identitas toko dan preferensi dasar aplikasi POS.
          </p>
        </div>
      </div>

      <div className="settings-form scan-settings-card">
        <div className="settings-section">
          <div className="section-title">
            <h4>Scan Kamera</h4>
            <p>Atur kepekaan scan produk pakai kamera (berlaku di laptop/HP ini).</p>
          </div>
          <ScanSettingsFields />
        </div>
      </div>

      <form className="settings-form" onSubmit={submitSettings}>
        <div className="settings-section">
          <div className="section-title">
            <h4>Identitas Toko</h4>
            <p>Data ini nanti dipakai untuk tampilan aplikasi dan struk.</p>
          </div>

          <label>
            Nama Toko
            <input
              type="text"
              value={storeName}
              onChange={(event) => setStoreName(event.target.value)}
              placeholder="Contoh: Toko Telon Mindi"
            />
          </label>

          <label>
            Alamat
            <textarea
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              placeholder="Alamat toko"
              rows="3"
            />
          </label>

          <label>
            Nomor WA / Telepon
            <input
              type="text"
              value={phone}
              onChange={(event) => setPhone(event.target.value)}
              placeholder="Contoh: 08xxxxxxxxxx"
            />
          </label>
        </div>

        <div className="settings-section">
          <div className="section-title">
            <h4>Struk & Stok</h4>
            <p>Catatan struk dan batas stok rendah untuk Dashboard.</p>
          </div>

          <label>
            Catatan Struk
            <textarea
              value={receiptNote}
              onChange={(event) => setReceiptNote(event.target.value)}
              placeholder="Contoh: Terima kasih sudah belanja."
              rows="3"
            />
          </label>

          <label>
            Batas Stok Rendah
            <input
              type="text" inputMode="numeric" pattern="[0-9]*"
              min="0"
              value={lowStockThreshold}
              onChange={(event) => setLowStockThreshold(event.target.value.replace(/\D/g, ""))}
              placeholder="Contoh: 10"
            />
          </label>
      </div>

        <div className="settings-section">
  <div className="section-title">
    <h4>Supabase</h4>
    <p>Kelola koneksi dan sinkronisasi data dengan database online.</p>
  </div>

  <div className="settings-button-grid">
    <button
      type="button"
      className="secondary-button"
      onClick={onTestSupabaseConnection}
    >
      Test Supabase
    </button>

    <button
      type="button"
      className="secondary-button"
      onClick={onRefreshAllDataFromSupabase}
    >
      Refresh Data Online
    </button>

    <button
      type="button"
      className="secondary-button"
      onClick={onRetryFailedTransactionSync}
    >
      Sinkron Ulang Gagal
    </button>

    <button
      type="button"
      className="secondary-button"
      onClick={onSyncLocalStockBatchesToSupabase}
    >
      Sinkron Stok
    </button>
  </div>
</div>

<div className="settings-section">
  <div className="section-title">
    <h4>Backup Lokal</h4>
    <p>Export dan import data lokal browser dalam format JSON.</p>
  </div>

  <button
  type="button"
  className="secondary-button"
  onClick={async () => {
    try {
      await printTestReceiptQz({
        ...settings,
        printerName: settings.printerName || "EPPOS",
      });
      alert("Test print QZ berhasil dikirim.");
    } catch (error) {
      alert("Gagal test print QZ: " + (error?.message || error));
    }
  }}
>
  Test Print QZ
</button>

  <div className="settings-button-grid">
    <button
      type="button"
      className="secondary-button"
      onClick={exportLocalBackupJson}
    >
      Export Backup JSON
    </button>

    <label className="import-backup-button">
      Import Backup JSON
      <input
        type="file"
        accept="application/json,.json"
        onChange={importLocalBackupJson}
      />
    </label>
  </div>
</div>

<div className="settings-actions">
  <button type="submit" className="finish-button">
    Simpan Pengaturan
  </button>
</div>
      </form>
    </div>
  );
}

export default App;