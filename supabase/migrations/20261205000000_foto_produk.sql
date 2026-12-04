-- Migrasi 2026-12-05: foto produk + label besar untuk tombol kasir.
-- Aman dijalankan berkali-kali (idempotent) dan TIDAK menghapus data.
-- Jalankan di Supabase > SQL Editor SEBELUM versi aplikasi "tombol bergambar" dipakai.
-- Isinya juga sudah digabung ke supabase/schema.sql (bagian "Foto produk").

-- ---------- Kolom baru di tabel produk ----------
-- image_url   : alamat foto produk (Supabase Storage, bucket product-images)
-- short_label : label besar opsional di tombol kasir, contoh "PENDEK", "LONG", "8cm"
alter table public.products add column if not exists image_url text;
alter table public.products add column if not exists short_label text;

-- Trigger updated_at produk dipasang ulang (kalau belum ada) supaya ganti foto/label
-- ikut terambil oleh sinkron bertahap (hemat kuota).
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

alter table public.products add column if not exists updated_at timestamptz not null default now();
drop trigger if exists trg_products_updated_at on public.products;
create trigger trg_products_updated_at
  before update on public.products
  for each row execute function public.set_updated_at();

-- ---------- Fungsi bantu: apakah user yang login adalah ADMIN aktif? ----------
create or replace function public.is_active_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles p
    where p.id = auth.uid() and p.active = true and p.role = 'admin'
  );
$$;

grant execute on function public.is_active_admin() to authenticated;

-- ---------- Tempat simpan foto (Supabase Storage) ----------
-- Bucket publik: foto bisa dibuka siapa saja lewat URL publik (di-cache browser lama),
-- tapi hanya admin aktif yang boleh upload / ganti / hapus.
-- Batas 300 KB per file (aplikasi mengecilkan foto jadi ±20-40 KB sebelum upload).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'product-images',
  'product-images',
  true,
  307200,
  array['image/webp', 'image/jpeg', 'image/png']
)
on conflict (id) do update
set public = true,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "product images public read" on storage.objects;
create policy "product images public read"
  on storage.objects for select
  to public
  using (bucket_id = 'product-images');

drop policy if exists "product images admin insert" on storage.objects;
create policy "product images admin insert"
  on storage.objects for insert
  to authenticated
  with check (bucket_id = 'product-images' and public.is_active_admin());

drop policy if exists "product images admin update" on storage.objects;
create policy "product images admin update"
  on storage.objects for update
  to authenticated
  using (bucket_id = 'product-images' and public.is_active_admin())
  with check (bucket_id = 'product-images' and public.is_active_admin());

drop policy if exists "product images admin delete" on storage.objects;
create policy "product images admin delete"
  on storage.objects for delete
  to authenticated
  using (bucket_id = 'product-images' and public.is_active_admin());

-- Refresh cache skema API supaya kolom baru langsung dikenali.
notify pgrst, 'reload schema';
