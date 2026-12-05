// ---------------------------------------------------------------------------
// Barcode: baca barcode dari gambar kamera + cari produk dari nomor barcode.
// - Kalau browser punya BarcodeDetector bawaan (Android/Mac), pakai itu (cepat).
// - Kalau tidak ada (Chrome di Windows), pakai ZXing (JavaScript), dimuat
//   hanya saat dibutuhkan supaya aplikasi tetap ringan.
// Semua jalan di laptop/HP sendiri, tanpa internet.
// ---------------------------------------------------------------------------

// Rapikan nomor barcode: buang spasi/karakter aneh di awal-akhir.
export function normalizeBarcode(value) {
  return String(value ?? "")
    .replace(/\s+/g, "")
    .trim();
}

// Kunci pencarian: UPC-A (12 digit) sama dengan EAN-13 berawalan 0.
function barcodeKey(value) {
  const code = normalizeBarcode(value).toUpperCase();
  if (/^\d{12}$/.test(code)) return "0" + code;
  return code;
}

export function sameBarcode(a, b) {
  const ka = barcodeKey(a);
  return Boolean(ka) && ka === barcodeKey(b);
}

// Peta barcode -> produk (hanya produk yang punya barcode).
export function buildBarcodeIndex(products) {
  const map = new Map();
  (products || []).forEach((product) => {
    const key = barcodeKey(product?.barcode);
    if (key && !map.has(key)) map.set(key, product);
  });
  return map;
}

export function findProductByBarcode(indexOrProducts, code) {
  const key = barcodeKey(code);
  if (!key) return null;
  const index =
    indexOrProducts instanceof Map ? indexOrProducts : buildBarcodeIndex(indexOrProducts);
  return index.get(key) || null;
}

// Cari produk lain yang sudah memakai barcode yang sama.
export function findBarcodeOwner(products, code, exceptId = null) {
  const key = barcodeKey(code);
  if (!key) return null;
  return (
    (products || []).find(
      (product) =>
        String(product.id) !== String(exceptId) && barcodeKey(product.barcode) === key
    ) || null
  );
}

// ---------- Pembaca barcode dari kamera ----------
const NATIVE_FORMATS = ["ean_13", "ean_8", "upc_a", "upc_e", "code_128", "code_39", "qr_code"];

let readerPromise = null;

async function createNativeReader() {
  if (typeof window === "undefined" || !("BarcodeDetector" in window)) return null;
  try {
    const supported = await window.BarcodeDetector.getSupportedFormats();
    const formats = NATIVE_FORMATS.filter((format) => supported.includes(format));
    if (!formats.includes("ean_13")) return null;
    const detector = new window.BarcodeDetector({ formats });
    return {
      kind: "bawaan",
      async decode(canvas) {
        const found = await detector.detect(canvas);
        const first = (found || []).find((item) => normalizeBarcode(item.rawValue));
        return first ? normalizeBarcode(first.rawValue) : null;
      },
    };
  } catch {
    return null;
  }
}

async function createZxingReader() {
  const ZX = await import("@zxing/library");
  const hints = new Map();
  hints.set(ZX.DecodeHintType.POSSIBLE_FORMATS, [
    ZX.BarcodeFormat.EAN_13,
    ZX.BarcodeFormat.EAN_8,
    ZX.BarcodeFormat.UPC_A,
    ZX.BarcodeFormat.UPC_E,
    ZX.BarcodeFormat.CODE_128,
    ZX.BarcodeFormat.CODE_39,
    ZX.BarcodeFormat.QR_CODE,
  ]);
  // TRY_HARDER sengaja TIDAK dipakai: lebih lambat dan pernah "membaca"
  // barcode palsu dari tekstur latar saat dites.
  const reader = new ZX.MultiFormatReader();
  reader.setHints(hints);

  return {
    kind: "zxing",
    async decode(canvas) {
      try {
        const source = new ZX.HTMLCanvasElementLuminanceSource(canvas);
        const bitmap = new ZX.BinaryBitmap(new ZX.HybridBinarizer(source));
        const result = reader.decodeWithState(bitmap);
        return normalizeBarcode(result?.getText?.()) || null;
      } catch {
        // NotFoundException = tidak ada barcode di gambar ini (normal).
        return null;
      } finally {
        reader.reset();
      }
    },
  };
}

// Dimuat sekali, dipakai bersama (Kasir & Admin).
export function loadBarcodeReader() {
  if (!readerPromise) {
    readerPromise = (async () => (await createNativeReader()) || createZxingReader())().catch(
      (error) => {
        readerPromise = null;
        throw error;
      }
    );
  }
  return readerPromise;
}

// Gambar seluruh frame video ke canvas (maks lebar 1280 px supaya cepat).
export function drawFullFrame(video, canvas, maxWidth = 1280) {
  const width = video.videoWidth || video.naturalWidth || video.width;
  const height = video.videoHeight || video.naturalHeight || video.height;
  if (!width || !height) return false;
  const scale = Math.min(1, maxWidth / width);
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  return true;
}

// Baca barcode dari video. Hasil: string nomor barcode, atau null.
export async function readBarcodeFromVideo(video, canvas) {
  if (!video || video.readyState < 2) return null;
  if (!drawFullFrame(video, canvas)) return null;
  const reader = await loadBarcodeReader();
  return reader.decode(canvas);
}

// ---------- Scanner USB (pistol) yang "mengetik" angka lalu Enter ----------
// Scanner mengetik sangat cepat (jeda < ±50 ms per huruf). Manusia jauh lebih lambat.
export function createKeyboardScanDetector({ maxGapMs = 60, minLength = 6 } = {}) {
  let buffer = "";
  let lastAt = 0;
  let gaps = [];

  function reset() {
    buffer = "";
    lastAt = 0;
    gaps = [];
  }

  // Kembalikan nomor barcode saat Enter menutup ketikan cepat, selain itu null.
  function push(key, now) {
    if (key === "Enter") {
      const code = buffer;
      const fast = gaps.length > 0 && gaps.every((gap) => gap <= maxGapMs);
      reset();
      return code.length >= minLength && fast ? code : null;
    }

    if (typeof key !== "string" || key.length !== 1 || !/[0-9A-Za-z\-.]/.test(key)) {
      reset();
      return null;
    }

    if (lastAt && now - lastAt > maxGapMs) {
      buffer = "";
      gaps = [];
    } else if (lastAt) {
      gaps.push(now - lastAt);
    }

    buffer += key;
    lastAt = now;
    return null;
  }

  function pending() {
    return buffer.length;
  }

  return { push, reset, pending };
}
