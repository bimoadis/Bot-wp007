// Bot penagih checklist launch project, per topik grup Telegram.
// 1 topik = 1 project. Hari ke-1 dihitung dari tanggal mulai.
import "dotenv/config";
import { Bot, InlineKeyboard } from "grammy";
import Database from "better-sqlite3";
import cron from "node-cron";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { createMirror } from "./sync.js";

const TZ = process.env.TZ_NAME || "Asia/Jakarta";
const REMINDER_CRON = process.env.REMINDER_CRON || "0 9,14,20 * * *";
const UPDATE_EVERY_HOURS = Number(process.env.UPDATE_EVERY_HOURS || 5);
const QUIET_HOURS = process.env.QUIET_HOURS || ""; // contoh "23-7" = tidak ping update jam 23.00–07.00
const DEFAULT_HEAD = process.env.DEFAULT_HEAD || "";
const DEFAULT_DEV = process.env.DEFAULT_DEV || "";
const DEFAULT_DURATION_DAYS = 3;

// role: "head" = head dev, "dev" = member/dev
const CHECKLIST = [
  { key: "1a", day: 1, role: "head", label: "Dev brief + prototipe HTML" },
  { key: "1b", day: 1, role: "dev", label: "Repo GitHub" },
  { key: "1c", day: 1, role: "dev", label: "Website deploy" },
  { key: "1d", day: 1, role: "head", label: "Logo" },
  { key: "1e", day: 1, role: "dev", label: "Akun X (pakai VPN, profil kosong, 1 post teks)" },
  { key: "1f", day: 1, role: "dev", label: "Teaser video AI diposting di X" },
  { key: "2a", day: 2, role: "dev", label: "Website dites dengan 10 poin QA" },
  { key: "2b", day: 2, role: "dev", label: "Dev memperbaiki semua temuan" },
  { key: "2c", day: 2, role: "dev", label: "Subdomain website dipasang" },
  { key: "3a", day: 3, role: "dev", label: "Video demo + video launch" },
  { key: "3b", day: 3, role: "dev", label: "report.md" },
];
const ITEM = Object.fromEntries(CHECKLIST.map((i) => [i.key, i]));
const LAST_DAY = Math.max(...CHECKLIST.map((i) => i.day));
const ROLE_NAME = { head: "Head dev", dev: "Dev" };

// ---------- database ----------
// Di Railway, RAILWAY_VOLUME_MOUNT_PATH otomatis terisi saat Volume terpasang → DB disimpan di sana.
const DB_PATH =
  process.env.DB_PATH ||
  (process.env.RAILWAY_VOLUME_MOUNT_PATH ? path.join(process.env.RAILWAY_VOLUME_MOUNT_PATH, "tagih.db") : "tagih.db");
fs.mkdirSync(path.dirname(path.resolve(DB_PATH)), { recursive: true });
if (process.env.RAILWAY_ENVIRONMENT && !process.env.RAILWAY_VOLUME_MOUNT_PATH && !process.env.DB_PATH && !process.env.DATABASE_URL)
  console.warn("⚠️  Volume belum terpasang: data akan HILANG setiap redeploy. Pasang Volume di Railway (mount path /data).");
const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
console.log(`Database: ${path.resolve(DB_PATH)}`);
db.exec(`
CREATE TABLE IF NOT EXISTS projects (
  chat_id INTEGER NOT NULL,
  thread_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  start_date TEXT NOT NULL,
  PRIMARY KEY (chat_id, thread_id)
);
CREATE TABLE IF NOT EXISTS done (
  chat_id INTEGER NOT NULL,
  thread_id INTEGER NOT NULL,
  item TEXT NOT NULL,
  by_name TEXT,
  at TEXT,
  PRIMARY KEY (chat_id, thread_id, item)
);
`);
// Kolom tambahan (aman untuk database lama)
const cols = db.prepare("PRAGMA table_info(projects)").all().map((c) => c.name);
for (const [name, def] of [
  ["end_date", "TEXT"],
  ["head_dev", "TEXT NOT NULL DEFAULT ''"],
  ["dev", "TEXT NOT NULL DEFAULT ''"],
  ["active", "INTEGER NOT NULL DEFAULT 1"],
  ["finished_at", "TEXT"],
  ["last_update_ping", "INTEGER NOT NULL DEFAULT 0"],
  ["update_running", "INTEGER NOT NULL DEFAULT 0"],
]) {
  if (!cols.includes(name)) db.exec(`ALTER TABLE projects ADD COLUMN ${name} ${def}`);
}
const doneCols = db.prepare("PRAGMA table_info(done)").all().map((c) => c.name);
if (!doneCols.includes("evidence")) db.exec("ALTER TABLE done ADD COLUMN evidence TEXT");
if (!doneCols.includes("msg_id")) db.exec("ALTER TABLE done ADD COLUMN msg_id INTEGER");
// Bersihkan item lama yang sudah dihapus dari checklist
db.prepare(`DELETE FROM done WHERE item NOT IN (${CHECKLIST.map(() => "?").join(",")})`).run(...CHECKLIST.map((i) => i.key));

// Kalau DATABASE_URL (Supabase) diisi, data disalin ke sana dan dimuat lagi saat bot menyala
let mirror = null;
if (process.env.DATABASE_URL) {
  pg.types.setTypeParser(20, Number); // BIGINT → number
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    max: 2,
    ssl: { rejectUnauthorized: false }, // sertifikat Supabase memakai CA sendiri
  });
  pool.on("error", (e) => console.error("Koneksi Supabase:", e.message));
  mirror = await createMirror(db, (sql, values) => pool.query(sql, values));
}
const stmt = (sql) => (mirror ? mirror.wrap(sql) : db.prepare(sql));

const q = {
  get: stmt("SELECT * FROM projects WHERE chat_id=? AND thread_id=?"),
  upsert: stmt(`INSERT INTO projects (chat_id, thread_id, name, start_date, end_date, head_dev, dev, active, finished_at, last_update_ping)
    VALUES (@chat_id, @thread_id, @name, @start_date, @end_date, @head_dev, @dev, 1, NULL, @now)
    ON CONFLICT(chat_id, thread_id) DO UPDATE SET name=excluded.name, start_date=excluded.start_date,
      end_date=excluded.end_date, active=1, last_update_ping=excluded.last_update_ping,
      head_dev=CASE WHEN projects.head_dev='' THEN excluded.head_dev ELSE projects.head_dev END,
      dev=CASE WHEN projects.dev='' THEN excluded.dev ELSE projects.dev END`),
  active: stmt("SELECT * FROM projects WHERE active=1"),
  activeInChat: stmt("SELECT * FROM projects WHERE active=1 AND chat_id=? ORDER BY start_date"),
  setHead: stmt("UPDATE projects SET head_dev=? WHERE chat_id=? AND thread_id=?"),
  setDev: stmt("UPDATE projects SET dev=? WHERE chat_id=? AND thread_id=?"),
  setStart: stmt("UPDATE projects SET start_date=? WHERE chat_id=? AND thread_id=?"),
  setEnd: stmt("UPDATE projects SET end_date=? WHERE chat_id=? AND thread_id=?"),
  archive: stmt("UPDATE projects SET active=0 WHERE chat_id=? AND thread_id=?"),
  setFinished: stmt("UPDATE projects SET finished_at=? WHERE chat_id=? AND thread_id=?"),
  setRunning: stmt("UPDATE projects SET update_running=?, last_update_ping=? WHERE chat_id=? AND thread_id=?"),
  setPing: stmt("UPDATE projects SET last_update_ping=? WHERE chat_id=? AND thread_id=?"),
  done: stmt("SELECT * FROM done WHERE chat_id=? AND thread_id=?"),
  mark: stmt(`INSERT INTO done (chat_id, thread_id, item, by_name, at, evidence, msg_id)
    VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(chat_id, thread_id, item) DO UPDATE SET by_name=excluded.by_name, at=excluded.at,
      evidence=excluded.evidence, msg_id=excluded.msg_id`),
  unmark: stmt("DELETE FROM done WHERE chat_id=? AND thread_id=? AND item=?"),
};

// ---------- helpers ----------
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const todayStr = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const nowHour = () =>
  Number(new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", hourCycle: "h23" }).format(new Date()));
const addDays = (d, n) => new Date(Date.parse(d) + n * 86400000).toISOString().slice(0, 10);
// Hari Minggu tidak dihitung sebagai hari kerja project
const isSunday = (d) => new Date(Date.parse(d)).getUTCDay() === 0;
// Tanggal kalender hari kerja ke-n sejak start (Minggu dilewati)
const workDate = (start, n) => {
  let d = start;
  let count = 0;
  for (;;) {
    if (!isSunday(d) && ++count >= n) return d;
    d = addDays(d, 1);
  }
};
// Tanggal selesai default: n hari kerja, otomatis jadi lebih panjang kalau melewati Minggu
const endFrom = (start, n = DEFAULT_DURATION_DAYS) => workDate(start, n);
// Hari kerja ke-berapa untuk hari ini (Minggu tidak menambah hitungan)
const dayNum = (start) => {
  const today = todayStr();
  if (today < start) return Math.floor((Date.parse(today) - Date.parse(start)) / 86400000) + 1;
  let n = 0;
  for (let d = start; d <= today; d = addDays(d, 1)) if (!isSunday(d)) n++;
  return n;
};
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));
const who = (u) => (u?.username ? "@" + u.username : u?.first_name || "seseorang");
const threadOf = (msg) => (msg?.is_topic_message ? msg.message_thread_id : 0);
const doneMap = (p) => new Map(q.done.all(p.chat_id, p.thread_id).map((r) => [r.item, r]));
const endOf = (p) => p.end_date || endFrom(p.start_date);
const person = (p, role) => (role === "head" ? p.head_dev : p.dev) || ROLE_NAME[role];
// Ping update 5 jam hanya jalan setelah /project_running, dan berhenti saat semua beres / /project_stop / /arsip
const isRunning = (p) => p.active && p.update_running && !p.finished_at;
const clock = (ms) =>
  new Intl.DateTimeFormat("id-ID", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));
const markItem = (p, key, by, evidence = null, msgId = null) =>
  q.mark.run(p.chat_id, p.thread_id, key, by, new Date().toISOString(), evidence, msgId);
// Link ke pesan di supergroup (chat_id -100xxxx → t.me/c/xxxx/<msg>)
const msgLink = (chatId, msgId) =>
  msgId && String(chatId).startsWith("-100") ? `https://t.me/c/${String(chatId).slice(4)}/${msgId}` : null;

// ---------- deteksi kiriman ----------
function urlsOf(msg) {
  const text = msg.text || msg.caption || "";
  const ents = msg.entities || msg.caption_entities || [];
  const out = [];
  for (const e of ents) {
    if (e.type === "url") out.push(text.slice(e.offset, e.offset + e.length));
    if (e.type === "text_link") out.push(e.url);
  }
  return out.map((u) => (/^https?:\/\//i.test(u) ? u : "https://" + u));
}

function classifyUrl(u) {
  let host, path;
  try { ({ hostname: host, pathname: path } = new URL(u)); } catch { return []; }
  host = host.toLowerCase().replace(/^www\./, "");
  if (["x.com", "twitter.com", "mobile.twitter.com"].includes(host))
    return /\/status\//.test(path) ? ["1f", "1e"] : ["1e"];
  if (host === "github.com") return ["1b"];
  if (["youtube.com", "youtu.be", "m.youtube.com"].includes(host)) return ["3a"];
  if (/(^|\.)(t\.me|telegram\.me|pin\.it|pinterest\.com|drive\.google\.com|docs\.google\.com)$/.test(host)) return [];
  if (/\.(vercel\.app|netlify\.app|pages\.dev|github\.io)$/.test(host)) return ["1c"];
  return host.split(".").length > 2 ? ["2c", "1c"] : ["1c", "2c"]; // subdomain → 2c dulu
}

// Kembalikan [{ key, evidence }] kandidat item dari sebuah pesan
function detect(msg) {
  const found = [];
  const add = (keys, evidence) => keys.forEach((key) => found.push({ key, evidence }));
  for (const u of urlsOf(msg)) add(classifyUrl(u), u);
  if (msg.photo) add(["1d"], "gambar");
  if (msg.video || msg.animation) add(["3a"], "video");
  const doc = msg.document;
  if (doc) {
    const name = (doc.file_name || "").toLowerCase();
    const mime = doc.mime_type || "";
    if (/report.*\.md$/.test(name) || name === "report.md") add(["3b"], doc.file_name);
    else if (/\.html?$/.test(name) || /brief/.test(name)) add(["1a"], doc.file_name);
    else if (mime.startsWith("image/") || /\.(png|jpe?g|svg|webp)$/.test(name)) add(["1d"], doc.file_name);
    else if (mime.startsWith("video/")) add(["3a"], doc.file_name);
    else if (/\.md$/.test(name)) add(["3b"], doc.file_name);
  }
  return found;
}

// Laporan terformat: "- Web Project : https://...", "- Profile URL: https://x.com/...", "- Github : https://github.com/..."
const REPORT_FIELDS = [
  { re: /^(web ?project|website|web|situs)$/i, key: "1c", url: true },
  { re: /^(profile ?url|akun ?x|x ?url|twitter)$/i, key: "1e", url: true },
  { re: /^(github|repo|repository)$/i, key: "1b", url: true },
];
function parseReport(msg) {
  const out = [];
  for (const line of (msg.text || msg.caption || "").split("\n")) {
    const m = line.match(/^\s*[-•*–]?\s*([^:：]{1,24}?)\s*[:：]\s*(.+?)\s*$/);
    if (!m) continue;
    const f = REPORT_FIELDS.find((x) => x.re.test(m[1].trim()));
    if (!f) continue;
    const u = m[2].match(/https?:\/\/\S+|(?:[\w-]+\.)+[a-z]{2,}\S*/i)?.[0];
    if (u) out.push({ key: f.key, evidence: /^https?:\/\//i.test(u) ? u : "https://" + u });
  }
  return out;
}

function inQuietHours(h = nowHour()) {
  const m = QUIET_HOURS.match(/^(\d{1,2})-(\d{1,2})$/);
  if (!m) return false;
  const [s, e] = [Number(m[1]), Number(m[2])];
  return s < e ? h >= s && h < e : h >= s || h < e;
}
// Jam ping berikutnya, digeser ke akhir jam tenang kalau jatuh di dalamnya
function nextPingLabel(ms) {
  const h = Number(new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", hourCycle: "h23" }).format(new Date(ms)));
  if (!inQuietHours(h)) return withTz(clock(ms));
  return `${withTz(String(QUIET_HOURS.split("-")[1]).padStart(2, "0") + ".00")} (setelah jam tenang)`;
}

function send(chatId, threadId, text, extra = {}) {
  return bot.api.sendMessage(chatId, text, {
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    ...(threadId ? { message_thread_id: threadId } : {}),
    ...extra,
  });
}
const reply = (ctx, text, extra) => send(ctx.chat.id, threadOf(ctx.msg), text, extra);

// ---------- tampilan ----------
const SEP = "━━━━━━━━━━━━━━━━━━";
const TZ_LABEL = { "Asia/Jakarta": "WIB", "Asia/Makassar": "WITA", "Asia/Jayapura": "WIT" }[TZ] || "";
const withTz = (s) => (TZ_LABEL ? `${s} ${TZ_LABEL}` : s);
const fmtDate = (d, year = true) =>
  new Intl.DateTimeFormat("id-ID", { timeZone: "UTC", day: "numeric", month: "short", ...(year ? { year: "numeric" } : {}) })
    .format(new Date(Date.parse(d)));
const fmtRange = (a, b) => `${fmtDate(a, a.slice(0, 4) !== b.slice(0, 4))} – ${fmtDate(b)}`;
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
const fmtStamp = (iso) => {
  const d = new Date(iso);
  const date = new Intl.DateTimeFormat("id-ID", { timeZone: TZ, day: "numeric", month: "short" }).format(d);
  return withTz(`${date}, ${clock(d.getTime())}`);
};
const code = (k) => `<code>${k}</code>`;
const header = (icon, title, sub) => `${icon} <b>${title}</b>\n${sub ? sub + "\n" : ""}${SEP}`;
function progressBar(n, total) {
  const pct = Math.round((n / total) * 100);
  const filled = Math.round((n / total) * 10);
  return `${"▰".repeat(filled)}${"▱".repeat(10 - filled)} ${pct}% (${n}/${total})`;
}
const reminderHours = (() => {
  const [m, h] = REMINDER_CRON.split(/\s+/);
  if (!/^\d+$/.test(m) || !/^[\d,]+$/.test(h)) return "";
  return h.split(",").map((x) => `${x.padStart(2, "0")}.${m.padStart(2, "0")}`).join(", ");
})();
const quietLabel = () => {
  const m = QUIET_HOURS.match(/^(\d{1,2})-(\d{1,2})$/);
  return m ? withTz(`${m[1].padStart(2, "0")}.00–${m[2].padStart(2, "0")}.00`) : "";
};

function evidenceHtml(p, r) {
  const parts = [];
  if (r.evidence && /^https?:\/\//.test(r.evidence)) parts.push(`<a href="${esc(r.evidence)}">bukti</a>`);
  else if (r.evidence) parts.push(esc(r.evidence));
  const ml = msgLink(p.chat_id, r.msg_id);
  if (ml) parts.push(`<a href="${ml}">pesan</a>`);
  return parts.join(" · ");
}

function finishNote(p) {
  const diff = daysBetween(p.finished_at, endOf(p));
  if (diff > 0) return `${diff} hari lebih cepat dari target`;
  if (diff < 0) return `terlambat ${-diff} hari dari target`;
  return "tepat waktu";
}

function infoLines(p) {
  const done = doneMap(p);
  const day = dayNum(p.start_date);
  const end = endOf(p);
  const total = daysBetween(p.start_date, end) + 1;
  const lines = [
    `<b>Head dev:</b> ${esc(p.head_dev || "belum ditetapkan")}`,
    `<b>Developer:</b> ${esc(p.dev || "belum ditetapkan")}`,
    `<b>Periode:</b> ${fmtRange(p.start_date, end)} (${total} hari)`,
  ];
  if (p.finished_at) lines.push(`<b>Selesai:</b> ${fmtDate(p.finished_at)} · ${finishNote(p)}`);
  else if (day < 1) lines.push(`<b>Status:</b> belum dimulai`);
  else if (todayStr() > end) lines.push(`<b>Status:</b> ⛔ melewati target ${daysBetween(end, todayStr())} hari`);
  else lines.push(`<b>Hari ke:</b> ${day} dari ${total}`);
  lines.push(`<b>Progres:</b> ${progressBar(done.size, CHECKLIST.length)}`);
  if (!p.finished_at)
    lines.push(`<b>Update developer:</b> ${p.update_running ? `aktif, tiap ${UPDATE_EVERY_HOURS} jam` : "belum aktif · /project_running"}`);
  return lines.join("\n");
}

function itemLine(p, it, r, day, d) {
  if (r) {
    const ev = evidenceHtml(p, r);
    return `✅ ${code(it.key)} ${esc(it.label)}\n      <i>${esc(r.by_name)} · ${fmtStamp(r.at)}${ev ? ` · ${ev}` : ""}</i>`;
  }
  const mark = d < day ? "🔴" : d === day ? "⏳" : "▫️";
  return `${mark} ${code(it.key)} ${esc(it.label)} · <i>${ROLE_NAME[it.role]}</i>`;
}

function renderChecklist(p) {
  const done = doneMap(p);
  const day = dayNum(p.start_date);
  let s = "";
  for (let d = 1; d <= LAST_DAY; d++) {
    s += `\n\n<b>HARI ${d}</b> · ${fmtDate(workDate(p.start_date, d), false)}`;
    for (const it of CHECKLIST.filter((i) => i.day === d)) s += "\n" + itemLine(p, it, done.get(it.key), day, d);
  }
  return s;
}

function renderStatus(p) {
  return (
    header("📋", `STATUS PROJECT · ${esc(p.name)}`) + "\n" + infoLines(p) + renderChecklist(p) +
    `\n\n<i>✅ Selesai  ⏳ Hari ini  🔴 Terlambat  ▫️ Mendatang</i>\n<i>Ketuk kode di bawah untuk menandai atau membatalkan.</i>`
  );
}

function statusKeyboard(p) {
  const done = doneMap(p);
  const kb = new InlineKeyboard();
  CHECKLIST.forEach((it, i) => {
    kb.text(`${done.has(it.key) ? "✅" : "⬜"} ${it.key}`, `t:${it.key}`);
    if (i % 3 === 2) kb.row();
  });
  return kb;
}

function reminderText(p) {
  const day = dayNum(p.start_date);
  if (day < 1 || p.finished_at) return null;
  const done = doneMap(p);
  const pending = CHECKLIST.filter((i) => i.day <= day && !done.has(i.key));
  if (!pending.length) return null;

  const late = pending.filter((i) => i.day < day);
  const today = pending.filter((i) => i.day === day);
  const line = (i) => `• ${code(i.key)} ${esc(i.label)} — ${esc(person(p, i.role))}`;
  const end = endOf(p);
  const total = daysBetween(p.start_date, end) + 1;

  let s = todayStr() > end
    ? header("⛔", "MELEWATI TARGET", `<b>${esc(p.name)}</b> · target ${fmtDate(end)}, terlambat ${daysBetween(end, todayStr())} hari`)
    : header("🔔", "PENGINGAT DELIVERABLE", `<b>${esc(p.name)}</b> · hari ke-${day} dari ${total}`);
  if (late.length) s += `\n\n🔴 <b>Terlambat</b>\n${late.map(line).join("\n")}`;
  if (today.length) s += `\n\n⏳ <b>Target hari ini</b>\n${today.map(line).join("\n")}`;
  s += `\n\n<b>Progres:</b> ${progressBar(done.size, CHECKLIST.length)}`;
  s += `\n\n<i>Laporkan dengan mengirim bukti di topik ini, /lapor &lt;kode&gt;, atau melalui /status.</i>`;
  return s;
}

function updatePingText(p) {
  const done = doneMap(p);
  const day = dayNum(p.start_date);
  const mine = CHECKLIST.filter((i) => i.role === "dev" && i.day <= day && !done.has(i.key));
  return (
    header("🕔", "PERMINTAAN UPDATE PROGRES", `<b>${esc(p.name)}</b> · ${esc(p.dev || "Developer")}`) +
    `\nMohon kirim update singkat di topik ini:\n1. Pekerjaan yang sudah selesai\n2. Pekerjaan yang sedang berjalan\n3. Kendala, jika ada` +
    (mine.length ? `\n\n<b>Item belum selesai:</b> ${mine.map((i) => code(i.key)).join(" · ")}` : "")
  );
}

function recordedText(p, key, by, evidence) {
  const fresh = q.get.get(p.chat_id, p.thread_id);
  const ev = evidence
    ? /^https?:\/\//.test(evidence) ? `<a href="${esc(evidence)}">${esc(evidence.replace(/^https?:\/\//, "").slice(0, 60))}</a>` : esc(evidence)
    : null;
  return (
    header("✅", "DELIVERABLE DICATAT", `${code(key)} ${esc(ITEM[key].label)}`) +
    `\n<b>Project:</b> ${esc(p.name)}\n<b>Dilaporkan:</b> ${esc(by)} · ${fmtStamp(new Date().toISOString())}` +
    (ev ? `\n<b>Bukti:</b> ${ev}` : "") +
    `\n<b>Progres:</b> ${progressBar(doneMap(fresh).size, CHECKLIST.length)}`
  );
}

async function checkFinished(p) {
  const all = doneMap(p).size === CHECKLIST.length;
  if (all && !p.finished_at) {
    q.setFinished.run(todayStr(), p.chat_id, p.thread_id);
    const fresh = q.get.get(p.chat_id, p.thread_id);
    await send(
      p.chat_id, p.thread_id,
      header("🚀", "SIAP LAUNCH", `<b>${esc(p.name)}</b> · seluruh ${CHECKLIST.length} deliverable selesai`) +
        "\n" + infoLines(fresh) +
        `\n\n<i>Pengingat dan permintaan update dihentikan. Gunakan /laporan untuk rekap bukti.</i>`
    );
  } else if (!all && p.finished_at) {
    q.setFinished.run(null, p.chat_id, p.thread_id);
  }
}

// ---------- bot ----------
const bot = new Bot(process.env.BOT_TOKEN);
const warn = (title, body) => `⚠️ <b>${title}</b>\n${body}`;
const info = (title, body) => `ℹ️ <b>${title}</b>${body ? "\n" + body : ""}`;

function requireProject(ctx) {
  const p = q.get.get(ctx.chat.id, threadOf(ctx.msg));
  if (!p || !p.active) {
    reply(ctx, warn("Topik belum terdaftar", "Daftarkan topik ini sebagai project dengan /mulai."));
    return null;
  }
  return p;
}

bot.command(["start", "help", "bantuan"], (ctx) =>
  reply(
    ctx,
    header("🤖", "BOT PENAGIH LAUNCH", "<i>Panduan perintah · jalankan di dalam topik project</i>") +
      `

<b>Pengaturan</b>
/mulai — daftarkan project (target ${DEFAULT_DURATION_DAYS} hari kerja, Minggu tidak dihitung)
/mulai 2026-11-13 2026-11-15 NAMA — dengan tanggal &amp; nama
/head @user — tetapkan head dev
/dev @user — tetapkan developer
/tanggal mulai|selesai YYYY-MM-DD — ubah jadwal

<b>Pemantauan</b>
/status — checklist &amp; progres
/laporan — rekap deliverable beserta bukti
/semua — rekap seluruh project aktif
/tagih — kirim pengingat sekarang

<b>Pelaporan</b>
/lapor &lt;kode&gt; [bukti] — tandai deliverable selesai
Kirim link X, GitHub, website, logo, video, atau report.md di topik, bot akan menawarkan pencatatan.

<b>Update progres</b>
/project_running — minta update developer tiap ${UPDATE_EVERY_HOURS} jam
/project_stop — hentikan permintaan update
/arsip — tutup project` +
      (reminderHours ? `\n\n<i>Pengingat otomatis: ${withTz(reminderHours)}.</i>` : "")
  )
);

bot.command("mulai", async (ctx) => {
  const thread = threadOf(ctx.msg);
  const args = ctx.match.trim().split(/\s+/).filter(Boolean);
  let start = todayStr();
  if (args[0] && isDate(args[0])) start = args.shift();
  let end = endFrom(start);
  if (args[0] && isDate(args[0])) end = args.shift();
  if (end < start) return reply(ctx, warn("Tanggal tidak valid", "Tanggal selesai tidak boleh sebelum tanggal mulai."));
  const topicName = ctx.msg.reply_to_message?.forum_topic_created?.name;
  const name = args.join(" ") || topicName || ctx.chat.title || "Project";

  q.upsert.run({
    chat_id: ctx.chat.id, thread_id: thread, name, start_date: start, end_date: end,
    head_dev: DEFAULT_HEAD, dev: DEFAULT_DEV, now: Date.now(),
  });
  const p = q.get.get(ctx.chat.id, thread);
  const steps = [];
  if (!p.head_dev) steps.push("/head @username — tetapkan head dev");
  if (!p.dev) steps.push("/dev @username — tetapkan developer");
  if (!p.update_running) steps.push("/project_running — aktifkan permintaan update");
  steps.push("/status — lihat checklist");
  await reply(
    ctx,
    header("✅", "PROJECT TERDAFTAR", `<b>${esc(name)}</b>`) +
      `\n<b>Periode:</b> ${fmtRange(start, end)} (${daysBetween(start, end) + 1} hari)` +
      `\n<b>Head dev:</b> ${esc(p.head_dev || "belum ditetapkan")}` +
      `\n<b>Developer:</b> ${esc(p.dev || "belum ditetapkan")}` +
      `\n<b>Deliverable:</b> ${CHECKLIST.length} item` +
      `\n\n<b>Langkah berikutnya</b>\n${steps.map((s, i) => `${i + 1}. ${s}`).join("\n")}`
  );
});

async function setPerson(ctx, role) {
  const p = requireProject(ctx);
  if (!p) return;
  const val = ctx.match.trim();
  if (!val) return reply(ctx, warn("Format salah", `Gunakan <code>/${role} @username</code>. Bisa lebih dari satu.`));
  (role === "head" ? q.setHead : q.setDev).run(val, p.chat_id, p.thread_id);
  const label = role === "head" ? "Head dev" : "Developer";
  await reply(ctx, `✅ <b>${label} diperbarui</b>\n${esc(p.name)} · ${esc(val)}`);
}
bot.command("head", (ctx) => setPerson(ctx, "head"));
bot.command("dev", (ctx) => setPerson(ctx, "dev"));

bot.command("tanggal", async (ctx) => {
  const p = requireProject(ctx);
  if (!p) return;
  const [which, date] = ctx.match.trim().split(/\s+/);
  if (!["mulai", "selesai"].includes(which) || !isDate(date || ""))
    return reply(ctx, warn("Format salah", "Gunakan <code>/tanggal mulai 2026-11-13</code> atau <code>/tanggal selesai 2026-11-16</code>."));
  if (which === "mulai") {
    if (date > endOf(p)) q.setEnd.run(endFrom(date), p.chat_id, p.thread_id);
    q.setStart.run(date, p.chat_id, p.thread_id);
  } else {
    if (date < p.start_date) return reply(ctx, warn("Tanggal tidak valid", "Tanggal selesai tidak boleh sebelum tanggal mulai."));
    q.setEnd.run(date, p.chat_id, p.thread_id);
  }
  const fresh = q.get.get(p.chat_id, p.thread_id);
  await reply(ctx, header("✅", "JADWAL DIPERBARUI", `<b>${esc(p.name)}</b>`) + "\n" + infoLines(fresh));
});

bot.command("status", async (ctx) => {
  const p = requireProject(ctx);
  if (p) await reply(ctx, renderStatus(p), { reply_markup: statusKeyboard(p) });
});

bot.command("tagih", async (ctx) => {
  const p = requireProject(ctx);
  if (!p) return;
  const text = reminderText(p);
  if (text) return reply(ctx, text);
  if (p.finished_at) return reply(ctx, info("Tidak ada tagihan", `${esc(p.name)} sudah selesai.`));
  if (dayNum(p.start_date) < 1) return reply(ctx, info("Tidak ada tagihan", `${esc(p.name)} dimulai ${fmtDate(p.start_date)}.`));
  await reply(ctx, info("Tidak ada tagihan", "Semua deliverable hingga hari ini sudah selesai."));
});

bot.command("project_running", async (ctx) => {
  const p = requireProject(ctx);
  if (!p) return;
  if (p.finished_at) return reply(ctx, info("Project sudah selesai", `${esc(p.name)} tidak memerlukan permintaan update.`));
  if (p.update_running)
    return reply(ctx, info("Permintaan update sudah aktif", `Update berikutnya sekitar ${nextPingLabel(p.last_update_ping + UPDATE_EVERY_HOURS * 3600000)}.`));
  const now = Date.now();
  q.setRunning.run(1, now, p.chat_id, p.thread_id);
  await reply(
    ctx,
    header("▶️", "PERMINTAAN UPDATE AKTIF", `<b>${esc(p.name)}</b>`) +
      `\n<b>Developer:</b> ${esc(p.dev || "belum ditetapkan")}` +
      `\n<b>Interval:</b> setiap ${UPDATE_EVERY_HOURS} jam` +
      `\n<b>Update pertama:</b> sekitar ${nextPingLabel(now + UPDATE_EVERY_HOURS * 3600000)}` +
      (QUIET_HOURS ? `\n<b>Jam tenang:</b> ${quietLabel()}` : "") +
      `\n\n<i>Berhenti otomatis saat seluruh deliverable selesai. Gunakan /project_stop untuk menghentikan.</i>`
  );
});

bot.command("project_stop", async (ctx) => {
  const p = requireProject(ctx);
  if (!p) return;
  if (!p.update_running) return reply(ctx, info("Permintaan update belum aktif", `Aktifkan dengan /project_running.`));
  q.setRunning.run(0, p.last_update_ping, p.chat_id, p.thread_id);
  await reply(
    ctx,
    header("⏸", "PERMINTAAN UPDATE DIHENTIKAN", `<b>${esc(p.name)}</b>`) +
      `\nPengingat deliverable terjadwal tetap berjalan.\n\n<i>Aktifkan kembali dengan /project_running.</i>`
  );
});

bot.command("arsip", async (ctx) => {
  const p = requireProject(ctx);
  if (!p) return;
  q.archive.run(p.chat_id, p.thread_id);
  await reply(
    ctx,
    header("📦", "PROJECT DIARSIPKAN", `<b>${esc(p.name)}</b>`) +
      `\nProject tidak lagi ditagih dan tidak muncul di /semua.\n\n<i>Aktifkan kembali dengan /mulai.</i>`
  );
});

bot.command("semua", async (ctx) => {
  const rows = q.activeInChat.all(ctx.chat.id);
  if (!rows.length) return reply(ctx, info("Belum ada project aktif", "Daftarkan project dengan /mulai di topiknya."));
  let lateCount = 0;
  const blocks = rows.map((p, i) => {
    const done = doneMap(p);
    const day = dayNum(p.start_date);
    const late = p.finished_at ? 0 : CHECKLIST.filter((it) => it.day < day && !done.has(it.key)).length;
    if (late) lateCount++;
    const icon = p.finished_at ? "🚀" : late ? "🔴" : "⏳";
    const pct = Math.round((done.size / CHECKLIST.length) * 100);
    return (
      `${i + 1}. ${icon} <b>${esc(p.name)}</b>\n` +
      `      Progres ${pct}% (${done.size}/${CHECKLIST.length})${late ? ` · ${late} terlambat` : ""}${p.finished_at ? ` · selesai ${fmtDate(p.finished_at, false)}` : ""}\n` +
      `      ${fmtRange(p.start_date, endOf(p))} · Dev ${esc(p.dev || "-")}`
    );
  });
  await reply(
    ctx,
    header("📊", "REKAP PROJECT AKTIF", `Per ${fmtDate(todayStr())} · ${rows.length} project${lateCount ? ` · ${lateCount} terlambat` : ""}`) +
      `\n${blocks.join("\n\n")}\n\n<i>🔴 Ada yang terlambat  ⏳ Sesuai jadwal  🚀 Selesai</i>`
  );
});

// Tombol centang
bot.callbackQuery(/^t:(\w+)$/, async (ctx) => {
  const key = ctx.match[1];
  const msg = ctx.callbackQuery.message;
  const p = msg && q.get.get(msg.chat.id, threadOf(msg));
  if (!p || !ITEM[key]) return ctx.answerCallbackQuery({ text: "Project atau item tidak ditemukan." });

  const isDone = doneMap(p).has(key);
  if (isDone) q.unmark.run(p.chat_id, p.thread_id, key);
  else markItem(p, key, who(ctx.from));
  await ctx.answerCallbackQuery({ text: isDone ? `${key} dibatalkan` : `${key} ditandai selesai` });

  await checkFinished(q.get.get(p.chat_id, p.thread_id));
  const fresh = q.get.get(p.chat_id, p.thread_id);
  await ctx.editMessageText(renderStatus(fresh), { parse_mode: "HTML", reply_markup: statusKeyboard(fresh), link_preview_options: { is_disabled: true } }).catch(() => {});
});

// /lapor 1e https://x.com/akun   atau balas (reply) pesan berisi logo dengan: /lapor 1d
bot.command("lapor", async (ctx) => {
  const p = requireProject(ctx);
  if (!p) return;
  const [rawKey, ...rest] = ctx.match.trim().split(/\s+/);
  const key = (rawKey || "").toLowerCase();
  if (!ITEM[key]) {
    const list = CHECKLIST.map((i) => `${code(i.key)} ${esc(i.label)}`).join("\n");
    return reply(
      ctx,
      header("ℹ️", "FORMAT /lapor") +
        `\n<code>/lapor &lt;kode&gt; [bukti]</code>\nContoh: <code>/lapor 1e https://x.com/akun</code>\nAtau balas pesan berisi bukti dengan <code>/lapor 1d</code>.\n\n<b>Kode deliverable</b>\n${list}`
    );
  }
  const replied = ctx.msg.reply_to_message;
  const isRealReply = replied && !replied.forum_topic_created;
  const src = isRealReply ? replied : ctx.msg;
  const evidence = rest.join(" ") || (isRealReply ? urlsOf(replied)[0] || detect(replied)[0]?.evidence : null) || null;
  markItem(p, key, who(ctx.from), evidence, src.message_id);
  await reply(ctx, recordedText(p, key, who(ctx.from), evidence));
  await checkFinished(q.get.get(p.chat_id, p.thread_id));
});

// Laporan semua bukti/deliverable project
bot.command("laporan", async (ctx) => {
  const p = requireProject(ctx);
  if (!p) return;
  const done = doneMap(p);
  let s = header("📑", `LAPORAN DELIVERABLE · ${esc(p.name)}`) + "\n" + infoLines(p);
  for (let d = 1; d <= LAST_DAY; d++) {
    s += `\n\n<b>HARI ${d}</b>`;
    for (const it of CHECKLIST.filter((i) => i.day === d)) {
      const r = done.get(it.key);
      if (r) {
        const ev = evidenceHtml(p, r);
        s += `\n✅ ${code(it.key)} ${esc(it.label)}\n      <i>${esc(r.by_name)} · ${fmtStamp(r.at)}${ev ? ` · ${ev}` : ""}</i>`;
      } else s += `\n▫️ ${code(it.key)} ${esc(it.label)} · <i>belum</i>`;
    }
  }
  await reply(ctx, s);
});

// Deteksi otomatis: link X/GitHub/website, gambar logo, video, report.md, file brief/HTML
bot.on("message", async (ctx, next) => {
  const msg = ctx.msg;
  if ((msg.text || "").startsWith("/")) return next();
  const p = q.get.get(ctx.chat.id, threadOf(msg));
  if (!p || !p.active || p.finished_at) return next();

  const done = doneMap(p);

  // Laporan terformat → langsung dicatat otomatis
  const rep = parseReport(msg);
  if (rep.length) {
    const fresh = rep.filter((c, i) => !done.has(c.key) && rep.findIndex((x) => x.key === c.key) === i);
    if (fresh.length) {
      for (const c of fresh) markItem(p, c.key, who(ctx.from), c.evidence, msg.message_id);
      const cur = q.get.get(p.chat_id, p.thread_id);
      await send(
        p.chat_id, p.thread_id,
        header("✅", "LAPORAN DICATAT", `<b>${esc(p.name)}</b> · ${esc(who(ctx.from))}`) +
          "\n" + fresh.map((c) => `${code(c.key)} ${esc(ITEM[c.key].label)}\n      <i><a href="${esc(c.evidence)}">${esc(c.evidence.replace(/^https?:\/\//, "").slice(0, 50))}</a></i>`).join("\n") +
          `\n\n<b>Progres:</b> ${progressBar(doneMap(cur).size, CHECKLIST.length)}`,
        { reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true } }
      );
      await checkFinished(cur);
      return;
    }
  }

  const seen = new Set();
  const cands = detect(msg).filter((c) => !done.has(c.key) && !seen.has(c.key) && seen.add(c.key)).slice(0, 3);
  if (!cands.length) return next();

  const kb = new InlineKeyboard();
  for (const c of cands) {
    const lb = ITEM[c.key].label;
    kb.text(`Catat ${c.key} · ${lb.length > 26 ? lb.slice(0, 25) + "…" : lb}`, `a:${c.key}:${msg.message_id}:${cands.indexOf(c)}`).row();
  }
  kb.text("Abaikan", "x");
  pendingEvidence.set(`${ctx.chat.id}:${msg.message_id}`, cands);
  await send(ctx.chat.id, threadOf(msg), `📎 <b>Kiriman terdeteksi</b>\nDari ${esc(who(ctx.from))}. Catat sebagai deliverable berikut?`, {
    reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true },
    reply_markup: kb,
  });
});
const pendingEvidence = new Map(); // simpan sementara evidence (link bisa terlalu panjang untuk callback_data)

bot.callbackQuery(/^a:(\w+):(\d+):(\d+)$/, async (ctx) => {
  const [, key, srcId, idx] = ctx.match;
  const msg = ctx.callbackQuery.message;
  const p = msg && q.get.get(msg.chat.id, threadOf(msg));
  if (!p || !ITEM[key]) return ctx.answerCallbackQuery({ text: "Project atau item tidak ditemukan." });
  const c = pendingEvidence.get(`${msg.chat.id}:${srcId}`)?.[Number(idx)];
  markItem(p, key, who(ctx.from), c?.evidence || null, Number(srcId));
  pendingEvidence.delete(`${msg.chat.id}:${srcId}`);
  await ctx.answerCallbackQuery({ text: `${key} dicatat` });
  await ctx.editMessageText(recordedText(p, key, who(ctx.from), c?.evidence || null), { parse_mode: "HTML", link_preview_options: { is_disabled: true } }).catch(() => {});
  await checkFinished(q.get.get(p.chat_id, p.thread_id));
});

bot.callbackQuery("x", async (ctx) => {
  await ctx.answerCallbackQuery({ text: "Diabaikan" });
  await ctx.deleteMessage().catch(() => {});
});

bot.catch((err) => console.error("Bot error:", err.error?.message || err));

// ---------- jadwal ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runReminders() {
  if (isSunday(todayStr())) return; // hari Minggu: tidak menagih
  for (const p of q.active.all()) {
    const text = reminderText(p);
    if (!text) continue;
    await send(p.chat_id, p.thread_id, text).catch((e) => console.error(`Gagal tagih ${p.name}:`, e.message));
    await sleep(300);
  }
}

async function runUpdatePings() {
  if (inQuietHours()) return; // ping update tetap jalan setiap hari, termasuk Minggu
  const now = Date.now();
  for (const p of q.active.all()) {
    if (!isRunning(p)) continue;
    if (now - p.last_update_ping < UPDATE_EVERY_HOURS * 3600000) continue;
    try {
      await send(p.chat_id, p.thread_id, updatePingText(p));
      q.setPing.run(now, p.chat_id, p.thread_id);
    } catch (e) {
      console.error(`Gagal minta update ${p.name}:`, e.message);
    }
    await sleep(300);
  }
}

cron.schedule(REMINDER_CRON, runReminders, { timezone: TZ });
cron.schedule("*/10 * * * *", runUpdatePings, { timezone: TZ }); // cek tiap 10 menit

await bot.api.setMyCommands([
  { command: "mulai", description: "Daftarkan topik ini sebagai project" },
  { command: "status", description: "Info project + checklist" },
  { command: "lapor", description: "Lapor item selesai: /lapor 1e <link>" },
  { command: "laporan", description: "Semua deliverable + bukti" },
  { command: "head", description: "Set head dev: /head @user" },
  { command: "dev", description: "Set dev (member): /dev @user" },
  { command: "tanggal", description: "Ubah tanggal mulai/selesai" },
  { command: "project_running", description: "Mulai minta update dev tiap 5 jam" },
  { command: "project_stop", description: "Hentikan minta update dev" },
  { command: "tagih", description: "Tagih item yang belum beres" },
  { command: "semua", description: "Rekap semua project aktif" },
  { command: "arsip", description: "Hentikan tagihan project ini" },
  { command: "bantuan", description: "Cara pakai" },
]);
console.log(`Bot jalan. Tagihan: "${REMINDER_CRON}", update tiap ${UPDATE_EVERY_HOURS} jam (${TZ})`);
// Berhenti rapi saat Railway redeploy/restart (SIGTERM), supaya DB tertutup bersih
let stopping = false;
async function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  console.log(`${sig} diterima, menghentikan bot...`);
  try { await bot.stop(); } catch {}
  if (mirror) await Promise.race([mirror.flush(), new Promise((r) => setTimeout(r, 8000))]);
  db.close();
  process.exit(0);
}
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));

bot.start({ allowed_updates: ["message", "callback_query"], drop_pending_updates: false });
