// Salinan permanen di Supabase (Postgres). SQLite tetap dipakai untuk membaca;
// setiap tulisan diteruskan ke Supabase, dan saat bot menyala data dimuat dari sana.
// Asumsi: hanya SATU instance bot yang menulis.

// RLS aktif tanpa policy: tabel tidak bisa diakses lewat Data API Supabase, bot (pemilik tabel) tetap bisa.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS projects (
    chat_id BIGINT NOT NULL, thread_id BIGINT NOT NULL, name TEXT NOT NULL, start_date TEXT NOT NULL, end_date TEXT,
    head_dev TEXT NOT NULL DEFAULT '', dev TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1, finished_at TEXT,
    last_update_ping BIGINT NOT NULL DEFAULT 0, update_running INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (chat_id, thread_id))`,
  `CREATE TABLE IF NOT EXISTS done (
    chat_id BIGINT NOT NULL, thread_id BIGINT NOT NULL, item TEXT NOT NULL, by_name TEXT, at TEXT, evidence TEXT, msg_id BIGINT,
    PRIMARY KEY (chat_id, thread_id, item))`,
  "ALTER TABLE projects ENABLE ROW LEVEL SECURITY",
  "ALTER TABLE done ENABLE ROW LEVEL SECURITY",
];
const TABLES = ["projects", "done"];

// "?" dan "@nama" (gaya better-sqlite3) → "$1, $2, ..." (gaya Postgres)
export function toPg(sql, args) {
  const named = args.length === 1 && args[0] !== null && typeof args[0] === "object" ? args[0] : null;
  const values = [];
  const text = sql.replace(/\?|@(\w+)/g, (m, name) => {
    values.push(name ? named[name] : args[values.length]);
    return `$${values.length}`;
  });
  return [text, values];
}

// query(sql, values) → Promise<{ rows }>
export async function createMirror(db, query, retryMs = 5000) {
  for (const sql of SCHEMA) await query(sql);

  const insert = (table, row) => {
    const keys = Object.keys(row);
    return [`INSERT INTO ${table} (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`, keys.map((k) => row[k])];
  };

  // 1) Kirim baris SQLite yang belum ada di Supabase (yang sudah ada di Supabase tidak ditimpa)
  for (const t of TABLES)
    for (const row of db.prepare(`SELECT * FROM ${t}`).all()) {
      const [sql, args] = insert(t, row);
      await query(...toPg(sql + " ON CONFLICT DO NOTHING", args));
    }
  // 2) Muat gabungannya ke SQLite, jadi tidak ada baris yang hilang di kedua sisi
  const remote = {};
  for (const t of TABLES) remote[t] = (await query(`SELECT * FROM ${t}`)).rows;
  db.transaction(() => {
    for (const t of TABLES) {
      db.prepare(`DELETE FROM ${t}`).run();
      for (const row of remote[t]) {
        const [sql, args] = insert(t, row);
        db.prepare(sql).run(...args);
      }
    }
  })();
  console.log(`Supabase: ${remote.projects.length} project dan ${remote.done.length} item selesai tersinkron.`);

  // Tulisan dikirim berurutan; kalau gagal (jaringan), diulang sampai berhasil
  let queue = Promise.resolve();
  const push = (sql, args) => {
    const [text, values] = toPg(sql, args);
    queue = queue.then(async () => {
      for (;;) {
        try { return await query(text, values); }
        catch (e) {
          console.error("Gagal simpan ke Supabase, diulang:", e.message);
          await new Promise((r) => setTimeout(r, retryMs));
        }
      }
    });
  };

  return {
    // Bungkus prepared statement: run() juga meneruskan tulisan ke Supabase
    wrap(sql) {
      const st = db.prepare(sql);
      return {
        get: (...a) => st.get(...a),
        all: (...a) => st.all(...a),
        run: (...a) => {
          const res = st.run(...a);
          push(sql, a);
          return res;
        },
      };
    },
    flush: () => queue,
  };
}
