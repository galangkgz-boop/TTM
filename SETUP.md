# Cara menghidupkan lagi TTM POS (versi hemat kuota)

Panduan ini untuk memasang TTM POS di **project Supabase baru**, karena project lama
("TTM POS V2") sudah dibekukan Supabase dan tidak bisa dihidupkan lagi.

## Kenapa dulu mati?

1. **Kuota habis (8 Agustus 2026).** Aplikasi lama mengunduh ulang **semua** produk, stok,
   dan **seluruh riwayat transaksi** setiap 30 detik, dan setiap kali tab aplikasi dibuka
   lagi. Makin banyak transaksi, makin besar unduhannya, sampai jatah gratis 5,5 GB/bulan
   habis.
2. **Project di-pause (24 Agustus 2026).** Supabase gratis mem-pause project yang sekitar
   7 hari tidak dipakai. Setelah lebih dari 90 hari di-pause, project dibekukan permanen.

## Apa yang sudah diperbaiki?

- Tidak ada lagi unduh-ulang-semua tiap 30 detik. Aplikasi hanya mengambil data yang **baru
  atau berubah**, paling sering 5 menit sekali, dan hanya saat aplikasi sedang dibuka.
- Saat login, yang dimuat hanya transaksi **35 hari terakhir**. Riwayat yang lebih lama
  diunduh **sekali saja** per HP/laptop saat halaman **Riwayat** atau **Laporan** dibuka,
  lalu disimpan di browser.
- Aplikasi hanya mengambil kolom yang benar-benar dipakai.
- Disiapkan **keep-alive** otomatis lewat GitHub (dipasang di Langkah 6) supaya database tidak
  di-pause waktu toko libur.
- Skema database (`supabase/schema.sql`) sekarang lengkap: termasuk tabel login (`profiles`),
  sesi kasir, kas masuk/keluar, dan rekap tutup kasir, yang dulu belum ada di file ini.
- Keamanan lebih ketat: data toko hanya bisa dibaca/diubah oleh akun admin/kasir yang login.
  Orang lain yang tahu link aplikasimu tidak bisa membaca datanya.

Tampilan dan cara pakai kasir **tidak berubah**.

---

## Langkah 1 — Buat project Supabase baru

1. Buka https://supabase.com/dashboard dan login.
2. Klik **New project**.
3. Isi nama (misalnya `TTM POS V3`), buat **Database Password** (simpan baik-baik), pilih
   region **Southeast Asia (Singapore)** supaya cepat dari Indonesia.
4. Pilih paket **Free**, klik **Create new project**, tunggu sampai selesai (beberapa menit).

> Paket gratis hanya boleh 2 project aktif. Project lama yang sudah dibekukan tidak dihitung.

## Langkah 2 — Pasang tabel database

1. Di project baru, buka menu **SQL Editor** (ikon `>_` di kiri) → **New query**.
2. Buka file `supabase/schema.sql` di repo ini, salin **semua** isinya, tempel di SQL Editor.
3. Klik **Run**. Harus muncul "Success. No rows returned".

File ini aman dijalankan ulang kapan saja; tidak menghapus data.

## Langkah 3 — Buat akun login Admin dan Kasir

Aplikasi login pakai email + password di belakang layar, lalu kamu cukup masukkan PIN.

1. Buka **Authentication** → **Users** → **Add user** → **Create new user**.
2. Buat akun admin, misalnya email `admin@ttm.local` dan password yang kuat.
   Centang **Auto Confirm User**. Ulangi untuk kasir, misalnya `kasir@ttm.local`.
3. Buka lagi **SQL Editor** → **New query**, tempel ini (ganti emailnya kalau beda), lalu **Run**:

```sql
insert into profiles (id, name, role, active)
select id, 'Admin', 'admin', true from auth.users where email = 'admin@ttm.local'
on conflict (id) do update set name = excluded.name, role = excluded.role, active = true;

insert into profiles (id, name, role, active)
select id, 'Kasir', 'cashier', true from auth.users where email = 'kasir@ttm.local'
on conflict (id) do update set name = excluded.name, role = excluded.role, active = true;
```

Kolom `name` itulah yang tampil sebagai nama kasir di struk dan riwayat.

## Langkah 4 — Ambil URL dan kunci Supabase

1. Di Supabase, buka **Project Settings** (ikon gerigi) → **API**
   (atau klik tombol **Connect** di atas).
2. Catat dua hal:
   - **Project URL** → contoh `https://abcdxyz.supabase.co`
   - **anon public key** (kadang tertulis *publishable key*) → teks panjang

Kunci **anon** memang boleh dipakai di aplikasi. Jangan pernah pakai kunci **service_role /
secret** di aplikasi atau di GitHub.

## Langkah 5 — Isi pengaturan aplikasi

Daftar variabelnya ada di file `.env.example`:

| Nama | Isi |
| --- | --- |
| `VITE_SUPABASE_URL` | Project URL dari Langkah 4 |
| `VITE_SUPABASE_ANON_KEY` | anon public key dari Langkah 4 |
| `VITE_ADMIN_LOGIN_EMAIL` / `_PASSWORD` / `_PIN` | email & password admin dari Langkah 3, plus PIN pilihanmu |
| `VITE_CASHIER_LOGIN_EMAIL` / `_PASSWORD` / `_PIN` | sama, untuk kasir |
| `QZ_PRIVATE_KEY` | private key printer QZ Tray (hanya di hosting, kalau pakai printer struk) |

**Kalau aplikasinya di-online-kan di Vercel** (folder `api/` di repo ini menandakan begitu,
tapi belum dipastikan):

1. Buka https://vercel.com → pilih project TTM → **Settings** → **Environment Variables**.
2. Ganti `VITE_SUPABASE_URL` dan `VITE_SUPABASE_ANON_KEY` dengan nilai project baru.
   Isi juga variabel login kalau belum ada.
3. Buka tab **Deployments** → titik tiga di deployment terbaru → **Redeploy**.
   (Variabel `VITE_...` baru terpakai setelah redeploy.)

**Kalau dijalankan di laptop:** salin `.env.example` menjadi `.env.local`, isi nilainya,
lalu jalankan `npm install` dan `npm run dev`.

## Langkah 6 — Pasang keep-alive (supaya tidak di-pause lagi)

File jadwal ini harus kamu tambahkan sendiri lewat GitHub, karena GitHub tidak mengizinkan
aplikasi luar (termasuk Nova) membuat file di folder `.github/workflows`.

**a. Tambahkan file workflow**

1. Buka repo TTM di GitHub, pastikan sedang di branch yang dipakai aplikasi (mis. `main`
   setelah perbaikan ini digabung).
2. Klik **Add file** → **Create new file**.
3. Di kolom nama file, ketik persis: `.github/workflows/keep-alive.yml`
4. Salin semua isi di bawah ini ke kotak isi file, lalu klik **Commit changes**.

```yaml
# Keep-alive Supabase: mencegah project gratis di-pause saat toko libur.
# Supabase mem-pause project Free kalau ±7 hari tidak ada aktivitas database.
# Workflow ini memanggil fungsi kecil `keep_alive()` (cuma membalas "ok",
# tidak membuka data apa pun) tiap 2 hari. Biaya kuota: hampir nol.
#
# Wajib isi 2 secret di GitHub: Settings > Secrets and variables > Actions
#   SUPABASE_URL       -> contoh: https://abcdxyz.supabase.co
#   SUPABASE_ANON_KEY  -> anon / publishable key dari Supabase (Project Settings > API)
name: Supabase keep-alive

on:
  schedule:
    - cron: "17 2 */2 * *" # tiap 2 hari, ±09:17 WIB
  workflow_dispatch: {} # bisa dijalankan manual dari tab Actions

jobs:
  ping:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - name: Ping database Supabase
        env:
          SUPABASE_URL: ${{ secrets.SUPABASE_URL }}
          SUPABASE_ANON_KEY: ${{ secrets.SUPABASE_ANON_KEY }}
        run: |
          if [ -z "$SUPABASE_URL" ] || [ -z "$SUPABASE_ANON_KEY" ]; then
            echo "Secret SUPABASE_URL / SUPABASE_ANON_KEY belum diisi."
            exit 1
          fi
          status=$(curl -sS -o response.txt -w "%{http_code}" \
            -X POST "${SUPABASE_URL%/}/rest/v1/rpc/keep_alive" \
            -H "apikey: $SUPABASE_ANON_KEY" \
            -H "Authorization: Bearer $SUPABASE_ANON_KEY" \
            -H "Content-Type: application/json" \
            -d '{}')
          echo "HTTP $status: $(cat response.txt)"
          test "$status" = "200"
```

**b. Isi dua secret**

1. Di repo TTM: **Settings** → **Secrets and variables** → **Actions**.
2. Klik **New repository secret**, buat dua secret:
   - Nama `SUPABASE_URL`, isi Project URL
   - Nama `SUPABASE_ANON_KEY`, isi anon public key

**c. Tes**

Buka tab **Actions** → pilih **Supabase keep-alive** → **Run workflow**. Kalau muncul
centang hijau, berarti berhasil. Setelah itu dia jalan sendiri tiap 2 hari.

> Catatan: GitHub mematikan jadwal otomatis kalau repo tidak ada perubahan selama 60 hari,
> dan biasanya mengirim email peringatan dulu. Kalau dapat email itu, buka tab Actions dan
> aktifkan lagi workflow-nya.

## Langkah 7 — Coba aplikasinya

1. Buka aplikasi, login sebagai **Admin** dengan PIN.
2. Pengaturan toko: isi nama toko, alamat, nomor HP.
3. Tambah produk dan stok, lalu coba satu transaksi.
4. Buka Supabase → **Table Editor** → `transactions`: transaksi tadi harus muncul.

### Kalau HP/laptop masih menyimpan data dari project lama

Aplikasi otomatis mendeteksi bahwa project Supabase-nya berganti dan memuat ulang data dari
project baru. Transaksi lama yang **belum sempat tersinkron** (tanda menunggu/gagal) tetap
disimpan dan akan dicoba dikirim ke database baru.

---

## Foto produk (tombol bergambar)

Supaya Bapak/Ibu tidak salah pilih produk yang namanya mirip, tombol produk di
halaman **Kasir** sekarang bisa menampilkan **foto kemasan** dan **label besar**
(misalnya `PENDEK`, `LONG`, `8cm`, `10cm`). Ada juga tab **★ TERLARIS** berisi
20 produk yang paling sering terjual, dan keranjang/pembayaran ikut menampilkan
foto kecil supaya salah pilih kelihatan sebelum bayar.

### Wajib sekali saja: jalankan migrasi database

Sebelum versi ini dipakai (sebelum branch `tombol-bergambar` digabung ke `main`):

1. Buka Supabase → project **TTM POS V2** (ref `lqnzwpvjyagsirdjjudm`) → **SQL Editor** → **New query**.
2. Salin seluruh isi file `supabase/migrations/20261205000000_foto_produk.sql`, tempel, lalu klik **Run**.
   Kalau muncul peringatan "Potential issues detected", pilih jalankan (aman: tidak ada data yang dihapus).
3. Harus muncul **Success**. File ini aman dijalankan berkali-kali.

Migrasi ini menambah kolom `image_url` dan `short_label` di tabel produk dan
membuat tempat simpan foto `product-images` (siapa saja bisa melihat foto,
tapi hanya **Admin** yang boleh upload/ganti/hapus).

> Kalau aplikasi versi baru terlanjur terpasang sebelum migrasi dijalankan,
> kasir tetap jalan normal — hanya foto/label yang belum bisa disimpan.

### Cara Admin menambah foto

1. Login sebagai **Admin** → menu **Produk**.
2. Di baris produk, tekan tombol **Foto** (atau **Ganti Foto**).
3. Tekan **Ambil / Pilih Foto** → di HP kamera langsung terbuka. Foto bagian
   depan kemasan dari dekat dengan cahaya terang.
4. Isi **Label besar** kalau produk ini mirip produk lain (maks 12 huruf),
   misalnya `PENDEK` dan `LONG`, atau `8cm` dan `10cm`.
5. Tekan **Simpan**. Foto otomatis dikecilkan (±20–40 KB) supaya hemat kuota.

Foto disimpan sekali di browser HP/laptop kasir (cache), jadi tidak di-download
ulang setiap sinkron. Ganti foto = nama file baru, jadi semua kasir otomatis
melihat foto terbaru pada sinkron berikutnya (paling lama ±5 menit).
Produk yang belum punya foto tampil sebagai kotak warna dengan inisial.

Butuh internet saat menyimpan foto (kasir tetap bisa jualan saat offline).

## Scan pakai kamera (tanpa barcode)

Barang tinggal diarahkan ke kamera, lalu otomatis masuk keranjang. Kamera mengenali
**bentuk dan warna kemasan**, bukan barcode, jadi tetap jalan walau barcode ketutup es.
Semua hitungan jalan di laptop sendiri: gratis, tanpa biaya per scan, dan tetap jalan
walau internet putus (setelah pertama kali dibuka).

### Sekali saja: pasang tabel di database

1. Buka Supabase → project **TTM POS V2** → **SQL Editor** → **New query**.
2. Salin seluruh isi file `supabase/migrations/20261206000000_scan_kamera.sql`, tempel, lalu **Run**.
   Aman dijalankan berkali-kali dan tidak menghapus data.

### Pasang kamera

- Paling enak: webcam USB (misalnya kamera LG bekas live) dipasang di **stand/tiang yang diam**,
  menghadap ke satu titik kecil di meja kasir. Titik itu kita sebut **area scan**.
- Cahaya harus terang dan rata. Hindari lampu yang memantul langsung ke kemasan plastik.
- Di halaman Kasir tekan **Scan Kamera**, lalu pilih kamera USB di pilihan **Kamera**.
  Pilihan ini diingat. Kalau kameranya dicabut, aplikasi otomatis pakai kamera lain.
- Kalau browser minta izin kamera, pilih **Izinkan**.

### Latih tiap produk (Admin)

1. Login **Admin** → **Produk** → tombol **Latih Kamera** di produk yang mau dilatih.
2. Taruh barang di dalam **kotak putus-putus**. Pakai kamera dan posisi yang sama dengan saat jualan.
3. Tekan **Ambil Beruntun (10)**, lalu putar barang pelan-pelan: depan, miring, belakang,
   dekat, agak jauh. Ulangi sekali lagi untuk kemasan yang **berembun / ada kristal es**.
4. Buang foto yang jelek (ketuk fotonya), lalu tekan **Simpan**. Saran: **10–15 foto per produk**.
5. Mulai dari **20 produk terlaris** dulu. Produk yang belum dilatih tidak akan dikenali
   (tetap bisa diketuk manual seperti biasa).

Tips produk yang mirip (misal Kulit Pangsit 8cm vs 10cm, Sosis Salam Pendek vs Long):
latih keduanya dengan foto yang banyak, termasuk sisi yang paling beda (ukuran, tulisan).
Di layar Latih Kamera ada baris "Kamera sekarang mengira: …" untuk mengecek apakah sudah bisa dibedakan.

### Cara pakai di kasir

1. Tekan **Scan Kamera**. Kosongkan area scan 1–2 detik (aplikasi merekam "latar" meja kosong).
2. Taruh / pegang barang di dalam kotak. Kotak jadi **kuning** = sedang mengenali,
   **hijau + bunyi bip** = sudah masuk keranjang (+1).
3. Salah? Tekan **BATAL** (muncul 3 detik).
4. Barang yang sama tidak akan masuk dua kali selama masih di depan kamera.
   Mau tambah 1 lagi? Angkat dulu dari kotak, lalu taruh lagi.
5. Kalau kamera ragu (produk mirip), muncul 2–3 pilihan bergambar. Tinggal ketuk yang benar.
6. Kalau cahaya / posisi kamera berubah, tekan **Rekam Ulang Latar**.

Pengaturan → **Scan Kamera**: sensitivitas (Ketat / Normal / Longgar), ukuran kotak scan, dan bunyi bip.

### Catatan kuota

- File "mata" kamera (±8 MB) diambil dari aplikasi sendiri (Vercel), **bukan dari Supabase**,
  sekali saja lalu disimpan di browser.
- Tiap foto latih hanya ±1,4 KB data + foto kecil ±10 KB, diunduh sekali per perangkat
  lalu hanya yang baru (bertahap). Saat scan tidak ada data yang dikirim ke internet.

## Mengembalikan data lama (opsional)

Project lama sudah tidak bisa dihidupkan, tetapi menurut Supabase **datanya masih bisa
diunduh**:

1. Buka https://supabase.com/dashboard → pilih project **TTM POS V2**.
2. Cari tombol untuk **mengunduh backup** (file database) dan, kalau ada, file Storage.
3. Simpan file itu.

Memulihkan backup itu langsung ke project baru agak teknis dan sering error. Cara paling
mudah: **kirim file backup-nya ke Nova**, nanti Nova ambilkan data produk, stok, transaksi,
dan rekap kasir lalu buatkan satu file SQL yang tinggal kamu tempel di SQL Editor
(setelah Langkah 2).

Kalau tombol unduh backup tidak muncul, berarti datanya sudah tidak tersedia dan toko mulai
dengan data baru.

---

## Untuk yang penasaran: berapa hemat kuotanya?

Ini **perkiraan kasar**, bukan angka pasti:

- **Dulu:** tiap 30 detik mengunduh seluruh riwayat. Misalnya ada 3.000 transaksi
  (± 1,5 KB per transaksi beserta isinya) ≈ 4–5 MB per unduhan. Kalau aplikasi terbuka
  10 jam sehari, itu ± 1.200 unduhan/hari, alias **beberapa GB per hari**. Jatah gratis
  5,5 GB/bulan jelas jebol.
- **Sekarang:** cek perubahan tiap 5 menit hanya mengembalikan data baru (biasanya kosong,
  ± beberapa KB). Ditambah muat awal 35 hari saat login dan riwayat lama sekali per
  perangkat, totalnya kira-kira **puluhan MB per bulan**.

## Barcode (scanner pistol USB atau kamera)

1. Jalankan sekali di Supabase → SQL Editor: isi file `supabase/migrations/20261207000000_barcode.sql`
   (aman dijalankan berkali-kali, tidak menghapus data). Sebelum dijalankan, aplikasi tetap jalan,
   hanya kolom barcode belum tersimpan.
2. Daftarkan barcode: Admin → Produk → Edit → kolom **Barcode** → tekan **Scan Barcode** (pakai kamera)
   atau tembak pakai scanner pistol, lalu **Simpan Perubahan**. Satu barcode hanya untuk satu produk.
3. Di Kasir:
   - Scanner pistol: langsung tembak barcode, produk masuk keranjang (bunyi bip).
   - Kamera: buka **Scan Kamera**, dekatkan barcode ke kamera. Kalau barcode terbaca dan terdaftar,
     produk langsung masuk. Kalau tidak terbaca (misal ketutup es), kamera kembali mengenali dari gambar.
   - Barcode yang belum didaftarkan muncul pesan "Barcode belum terdaftar".
