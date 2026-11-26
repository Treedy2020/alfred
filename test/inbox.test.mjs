import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { NotDelivered, normalizeMessage, openInbox } from '../src/index.mjs';

const scope = { provider: 'board', account_id: 'team', channel_id: 'triage' };
const event = { version: 1, ...scope, message_id: 'm-1', sender_id: 'author', text: 'First' };
const route = { ...scope, target: 'editor' };

function fileFor(t) {
  const dir = mkdtempSync(join(tmpdir(), 'alfred-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'messages.sqlite');
}

test('routes source identities and stable senders; each matching target receives one copy', async t => {
  const path = fileFor(t);
  const routes = [route, route, { ...route, target: 'review', sender_ids: ['author'] }];
  const scopes = [{ provider: 'webhook' }, { account_id: 'other' }, { channel_id: 'other' }];
  for (const override of scopes) routes.push({ ...route, ...override });
  let inbox = openInbox(path, routes);
  assert.deepEqual(inbox.inject({ ...event, target: 'injected' }), { queued: 2, duplicates: 0, unrouted: false });
  for (const override of scopes) assert.equal(inbox.inject({ ...event, ...override }).queued, 1);
  assert.equal(inbox.inject({ ...event, message_id: 'm-2', sender_id: 'guest' }).queued, 1);
  assert.equal(inbox.inject({ ...event, channel_id: 'unknown', target: 'editor' }).unrouted, true);
  inbox.close();

  inbox = openInbox(path, routes);
  try {
    assert.equal(inbox.inject(event).duplicates, 2);
    const items = [];
    assert.equal((await inbox.pump('editor', delivery => items.push(delivery.message))).delivered, 5);
    assert.equal(items[0].target, undefined);
    assert.deepEqual(items.map(m => m.message_id), ['m-1', 'm-1', 'm-1', 'm-1', 'm-2']);
    assert.equal((await inbox.pump('review', () => {})).delivered, 1);
    assert.deepEqual(inbox.status().counts, { delivered: 6 });
    assert.equal(inbox.inject(event).duplicates, 2);
  } finally { inbox.close(); }
  const db = new DatabaseSync(path, { readOnly: true });
  try { assert.equal(db.prepare('SELECT count(*) AS n FROM deliveries WHERE body IS NOT NULL').get().n, 0); }
  finally { db.close(); }
});

test('a failed multi-target insert rolls back the message for every target', t => {
  const path = fileFor(t);
  const inbox = openInbox(path, [route, { ...route, target: 'second' }]);
  t.after(() => inbox.close());
  const db = new DatabaseSync(path);
  db.exec("CREATE TRIGGER stopped BEFORE INSERT ON deliveries WHEN new.target = 'second' BEGIN SELECT RAISE(ABORT, 'stop'); END");
  db.close();
  assert.throws(() => inbox.inject(event));
  assert.deepEqual(inbox.status().counts, {});
});

test('pre-delivery rejection retries; ambiguous delivery pauses that target through restart', async t => {
  const path = fileFor(t);
  const routes = [route, { ...route, target: 'archive' }];
  let inbox = openInbox(path, routes);
  inbox.inject(event);
  inbox.inject({ ...event, message_id: 'm-2' });
  assert.equal((await inbox.pump('editor', () => { throw new NotDelivered('offline'); })).blocked.state, 'pending');
  const lost = await inbox.pump('editor', () => { throw new Error('lost reply'); });
  assert.equal(lost.blocked.state, 'uncertain');
  inbox.close();

  inbox = openInbox(path, routes);
  try {
    assert.equal((await inbox.pump('archive', () => {})).delivered, 2);
    const seen = [];
    const accept = ({ message }) => seen.push(message.message_id);
    assert.equal((await inbox.pump('editor', accept)).blocked.id, lost.blocked.id);
    assert.deepEqual(seen, []);
    inbox.resolve(lost.blocked.id, 'retry');
    assert.equal((await inbox.pump('editor', accept)).delivered, 2);
    assert.deepEqual(seen, ['m-1', 'm-2']);
    assert.throws(() => inbox.resolve(lost.blocked.id, 'retry'));
  } finally { inbox.close(); }
});

test('a worker excludes other pumps and resolutions while a producer can still inject', async t => {
  const path = fileFor(t);
  const first = openInbox(path, [route]);
  symlinkSync(path, path + '.link');
  const other = openInbox(path + '.link', [route]);
  t.after(() => { other.close(); first.close(); });
  first.inject(event);
  let release;
  const running = first.pump('editor', () => new Promise(resolve => { release = resolve; }), 1);
  try {
    assert.equal(other.inject({ ...event, message_id: 'm-2' }).queued, 1);
    await assert.rejects(other.pump('editor', () => {}), /busy/);
    assert.throws(() => other.resolve(1, 'delivered'), /busy/);
  } finally { release(); }
  assert.equal((await running).delivered, 1);

  // Persist the exact state visible after a process dies between dispatch and recording its receipt.
  const db = new DatabaseSync(path);
  db.exec("UPDATE deliveries SET state = 'sending' WHERE message_id = 'm-2'");
  db.close();
  const report = await other.pump('editor', () => assert.fail('duplicate dispatch'));
  assert.equal(report.blocked.state, 'uncertain');
  other.resolve(report.blocked.id, 'delivered');
  assert.deepEqual(first.status().counts, { delivered: 2 });
});

test('the envelope admits attachments and thread context without trusting extra fields', () => {
  const value = normalizeMessage({ ...event, text: '', sender_id: undefined, reply_to_id: 'root',
    attachments: [{ type: 'image', id: 'ref', name: 'image.png', token: 'discard' }], command: ['ignored'] });
  assert.deepEqual(value.attachments, [{ type: 'image', id: 'ref', name: 'image.png' }]);
  assert.equal(value.reply_to_id, 'root');
  assert.equal(value.sender_id, undefined);
  assert.equal(value.command, undefined);
  for (const change of [{ version: 2 }, { account_id: '' }, { message_id: '\0' }, { text: {} }, { timestamp_ms: -1 }]) {
    assert.throws(() => normalizeMessage({ ...event, ...change }), TypeError);
  }
});
