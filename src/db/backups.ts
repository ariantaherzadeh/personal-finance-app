/**
 * A daily copy of the database, so a bad edit noticed later, a deleted file or a broken disk
 * doesn't lose your history. Copies go in `<data dir>/backups/daily/finance-YYYY-MM-DD.db`: one a
 * day (the first time the app or the Claude connection opens the database that day), the newest
 * 30 kept, plus the first copy of every month, kept for good. Restore one by stopping the app and
 * copying it over finance.db. Point Time Machine or a synced folder at data/backups/ to keep a copy
 * off this computer.
 */
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";

export const KEEP_DAILY = 30;

const NAME = /^finance-(\d{4}-\d{2}-\d{2})\.db$/;

export function dailyBackupDir(dataDir: string) {
  return path.join(dataDir, "backups", "daily");
}

/** Today's date where the app runs, YYYY-MM-DD. */
export function localDate(d = new Date()) {
  return d.toLocaleDateString("en-CA");
}

/** Only worth copying once there's something of yours in it. */
function hasUserData(sqlite: Database.Database) {
  return !!sqlite.prepare(`SELECT 1 FROM accounts UNION ALL SELECT 1 FROM people LIMIT 1`).get();
}

/**
 * Makes today's copy if there isn't one yet, then prunes old ones. Returns the new copy's path,
 * or null when today's copy already exists (or there's nothing to back up). Safe to call from two
 * processes at once: the copy is written under a temporary name and renamed into place.
 */
export function dailyBackup(sqlite: Database.Database, dataDir: string, date = localDate()): string | null {
  const dir = dailyBackupDir(dataDir);
  const file = path.join(dir, `finance-${date}.db`);
  if (fs.existsSync(file) || !hasUserData(sqlite)) return null;
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.finance-${date}-${process.pid}-${Date.now()}.tmp`);
  try {
    // VACUUM INTO writes a consistent copy, including anything still in the WAL file.
    sqlite.prepare(`VACUUM INTO ?`).run(tmp);
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  pruneDailyBackups(dir);
  return file;
}

/** Keeps the newest KEEP_DAILY copies and the earliest copy of each month; deletes the rest. */
export function pruneDailyBackups(dir: string): string[] {
  const dates = fs
    .readdirSync(dir)
    .map((f) => NAME.exec(f)?.[1])
    .filter((d): d is string => !!d)
    .sort();
  const keep = new Set(dates.slice(-KEEP_DAILY));
  const months = new Set<string>();
  for (const d of dates) {
    if (!months.has(d.slice(0, 7))) {
      months.add(d.slice(0, 7));
      keep.add(d);
    }
  }
  const removed = dates.filter((d) => !keep.has(d));
  for (const d of removed) fs.rmSync(path.join(dir, `finance-${d}.db`), { force: true });
  return removed;
}
