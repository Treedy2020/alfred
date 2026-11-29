import { closeSync, openSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

// Install only on DSH controllers. The SQLite trigger also captures a receipt
// committed by a separate CLI sync while the DSH host is down.
export class TerminalEvents {
  constructor(db, file, sessions) {
    this.db = db;
    this.scopes = JSON.stringify([...sessions]);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS dsh_terminal_scopes (scope TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS dsh_terminal_events (
        peer TEXT NOT NULL, scope TEXT NOT NULL, id TEXT NOT NULL, target TEXT NOT NULL,
        remote_state TEXT NOT NULL, result_summary TEXT, remote_session_id TEXT, confirmed_at INTEGER NOT NULL,
        inbox_from_seq INTEGER, notified_at INTEGER, task_outcome TEXT, last_attempt INTEGER NOT NULL DEFAULT 0, retry_reason TEXT,
        PRIMARY KEY(peer,scope,id)
      );
      CREATE INDEX IF NOT EXISTS dsh_terminal_pending ON dsh_terminal_events(last_attempt)
        WHERE notified_at IS NULL OR task_outcome IS NULL;
      CREATE TRIGGER IF NOT EXISTS dsh_assignment_terminal AFTER UPDATE OF receipt ON assignments
      WHEN NEW.stage='accepted' AND json_extract(NEW.receipt,'$.state') IN ('succeeded','failed','uncertain')
        AND (OLD.receipt IS NULL OR json_extract(OLD.receipt,'$.state') IN ('queued','running'))
        AND EXISTS (SELECT 1 FROM dsh_terminal_scopes WHERE scope=NEW.scope)
      BEGIN
        INSERT OR IGNORE INTO dsh_terminal_events(peer,scope,id,target,remote_state,result_summary,remote_session_id,confirmed_at)
        VALUES (NEW.peer,NEW.scope,NEW.id,NEW.target,json_extract(NEW.receipt,'$.state'),
          CASE WHEN length(json_extract(NEW.receipt,'$.result'))>500 THEN substr(json_extract(NEW.receipt,'$.result'),1,499)||'…'
               ELSE json_extract(NEW.receipt,'$.result') END, json_extract(NEW.receipt,'$.session_id'),NEW.confirmed_at);
      END;`);
      db.prepare('INSERT OR IGNORE INTO dsh_terminal_scopes SELECT value FROM json_each(?)').run(this.scopes);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    // Serialize external side effects across DSH profiles. A separate SQLite
    // file keeps receipt writes available during I/O and unlocks on process exit.
    const lockFile = realpathSync(file) + '.terminal-drain';
    closeSync(openSync(lockFile, 'a', 0o600));
    this.lock = new DatabaseSync(lockFile, { timeout: 0 });
    this.pending = db.prepare(`SELECT rowid,* FROM dsh_terminal_events
      WHERE (notified_at IS NULL OR task_outcome IS NULL) AND scope IN (SELECT value FROM json_each(?))
      ORDER BY last_attempt,rowid LIMIT 20`);
  }

  async drain(sink, signal) {
    if (!this.pending.get(this.scopes)) return;
    try { this.lock.exec('BEGIN IMMEDIATE'); }
    catch (error) {
      if ((error.errcode & 255) === 5) return; // Another host owns the drain.
      throw error;
    }
    try {
      for (const event of this.pending.all(this.scopes)) {
        signal?.throwIfAborted();
        this.db.prepare('UPDATE dsh_terminal_events SET last_attempt=? WHERE rowid=?').run(Date.now(), event.rowid);
        let retryReason = 'owner_unavailable';
        try {
          const agent = await sink.owner(event.scope, signal);
          if (event.notified_at === null) {
            retryReason = 'inbox_unconfirmed';
            // Commit the recovery cursor before any native inbox side effect.
            const start = event.inbox_from_seq ?? agent.session.seq;
            if (event.inbox_from_seq === null) {
              this.db.prepare('UPDATE dsh_terminal_events SET inbox_from_seq=? WHERE rowid=?').run(start, event.rowid);
            }
            await sink.notify(agent, event, start, event.inbox_from_seq !== null, signal);
            this.db.prepare('UPDATE dsh_terminal_events SET notified_at=?,retry_reason=NULL WHERE rowid=?').run(Date.now(), event.rowid);
          }
          if (event.task_outcome === null) {
            retryReason = 'task_update_pending';
            const outcome = await sink.attach(agent, event, signal);
            this.db.prepare('UPDATE dsh_terminal_events SET task_outcome=?,retry_reason=NULL WHERE rowid=?').run(outcome, event.rowid);
          }
        } catch {
          signal?.throwIfAborted();
          this.db.prepare('UPDATE dsh_terminal_events SET retry_reason=? WHERE rowid=?').run(retryReason, event.rowid);
        }
      }
    } finally { this.lock.exec('ROLLBACK'); }
  }

  close() { this.lock.close(); }
}
