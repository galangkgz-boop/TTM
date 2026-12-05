// ---------------------------------------------------------------------------
// Jendela kecil "Scan Barcode" (dipakai di Admin -> Produk untuk mengisi kolom
// barcode lewat kamera). Kamera membaca barcode, lalu jendela tertutup sendiri.
// ---------------------------------------------------------------------------
import { useEffect, useRef, useState } from "react";
import { beep, getSavedCameraId, listCameras, openCamera, saveCameraId, stopCamera } from "../lib/scanModel";
import { loadBarcodeReader, readBarcodeFromVideo } from "../lib/barcode";

export function BarcodeScanModal({ onDetected, onClose }) {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const [status, setStatus] = useState("Membuka kamera…");
  const [error, setError] = useState("");
  const [cameras, setCameras] = useState([]);
  const [deviceId, setDeviceId] = useState(getSavedCameraId());
  const onDetectedRef = useRef(onDetected);

  useEffect(() => {
    onDetectedRef.current = onDetected;
  });

  useEffect(() => {
    let stream = null;
    let stopped = false;
    let timer = null;

    async function start() {
      try {
        setError("");
        setStatus("Membuka kamera…");
        const [result] = await Promise.all([openCamera(deviceId), loadBarcodeReader()]);
        stream = result.stream;
        if (stopped) {
          stopCamera(stream);
          return;
        }
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          await video.play().catch(() => {});
        }
        listCameras().then((list) => !stopped && setCameras(list)).catch(() => {});
        setStatus("Arahkan barcode ke kamera…");

        const canvas = canvasRef.current || (canvasRef.current = document.createElement("canvas"));
        const tick = async () => {
          if (stopped) return;
          try {
            const code = await readBarcodeFromVideo(videoRef.current, canvas);
            if (code && !stopped) {
              stopped = true;
              beep();
              onDetectedRef.current(code);
              return;
            }
          } catch (decodeError) {
            console.warn("Baca barcode gagal:", decodeError);
          }
          timer = setTimeout(tick, 150);
        };
        tick();
      } catch (cameraError) {
        if (!stopped) setError(cameraError.message || String(cameraError));
      }
    }

    start();

    return () => {
      stopped = true;
      clearTimeout(timer);
      stopCamera(stream);
    };
  }, [deviceId]);

  return (
    <div className="modal-backdrop">
      <div className="product-modal barcode-scan-modal">
        <div className="modal-header">
          <div>
            <h3>Scan Barcode</h3>
            <p>Dekatkan barcode di bungkus ke kamera sampai terbaca (bunyi bip).</p>
          </div>
          <button type="button" className="modal-close" onClick={onClose}>
            ×
          </button>
        </div>

        <div className="scan-stage scan-stage-train">
          <video ref={videoRef} className="scan-video" playsInline muted autoPlay />
        </div>

        <p className={"scan-status" + (error ? " is-error" : "")}>{error || status}</p>

        {cameras.length > 1 ? (
          <div className="scan-controls">
            <label>
              Kamera
              <select
                value={deviceId || ""}
                onChange={(event) => {
                  saveCameraId(event.target.value);
                  setDeviceId(event.target.value);
                }}
              >
                <option value="">Otomatis</option>
                {cameras.map((item) => (
                  <option key={item.deviceId} value={item.deviceId}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
        ) : null}

        <div className="product-form-actions">
          <button type="button" className="secondary-button" onClick={onClose}>
            Batal
          </button>
        </div>
      </div>
    </div>
  );
}
