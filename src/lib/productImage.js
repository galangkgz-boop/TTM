// Foto produk: dikecilkan di HP/laptop sebelum di-upload supaya hemat kuota.
// Target: lebar maks 320px, WebP (atau JPEG kalau browser tidak bisa WebP), < ~40 KB.

const MAX_WIDTH = 320;
const TARGET_BYTES = 40 * 1024;
const QUALITY_STEPS = [0.7, 0.6, 0.5, 0.4];

function loadImageFromFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();

    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };

    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("File bukan gambar atau tidak bisa dibuka."));
    };

    image.src = url;
  });
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), type, quality);
  });
}

export async function compressProductImage(file) {
  if (!file || !String(file.type || "").startsWith("image/")) {
    throw new Error("Pilih file gambar (foto).");
  }

  const image = await loadImageFromFile(file);
  const scale = Math.min(1, MAX_WIDTH / (image.naturalWidth || MAX_WIDTH));
  const width = Math.max(1, Math.round((image.naturalWidth || MAX_WIDTH) * scale));
  const height = Math.max(1, Math.round((image.naturalHeight || MAX_WIDTH) * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;

  const context = canvas.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, width, height);
  context.drawImage(image, 0, 0, width, height);

  let best = null;

  for (const quality of QUALITY_STEPS) {
    let blob = await canvasToBlob(canvas, "image/webp", quality);

    // Browser lama yang tidak bisa WebP akan mengembalikan PNG: pakai JPEG saja.
    if (!blob || blob.type !== "image/webp") {
      blob = await canvasToBlob(canvas, "image/jpeg", quality);
    }

    if (!blob) {
      continue;
    }

    best = blob;

    if (blob.size <= TARGET_BYTES) {
      break;
    }
  }

  if (!best) {
    throw new Error("Gagal mengecilkan foto.");
  }

  return {
    blob: best,
    extension: best.type === "image/webp" ? "webp" : "jpg",
    width,
    height,
  };
}

// Warna tetap per nama (untuk kotak inisial kalau produk belum punya foto).
const FALLBACK_COLORS = [
  "#2563eb",
  "#16a34a",
  "#dc2626",
  "#9333ea",
  "#ea580c",
  "#0891b2",
  "#ca8a04",
  "#db2777",
  "#4f46e5",
  "#059669",
];

export function productFallbackColor(text) {
  const value = String(text || "");
  let hash = 0;

  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }

  return FALLBACK_COLORS[hash % FALLBACK_COLORS.length];
}

export function productInitials(name) {
  const words = String(name || "")
    .replace(/[^A-Za-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);

  if (words.length === 0) {
    return "?";
  }

  if (words.length === 1) {
    return words[0].slice(0, 2).toUpperCase();
  }

  return (words[0][0] + words[1][0]).toUpperCase();
}
