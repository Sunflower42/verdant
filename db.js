const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'verdant.db');
let db;

async function initDb() {
  const SQL = await initSqlJs();
  if (fs.existsSync(DB_PATH)) {
    const buffer = fs.readFileSync(DB_PATH);
    db = new SQL.Database(buffer);
  } else {
    db = new SQL.Database();
  }

  db.run('PRAGMA journal_mode = WAL');
  db.run('PRAGMA foreign_keys = ON');

  db.run(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL,
    emoji TEXT NOT NULL DEFAULT '🌱',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    last_active TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS households (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    invite_code TEXT UNIQUE NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS memberships (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'member',
    caregiver_id TEXT,
    joined_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, household_id)
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS caregivers (
    id TEXT PRIMARY KEY,
    household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    emoji TEXT NOT NULL DEFAULT '🌱',
    user_id TEXT REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS homes (
    id TEXT PRIMARY KEY,
    household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    is_default INTEGER DEFAULT 0,
    country TEXT,
    region TEXT,
    city TEXT,
    hemisphere TEXT,
    lat_band TEXT,
    altitude TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS plants (
    id TEXT PRIMARY KEY,
    household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    library_id TEXT,
    nickname TEXT,
    location TEXT,
    home_id TEXT,
    caregiver_id TEXT,
    last_watered TEXT,
    last_fertilized TEXT,
    added_date TEXT NOT NULL,
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    household_id TEXT NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    plant_id TEXT NOT NULL,
    type TEXT NOT NULL,
    date TEXT NOT NULL,
    performed_by TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS user_settings (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    week_start INTEGER DEFAULT 0,
    browser_notifications INTEGER DEFAULT 0,
    vacation_start TEXT,
    vacation_end TEXT
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS notified_tasks (
    user_id TEXT NOT NULL,
    task_key TEXT NOT NULL,
    notified_date TEXT NOT NULL,
    PRIMARY KEY (user_id, task_key)
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS sync_log (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    household_id TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    action TEXT NOT NULL,
    patch TEXT,
    actor_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  // Indexes
  db.run('CREATE INDEX IF NOT EXISTS idx_sync_household_seq ON sync_log(household_id, seq)');
  db.run('CREATE INDEX IF NOT EXISTS idx_plants_household ON plants(household_id)');
  db.run('CREATE INDEX IF NOT EXISTS idx_events_household ON events(household_id)');
  db.run('CREATE INDEX IF NOT EXISTS idx_events_plant ON events(plant_id)');
  db.run('CREATE INDEX IF NOT EXISTS idx_homes_household ON homes(household_id)');
  db.run('CREATE INDEX IF NOT EXISTS idx_caregivers_household ON caregivers(household_id)');
  db.run('CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)');
  db.run('CREATE INDEX IF NOT EXISTS idx_memberships_household ON memberships(household_id)');

  persist();
  return db;
}

function persist() {
  if (!db) return;
  const data = db.export();
  const buffer = Buffer.from(data);
  fs.writeFileSync(DB_PATH, buffer);
}

function getDb() {
  return db;
}

// Sanitize params: sql.js doesn't accept undefined
function sanitize(params) {
  return params.map(p => p === undefined ? null : p);
}

// Run a query that returns rows
function all(sql, params = []) {
  const stmt = db.prepare(sql);
  if (params.length) stmt.bind(sanitize(params));
  const results = [];
  while (stmt.step()) {
    results.push(stmt.getAsObject());
  }
  stmt.free();
  return results;
}

// Run a query that returns one row
function get(sql, params = []) {
  const rows = all(sql, params);
  return rows[0] || null;
}

// Run a statement (INSERT/UPDATE/DELETE)
function run(sql, params = []) {
  db.run(sql, sanitize(params));
  persist();
  return { changes: db.getRowsModified(), lastId: null };
}

module.exports = { initDb, getDb, persist, all, get, run };
