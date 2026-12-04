// Pengaturan scan kamera (disimpan di perangkat ini) + hook data foto latih.
import { useEffect, useSyncExternalStore } from "react";
import { getScanRefsSnapshot, loadScanRefsCache, subscribeScanRefs } from "./scanRefsStore";

const SCAN_SETTINGS_KEY = "ttm_scan_settings";
export const DEFAULT_SCAN_SETTINGS = {
  sensitivity: "normal", // ketat | normal | longgar
  zone: 0.7, // ukuran kotak scan (bagian dari sisi pendek kamera)
  sound: true,
};

export function readScanSettings() {
  try {
    return { ...DEFAULT_SCAN_SETTINGS, ...JSON.parse(localStorage.getItem(SCAN_SETTINGS_KEY) || "{}") };
  } catch {
    return { ...DEFAULT_SCAN_SETTINGS };
  }
}

export function writeScanSettings(next) {
  try {
    localStorage.setItem(SCAN_SETTINGS_KEY, JSON.stringify(next));
  } catch {
    // abaikan
  }
}

export function useScanRefs() {
  const snapshot = useSyncExternalStore(subscribeScanRefs, getScanRefsSnapshot);

  useEffect(() => {
    loadScanRefsCache();
  }, []);

  return snapshot;
}

