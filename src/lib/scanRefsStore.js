// ---------------------------------------------------------------------------
// Penyimpanan lokal foto latih scan kamera (IndexedDB) + sinkron bertahap.
// Data diunduh sekali, lalu hanya yang baru/berubah (updated_at). Disimpan di
// IndexedDB (bukan localStorage) supaya tidak memenuhi memori browser.
// ---------------------------------------------------------------------------
import { fetchScanRefsFromSupabase } from "../services/supabaseDataService";

const DB_NAME = "ttm_scan";
const STORE = "kv";
const OVERLAP_MS = 60 * 1000;

function projectKey() {
  return String(import.meta.env.VITE_SUPABASE_URL || "").trim().replace(/\/$/, "");
}

function cacheKey() {
  return "scanRefs::" + projectKey();
}

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB tidak tersedia"));
      return;
    }

    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function idbGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE, "readonly").objectStore(STORE).get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function idbSet(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

let state = { loaded: false, cursor: null, rows: [] };
let loadPromise = null;
let syncPromise = null;
const listeners = new Set();

function emit() {
  listeners.forEach((listener) => listener());
}

export function subscribeScanRefs(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getScanRefsSnapshot() {
  return state;
}

function mergeRows(current, incoming) {
  const byId = new Map(current.map((row) => [String(row.id), row]));
  incoming.forEach((row) => byId.set(String(row.id), row));
  return Array.from(byId.values()).filter((row) => row.active !== false);
}

function latest(rows, previous) {
  let value = previous;
  rows.forEach((row) => {
    if (row.updated_at && (!value || row.updated_at > value)) {
      value = row.updated_at;
    }
  });
  return value;
}

async function persist() {
  try {
    await idbSet(cacheKey(), { cursor: state.cursor, rows: state.rows });
  } catch (error) {
    console.warn("Gagal simpan cache foto latih:", error);
  }
}

export function loadScanRefsCache() {
  if (!loadPromise) {
    loadPromise = (async () => {
      try {
        const saved = await idbGet(cacheKey());
        if (saved && Array.isArray(saved.rows)) {
          state = { loaded: true, cursor: saved.cursor || null, rows: saved.rows };
        } else {
          state = { ...state, loaded: true };
        }
      } catch {
        state = { ...state, loaded: true };
      }
      emit();
      return state;
    })();
  }

  return loadPromise;
}

// Ambil foto latih baru/berubah dari Supabase. force = unduh ulang semua.
export function syncScanRefs({ force = false } = {}) {
  if (syncPromise) {
    return syncPromise;
  }

  syncPromise = (async () => {
    await loadScanRefsCache();
    const since =
      !force && state.cursor
        ? new Date(new Date(state.cursor).getTime() - OVERLAP_MS).toISOString()
        : null;

    const incoming = await fetchScanRefsFromSupabase(since);
    const base = force || !state.cursor ? [] : state.rows;

    state = {
      loaded: true,
      cursor: latest(incoming, force ? null : state.cursor),
      rows: mergeRows(base, incoming),
    };

    await persist();
    emit();
    return state;
  })().finally(() => {
    syncPromise = null;
  });

  return syncPromise;
}

// Setelah admin menambah/menghapus foto latih: langsung terapkan di perangkat ini.
export async function applyScanRefRows(rows) {
  await loadScanRefsCache();
  state = {
    ...state,
    rows: mergeRows(state.rows, rows || []),
  };
  await persist();
  emit();
}
