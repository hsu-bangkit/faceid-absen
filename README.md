# eApel — Absensi Apel Face ID

Aplikasi web absensi apel dengan **pengenalan wajah** (face recognition) dan **validasi radius lokasi**, dua peran akses (Pegawai & Administrator), tanpa backend server — cukup file statis.

## Fitur

**Administrator**
- Dashboard — ringkasan jumlah pegawai & absensi hari ini
- Daftar Pegawai — Nama, NIP, Bagian, Foto Profil, Face Descriptor, Tanggal Daftar (+ hapus)
- Laporan Absensi — Timestamp, Nama, NIP, Bagian, Lokasi Absensi, Keterangan (+ filter & ekspor CSV)
- Konfigurasi — Nama Tempat, Latitude/Longitude, Batas Radius Absensi, Batas Jam Absensi, PIN Admin

**Pegawai**
- Rekam Absensi — pemindaian wajah 3 detik, otomatis memeriksa radius lokasi & jam absensi
- Jika wajah tidak dikenali → notifikasi "Coba Lagi" / "Rekam Data Pegawai"
- Rekam Data Pegawai baru — hanya bisa disimpan jika NIP belum terdaftar

## Teknologi

- HTML/CSS/JS murni (tanpa build step)
- [face-api.js](https://github.com/justadudewhohacks/face-api.js) (TensorFlow.js) untuk deteksi & pengenalan wajah — dimuat dari CDN
- Geolocation API browser untuk radius lokasi
- Penyimpanan data: `window.storage` bila berjalan di dalam Claude, otomatis **fallback ke `localStorage`** saat di-deploy mandiri (mis. GitHub Pages)

## Menjalankan secara lokal

Kamera & GPS browser mengharuskan konteks **HTTPS** atau `localhost`. Jalankan server lokal sederhana:

```bash
cd eapel
python3 -m http.server 8000
# buka http://localhost:8000
```

## Deploy ke GitHub Pages

1. Buat repository baru di GitHub, mis. `absensi-apel-faceid`.
2. Push kedua file (`index.html`, `app.js`) ke branch `main`:
   ```bash
   git init
   git add index.html app.js README.md
   git commit -m "Initial commit: eApel Face ID"
   git branch -M main
   git remote add origin https://github.com/<username>/absensi-apel-faceid.git
   git push -u origin main
   ```
3. Buka **Settings → Pages** di repo GitHub, pilih source branch `main` / folder root, simpan.
4. Aplikasi akan tersedia di `https://<username>.github.io/absensi-apel-faceid/` (HTTPS otomatis — kamera & lokasi akan berfungsi).

## Catatan penggunaan

- **PIN Administrator default:** `123456` — segera ubah lewat menu **Konfigurasi** setelah masuk pertama kali.
- **Atur lokasi apel** di menu Konfigurasi: buka halaman ini di lokasi lapangan apel, lalu tekan "Gunakan Lokasi Saat Ini" agar koordinat terisi otomatis, lalu atur radius toleransi (meter).
- Karena penyimpanan berbasis `localStorage` saat di-deploy mandiri, data tersimpan **per-browser/perangkat**. Untuk data terpusat lintas perangkat (mis. banyak HP pegawai mengakses data pegawai yang sama), aplikasi ini perlu dihubungkan ke backend/database (Firebase, Supabase, atau REST API sederhana) — struktur kode sudah dipisahkan pada fungsi `storageGet`/`storageSet` di `app.js` agar mudah diganti.
- Model pengenalan wajah dimuat dari CDN publik (`cdn.jsdelivr.net`) saat pertama kali membuka menu Rekam Absensi/Rekam Data Pegawai — pastikan perangkat memiliki koneksi internet.
- Threshold pencocokan wajah (euclidean distance) diatur di `app.js` (`const THRESHOLD = 0.5`) — turunkan nilainya untuk pencocokan lebih ketat.

## Struktur data

| Kunci storage | Isi |
|---|---|
| `eapel_config` | Nama tempat, koordinat, radius, jam absensi, PIN admin |
| `eapel_pegawai_db` | Objek `{ [nip]: { nip, nama, bagian, foto, descriptor, tanggalDaftar } }` |
| `eapel_absensi_db` | Array riwayat absensi `{ id, timestamp, nip, nama, bagian, lat, lng, jarak, keterangan, status }` |
