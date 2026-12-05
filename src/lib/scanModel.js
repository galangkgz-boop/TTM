// ---------------------------------------------------------------------------
// Model "mata" kamera: MobileNet V3 (TensorFlow.js) yang dijalankan langsung
// di laptop/HP. File model disajikan dari aplikasi sendiri (/models/...),
// BUKAN dari Supabase, jadi tidak makan kuota database. Dimuat hanya saat
// mode scan / latih kamera dibuka.
// ---------------------------------------------------------------------------
import { SCAN_MODEL_ID } from "./scanMatcher";

export const SCAN_MODEL_DIR = "/models/mobilenet-v3-small-100-224-fv5/";
const SCAN_MODEL_CACHE = "indexeddb://ttm-scan-" + SCAN_MODEL_ID;
export const SCAN_INPUT_SIZE = 224;

let modelPromise = null;
let backendName = "";

async function loadTf() {
  const tf = await import("@tensorflow/tfjs-core");
  await import("@tensorflow/tfjs-backend-cpu");
  await import("@tensorflow/tfjs-backend-webgl");
  const { loadGraphModel } = await import("@tensorflow/tfjs-converter");

  try {
    await tf.setBackend("webgl");
    await tf.ready();
  } catch {
    await tf.setBackend("cpu");
    await tf.ready();
  }

  backendName = tf.getBackend();
  return { tf, loadGraphModel };
}

export function getScanBackendName() {
  return backendName;
}

function base64ToBytes(text) {
  const binary = atob(text.trim());
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

// 1) Coba dari cache IndexedDB (sekali unduh, selanjutnya offline & instan).
// 2) Kalau belum ada: unduh dari aplikasi sendiri (bobot disimpan base64), lalu simpan ke cache.
async function loadModelFiles(tf, loadGraphModel) {
  try {
    return await loadGraphModel(SCAN_MODEL_CACHE);
  } catch {
    // belum ada di cache
  }

  const response = await fetch(SCAN_MODEL_DIR + "model.json");
  if (!response.ok) {
    throw new Error("File model tidak ditemukan (" + response.status + ")");
  }
  const modelJson = await response.json();
  // Bobot disimpan sebagai potongan teks base64 (GitHub connector hanya terima teks).
  const partsResponse = await fetch(SCAN_MODEL_DIR + "parts.json");
  if (!partsResponse.ok) {
    throw new Error("Daftar potongan model tidak ditemukan (" + partsResponse.status + ")");
  }
  const partCounts = await partsResponse.json();
  const weightSpecs = [];
  const parts = [];

  for (const group of modelJson.weightsManifest) {
    weightSpecs.push(...group.weights);
    for (const path of group.paths) {
      const count = Number(partCounts[path]) || 0;
      if (!count) throw new Error("Potongan model tidak lengkap: " + path);
      let text = "";
      for (let index = 1; index <= count; index += 1) {
        const name = path + ".b64.part" + String(index).padStart(2, "0") + ".txt";
        const shard = await fetch(SCAN_MODEL_DIR + name);
        if (!shard.ok) {
          throw new Error("Bobot model gagal diunduh (" + shard.status + ")");
        }
        text += (await shard.text()).trim();
      }
      parts.push(base64ToBytes(text));
    }
  }

  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const weightData = new Uint8Array(total);
  let offset = 0;
  parts.forEach((part) => {
    weightData.set(part, offset);
    offset += part.length;
  });

  const model = await loadGraphModel(
    tf.io.fromMemory({
      modelTopology: modelJson.modelTopology,
      weightSpecs,
      weightData: weightData.buffer,
      format: modelJson.format,
      generatedBy: modelJson.generatedBy,
      convertedBy: modelJson.convertedBy,
      signature: modelJson.signature,
      userDefinedMetadata: modelJson.userDefinedMetadata,
    })
  );

  try {
    await model.save(SCAN_MODEL_CACHE);
  } catch (error) {
    console.warn("Model scan tidak bisa disimpan ke cache (tetap jalan):", error);
  }

  return model;
}

export function loadScanModel() {
  if (!modelPromise) {
    modelPromise = (async () => {
      const { tf, loadGraphModel } = await loadTf();
      const model = await loadModelFiles(tf, loadGraphModel);

      // Pemanasan sekali supaya frame pertama tidak lambat.
      const warm = tf.zeros([1, SCAN_INPUT_SIZE, SCAN_INPUT_SIZE, 3]);
      const out = model.predict(warm);
      await out.data();
      tf.dispose([warm, out]);

      return { tf, model, id: SCAN_MODEL_ID };
    })().catch((error) => {
      modelPromise = null;
      throw error;
    });
  }

  return modelPromise;
}

// Potong area kotak target (persegi di tengah), skala ke 224x224.
// cropFraction: bagian sisi pendek gambar yang dipakai (0.6 = kotak 60%).
export function drawCenterCrop(source, canvas, cropFraction = 0.7) {
  const width = source.videoWidth || source.naturalWidth || source.width;
  const height = source.videoHeight || source.naturalHeight || source.height;

  if (!width || !height) {
    return false;
  }

  const side = Math.min(width, height) * cropFraction;
  const sx = (width - side) / 2;
  const sy = (height - side) / 2;

  canvas.width = SCAN_INPUT_SIZE;
  canvas.height = SCAN_INPUT_SIZE;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(source, sx, sy, side, side, 0, 0, SCAN_INPUT_SIZE, SCAN_INPUT_SIZE);
  return true;
}

// Hitung "sidik jari gambar" (1024 angka) dari canvas 224x224.
export async function embedCanvas(canvas, { flip = false } = {}) {
  const { tf, model } = await loadScanModel();

  const output = tf.tidy(() => {
    let pixels = tf.browser.fromPixels(canvas);
    if (flip) {
      pixels = tf.reverse(pixels, 1);
    }
    const input = tf.expandDims(tf.div(tf.cast(pixels, "float32"), 255), 0);
    return model.predict(input);
  });

  const data = await output.data();
  output.dispose();
  return new Float32Array(data);
}

// ---------------------------------------------------------------------------
// Kamera: daftar kamera (termasuk webcam USB eksternal) + ingat pilihan.
// ---------------------------------------------------------------------------
const CAMERA_STORAGE_KEY = "ttm_scan_camera_device";

export function getSavedCameraId() {
  try {
    return localStorage.getItem(CAMERA_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

export function saveCameraId(deviceId) {
  try {
    if (deviceId) {
      localStorage.setItem(CAMERA_STORAGE_KEY, deviceId);
    } else {
      localStorage.removeItem(CAMERA_STORAGE_KEY);
    }
  } catch {
    // abaikan
  }
}

export async function listCameras() {
  if (!navigator.mediaDevices?.enumerateDevices) {
    return [];
  }

  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices
    .filter((device) => device.kind === "videoinput")
    .map((device, index) => ({
      deviceId: device.deviceId,
      label: device.label || "Kamera " + (index + 1),
    }));
}

// Buka kamera. Urutan: kamera yang disimpan -> kamera belakang (HP) -> kamera apa saja.
// Kalau kamera USB yang disimpan dicabut, otomatis pakai kamera lain.
export async function openCamera(preferredId = getSavedCameraId()) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error(
      "Browser ini tidak bisa membuka kamera. Pakai Chrome terbaru dan buka lewat https."
    );
  }

  // 1280x720 supaya barcode di bungkus cukup tajam untuk dibaca. Pengenalan
  // gambar tetap memakai potongan tengah yang diperkecil ke 224 px.
  const base = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
  const attempts = [];

  if (preferredId) {
    attempts.push({ video: { ...base, deviceId: { exact: preferredId } }, audio: false });
  }

  attempts.push({ video: { ...base, facingMode: { ideal: "environment" } }, audio: false });
  attempts.push({ video: true, audio: false });

  let lastError = null;

  for (const constraints of attempts) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      const track = stream.getVideoTracks()[0];
      const deviceId = track?.getSettings?.().deviceId || "";
      return {
        stream,
        deviceId,
        usedPreferred: Boolean(preferredId) && deviceId === preferredId,
      };
    } catch (error) {
      lastError = error;

      if (error && (error.name === "NotAllowedError" || error.name === "SecurityError")) {
        break;
      }
    }
  }

  const name = lastError?.name || "";

  if (name === "NotAllowedError" || name === "SecurityError") {
    throw new Error(
      "Izin kamera ditolak. Klik ikon gembok di samping alamat web, izinkan Kamera, lalu coba lagi."
    );
  }

  if (name === "NotFoundError" || name === "OverconstrainedError") {
    throw new Error("Kamera tidak ditemukan. Cek kabel USB kamera, lalu coba lagi.");
  }

  if (name === "NotReadableError") {
    throw new Error(
      "Kamera sedang dipakai aplikasi lain (misal OBS/Zoom). Tutup aplikasi itu, lalu coba lagi."
    );
  }

  throw lastError || new Error("Kamera gagal dibuka.");
}

export function stopCamera(stream) {
  if (stream) {
    stream.getTracks().forEach((track) => track.stop());
  }
}

// Bunyi "bip" singkat tanpa file suara.
let audioContext = null;
export function beep(frequency = 1046, durationMs = 120) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    audioContext = audioContext || new AudioCtx();
    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();
    oscillator.type = "square";
    oscillator.frequency.value = frequency;
    gain.gain.value = 0.08;
    oscillator.connect(gain);
    gain.connect(audioContext.destination);
    oscillator.start();
    oscillator.stop(audioContext.currentTime + durationMs / 1000);
  } catch {
    // tidak apa-apa kalau tidak bisa bunyi
  }
}
