import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function database(file, timeout) {
  closeSync(openSync(file, 'a', 0o600));
  return new DatabaseSync(file, { timeout });
}

const fields = 'scope,id,target,state,created_at,updated_at,session_id';

export class PeerStore {
  constructor(filename) {
    const file = resolve(filename);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = database(file, 5000);
    this.lockFile = realpathSync(file) + '.worker';
    this.db.exec(`
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS peer_jobs (
        scope TEXT NOT NULL, id TEXT NOT NULL, target TEXT NOT NULL, digest TEXT NOT NULL, text TEXT,
        state TEXT NOT NULL CHECK(state IN ('queued','running','succeeded','failed','uncertain')),
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, result TEXT, session_id TEXT,
        PRIMARY KEY(scope,id)
      );
      CREATE INDEX IF NOT EXISTS peer_queue ON peer_jobs(state,created_at);
      CREATE TABLE IF NOT EXISTS worker_poll (singleton INTEGER PRIMARY KEY CHECK(singleton=1), at INTEGER NOT NULL);
    `);
  }

  dispatch({ scope, id, target, text }, targets) {
    const digest = createHash('sha256').update(text).digest('hex');
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const previous = this.db.prepare('SELECT target,digest FROM peer_jobs WHERE scope=? AND id=?').get(scope, id);
      if (previous) {
        if (previous.target !== target || previous.digest !== digest) throw new Error('Task ID already belongs to a different assignment');
      } else {
        if (!targets.has(target)) throw new Error('Unknown worker target');
        this.db.prepare("INSERT INTO peer_jobs(scope,id,target,digest,text,state,created_at,updated_at) VALUES(?,?,?,?,?,'queued',?,?)")
          .run(scope, id, target, digest, text, now, now);
      }
      const receipt = this.status(scope, id);
      this.db.exec('COMMIT');
      return receipt;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  status(scope, id) {
    const item = this.db.prepare('SELECT ' + fields + ',result FROM peer_jobs WHERE scope=? AND id=?').get(scope, id);
    if (!item) throw new Error('Unknown assignment in this scope');
    return item;
  }

  jobs(scope) {
    return { jobs: this.db.prepare('SELECT ' + fields + ' FROM peer_jobs WHERE scope=? ORDER BY created_at DESC,rowid DESC LIMIT 50').all(scope) };
  }

  lastPoll() {
    return this.db.prepare('SELECT at FROM worker_poll WHERE singleton=1').get()?.at ?? null;
  }

  async run(execute, limit) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError('Expected a worker limit between 1 and 100');
    const lock = database(this.lockFile, 0);
    let heartbeat;
    try {
      try { lock.exec('BEGIN IMMEDIATE'); }
      catch (error) {
        if ([5, 6].includes(error.errcode)) return { busy: true, processed: 0 };
        throw error;
      }
      this.db.prepare("UPDATE peer_jobs SET state='uncertain',text=NULL,result='Worker stopped before recording the outcome',updated_at=? WHERE state='running'").run(Date.now());
      const poll = this.db.prepare('INSERT OR REPLACE INTO worker_poll VALUES(1,?)');
      poll.run(Date.now());
      heartbeat = setInterval(() => { try { poll.run(Date.now()); } catch { /* The next poll records a fresh heartbeat. */ } }, 20000);
      heartbeat.unref();
      let processed = 0;
      while (processed < limit) {
        const job = this.db.prepare("SELECT scope,id,target,text FROM peer_jobs WHERE state='queued' ORDER BY created_at,rowid LIMIT 1").get();
        if (!job) break;
        this.db.prepare("UPDATE peer_jobs SET state='running',updated_at=? WHERE scope=? AND id=?").run(Date.now(), job.scope, job.id);
        let outcome;
        try { outcome = await execute(job); }
        catch { outcome = { state: 'uncertain', result: 'Runner did not confirm the outcome' }; }
        this.db.prepare('UPDATE peer_jobs SET state=?,result=?,session_id=?,text=NULL,updated_at=? WHERE scope=? AND id=?')
          .run(outcome.state, outcome.result, outcome.session_id ?? null, Date.now(), job.scope, job.id);
        processed++;
      }
      return { busy: false, processed };
    } finally { clearInterval(heartbeat); lock.close(); }
  }

  close() { this.db.close(); }
}
