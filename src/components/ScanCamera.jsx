// ---------------------------------------------------------------------------
// Scan produk pakai kamera (tanpa barcode)
// - ScanCameraPanel : mode scan di halaman Kasir (auto masuk keranjang)
// - TrainCameraModal: "Latih Kamera" per produk (khusus Admin)
// - ScanSettingsFields: pengaturan sensitivitas (dipakai di Pengaturan)
// Semua hitungan jalan di laptop/HP sendiri. Gratis, tanpa internet saat scan.
// ---------------------------------------------------------------------------
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { readScanSettings, useScanRefs, writeScanSettings } from "../lib/scanSettings";
import {
  BACKGROUND_ID,
  SCAN_MODEL_ID,
  buildScanIndex,
  createAutoAddController,
  decodeEmbedding,
  encodeEmbedding,
  getScanSensitivity,
  l2normalize,
  rankProducts,
} from "../lib/scanMatcher";
import {
  beep,
  drawCenterCrop,
  embedCanvas,
  getSavedCameraId,
  getScanBackendName,
  listCameras,
  loadScanModel,
  openCamera,
  saveCameraId,
  stopCamera,
} from "../lib/scanModel";
import { applyScanRefRows, syncScanRefs } from "../lib/scanRefsStore";
import { buildBarcodeIndex, findProductByBarcode, readBarcodeFromVideo } from "../lib/barcode";
import {
  areScanRefsAvailable,
  createScanRefsInSupabase,
  deactivateScanRefsInSupabase,
  deleteProductImageFromSupabase,
  uploadScanThumbToSupabase,
} from "../services/supabaseDataService";

// ---------- Kamera + loop frame ----------
function useCamera(videoRef, enabled) {
  const [cameras, setCameras] = useState([]);
  const [deviceId, setDeviceId] = useState(getSavedCameraId());
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [notice, setNotice] = useState("");
  const streamRef = useRef(null);

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }

    let cancelled = false;

    async function start() {
      setReady(false);
      setError("");

      try {
        const wanted = deviceId || getSavedCameraId();
        const result = await openCamera(wanted);

        if (cancelled) {
          stopCamera(result.stream);
          return;
        }

        stopCamera(streamRef.current);
        streamRef.current = result.stream;

        if (wanted && !result.usedPreferred) {
          setNotice("Kamera yang dipilih tidak ditemukan (dicabut?). Sementara pakai kamera lain.");
        } else {
          setNotice("");
        }

        const video = videoRef.current;
        if (video) {
          video.srcObject = result.stream;
          await video.play().catch(() => {});
        }

        // Label kamera baru muncul setelah izin diberikan.
        const list = await listCameras();
        if (!cancelled) {
          setCameras(list);
          setReady(true);
        }
      } catch (cameraError) {
        if (!cancelled) {
          setError(cameraError.message || String(cameraError));
        }
      }
    }

    start();

    return () => {
      cancelled = true;
    };
  }, [enabled, deviceId, videoRef]);

  // Matikan kamera saat panel ditutup.
  useEffect(() => {
    if (enabled) {
      return undefined;
    }
    stopCamera(streamRef.current);
    streamRef.current = null;
    return undefined;
  }, [enabled]);

  useEffect(
    () => () => {
      stopCamera(streamRef.current);
      streamRef.current = null;
    },
    []
  );

  // Kamera USB dicolok/dicabut: perbarui daftar.
  useEffect(() => {
    if (!enabled || !navigator.mediaDevices?.addEventListener) {
      return undefined;
    }
    const handler = () => listCameras().then(setCameras).catch(() => {});
    navigator.mediaDevices.addEventListener("devicechange", handler);
    return () => navigator.mediaDevices.removeEventListener("devicechange", handler);
  }, [enabled]);

  const chooseCamera = useCallback((id) => {
    saveCameraId(id);
    setDeviceId(id);
  }, []);

  return { cameras, deviceId, chooseCamera, error, ready, notice };
}

function useFrameLoop(enabled, intervalMs, onFrame) {
  const onFrameRef = useRef(onFrame);

  useEffect(() => {
    onFrameRef.current = onFrame;
  });

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }

    let stopped = false;
    let timer = null;

    async function tick() {
      if (stopped) return;
      const started = performance.now();
      try {
        await onFrameRef.current(started);
      } catch (error) {
        console.warn("Frame scan gagal:", error);
      }
      if (stopped) return;
      const spent = performance.now() - started;
      timer = setTimeout(tick, Math.max(10, intervalMs - spent));
    }

    tick();

    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [enabled, intervalMs]);
}

function useScanModel(enabled) {
  const [result, setResult] = useState("loading"); // loading | ready | error
  const [error, setError] = useState("");
  const status = enabled ? result : "idle";

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    loadScanModel()
      .then(() => !cancelled && setResult("ready"))
      .catch((loadError) => {
        if (!cancelled) {
          setResult("error");
          setError(loadError.message || String(loadError));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  return { status, error };
}

function TargetBox({ videoRef, zone, state }) {
  const [box, setBox] = useState(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return undefined;
    // Hitung posisi kotak dalam piksel, mengikuti area video yang benar-benar tampil
    // (video "contain" bisa punya pita kosong di kiri/kanan).
    const update = () => {
      const w = video.videoWidth;
      const h = video.videoHeight;
      const rect = video.getBoundingClientRect();
      if (!w || !h || !rect.width || !rect.height) return;
      const scale = Math.min(rect.width / w, rect.height / h);
      const shownW = w * scale;
      const shownH = h * scale;
      const side = Math.min(w, h) * zone * scale;
      setBox({
        left: video.offsetLeft + (rect.width - shownW) / 2 + (shownW - side) / 2,
        top: video.offsetTop + (rect.height - shownH) / 2 + (shownH - side) / 2,
        width: side,
        height: side,
      });
    };
    update();
    video.addEventListener("loadedmetadata", update);
    video.addEventListener("resize", update);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    if (observer) observer.observe(video);
    return () => {
      video.removeEventListener("loadedmetadata", update);
      video.removeEventListener("resize", update);
      if (observer) observer.disconnect();
    };
  }, [videoRef, zone]);

  if (!box) return null;
  return <div className={"scan-target scan-target-" + state} style={box} />;
}

// Sidik jari foto katalog produk (image_url), dihitung sekali per sesi.
const catalogEmbeddingCache = new Map();
async function embedCatalogPhoto(url, zone) {
  if (catalogEmbeddingCache.has(url)) return catalogEmbeddingCache.get(url);
  const promise = new Promise((resolve) => {
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.onload = async () => {
      try {
        const canvas = document.createElement("canvas");
        // Foto katalog biasanya sudah pas di produk: pakai hampir seluruh gambar.
        drawCenterCrop(image, canvas, Math.max(zone, 0.95));
        resolve(l2normalize(await embedCanvas(canvas)));
      } catch {
        resolve(null);
      }
    };
    image.onerror = () => resolve(null);
    image.src = url;
  });
  catalogEmbeddingCache.set(url, promise);
  return promise;
}

function useProductIndex(products, refsState, includeCatalog, zone, modelReady) {
  const [catalogRefs, setCatalogRefs] = useState([]);

  const trainedRefs = useMemo(() => {
    const activeIds = new Set(products.filter((p) => p.active !== false).map((p) => String(p.id)));
    return refsState.rows
      .filter((row) => row.model === SCAN_MODEL_ID && activeIds.has(String(row.product_id)))
      .map((row) => ({ productId: String(row.product_id), vector: decodeEmbedding(row.embedding) }));
  }, [products, refsState.rows]);

  const trainedIds = useMemo(
    () => Array.from(new Set(trainedRefs.map((ref) => ref.productId))),
    [trainedRefs]
  );

  useEffect(() => {
    if (!includeCatalog || !modelReady) return undefined;
    let cancelled = false;
    (async () => {
      const result = [];
      const withPhoto = products.filter(
        (p) => p.imageUrl && trainedIds.includes(String(p.id))
      );
      for (const product of withPhoto.slice(0, 80)) {
        const vector = await embedCatalogPhoto(product.imageUrl, zone);
        if (vector) result.push({ productId: String(product.id), vector });
      }
      if (!cancelled) setCatalogRefs(result);
    })();
    return () => {
      cancelled = true;
    };
  }, [includeCatalog, modelReady, products, trainedIds, zone]);

  return { trainedRefs, catalogRefs, trainedIds };
}

// ===========================================================================
// MODE SCAN DI KASIR
// ===========================================================================
export function ScanCameraPanel({ products, onAddProduct, onUndo, onClose, renderPhoto, paused = false }) {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const [settings, setSettings] = useState(readScanSettings);
  const refsState = useScanRefs();
  const model = useScanModel(true);
  const camera = useCamera(videoRef, true);

  const [phase, setPhase] = useState("latar"); // latar | scan
  const [view, setView] = useState({ type: "idle" });
  const [toast, setToast] = useState(null); // { name, cartItemId, until }
  const [ragu, setRagu] = useState(null);
  const [fps, setFps] = useState(0);
  const [message, setMessage] = useState("");
  const [debug, setDebug] = useState(null);

  const backgroundRef = useRef([]);
  const lastBackgroundAddRef = useRef(0);
  const barcodeCanvasRef = useRef(null);
  // Barcode terakhir yang terbaca: { code, lastSeen } -> cegah masuk dobel
  // selama barang yang sama masih di depan kamera.
  const lastBarcodeRef = useRef(null);
  const unknownBarcodeRef = useRef({ code: "", at: 0 });
  const fpsRef = useRef({ frames: 0, since: 0 });

  const sensitivity = getScanSensitivity(settings.sensitivity);
  const [controller] = useState(() => createAutoAddController(sensitivity));

  useEffect(() => {
    controller.setConfig(getScanSensitivity(settings.sensitivity));
    writeScanSettings(settings);
  }, [settings, controller]);

  // Ambil foto latih terbaru saat mode scan dibuka (bertahap, hemat kuota).
  useEffect(() => {
    syncScanRefs().catch((error) => console.warn("Sinkron foto latih gagal:", error));
  }, []);

  const productById = useMemo(
    () => new Map(products.map((p) => [String(p.id), p])),
    [products]
  );
  const barcodeIndex = useMemo(() => buildBarcodeIndex(products), [products]);

  const { trainedRefs, catalogRefs, trainedIds } = useProductIndex(
    products,
    refsState,
    true,
    settings.zone,
    model.status === "ready"
  );

  const productIndex = useMemo(
    () => buildScanIndex([...trainedRefs, ...catalogRefs]),
    [trainedRefs, catalogRefs]
  );

  const recalibrate = useCallback(() => {
    backgroundRef.current = [];
    controller.reset();
    setRagu(null);
    setPhase("latar");
  }, [controller]);

  useEffect(() => {
    if (!toast) return undefined;
    const timer = setTimeout(() => setToast(null), Math.max(0, toast.until - Date.now()));
    return () => clearTimeout(timer);
  }, [toast]);

  const handleAdd = useCallback(
    (productId, manual = false) => {
      const product = productById.get(String(productId));
      if (!product) return;
      const result = onAddProduct(product) || {};
      if (!result.ok) {
        setMessage(result.message || "Gagal menambah produk.");
        if (settings.sound) beep(330, 250);
        return;
      }
      if (manual) controller.markManualAdd(productId, performance.now());
      setMessage("");
      setRagu(null);
      if (settings.sound) beep();
      setToast({
        name: product.name,
        label: product.shortLabel,
        product,
        cartItemId: result.cartItemId || null,
        variant: Boolean(result.variant),
        until: Date.now() + 3000,
      });
    },
    [onAddProduct, productById, settings.sound, controller]
  );

  const ready = model.status === "ready" && camera.ready;
  const intervalMs = getScanBackendName() === "cpu" ? 350 : 120;

  useFrameLoop(ready && !paused, intervalMs, async (now) => {
    const video = videoRef.current;
    const canvas = canvasRef.current || (canvasRef.current = document.createElement("canvas"));
    if (!video || video.readyState < 2) return;

    // 0) Coba baca barcode dulu. Kalau terbaca dan terdaftar = pasti benar.
    let barcode = null;
    try {
      const barcodeCanvas =
        barcodeCanvasRef.current || (barcodeCanvasRef.current = document.createElement("canvas"));
      barcode = await readBarcodeFromVideo(video, barcodeCanvas);
    } catch (barcodeError) {
      console.warn("Baca barcode gagal:", barcodeError);
    }

    const lastBarcode = lastBarcodeRef.current;
    if (lastBarcode && now - lastBarcode.lastSeen > 1500) {
      lastBarcodeRef.current = null;
    }

    if (barcode) {
      const product = findProductByBarcode(barcodeIndex, barcode);
      if (product) {
        setDebug({ barcode, name: product.name, score: 1, bg: 0 });
        const current = lastBarcodeRef.current;
        if (current && current.code === barcode) {
          current.lastSeen = now; // barang yang sama masih di kamera: jangan tambah lagi
        } else {
          lastBarcodeRef.current = { code: barcode, lastSeen: now };
          setRagu(null);
          handleAdd(product.id, true);
        }
        return;
      }

      setDebug({ barcode, name: "(belum terdaftar)", score: 0, bg: 0 });
      const unknown = unknownBarcodeRef.current;
      if (unknown.code !== barcode || now - unknown.at > 4000) {
        unknownBarcodeRef.current = { code: barcode, at: now };
        setMessage("Barcode belum terdaftar: " + barcode);
      }
      // Lanjut ke pengenalan gambar di bawah.
    }

    if (!drawCenterCrop(video, canvas, settings.zone)) return;
    const vector = l2normalize(await embedCanvas(canvas));

    const stats = fpsRef.current;
    stats.frames += 1;
    if (now - stats.since > 1000) {
      setFps(Math.round((stats.frames * 1000) / (now - stats.since)));
      stats.frames = 0;
      stats.since = now;
    }

    // 1) Rekam latar (area scan kosong) saat mulai.
    if (phase === "latar") {
      if (barcode) return; // ada barang di kamera, jangan jadikan latar
      backgroundRef.current.push(vector);
      if (backgroundRef.current.length >= 8) {
        lastBackgroundAddRef.current = now;
        setPhase("scan");
      }
      return;
    }

    const index = productIndex.concat(
      backgroundRef.current.map((v) => ({ productId: BACKGROUND_ID, vector: v }))
    );
    const ranked = rankProducts(index, vector, 4);
    const event = controller.update(now, ranked);
    setView(event);
    {
      const topProduct = ranked.find((item) => item.productId !== BACKGROUND_ID);
      const bgItem = ranked.find((item) => item.productId === BACKGROUND_ID);
      if (!barcode) setDebug({
        name: topProduct ? (productById.get(String(topProduct.productId)) || {}).name || "?" : "-",
        score: topProduct ? topProduct.score : 0,
        bg: bgItem ? bgItem.score : 0,
      });
    }

    // 2) Latar ikut menyesuaikan cahaya: kalau jelas kosong, perbarui pelan-pelan.
    // Hanya kalau gambar memang sangat mirip latar kosong. Dulu frame yang
    // berisi barang (skornya agak rendah) ikut tersimpan sebagai latar, lalu
    // latar selalu menang dan scan berhenti total.
    const best = event.best;
    const bg = event.background || ranked.find((item) => item.productId === BACKGROUND_ID);
    if (
      event.type === "idle" &&
      bg &&
      bg.score >= 0.9 &&
      (!best || best.score < bg.score - 0.08) &&
      now - lastBackgroundAddRef.current > 3000
    ) {
      lastBackgroundAddRef.current = now;
      backgroundRef.current = [...backgroundRef.current.slice(-11), vector];
    }

    if (event.type === "tambah") {
      handleAdd(event.productId);
    } else if (event.type === "ragu") {
      setRagu(event.candidates);
    } else if (event.type === "idle") {
      setRagu(null);
    }
  });

  const bestProduct = view.best ? productById.get(String(view.best.productId)) : null;
  const targetState =
    view.type === "tambah" || toast
      ? "ok"
      : view.type === "menahan"
        ? "hold"
        : view.type === "ragu"
          ? "ragu"
          : "idle";

  let statusText = "Siap. Taruh barang di dalam kotak.";
  if (model.status === "loading") statusText = "Menyiapkan mata kamera… (pertama kali agak lama)";
  else if (model.status === "error") statusText = "Model gagal dimuat: " + model.error;
  else if (paused) statusText = "Scan berhenti sebentar (jendela lain sedang terbuka).";
  else if (camera.error) statusText = camera.error;
  else if (!camera.ready) statusText = "Membuka kamera…";
  else if (phase === "latar") statusText = "Kosongkan area scan sebentar… (merekam latar)";
  else if (trainedIds.length === 0)
    statusText = areScanRefsAvailable()
      ? "Belum ada produk yang dilatih. Admin: Produk → Latih Kamera."
      : "Database belum siap untuk scan kamera (migrasi belum dijalankan).";
  else if (view.type === "menahan" && bestProduct)
    statusText = "Mengenali: " + bestProduct.name + "…";
  else if (view.type === "sudah" && bestProduct)
    statusText = "Sudah masuk: " + bestProduct.name + ". Angkat barang untuk scan lagi.";
  else if (view.type === "mencari") statusText = "Mencari… tahan barang di dalam kotak.";

  return (
    <div className="scan-panel">
      <div className="scan-panel-head">
        <strong>Scan Kamera</strong>
        <span className="scan-panel-meta">
          {trainedIds.length} produk terlatih{fps ? " • " + fps + " fps" : ""}
        </span>
        <button type="button" className="scan-close" onClick={onClose}>
          Tutup Scan
        </button>
      </div>

      <div className="scan-stage">
        <video ref={videoRef} className="scan-video" playsInline muted autoPlay />
        <TargetBox videoRef={videoRef} zone={settings.zone} state={targetState} />
        {view.type === "menahan" ? (
          <div className="scan-progress" style={{ width: Math.round((view.progress || 0) * 100) + "%" }} />
        ) : null}
        {toast ? (
          <div className="scan-toast">
            <span>
              ✓ {String(toast.name || "").toUpperCase()}
              {toast.label ? " (" + String(toast.label).toUpperCase() + ")" : ""}
              {toast.variant ? " — pilih varian" : " +1"}
            </span>
            {toast.cartItemId ? (
              <button
                type="button"
                className="scan-undo"
                onClick={() => {
                  onUndo(toast.cartItemId);
                  setToast(null);
                }}
              >
                BATAL
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <p className={"scan-status" + (camera.error || model.status === "error" ? " is-error" : "")}>
        {statusText}
      </p>
      {debug && debug.barcode ? (
        <p className="scan-status" style={{ fontSize: "12px", opacity: 0.75 }}>
          Barcode: {debug.barcode} → {String(debug.name).toUpperCase()}
        </p>
      ) : debug && phase === "scan" ? (
        <p className="scan-status" style={{ fontSize: "12px", opacity: 0.75 }}>
          Terdekat: {String(debug.name).toUpperCase()} {Math.round(debug.score * 100)}% · Latar{" "}
          {Math.round(debug.bg * 100)}%
        </p>
      ) : null}
      {camera.notice ? <p className="scan-status is-warning">{camera.notice}</p> : null}
      {message ? <p className="scan-status is-error">{message}</p> : null}

      {ragu && ragu.length > 0 ? (
        <div className="scan-ragu">
          <span>Mirip beberapa produk. Ketuk yang benar:</span>
          <div className="scan-ragu-list">
            {ragu.map((candidate) => {
              const product = productById.get(String(candidate.productId));
              if (!product) return null;
              return (
                <button
                  key={candidate.productId}
                  type="button"
                  className="scan-ragu-item"
                  onClick={() => handleAdd(candidate.productId, true)}
                >
                  {renderPhoto ? renderPhoto(product) : null}
                  {product.shortLabel ? (
                    <em className="product-short-label">{String(product.shortLabel).toUpperCase()}</em>
                  ) : null}
                  <strong>{String(product.name || "").toUpperCase()}</strong>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      <div className="scan-controls">
        <label>
          Kamera
          <select
            value={camera.deviceId || ""}
            onChange={(event) => camera.chooseCamera(event.target.value)}
          >
            <option value="">Otomatis</option>
            {camera.cameras.map((item) => (
              <option key={item.deviceId} value={item.deviceId}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Sensitivitas
          <select
            value={settings.sensitivity}
            onChange={(event) => setSettings({ ...settings, sensitivity: event.target.value })}
          >
            <option value="ketat">Ketat (jarang salah)</option>
            <option value="normal">Normal</option>
            <option value="longgar">Longgar (lebih cepat)</option>
          </select>
        </label>
        <button type="button" onClick={recalibrate}>
          Rekam Ulang Latar
        </button>
      </div>
    </div>
  );
}

// ===========================================================================
// LATIH KAMERA (ADMIN)
// ===========================================================================
async function canvasThumbBlob(canvas) {
  const thumb = document.createElement("canvas");
  thumb.width = 160;
  thumb.height = 160;
  thumb.getContext("2d").drawImage(canvas, 0, 0, 160, 160);
  const toBlob = (type) => new Promise((resolve) => thumb.toBlob(resolve, type, 0.7));
  let blob = await toBlob("image/webp");
  if (!blob || blob.type !== "image/webp") blob = await toBlob("image/jpeg");
  return blob;
}

export function TrainCameraModal({ product, products, onClose, renderPhoto }) {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const settings = readScanSettings();
  const refsState = useScanRefs();
  const model = useScanModel(true);
  const camera = useCamera(videoRef, true);
  const [pending, setPending] = useState([]); // { id, vector, dataUrl, canvas }
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [live, setLive] = useState(null);
  const burstRef = useRef(0);

  const productId = String(product.id);
  const savedRefs = refsState.rows.filter(
    (row) => String(row.product_id) === productId && row.model === SCAN_MODEL_ID
  );

  useEffect(() => {
    syncScanRefs().catch(() => {});
  }, []);

  const { trainedRefs } = useProductIndex(products, refsState, false, settings.zone, false);
  const productById = useMemo(() => new Map(products.map((p) => [String(p.id), p])), [products]);

  const capture = useCallback(async () => {
    const video = videoRef.current;
    if (!video || video.readyState < 2) return;
    const canvas = document.createElement("canvas");
    if (!drawCenterCrop(video, canvas, settings.zone)) return;
    const vector = l2normalize(await embedCanvas(canvas));
    setPending((current) => [
      ...current,
      { id: Date.now() + "-" + Math.random(), vector, dataUrl: canvas.toDataURL("image/jpeg", 0.6), canvas },
    ]);
  }, [settings.zone]);

  async function burst(count = 10) {
    if (burstRef.current) return;
    burstRef.current = 1;
    setBusy("Mengambil foto… putar-putar barangnya pelan-pelan");
    try {
      for (let i = 0; i < count; i += 1) {
        await capture();
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    } finally {
      burstRef.current = 0;
      setBusy("");
    }
  }

  async function save() {
    if (pending.length === 0) return;
    setBusy("Menyimpan " + pending.length + " foto latih…");
    setError("");
    try {
      const rows = [];
      for (const item of pending) {
        let imageUrl = null;
        try {
          const blob = await canvasThumbBlob(item.canvas);
          if (blob) {
            imageUrl = await uploadScanThumbToSupabase(
              product.id,
              blob,
              blob.type === "image/webp" ? "webp" : "jpg"
            );
          }
        } catch (uploadError) {
          console.warn("Upload foto kecil gagal (tetap lanjut):", uploadError);
        }
        rows.push({
          productId: product.id,
          model: SCAN_MODEL_ID,
          embedding: encodeEmbedding(item.vector),
          imageUrl,
        });
      }
      const created = await createScanRefsInSupabase(rows);
      await applyScanRefRows(created);
      setPending([]);
    } catch (saveError) {
      setError(
        "Gagal menyimpan: " +
          (saveError.message || String(saveError)) +
          (areScanRefsAvailable() ? "" : " (migrasi scan kamera belum dijalankan)")
      );
    } finally {
      setBusy("");
    }
  }

  async function removeSaved(row) {
    if (!window.confirm("Hapus foto latih ini?")) return;
    try {
      const updated = await deactivateScanRefsInSupabase([row.id]);
      await applyScanRefRows(updated);
      if (row.image_url) deleteProductImageFromSupabase(row.image_url).catch(() => {});
    } catch (removeError) {
      setError("Gagal menghapus: " + (removeError.message || String(removeError)));
    }
  }

  async function removeAllSaved() {
    if (savedRefs.length === 0) return;
    if (!window.confirm("Hapus SEMUA " + savedRefs.length + " foto latih produk ini?")) return;
    try {
      const updated = await deactivateScanRefsInSupabase(savedRefs.map((row) => row.id));
      await applyScanRefRows(updated);
      savedRefs.forEach((row) => {
        if (row.image_url) deleteProductImageFromSupabase(row.image_url).catch(() => {});
      });
    } catch (removeError) {
      setError("Gagal menghapus: " + (removeError.message || String(removeError)));
    }
  }

  // Cek langsung: kamera sekarang mengira ini produk apa?
  const ready = model.status === "ready" && camera.ready;
  useFrameLoop(ready, 400, async () => {
    if (burstRef.current) return;
    const video = videoRef.current;
    const canvas = canvasRef.current || (canvasRef.current = document.createElement("canvas"));
    if (!video || video.readyState < 2 || !drawCenterCrop(video, canvas, settings.zone)) return;
    const vector = l2normalize(await embedCanvas(canvas));
    const extra = pending.map((item) => ({ productId: productId, vector: item.vector }));
    const index = buildScanIndex([...trainedRefs, ...extra]);
    if (index.length === 0) {
      setLive(null);
      return;
    }
    setLive(rankProducts(index, vector, 3));
  });

  const total = savedRefs.length + pending.length;

  return (
    <div className="modal-backdrop">
      <div className="scan-train-modal" onClick={(event) => event.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h3>Latih Kamera: {String(product.name || "").toUpperCase()}</h3>
            <p>
              Taruh barang di dalam kotak, lalu tekan <b>Ambil Beruntun</b> sambil memutar barang
              pelan-pelan (depan, miring, belakang, ada es / tanpa es). Saran: 10–15 foto.
            </p>
          </div>
          <button type="button" className="modal-close" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="scan-stage scan-stage-train">
          <video ref={videoRef} className="scan-video" playsInline muted autoPlay />
          <TargetBox videoRef={videoRef} zone={settings.zone} state={busy ? "hold" : "idle"} />
        </div>

        <p className={"scan-status" + (camera.error || model.status === "error" ? " is-error" : "")}>
          {model.status === "loading"
            ? "Menyiapkan mata kamera…"
            : model.status === "error"
              ? "Model gagal dimuat: " + model.error
              : camera.error || busy || "Foto latih: " + total + " (saran 10–15)"}
        </p>
        {camera.notice ? <p className="scan-status is-warning">{camera.notice}</p> : null}
        {error ? <p className="scan-status is-error">{error}</p> : null}

        {live && live.length > 0 ? (
          <div className="scan-live">
            Kamera sekarang mengira:{" "}
            {live.map((item, index) => {
              const p = productById.get(String(item.productId));
              return (
                <span key={item.productId} className={String(item.productId) === productId ? "is-self" : ""}>
                  {index > 0 ? " • " : ""}
                  {p ? p.name : item.productId} {Math.round(item.score * 100)}%
                </span>
              );
            })}
          </div>
        ) : null}

        <div className="scan-controls">
          <label>
            Kamera
            <select value={camera.deviceId || ""} onChange={(event) => camera.chooseCamera(event.target.value)}>
              <option value="">Otomatis</option>
              {camera.cameras.map((item) => (
                <option key={item.deviceId} value={item.deviceId}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          <button type="button" disabled={!ready || Boolean(busy)} onClick={() => capture()}>
            Ambil 1
          </button>
          <button type="button" className="primary" disabled={!ready || Boolean(busy)} onClick={() => burst(10)}>
            Ambil Beruntun (10)
          </button>
          <button type="button" className="primary" disabled={pending.length === 0 || Boolean(busy)} onClick={save}>
            Simpan {pending.length > 0 ? "(" + pending.length + ")" : ""}
          </button>
        </div>

        {pending.length > 0 ? (
          <div className="scan-thumbs">
            <span>Belum disimpan:</span>
            {pending.map((item) => (
              <button
                key={item.id}
                type="button"
                className="scan-thumb"
                title="Buang foto ini"
                onClick={() => setPending((current) => current.filter((x) => x.id !== item.id))}
              >
                <img src={item.dataUrl} alt="" />
                <i>×</i>
              </button>
            ))}
          </div>
        ) : null}

        <div className="scan-thumbs">
          <span>Tersimpan ({savedRefs.length}):</span>
          {savedRefs.length === 0 ? <small>Belum ada.</small> : null}
          {savedRefs.map((row) => (
            <button key={row.id} type="button" className="scan-thumb" title="Hapus" onClick={() => removeSaved(row)}>
              {row.image_url ? <img src={row.image_url} alt="" loading="lazy" /> : renderPhoto ? renderPhoto(product) : null}
              <i>×</i>
            </button>
          ))}
          {savedRefs.length > 0 ? (
            <button type="button" className="scan-clear" onClick={removeAllSaved}>
              Hapus semua
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

// Dipakai di halaman Pengaturan.
export function ScanSettingsFields() {
  const [settings, setSettings] = useState(readScanSettings);

  function update(next) {
    const merged = { ...settings, ...next };
    setSettings(merged);
    writeScanSettings(merged);
  }

  return (
    <div className="scan-settings">
      <label>
        Sensitivitas scan kamera
        <select value={settings.sensitivity} onChange={(event) => update({ sensitivity: event.target.value })}>
          <option value="ketat">Ketat — jarang salah, butuh barang lebih lama di kamera</option>
          <option value="normal">Normal (disarankan)</option>
          <option value="longgar">Longgar — lebih cepat, lebih sering salah tebak</option>
        </select>
      </label>
      <label>
        Ukuran kotak scan
        <select value={String(settings.zone)} onChange={(event) => update({ zone: Number(event.target.value) })}>
          <option value="0.5">Kecil (kamera dekat barang)</option>
          <option value="0.7">Sedang</option>
          <option value="0.9">Besar (kamera jauh)</option>
        </select>
      </label>
      <label className="scan-settings-check">
        <input type="checkbox" checked={settings.sound} onChange={(event) => update({ sound: event.target.checked })} />
        Bunyi "bip" saat barang masuk
      </label>
      <small>
        Pengaturan ini disimpan di laptop/HP ini saja. Kalau ukuran kotak diganti, sebaiknya produk dilatih ulang
        dengan ukuran yang sama.
      </small>
    </div>
  );
}
