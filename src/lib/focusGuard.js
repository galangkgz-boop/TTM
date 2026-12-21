// Penjaga fokus input TTM POS.
// Masalah: sesudah modal/alert ditutup, elemen yang tadi fokus sudah unmount,
// fokus jatuh ke <body>, dan ketikan tidak masuk ke mana pun sampai pengguna
// mengeklik kolom pencarian atau berpindah aplikasi lalu kembali.

export function isEditable(el) {
  if (!el || el.disabled || el.readOnly) return false;
  const tag = String(el.tagName || "").toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || el.isContentEditable === true;
}

// Fokus perlu dipulihkan hanya bila saat ini tidak ada kolom yang memegangnya
// dan tidak ada modal terbuka yang seharusnya memegang fokus sendiri.
export function shouldRestoreFocus({ activeElement, modalOpen }) {
  if (modalOpen) return false;
  return !isEditable(activeElement);
}

// Target pemulihan: kolom terakhir yang dipakai bila masih ada di dokumen,
// selain itu kolom pencarian kasir.
export function pickRestoreTarget({ lastEditable, fallback, isConnected }) {
  if (isEditable(lastEditable) && isConnected(lastEditable)) return lastEditable;
  if (isEditable(fallback)) return fallback;
  return null;
}

export function createFocusGuard({ getFallback, isModalOpen, doc = document, win = window }) {
  let lastEditable = null;

  function remember(event) {
    if (isEditable(event.target)) lastEditable = event.target;
  }

  function restore() {
    // Di HP murni, fokus otomatis akan memunculkan keyboard tanpa diminta.
    // Pemulihan otomatis ditujukan untuk laptop/Electron (pointer halus);
    // ketuk langsung pada kolom tetap selalu memberi fokus.
    if (
      typeof win.matchMedia === "function" &&
      win.matchMedia("(pointer: coarse)").matches &&
      !win.matchMedia("(pointer: fine)").matches
    ) {
      return false;
    }
    const modalOpen = isModalOpen();
    // Modal terbuka: fokus hanya dipulihkan ke kolom terakhir bila kolom itu
    // berada di dalam modal (mis. Qty di form stok), bukan merebut ke luar.
    const lastInModal =
      isEditable(lastEditable) &&
      typeof lastEditable.closest === "function" &&
      Boolean(lastEditable.closest(".modal-backdrop"));
    if (!shouldRestoreFocus({ activeElement: doc.activeElement, modalOpen: modalOpen && !lastInModal })) {
      return false;
    }
    const target = pickRestoreTarget({
      lastEditable,
      fallback: modalOpen ? null : getFallback(),
      isConnected: (el) => doc.contains(el),
    });
    if (!target) return false;
    // requestAnimationFrame: tunggu modal benar-benar unmount dulu.
    win.requestAnimationFrame(() => {
      if (!isEditable(doc.activeElement) && doc.contains(target)) {
        target.focus({ preventScroll: true });
      }
    });
    return true;
  }

  // Klik/ketuk langsung pada kolom harus selalu memberinya fokus, walau
  // sebelumnya jendela kehilangan fokus keyboard (kasus Electron + alert).
  function ensureOnPointerDown(event) {
    if (isEditable(event.target) && doc.activeElement !== event.target) {
      event.target.focus({ preventScroll: true });
    }
  }

  function attach() {
    doc.addEventListener("focusin", remember, true);
    doc.addEventListener("pointerdown", ensureOnPointerDown, true);
    doc.addEventListener("click", ensureOnPointerDown, true);
    win.addEventListener("focus", restore);
    return detach;
  }

  function detach() {
    doc.removeEventListener("focusin", remember, true);
    doc.removeEventListener("pointerdown", ensureOnPointerDown, true);
    doc.removeEventListener("click", ensureOnPointerDown, true);
    win.removeEventListener("focus", restore);
  }

  return { attach, detach, restore, remember };
}

// Bungkus alert/confirm bawaan: dialog native di Electron kerap mengembalikan
// jendela tanpa fokus keyboard. Pulihkan fokus tepat sesudah dialog ditutup.
export function withFocusRestore(dialogFn, guard) {
  return (...args) => {
    const result = dialogFn(...args);
    guard.restore();
    return result;
  };
}
