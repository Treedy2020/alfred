import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkRequest, contactPeer, localController, observe, peerProtocol, readPeers, stateFile, tailnetStatus } from './peer.mjs';

const terminal = ['succeeded', 'failed', 'uncertain'];
const stages = ['queued', 'running', ...terminal];
const utc = time => time == null ? null : new Date(time).toISOString();

export class PeerController {
  constructor({ peers = readPeers(), file = stateFile('assignments.sqlite'), network = tailnetStatus, contact = contactPeer } = {}) {
    this.peers = peers;
    this.network = network;
    this.contact = contact;
    mkdirSync(dirname(resolve(file)), { recursive: true, mode: 0o700 });
    closeSync(openSync(file, 'a', 0o600));
    this.db = new DatabaseSync(file, { timeout: 5000 });
    this.db.exec(`PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS assignments (
        peer TEXT NOT NULL, scope TEXT NOT NULL, id TEXT NOT NULL, endpoint TEXT NOT NULL,
        target TEXT NOT NULL, digest TEXT NOT NULL, text TEXT, stage TEXT NOT NULL DEFAULT 'waiting_for_connection',
        receipt TEXT, confirmed_at INTEGER, checked_at INTEGER NOT NULL DEFAULT 0, reason TEXT,
        PRIMARY KEY(peer,scope,id)
      );
      CREATE TABLE IF NOT EXISTS peer_observations (
        peer TEXT PRIMARY KEY, endpoint TEXT NOT NULL, verified_at INTEGER NOT NULL, worker TEXT, worker_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS peer_probes (
        peer TEXT PRIMARY KEY, endpoint TEXT NOT NULL, service TEXT NOT NULL, at INTEGER NOT NULL
      );`);
  }

  row(peer, scope, id) {
    return this.db.prepare('SELECT * FROM assignments WHERE peer=? AND scope=? AND id=?').get(peer, scope, id);
  }

  view(row, fresh = false) {
    const receipt = row.receipt && JSON.parse(row.receipt);
    return { id: row.id, scope: row.scope, target: row.target, delivery: row.stage,
      remote_state: receipt?.state ?? null, confirmed_at: utc(row.confirmed_at), evidence: fresh ? 'live' : receipt ? 'last_known' : 'no_execution_receipt',
      ...(receipt && { result: receipt.result, session_id: receipt.session_id, remote_updated_at: utc(receipt.updated_at) }),
      ...(row.reason && { reason: row.reason }) };
  }

  previous(device, spec) {
    const saved = this.db.prepare('SELECT * FROM peer_observations WHERE peer=? AND endpoint=?').get(device.name, JSON.stringify(spec));
    device.last_connected_at = utc(saved?.verified_at);
    const probe = this.db.prepare('SELECT service,at FROM peer_probes WHERE peer=? AND endpoint=?').get(device.name, JSON.stringify(spec));
    device.last_probe = probe ? { service: probe.service, observed_at: utc(probe.at) } : null;
    return saved?.worker ? { ...JSON.parse(saved.worker), evidence: 'last_known', observed_at: utc(saved.worker_at) } : undefined;
  }

  probed(device, spec) {
    const now = Date.now();
    this.db.prepare('INSERT OR REPLACE INTO peer_probes(peer,endpoint,service,at) VALUES(?,?,?,?)')
      .run(device.name, JSON.stringify(spec), device.service, now);
    device.last_probe = { service: device.service, observed_at: utc(now) };
  }

  verified(device, spec, worker) {
    const endpoint = JSON.stringify(spec);
    const now = Date.now();
    this.db.prepare(`INSERT INTO peer_observations(peer,endpoint,verified_at,worker,worker_at) VALUES(?,?,?,?,?)
      ON CONFLICT(peer) DO UPDATE SET endpoint=excluded.endpoint,verified_at=excluded.verified_at,
      worker=CASE WHEN peer_observations.endpoint=excluded.endpoint THEN coalesce(excluded.worker,worker) ELSE excluded.worker END,
      worker_at=CASE WHEN peer_observations.endpoint=excluded.endpoint THEN coalesce(excluded.worker_at,worker_at) ELSE excluded.worker_at END`)
      .run(device.name, endpoint, now, worker ? JSON.stringify(worker) : null, worker ? now : null);
    device.last_connected_at = utc(now);
    this.probed(device, spec);
  }

  async inventory() {
    const net = [...this.peers.values()].some(s => s.location === 'tailnet') ? await this.network() : null;
    return { controller: localController(), peers: [...this.peers].map(([name, spec]) => {
      const { device } = observe(name, spec, net);
      this.previous(device, spec);
      return device;
    }) };
  }

  recentAssignments(scope) {
    const rows = this.db.prepare(`SELECT peer,id,target,stage,json_extract(receipt,'$.state') AS state,confirmed_at FROM assignments WHERE scope=?
      ORDER BY (stage IN ('waiting_for_connection','awaiting_receipt') OR
        json_extract(receipt,'$.state') IN ('queued','running')) DESC, rowid DESC LIMIT 6`).all(scope);
    return rows.map(r => ({ peer: r.peer, id: r.id, target: r.target, delivery: r.stage,
      last_confirmed_state: r.state, confirmed_at: utc(r.confirmed_at) }));
  }

  record(peer, spec, req) {
    const digest = createHash('sha256').update(req.text).digest('hex');
    const endpoint = JSON.stringify(spec);
    this.db.prepare('INSERT INTO assignments(peer,scope,id,endpoint,target,digest,text) VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING')
      .run(peer, req.scope, req.id, endpoint, req.target, digest, req.text);
    const row = this.row(peer, req.scope, req.id);
    if (row.endpoint !== endpoint || row.target !== req.target || row.digest !== digest) throw new Error('Task ID already belongs to a different assignment or device');
    return row;
  }

  async operate(peer, input, { signal, networkSnapshot } = {}) {
    if (!this.peers.has(peer)) throw new Error('Unknown configured peer');
    const req = checkRequest({ ...input, protocol: peerProtocol });
    const spec = this.peers.get(peer);
    let row;
    if (req.action === 'dispatch') row = this.record(peer, spec, req);
    if (req.action === 'status') {
      row = this.row(peer, req.scope, req.id);
      if (!row) throw new Error('No assignment with that ID on this device in this scope');
    }
    const net = spec.location === 'tailnet' && networkSnapshot === undefined ? await this.network() : networkSnapshot;
    const { device, destination } = observe(peer, spec, net);
    const response = { controller: localController(), device };
    const previousWorker = this.previous(device, spec);
    if (req.action === 'info') response.worker = previousWorker ?? { state: 'unknown', evidence: 'never_observed', last_poll_at: null };
    if (req.action === 'jobs') {
      const rows = this.db.prepare('SELECT * FROM assignments WHERE peer=? AND scope=? ORDER BY rowid DESC LIMIT 50').all(peer, req.scope);
      return { ...response, jobs: rows.map(item => { const { result, ...summary } = this.view(item); return summary; }) };
    }
    if (row && row.endpoint !== JSON.stringify(spec)) {
      device.reason = 'configured_destination_changed';
      return { ...response, assignment: this.view(row) };
    }
    const keys = [peer, req.scope, req.id];
    if (row) this.db.prepare('UPDATE assignments SET checked_at=? WHERE peer=? AND scope=? AND id=?').run(Date.now(), ...keys);
    if (!destination) return row ? { ...response, assignment: this.view(row) } : response;
    // Status never starts work. An interrupted handoff is retried only by dispatch/sync, with its original identity.
    const send = req.action === 'dispatch' && !['accepted', 'rejected'].includes(row.stage);
    if (row && (row.stage === 'rejected' || (req.action === 'status' && row.stage === 'waiting_for_connection'))) {
      return { ...response, assignment: this.view(row) };
    }
    if (send) this.db.prepare("UPDATE assignments SET stage='awaiting_receipt' WHERE peer=? AND scope=? AND id=? AND receipt IS NULL AND stage!='rejected'").run(...keys);
    try {
      const result = await this.contact(destination, send || !row ? req : { action: 'status', scope: req.scope, id: req.id }, { signal });
      device.service = 'reachable';
      device.observed_at = new Date().toISOString();
      if (!row) {
        const worker = { ...result, last_poll_at: utc(result.last_poll_at) };
        this.verified(device, spec, worker);
        return { ...response, worker: { ...worker, observed_at: device.last_connected_at, evidence: 'live' } };
      }
      if (!stages.includes(result.state) || !Number.isSafeInteger(result.updated_at) || result.id !== row.id || result.scope !== row.scope || result.target !== row.target) {
        device.service = 'invalid_receipt';
        this.probed(device, spec);
        return { ...response, assignment: this.view(this.row(...keys)) };
      }
      this.verified(device, spec);
      // A slower concurrent status read must not overwrite a newer or terminal receipt.
      this.db.prepare(`UPDATE assignments SET stage='accepted',receipt=?,text=NULL,confirmed_at=?,reason=NULL
        WHERE peer=? AND scope=? AND id=? AND (receipt IS NULL OR (
          json_extract(receipt,'$.updated_at')<=? AND
          (json_extract(receipt,'$.state')=? OR json_extract(receipt,'$.state')='queued'
            OR (json_extract(receipt,'$.state')='running' AND ?<>'queued'))))`)
        .run(JSON.stringify(result), Date.now(), ...keys, result.updated_at, result.state, result.state);
      return { ...response, assignment: this.view(this.row(...keys), true) };
    } catch (error) {
      device.service = error.kind === 'rejected' ? 'reachable' : error.kind || 'no_verified_reply';
      this.probed(device, spec);
      if (error.kind === 'rejected') {
        if (send) this.db.prepare("UPDATE assignments SET stage='rejected',reason=?,text=NULL WHERE peer=? AND scope=? AND id=? AND receipt IS NULL")
          .run(error.message, ...keys);
        else device.reason = error.message;
      }
      return row ? { ...response, assignment: this.view(this.row(...keys)) } : response;
    }
  }

  async sync(limit = 20, signal) {
    const rows = this.db.prepare(`SELECT * FROM (SELECT *, rowid AS seq,
      row_number() OVER (PARTITION BY peer ORDER BY checked_at,rowid) AS device_order FROM assignments
      WHERE stage IN ('waiting_for_connection','awaiting_receipt')
      OR (stage='accepted' AND json_extract(receipt,'$.state') IN ('queued','running')))
      ORDER BY device_order,checked_at,seq LIMIT ?`).all(limit);
    const groups = new Map();
    for (const row of rows) {
      // A removed or renamed endpoint can never inherit pending assignments.
      if (JSON.stringify(this.peers.get(row.peer)) !== row.endpoint) {
        this.db.prepare('UPDATE assignments SET checked_at=? WHERE peer=? AND scope=? AND id=?').run(Date.now(), row.peer, row.scope, row.id);
        continue;
      }
      if (!groups.has(row.peer)) groups.set(row.peer, []);
      groups.get(row.peer).push(row);
    }
    const networkSnapshot = [...groups.keys()].some(p => this.peers.get(p).location === 'tailnet') ? await this.network() : null;
    const batches = await Promise.allSettled([...groups.values()].map(async jobs => {
      const checked = [];
      for (const row of jobs) {
        signal?.throwIfAborted();
        const req = { scope: row.scope, id: row.id, action: row.stage === 'accepted' ? 'status' : 'dispatch', target: row.target, text: row.text };
        const result = await this.operate(row.peer, req, { signal, networkSnapshot });
        checked.push({ peer: row.peer, id: row.id, delivery: result.assignment.delivery, remote_state: result.assignment.remote_state });
        if (result.device.service !== 'reachable') break;
      }
      return checked;
    }));
    const failure = batches.find(batch => batch.status === 'rejected');
    if (failure) throw failure.reason;
    return { checked: batches.flatMap(batch => batch.value) };
  }

  close() { this.db.close(); }
}
