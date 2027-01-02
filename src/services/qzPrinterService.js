import * as qz from "qz-tray";

let qzSecurityConfigured = false;

function configureQzSecurity() {
  if (qzSecurityConfigured) {
    return;
  }

  qz.security.setCertificatePromise(function (resolve, reject) {
    fetch("/qz/digital-certificate.txt", {
      cache: "no-store",
      headers: {
        "Content-Type": "text/plain",
      },
    })
      .then(function (response) {
        if (!response.ok) {
          throw new Error("Gagal load QZ certificate");
        }

        return response.text();
      })
      .then(resolve)
      .catch(reject);
  });

  qz.security.setSignatureAlgorithm("SHA512");

  qz.security.setSignaturePromise(function (toSign) {
    return function (resolve, reject) {
      fetch("/api/qz-sign", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        cache: "no-store",
        body: JSON.stringify({
          request: toSign,
        }),
      })
        .then(async function (response) {
          const text = await response.text();

          if (!response.ok) {
            throw new Error(text || "Gagal sign QZ request");
          }

          return text;
        })
        .then(resolve)
        .catch(reject);
    };
  });

  qzSecurityConfigured = true;
}

const DEFAULT_PRINTER_NAME = "EPPOS";
const RECEIPT_WIDTH = 32;
const WEBSITE_URL = "https://toko-telon-mindi.vercel.app";
const WEBSITE_LABEL = "toko-telon-mindi.vercel.app";

// QR dicetak dengan perintah ESC/POS bawaan printer (GS ( k), jadi tidak
// perlu layanan QR eksternal dan tidak bergantung pada koneksi internet.
// Modul ukuran 7 pada printer 203 dpi menghasilkan QR sekitar 25 mm,
// cukup besar untuk discan dari kertas thermal 58 mm.
function buildWebsiteQrCommand() {
  const ESC = "\x1B";
  const GS = "\x1D";
  const storeLength = WEBSITE_URL.length + 3;
  const pL = String.fromCharCode(storeLength % 256);
  const pH = String.fromCharCode(Math.floor(storeLength / 256));

  return (
    ESC + "a" + "\x01" + // rata tengah
    GS + "(k" + "\x04\x00" + "1A" + "\x32\x00" + // model QR 2
    GS + "(k" + "\x03\x00" + "1C" + "\x07" + // ukuran modul 7
    GS + "(k" + "\x03\x00" + "1E" + "\x31" + // koreksi error M
    GS + "(k" + pL + pH + "1P0" + WEBSITE_URL + // simpan data QR
    GS + "(k" + "\x03\x00" + "1Q0" + // cetak QR
    "\n" +
    ESC + "a" + "\x00" // kembali rata kiri
  );
}

let printQueue = Promise.resolve();

function money(value) {
  return Number(value || 0).toLocaleString("id-ID");
}

function centerText(text, width) {
  const safeWidth = width || RECEIPT_WIDTH;
  const safeText = String(text || "").trim();

  if (safeText.length >= safeWidth) {
    return safeText.slice(0, safeWidth);
  }

  const leftPadding = Math.max(0, Math.floor((safeWidth - safeText.length) / 2));
  const rightPadding = Math.max(0, safeWidth - safeText.length - leftPadding);

  return " ".repeat(leftPadding) + safeText + " ".repeat(rightPadding);
}

function line(char) {
  return String(char || "-").repeat(RECEIPT_WIDTH);
}

function padLine(left, right, width) {
  const safeWidth = width || RECEIPT_WIDTH;
  const safeLeft = String(left || "");
  const safeRight = String(right || "");
  const space = safeWidth - safeLeft.length - safeRight.length;

  if (space <= 1) {
    return safeLeft.slice(0, safeWidth - safeRight.length - 1) + " " + safeRight;
  }

  return safeLeft + " ".repeat(space) + safeRight;
}

function wrapText(text, maxLength) {
  const safeMaxLength = maxLength || RECEIPT_WIDTH;
  const words = String(text || "").split(" ");
  const lines = [];
  let currentLine = "";

  for (const word of words) {
    const nextLine = currentLine ? currentLine + " " + word : word;

    if (nextLine.length > safeMaxLength) {
      if (currentLine) {
        lines.push(currentLine);
      }

      currentLine = word;
    } else {
      currentLine = nextLine;
    }
  }

  if (currentLine) {
    lines.push(currentLine);
  }

  return lines.length > 0 ? lines : [""];
}

export function buildThermalReceipt(transaction, settings) {
  const safeSettings = settings || {};
  const storeName = safeSettings.storeName || "Toko Telon Mindi";
  const address = safeSettings.address || "";
  const phone = safeSettings.phone || "";
  const receiptNote = safeSettings.receiptNote || "";

  const receiptLines = [];

  receiptLines.push(centerText("AGEN SOSIS DAN ES KRISTAL"));
  receiptLines.push(centerText(storeName.toUpperCase()));

if (address) {
  wrapText(address, RECEIPT_WIDTH).forEach(function (text) {
    receiptLines.push(centerText(text));
  });
}

receiptLines.push(line());
receiptLines.push("No    : " + (transaction.code || "-"));
receiptLines.push(
  "Tgl   : " +
    new Date(transaction.date).toLocaleString("id-ID", {
      day: "2-digit",
      month: "2-digit",
      year: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
);
receiptLines.push("Bayar : " + (transaction.paymentMethod || "Cash"));

if (transaction.cashierName) {
  receiptLines.push("Kasir : " + transaction.cashierName);
}

receiptLines.push(line());

  transaction.items.forEach(function (item) {
  wrapText(item.name, RECEIPT_WIDTH).forEach(function (text) {
    receiptLines.push(text);
  });

  receiptLines.push(
    padLine(
      String(item.qty || 0) + " x " + money(item.price),
      money(item.subtotal)
    )
  );

  if (item.variantName) {
    receiptLines.push("Varian: " + item.variantName);
  }
});

  receiptLines.push(line());
  const totalValue = Number(transaction.total || 0);
const changeValue = Number(transaction.change || 0);
const cashReceivedValue = Number(transaction.cashReceived || 0);

const cashForReceipt =
  transaction.paymentMethod === "Cash"
    ? Math.max(cashReceivedValue, totalValue + Math.max(changeValue, 0))
    : cashReceivedValue;

receiptLines.push(padLine("Subtotal", money(transaction.subtotal)));
receiptLines.push(padLine("Diskon", money(transaction.discount)));
receiptLines.push(padLine("TOTAL", money(totalValue)));
if (Number(transaction.debtAmount || 0) > 0) {
  receiptLines.push(padLine("Dibayar", money(transaction.paidAmount || 0)));
  receiptLines.push(padLine("SISA HUTANG", money(transaction.debtAmount || 0)));
  receiptLines.push(padLine("Status", "BELUM LUNAS"));
  if (transaction.customerName) receiptLines.push(padLine("Pelanggan", transaction.customerName));
  if (transaction.debtNote) receiptLines.push("Catatan: " + transaction.debtNote);
} else {
  receiptLines.push(padLine("Tunai", money(cashForReceipt)));
  receiptLines.push(padLine("Kembali", money(changeValue)));
}
  receiptLines.push(line());

  receiptLines.push(centerText(receiptNote));

  if (phone) {
    receiptLines.push("");
    receiptLines.push(centerText("Pemesanan / info produk:"));
    receiptLines.push(centerText(phone));
  }

  receiptLines.push("");
  receiptLines.push(centerText("Belanja online: scan QR"));

  const ESC = "\x1B";
const GS = "\x1D";

const receiptText =
  ESC + "@" + // initialize printer
  receiptLines.join("\n") +
  "\n" +
  buildWebsiteQrCommand() +
  centerText(WEBSITE_LABEL) +
  "\n\n\n\n" +
  GS + "V" + "\x42" + "\x00"; // partial cut, kalau printer support cutter

return [
  {
    type: "raw",
    format: "command",
    flavor: "plain",
    data: receiptText,
  },
];
}

export async function connectQzTray() {
  configureQzSecurity();

  if (!qz.websocket.isActive()) {
    await qz.websocket.connect();
  }
}

export async function printThermalReceiptQz(transaction, settings) {
  printQueue = printQueue.then(async () => {
    await connectQzTray();

    const safeSettings = settings || {};
    const printerName = safeSettings.printerName || DEFAULT_PRINTER_NAME;

    const config = qz.configs.create(printerName, {
      jobName: "TTM Receipt",
      spool: {
        end: "\n",
        size: 10,
      },
    });

    const data = buildThermalReceipt(transaction, safeSettings);
    await qz.print(config, data);
  });

  return printQueue;
}

export async function printTestReceiptQz(settings) {
  const testTransaction = {
    code: "TEST-PRINT-QZ",
    date: new Date().toISOString(),
    paymentMethod: "Cash",
    subtotal: 1000,
    discount: 0,
    total: 1000,
    cashReceived: 1000,
    change: 0,
    items: [
      {
        id: "test",
        name: "TEST PRINT THERMAL",
        qty: 1,
        price: 1000,
        subtotal: 1000,
      },
    ],
  };

  await printThermalReceiptQz(testTransaction, settings || {});
}