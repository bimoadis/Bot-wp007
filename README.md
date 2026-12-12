# Bot Penagih Launch (Telegram)

Bot ini menagih checklist launch di setiap topik grup Telegram (1 topik = 1 project) dan meminta dev mengirim update progres setiap 5 jam setelah project dinyatakan running (`/project_running`).

## Setup Telegram

1. Buat bot lewat **@BotFather** (`/newbot`), lalu salin tokennya.
2. Di @BotFather, buka `/setprivacy`, pilih bot, lalu pilih **Disable**.
3. Masukkan bot ke grup dan jadikan **admin** (cukup izin kirim pesan).

## Deploy ke Railway (SQLite di Volume)

1. **Push ke GitHub.** Buat repo private, lalu push folder ini. File `.gitignore` sudah membuang `.env`, `node_modules`, dan `*.db`.
2. **Buat service.** Di Railway, pilih **New Project → Deploy from GitHub repo**, lalu pilih repo ini. Railway membaca `railway.json` (start `node bot.js`, restart otomatis kalau crash).
3. **Pasang Volume.** Klik kanan service, pilih **Attach Volume**, dan isi mount path **`/data`**. Railway otomatis mengisi `RAILWAY_VOLUME_MOUNT_PATH`, dan bot menyimpan database di `/data/tagih.db`.
4. **Isi Variables** di service:
   ```
   BOT_TOKEN=123456:ABC...
   DEFAULT_HEAD=@username_anda
   TZ_NAME=Asia/Jakarta
   QUIET_HOURS=23-7
   ```
5. **Cek log Deploy.** Harus muncul `Database: /data/tagih.db` dan `Bot jalan.` Kalau muncul peringatan "Volume belum terpasang", ulangi langkah 3.

Catatan:
- Jangan buat service berupa web/domain, dan jangan menambah replica. Bot ini cukup jalan sebagai **satu** proses.
- Saat redeploy ada jeda singkat. Ini wajar untuk service yang punya Volume, dan tagihan yang terjadwal tetap jalan setelah bot hidup lagi.
- Kalau muncul error permission saat menulis ke `/data`, tambahkan variable `RAILWAY_RUN_UID=0`.
- **Backup:** download `tagih.db` sesekali lewat Railway CLI (`railway volume`) atau dari menu Volume di dashboard.

## Jalan lokal (untuk tes)

```bash
cp .env.example .env   # isi BOT_TOKEN
npm install
npm start
```
Pakai bot token terpisah untuk tes. Kalau token yang sama dipakai di lokal dan Railway bersamaan, keduanya akan saling bentrok.

## Data yang disimpan per project

Nama project, head dev, dev (member), tanggal mulai, target tanggal selesai (default mulai + 2 hari), tanggal selesai sebenarnya (terisi otomatis saat semua item tercentang), dan siapa yang mencentang tiap item.

## Pembagian tagihan

| Item | Ditagih ke |
|---|---|
| 1a Dev brief + prototipe HTML, 1d Logo | Head dev |
| Item lainnya | Dev (member) |

## Perintah (dijalankan di topik project)

| Perintah | Fungsi |
|---|---|
| `/mulai` | Daftarkan project, mulai hari ini, nama diambil dari nama topik |
| `/mulai 2026-11-13 2026-11-15 ELYSIA` | Atur tanggal mulai, tanggal selesai, dan nama |
| `/head @user` / `/dev @user` | Atur head dev / dev |
| `/tanggal mulai …` / `/tanggal selesai …` | Ubah tanggal |
| `/status` | Info project + checklist dengan tombol centang |
| `/project_running` | Mulai minta update ke dev tiap 5 jam |
| `/project_stop` | Hentikan minta update (tagihan checklist tetap jalan) |
| `/tagih` | Tagih sekarang |
| `/semua` | Rekap semua project aktif |
| `/arsip` | Hentikan tagihan |

## Melapor item yang sudah selesai

Ada tiga cara melapor:

1. **Kirim saja di topik.** Bot mendeteksi kiriman lalu bertanya "Catat sebagai?" dengan tombol pilihan. Butuh privacy mode dimatikan: di @BotFather buka `/setprivacy`, pilih bot, lalu **Disable**.

   | Kiriman | Ditawarkan sebagai |
   |---|---|
   | Link profil x.com | 1e Akun X |
   | Link tweet x.com/…/status/… | 1f Teaser (atau 1e) |
   | Link github.com | 1b Repo |
   | Link *.vercel.app / domain | 1c Website deploy |
   | Link subdomain (app.domain.tech) | 2c Subdomain |
   | Foto / file gambar | 1d Logo |
   | File .html / nama file berisi "brief" | 1a Dev brief + prototipe |
   | Video / link YouTube | 3a Video demo + launch |
   | File report.md | 3b report.md |

2. **`/lapor <kode> [bukti]`**, misalnya `/lapor 1e https://x.com/akun`. Bisa juga dengan me-reply pesan bukti lalu mengetik `/lapor 1d`. Cara ini juga dipakai untuk item tanpa file, seperti 2a (QA) dan 2b (perbaikan).
3. **Tombol di `/status`**, untuk centang cepat tanpa bukti.

Bukti disimpan berupa link dan tautan ke pesan aslinya. Ketik `/laporan` untuk melihat semua deliverable beserta buktinya.

## Jadwal

- **Tagihan checklist:** jam 09.00, 14.00, dan 20.00 WIB (`REMINDER_CRON`).
- **Minta update progres:** baru jalan setelah `/project_running` diketik di topik. Sejak itu dev di-mention setiap 5 jam (`UPDATE_EVERY_HOURS`), dan berhenti otomatis saat semua item beres, saat `/project_stop`, atau saat `/arsip`. Isi `QUIET_HOURS=23-7` agar tidak ada ping di malam hari.

## Simpan data di Supabase (opsional)

1. Buat project di Supabase, lalu klik **Connect** dan salin connection string **Session pooler**. Ganti `[YOUR-PASSWORD]` dengan password database.
2. Isi variable `DATABASE_URL` di Railway (dan di `.env` kalau dijalankan lokal). Jangan di-commit.
3. Saat bot menyala, tabel dibuat otomatis. Data SQLite yang belum ada di Supabase dikirim ke sana, lalu gabungannya dimuat. Kalau baris yang sama ada di keduanya, versi Supabase yang dipakai.

Jalankan hanya satu instance bot.
