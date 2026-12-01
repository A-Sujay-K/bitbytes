
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.join(__dirname, '..', 'data');

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS readers (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    preferences TEXT NOT NULL DEFAULT '{}'
  )`,
  `CREATE TABLE IF NOT EXISTS reader_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES readers(id) ON DELETE CASCADE,
    token_hash TEXT UNIQUE NOT NULL,
    family_id TEXT NOT NULL,
    is_revoked INTEGER NOT NULL DEFAULT 0,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS reader_progress (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES readers(id) ON DELETE CASCADE,
    post_id TEXT NOT NULL,
    type TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    tz TEXT NOT NULL DEFAULT 'Asia/Kolkata',
    created_at TEXT NOT NULL,
    UNIQUE(user_id, post_id, type)
  )`,
  `CREATE TABLE IF NOT EXISTS login_attempts (
    key TEXT PRIMARY KEY,
    failed_count INTEGER NOT NULL DEFAULT 0,
    locked_until TEXT,
    last_attempt TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_user ON reader_sessions(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_family ON reader_sessions(family_id)`,
  `CREATE INDEX IF NOT EXISTS idx_progress_user ON reader_progress(user_id)`
];

const tursoUrl = (process.env.TURSO_DATABASE_URL || '').trim();
const tursoToken = (process.env.TURSO_AUTH_TOKEN || '').trim();

let db;

if (tursoUrl) {
  const { createClient } = await import('@libsql/client');

  const client = createClient({
    url: tursoUrl,
    authToken: tursoToken || undefined
  });

  await client.execute('PRAGMA foreign_keys = ON');

  for (const stmt of SCHEMA_STATEMENTS) {
    await client.execute(stmt);
  }

  console.log('[db] Connected to persistent Turso database.');

  db = {
    async get(sql, ...params) {
      const res = await client.execute({
        sql,
        args: params
      });

      return res.rows[0] || undefined;
    },

    async all(sql, ...params) {
      const res = await client.execute({
        sql,
        args: params
      });

      return res.rows;
    },

    async run(sql, ...params) {
      return client.execute({
        sql,
        args: params
      });
    },

    async exec(sql) {
      return client.executeMultiple(sql);
    }
  };

} else {
  const { DatabaseSync } = await import('node:sqlite');

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  let DB_PATH = process.env.DATABASE_PATH || path.join(DATA_DIR, 'bitbytes.db');

  // Remote URLs cannot be used as local SQLite file paths.
  if (
    DB_PATH.startsWith('libsql://') ||
    DB_PATH.startsWith('http://') ||
    DB_PATH.startsWith('https://')
  ) {
    console.warn(
      '[db] Remote URL found in DATABASE_PATH. Falling back to local SQLite database.'
    );

    DB_PATH = path.join(DATA_DIR, 'bitbytes.db');
  }

  const dbDir = path.dirname(DB_PATH);

  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  const sqlite = new DatabaseSync(DB_PATH);

  sqlite.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
  `);

  for (const stmt of SCHEMA_STATEMENTS) {
    sqlite.exec(stmt);
  }

  console.log('[db] Connected to local SQLite database.');

  db = {
    async get(sql, ...params) {
      return sqlite.prepare(sql).get(...params);
    },

    async all(sql, ...params) {
      return sqlite.prepare(sql).all(...params);
    },

    async run(sql, ...params) {
      return sqlite.prepare(sql).run(...params);
    },

    async exec(sql) {
      return sqlite.exec(sql);
    }
  };
}

export { db };
