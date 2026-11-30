import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type Database = DatabaseSync;

const MIGRATIONS: string[] = [
  `CREATE TABLE users (
     id INTEGER PRIMARY KEY,
     username TEXT NOT NULL UNIQUE,
     password_hash TEXT NOT NULL,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   );
   CREATE TABLE sessions (
     token_hash TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     expires_at INTEGER NOT NULL
   );`,
  `CREATE TABLE settings (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   );`,
  `CREATE TABLE programs (
     id INTEGER PRIMARY KEY,
     stove_id TEXT NOT NULL,
     name TEXT NOT NULL,
     day_groups TEXT NOT NULL
   );
   CREATE INDEX programs_stove ON programs (stove_id);
   CREATE TABLE active_programs (
     stove_id TEXT PRIMARY KEY,
     program_id INTEGER NOT NULL REFERENCES programs(id) ON DELETE CASCADE,
     paused INTEGER NOT NULL DEFAULT 0
   );`,
  `CREATE TABLE push_subscriptions (
     endpoint TEXT PRIMARY KEY,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     p256dh TEXT NOT NULL,
     auth TEXT NOT NULL,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   );`,
  `CREATE TABLE stove_memory (
     stove_id TEXT PRIMARY KEY,
     chrono_switched_off_at TEXT
   );`,
  `ALTER TABLE stove_memory ADD COLUMN last_ignition_at INTEGER;
   ALTER TABLE stove_memory ADD COLUMN last_shutdown_at INTEGER;`,
];

/** Opens the SQLite database at `path` (or ":memory:") and applies pending migrations. */
export function openDatabase(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  const { user_version: version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  for (let i = version; i < MIGRATIONS.length; i++) {
    db.exec("BEGIN");
    db.exec(MIGRATIONS[i]);
    db.exec(`PRAGMA user_version = ${i + 1}`);
    db.exec("COMMIT");
  }
  return db;
}

/** This installation's random id, created once and kept across restarts (the cloud registers it as an app). */
export function installationId(db: Database): string {
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('installation_id', ?)").run(randomUUID());
  return (db.prepare("SELECT value FROM settings WHERE key = 'installation_id'").get() as { value: string }).value;
}
