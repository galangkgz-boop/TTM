-- Migrasi 2026-12-07: barcode produk (scan pakai scanner pistol USB atau kamera).
-- Aman dijalankan berkali-kali (idempotent) dan TIDAK menghapus data.
-- Isinya juga sudah digabung ke supabase/schema.sql.
-- Aplikasi tetap jalan normal walaupun migrasi ini belum dijalankan
-- (kolom barcode hanya tidak dipakai sampai migrasi dijalankan).

-- barcode : nomor barcode di bungkus (EAN-13/EAN-8/UPC/Code128/QR). Boleh kosong.
alter table public.products add column if not exists barcode text;

-- Index supaya pencarian produk per barcode cepat.
create index if not exists idx_products_barcode
  on public.products (barcode)
  where barcode is not null;

-- Catatan: barcode TIDAK dibuat unique di database supaya data lama aman;
-- aplikasi yang menolak barcode dobel saat admin menyimpan produk.
-- Policy RLS tabel products yang sudah ada otomatis berlaku untuk kolom baru ini
-- (semua staf aktif yang login boleh baca & ubah, sama seperti kolom produk lain).
