import { closeSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NotDelivered } from './errors.mjs';
import { compileRoutes, identifier, normalizeMessage } from './message.mjs';

function database(file, timeout) {
  closeSync(openSync(file, 'a', 0o600));
  return new DatabaseSync(file, { timeout });
}

export function openInbox(filename, routes = []) {
  const destinations = compileRoutes(routes);
  const file = resolve(filename);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = database(file, 5000);
  try {
    db.exec(`
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS deliveries (
        id INTEGER PRIMARY KEY,
        provider TEXT NOT NULL,
        account_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        target TEXT NOT NULL,
        body TEXT,
        state TEXT NOT NULL DEFAULT 'pending'
          CHECK (state IN ('pending', 'sending', 'uncertain', 'delivered')),
        UNIQUE(provider, account_id, channel_id, message_id, target)
      );
      CREATE INDEX IF NOT EXISTS next_delivery ON deliveries(target, id) WHERE state <> 'delivered';
    `);
    return new Inbox(db, realpathSync(file) + '.worker', destinations);
  } catch (error) {
    db.close();
    throw error;
  }
}

class Inbox {
  constructor(db, workerFile, destinations) {
    this.db = db;
    this.workerFile = workerFile;
    this.destinations = destinations;
    this.insert = db.prepare(`
      INSERT INTO deliveries(provider, account_id, channel_id, message_id, target, body)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider, account_id, channel_id, message_id, target) DO NOTHING
    `);
    this.next = db.prepare("SELECT id, state, body FROM deliveries WHERE target = ? AND state <> 'delivered' ORDER BY id LIMIT 1");
    this.setState = db.prepare("UPDATE deliveries SET state = $state, body = CASE WHEN $state = 'delivered' THEN NULL ELSE body END WHERE id = $id");
  }

  inject(input) {
    const message = normalizeMessage(input);
    const targets = this.destinations(message);
    if (!targets.size) return { queued: 0, duplicates: 0, unrouted: true };
    const body = JSON.stringify(message);
    let queued = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const target of targets) {
        queued += this.insert.run(message.provider, message.account_id, message.channel_id, message.message_id, target, body).changes;
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { queued, duplicates: targets.size - queued, unrouted: false };
  }

  // A separate SQLite write lock serializes workers and manual reconciliation without blocking intake.
  // The OS releases it on process exit. A crashed worker may already have reached its destination.
  acquireWorker() {
    const lock = database(this.workerFile, 0);
    try {
      lock.exec('BEGIN IMMEDIATE');
      this.db.exec("UPDATE deliveries SET state = 'uncertain' WHERE state = 'sending'");
      return lock;
    } catch (error) {
      lock.close();
      if (error.errcode === 5 || error.errcode === 6) throw new Error('A worker is busy. Try again after it finishes.');
      throw error;
    }
  }

  async pump(target, handle, limit = 100) {
    identifier(target, 'target');
    if (typeof handle !== 'function' || !Number.isSafeInteger(limit) || limit < 1) throw new TypeError('Invalid pump arguments');
    const lock = this.acquireWorker();
    let delivered = 0;
    try {
      while (delivered < limit) {
        const row = this.next.get(target);
        if (!row) break;
        if (row.state === 'uncertain') return { delivered, blocked: { id: row.id, state: row.state } };
        const delivery = { delivery_id: row.id, message: JSON.parse(row.body) };
        this.setState.run({ state: 'sending', id: row.id });
        try {
          await handle(delivery);
        } catch (error) {
          const state = error instanceof NotDelivered ? 'pending' : 'uncertain';
          this.setState.run({ state, id: row.id });
          return { delivered, blocked: { id: row.id, state } };
        }
        this.setState.run({ state: 'delivered', id: row.id });
        delivered++;
      }
      return { delivered, blocked: null };
    } finally {
      lock.close();
    }
  }

  resolve(id, action) {
    if (!Number.isSafeInteger(id) || id < 1 || !['delivered', 'retry'].includes(action)) throw new TypeError('Invalid resolution');
    const lock = this.acquireWorker();
    try {
      const row = this.db.prepare('SELECT state FROM deliveries WHERE id = ?').get(id);
      if (row?.state !== 'uncertain') throw new Error('Expected an uncertain delivery');
      const state = action === 'retry' ? 'pending' : 'delivered';
      this.setState.run({ state, id });
      return { id, state };
    } finally {
      lock.close();
    }
  }

  status() {
    const counts = this.db.prepare('SELECT state, count(*) AS count FROM deliveries GROUP BY state').all();
    const issues = this.db.prepare("SELECT id, target, state FROM deliveries WHERE state IN ('sending', 'uncertain') ORDER BY id").all();
    return { counts: Object.fromEntries(counts.map(row => [row.state, row.count])), issues };
  }

  close() { this.db.close(); }
}
