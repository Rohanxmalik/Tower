import type { DatabaseSync } from "node:sqlite";

const open = new WeakSet<DatabaseSync>();

/**
 * Run `fn` in one write transaction: all of it happens, or none. Called inside another
 * transaction it joins that one, so small operations can be combined into bigger ones.
 *
 * IMMEDIATE takes the write lock up front. A transaction that starts by reading and only
 * then wants to write can be refused at that point, however long it is willing to wait.
 */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  if (open.has(db)) return fn();
  db.exec("BEGIN IMMEDIATE");
  open.add(db);
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // SQLite rolls back by itself on some errors, a full disk among them. The error
      // worth reporting is the one that got us here.
    }
    throw err;
  } finally {
    open.delete(db);
  }
}

/**
 * Run several reads as one, so they agree with each other and wait for other processes only
 * once. Writing in here is a mistake: see above for why it could be refused.
 */
export function snapshot<T>(db: DatabaseSync, fn: () => T): T {
  if (open.has(db)) return fn();
  db.exec("BEGIN");
  open.add(db);
  try {
    return fn();
  } finally {
    open.delete(db);
    db.exec("COMMIT");
  }
}

export const inTransaction = (db: DatabaseSync): boolean => open.has(db);
