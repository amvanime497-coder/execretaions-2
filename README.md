# EXECREATIONS — Anime Discovery

Website katalog anime responsif berbasis HTML, CSS, dan JavaScript.

## Menjalankan
1. Ekstrak ZIP.
2. Buka folder melalui VS Code.
3. Jalankan dengan Live Server atau server lokal (contoh XAMPP).
4. Buka `index.html` melalui server. Koneksi internet diperlukan untuk sinkronisasi katalog.

## Fitur
- Katalog hingga 4.000 anime, dengan kuota sampai 1.000 judul untuk TV, Movie, OVA, dan ONA.
- Sinkronisasi menambah/memperbarui arsip tanpa menghapus data lama.
- Metadata yang sudah dimuat disimpan di IndexedDB pada browser.
- Pencarian mencakup katalog cache meskipun API tidak dapat diakses.
- Tautan episode langsung yang dicatat AniList, ditambah tautan platform streaming per judul dari AniList dan Jikan/MyAnimeList.
- JustWatch hanya menjadi fallback jika tidak ada tautan episode atau halaman platform yang tercatat untuk judul itu.
- Katalog anime trending dan popularitas.
- Jadwal episode yang akan tayang dalam 7 hari.
- Pencarian anime, detail, genre, skor, sinopsis.
- Katalog TV, Movie, OVA, dan ONA ditampilkan pada tab terpisah; tampilan awal hanya TV dan tidak mencampur Movie atau OVA.
- Tontonan dibuka pada layanan sumber; login dan ketersediaan wilayah mengikuti layanan tersebut.
- Responsive desktop dan mobile.

## Sumber data
Katalog diambil bertahap dari AniList per format (TV/TV Short, Movie, OVA, ONA), sampai 1.000 judul pada masing-masing kategori. Jika AniList tidak tersedia, Jikan mengisi fallback hingga 250 judul per format; Otakudesu hanya digunakan untuk pencarian metadata saat pencarian utama tidak menemukan hasil. Data yang sudah dimuat disimpan di IndexedDB:
https://docs.anilist.co/guide/graphql/
Endpoint: https://graphql.anilist.co

Tautan episode langsung memakai `streamingEpisodes` dari AniList. Platform tambahan hanya ditampilkan jika dicatat sebagai link streaming AniList atau sebagai tautan streaming khusus judul dari Jikan/MyAnimeList. JustWatch menjadi fallback jika kedua sumber tersebut tidak memiliki tautan platform. Semua sumber harus berupa URL HTTPS. Tautan provider bukan jaminan ketersediaan di Indonesia; login, biaya, dan pembatasan wilayah ditentukan layanan sumber:
https://docs.anilist.co/reference/object/mediastreamingepisode/
https://docs.api.jikan.moe/

Data tersimpan ditampilkan lebih dahulu saat halaman dibuka. Katalog otomatis disinkronkan sekali sehari atau bisa diperbarui dengan tombol refresh; jadwal tayang bukan jaminan episode tersedia untuk streaming.

## Tentang video
Proyek ini tidak mengambil, menyalin, atau mem-proxy video. Tautan episode mengarah ke halaman episode di layanan streaming yang tercatat oleh AniList. Tautan platform mengarah ke layanan yang mencatat judul terkait, dan JustWatch membantu memeriksa ketersediaan per negara tetapi bukan pemutar video.

## Kredit
Developed by Ahmad Padilah · 2026

Seluruh judul, poster, gambar, dan materi anime merupakan hak pemilik masing-masing. Proyek ini adalah antarmuka katalog pribadi, bukan layanan distribusi konten.
