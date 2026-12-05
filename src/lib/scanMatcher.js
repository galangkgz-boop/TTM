// ---------------------------------------------------------------------------
// Scan kamera: pencocokan "sidik jari gambar" (embedding) + logika auto-masuk
// keranjang. File ini murni JavaScript (tanpa React/TensorFlow) supaya bisa
// dites otomatis.
// ---------------------------------------------------------------------------

export const SCAN_MODEL_ID = "mobilenet_v3_small_100_224_fv5";
export const BACKGROUND_ID = "__latar__";

// Tingkat sensitivitas (bisa diatur di Pengaturan).
// minScore  : kemiripan minimal dengan foto latih (0..1)
// minMargin : selisih minimal dengan produk terdekat kedua
// holdMs    : produk yang sama harus terdeteksi terus selama ini sebelum masuk keranjang
export const SCAN_SENSITIVITY_PRESETS = {
  ketat: { minScore: 0.8, minMargin: 0.06, holdMs: 1000 },
  normal: { minScore: 0.72, minMargin: 0.04, holdMs: 800 },
  longgar: { minScore: 0.64, minMargin: 0.025, holdMs: 600 },
};

export function getScanSensitivity(level) {
  return SCAN_SENSITIVITY_PRESETS[level] || SCAN_SENSITIVITY_PRESETS.normal;
}

export function l2normalize(vector) {
  const out = new Float32Array(vector.length);
  let sum = 0;

  for (let i = 0; i < vector.length; i += 1) {
    sum += vector[i] * vector[i];
  }

  const norm = Math.sqrt(sum) || 1;

  for (let i = 0; i < vector.length; i += 1) {
    out[i] = vector[i] / norm;
  }

  return out;
}

// Simpan embedding hemat: int8 (1 byte per angka) lalu base64.
// 1024 angka -> ±1,4 KB teks (bukan ±10 KB kalau JSON biasa).
export function encodeEmbedding(vector) {
  const normalized = l2normalize(vector);
  let maxAbs = 0;

  for (let i = 0; i < normalized.length; i += 1) {
    maxAbs = Math.max(maxAbs, Math.abs(normalized[i]));
  }

  const scale = maxAbs > 0 ? 127 / maxAbs : 1;
  const bytes = new Uint8Array(normalized.length);

  for (let i = 0; i < normalized.length; i += 1) {
    const q = Math.max(-127, Math.min(127, Math.round(normalized[i] * scale)));
    bytes[i] = q & 0xff;
  }

  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }

  return btoa(binary);
}

export function decodeEmbedding(text) {
  const binary = atob(String(text || ""));
  const out = new Float32Array(binary.length);

  for (let i = 0; i < binary.length; i += 1) {
    const byte = binary.charCodeAt(i);
    out[i] = byte > 127 ? byte - 256 : byte;
  }

  return l2normalize(out);
}

function dot(a, b) {
  let sum = 0;
  const length = Math.min(a.length, b.length);

  for (let i = 0; i < length; i += 1) {
    sum += a[i] * b[i];
  }

  return sum;
}

// refs: [{ productId, vector: Float32Array (sudah dinormalisasi) }]
// Latar (meja kosong) ikut dimasukkan dengan productId = BACKGROUND_ID.
export function buildScanIndex(refs) {
  return (refs || [])
    .filter((ref) => ref && ref.vector && ref.vector.length > 0)
    .map((ref) => ({ productId: String(ref.productId), vector: ref.vector }));
}

// Hasil: daftar produk urut dari yang paling mirip.
// Skor produk = rata-rata 2 foto latih paling mirip (lebih stabil daripada 1 foto).
export function rankProducts(index, queryVector, limit = 3) {
  const query = l2normalize(queryVector);
  const scoresByProduct = new Map();

  for (const ref of index) {
    const score = dot(query, ref.vector);
    const list = scoresByProduct.get(ref.productId) || [];
    list.push(score);
    scoresByProduct.set(ref.productId, list);
  }

  const ranked = [];

  scoresByProduct.forEach((scores, productId) => {
    scores.sort((a, b) => b - a);
    const top = scores.slice(0, 2);
    const score = top.reduce((total, value) => total + value, 0) / top.length;
    ranked.push({ productId, score });
  });

  ranked.sort((a, b) => b.score - a.score);
  return ranked.slice(0, limit);
}

// ---------------------------------------------------------------------------
// Pengendali auto-masuk keranjang
// - Produk masuk hanya kalau jadi juara terus selama holdMs, skornya cukup,
//   dan cukup jauh dari juara kedua.
// - Setelah masuk, produk yang sama tidak masuk lagi sampai barangnya keluar
//   dari kamera (yang terlihat latar / produk lain) atau cooldown habis
//   DAN barangnya sempat hilang dari kamera.
// - Kalau ragu (selisih tipis), keluarkan event "ragu" berisi 2-3 kandidat.
// ---------------------------------------------------------------------------
export function createAutoAddController(options = {}) {
  let config = {
    ...SCAN_SENSITIVITY_PRESETS.normal,
    cooldownMs: 2000,
    releaseMs: 400,
    ambiguousMs: 900,
    ...options,
  };

  let candidateId = null;
  let candidateSince = 0;
  let ambiguousSince = 0;
  let lastAdded = null; // { productId, at }
  let lastAddedSeenAt = 0; // terakhir barang yang baru masuk masih terlihat
  let releasedSinceAdd = true;

  function setConfig(next) {
    config = { ...config, ...next };
  }

  function reset() {
    candidateId = null;
    candidateSince = 0;
    ambiguousSince = 0;
    lastAdded = null;
    lastAddedSeenAt = 0;
    releasedSinceAdd = true;
  }

  // ranked: hasil rankProducts (boleh berisi BACKGROUND_ID)
  function update(now, ranked) {
    const list = ranked || [];
    const products = list.filter((item) => item.productId !== BACKGROUND_ID);
    const background = list.find((item) => item.productId === BACKGROUND_ID);
    const top = list[0] || null;
    const best = products[0] || null;
    const second = products[1] || null;

    const backgroundWins =
      !top || top.productId === BACKGROUND_ID || !best || best.score < config.minScore - 0.08;

    // Lacak apakah barang yang baru dimasukkan sudah keluar dari kamera.
    if (lastAdded) {
      const stillSame =
        !backgroundWins && best && best.productId === lastAdded.productId;

      if (stillSame) {
        lastAddedSeenAt = now;
      } else if (now - lastAddedSeenAt >= config.releaseMs) {
        releasedSinceAdd = true;
      }
    }

    if (backgroundWins) {
      candidateId = null;
      ambiguousSince = 0;
      return { type: "idle", best, background };
    }

    const margin = second ? best.score - second.score : 1;
    const marginAgainstBackground = background ? best.score - background.score : 1;
    const confident =
      best.score >= config.minScore &&
      margin >= config.minMargin &&
      marginAgainstBackground >= Math.min(config.minMargin, 0.02);

    if (best.productId !== candidateId) {
      candidateId = best.productId;
      candidateSince = now;
    }

    const sameItemStillInView =
      lastAdded && !releasedSinceAdd && lastAdded.productId === best.productId;

    if (!confident) {
      // Barang yang barusan masuk masih dipegang di depan kamera: jangan tanya lagi.
      if (sameItemStillInView) {
        ambiguousSince = 0;
        return { type: "sudah", best };
      }

      if (best.score >= config.minScore - 0.06) {
        if (!ambiguousSince) {
          ambiguousSince = now;
        }

        if (now - ambiguousSince >= config.ambiguousMs) {
          return {
            type: "ragu",
            candidates: products.slice(0, 3),
            best,
          };
        }
      }

      return { type: "mencari", best, margin };
    }

    ambiguousSince = 0;

    const blockedSameItem =
      lastAdded &&
      lastAdded.productId === best.productId &&
      (!releasedSinceAdd || now - lastAdded.at < config.cooldownMs);

    if (blockedSameItem) {
      return { type: "sudah", best };
    }

    const heldFor = now - candidateSince;

    if (heldFor >= config.holdMs) {
      lastAdded = { productId: best.productId, at: now };
      lastAddedSeenAt = now;
      releasedSinceAdd = false;
      candidateSince = now;
      return { type: "tambah", productId: best.productId, best, margin };
    }

    return {
      type: "menahan",
      best,
      progress: Math.min(1, heldFor / config.holdMs),
    };
  }

  // Dipanggil setelah kasir memilih manual dari kandidat "ragu".
  function markManualAdd(productId, now) {
    lastAdded = { productId: String(productId), at: now };
    lastAddedSeenAt = now;
    releasedSinceAdd = false;
    ambiguousSince = 0;
  }

  return { update, reset, setConfig, markManualAdd };
}
