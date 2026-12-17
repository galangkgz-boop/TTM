import assert from "node:assert/strict";
import { isEditable, shouldRestoreFocus, pickRestoreTarget, withFocusRestore } from "./focusGuard.js";

const input = { tagName: "INPUT" };
const textarea = { tagName: "TEXTAREA" };
const button = { tagName: "BUTTON" };
const body = { tagName: "BODY" };
const disabled = { tagName: "INPUT", disabled: true };

assert.equal(isEditable(input), true);
assert.equal(isEditable(textarea), true);
assert.equal(isEditable(button), false);
assert.equal(isEditable(disabled), false);
assert.equal(isEditable(null), false);

// Fokus jatuh ke body, tidak ada modal -> pulihkan (inti bug).
assert.equal(shouldRestoreFocus({ activeElement: body, modalOpen: false }), true);
// Masih mengetik di kolom -> jangan ganggu.
assert.equal(shouldRestoreFocus({ activeElement: input, modalOpen: false }), false);
// Modal terbuka memegang fokusnya sendiri -> jangan rebut.
assert.equal(shouldRestoreFocus({ activeElement: body, modalOpen: true }), false);

// Target: kolom terakhir bila masih terhubung, selain itu pencarian.
assert.equal(
  pickRestoreTarget({ lastEditable: textarea, fallback: input, isConnected: () => true }),
  textarea
);
assert.equal(
  pickRestoreTarget({ lastEditable: textarea, fallback: input, isConnected: () => false }),
  input
);
assert.equal(
  pickRestoreTarget({ lastEditable: null, fallback: null, isConnected: () => false }),
  null
);

// Sesudah alert native, pemulihan fokus dipanggil dan hasil dialog diteruskan.
let restored = 0;
const guard = { restore: () => { restored += 1; return true; } };
const fakeConfirm = withFocusRestore((msg) => msg === "ya", guard);
assert.equal(fakeConfirm("ya"), true);
assert.equal(restored, 1);

console.log("PASS 12/12 focus-guard");
