import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PeerController } from '../src/peer-controller.mjs';
import { TerminalEvents } from '../src/terminal-events.mjs';
import { dshNotifications, terminalMessageId } from '../integrations/dsh-notifications.mjs';

const req = { action: 'dispatch', scope: 'owner', id: 'task-104', target: 'review', text: 'Return the checked result.' };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'alfred-terminal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'assignments.sqlite');
  const state = { remote: 'queued', online: true, ownerOnline: true, time: 0, result: 'done', notices: [], journal: [], updates: 0 };
  const peers = new Map([['worker-a', { location: 'ssh', ssh: 'example' }]]);
  const controller = () => {
    const c = new PeerController({ file, peers, contact: async (_dest, { scope, id }) => {
      if (!state.online) throw new Error('disconnected');
      return { scope, id, target: req.target, state: state.remote, updated_at: ++state.time,
        session_id: 'worker-session', result: state.result };
    } });
    t.after(() => c.close());
    return c;
  };
  const c = controller();
  const subscribe = (db = c.db, scopes = ['owner']) => {
    const events = new TerminalEvents(db, file, new Set(scopes));
    t.after(() => events.close());
    return events;
  };
  const agent = { session: { id: 'owner', get seq() { return state.journal.length; } }, inbox: { nextStep: [], nextTurn: [] },
    followup(message) {
      state.notices.push(message);
      state.journal.push({ type: 'agent/inbox/spliced', data: { inserted: [message] } });
      state.journal.push({ type: 'user/message', data: message }); // Native inbox already consumed.
    } };
  const ctx = { workspaceRegistry: { archivedSessionIds: [] },
    sessionController: { resolveAgent: async () => state.ownerOnline ? { agent } : {} },
    sessionPersistence: { flush: async () => {}, open: async () => ({ close: async () => {},
      read: async (offset, n) => ({ events: state.journal.slice(offset, offset + n) }) }) },
    tools: { get: (name, owner) => {
      assert.equal(name, 'task_manage'); assert.equal(owner, agent);
      return state.tool;
    } } };
  const row = () => c.db.prepare('SELECT * FROM dsh_terminal_events WHERE peer=? AND scope=? AND id=?').get('worker-a', req.scope, req.id);
  const status = (host = c, request = req) => host.operate('worker-a', { action: 'status', scope: request.scope, id: request.id });
  const dispatch = (request = req) => c.operate('worker-a', request);
  return { c, controller, subscribe, state, ctx, agent, row, status, dispatch, sink: dshNotifications(ctx) };
}

for (const remote of ['succeeded', 'failed', 'uncertain']) {
  test(remote + ' delivers one owner notice with original evidence across status, jobs and sync', async t => {
    const { subscribe, state, dispatch, status, c, row, sink } = fixture(t);
    const events = subscribe();
    await dispatch();
    state.remote = 'running';
    await c.sync();
    await events.drain(sink);
    assert.equal(row(), undefined);
    state.remote = remote;
    state.result = 'x'.repeat(600);
    await c.sync();
    const first = row();
    await events.drain(sink);
    await status();
    await c.operate('worker-a', { action: 'jobs', scope: req.scope });
    await c.sync();
    await events.drain(sink);
    assert.equal(state.notices.length, 1);
    assert.deepEqual(JSON.parse(state.notices[0].content[0].text.split('\n')[1]), {
      peer: 'worker-a', target: 'review', task_id: req.id, scope: req.scope, remote_state: remote,
      result_summary: 'x'.repeat(499) + '…', remote_session_id: 'worker-session',
      confirmed_at: new Date(first.confirmed_at).toISOString(), evidence: 'live' });
    assert.ok(row().notified_at);
    assert.equal(row().confirmed_at, first.confirmed_at);
    assert.equal(row().task_outcome, 'no_task_tool');
  });
}

test('remote reconnect and owner restart recover only unsent events, including a lost first receipt', async t => {
  const { c, controller, subscribe, state, dispatch, status, row, sink } = fixture(t);
  const first = subscribe();
  state.online = false;
  await dispatch();
  await first.drain(sink);
  assert.equal(row(), undefined);
  state.online = true;
  state.remote = 'succeeded';
  const cli = controller();
  await cli.sync(); // Separate process/connection, without DSH services.
  state.online = false;
  assert.equal((await status()).assignment.evidence, 'last_known');
  state.ownerOnline = false;
  await first.drain(sink);
  assert.equal(row().retry_reason, 'owner_unavailable');
  state.ownerOnline = true;
  const restored = subscribe(c.db);
  await restored.drain(sink);
  await first.drain(sink);
  assert.equal(state.notices.length, 1);
});

test('upgrade keeps historical terminals quiet and routes only subscribed owner scopes', async t => {
  const { c, state, subscribe, dispatch, status, sink } = fixture(t);
  state.remote = 'succeeded';
  await dispatch();
  state.remote = 'running';
  const active = { ...req, id: 'in-flight' };
  await dispatch(active);
  const events = subscribe();
  state.remote = 'succeeded';
  await status(); // rereading a terminal from before subscription is quiet
  await dispatch({ ...req, scope: 'cli' });
  await status(c, active);
  await subscribe(c.db, ['another-owner']).drain(sink);
  assert.equal(state.notices.length, 0);
  await events.drain(sink);
  assert.equal(state.notices.length, 1);
  assert.equal(c.db.prepare('SELECT count(*) AS n FROM dsh_terminal_events').get().n, 1);
  assert.equal(JSON.parse(state.notices[0].content[0].text.split('\n')[1]).task_id, active.id);
});

test('competing hosts and a lost post-enqueue acknowledgment recover a consumed durable message', async t => {
  const { subscribe, controller, state, dispatch, ctx, row, sink } = fixture(t);
  const a = subscribe();
  const b = subscribe(controller().db);
  state.remote = 'failed';
  await dispatch();
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  ctx.sessionPersistence.flush = async () => { entered(); await pending; throw new Error('host stopped after followup'); };
  const run = a.drain(sink);
  await started;
  await b.drain(sink);
  assert.equal(state.notices.length, 1);
  release();
  await run;
  assert.equal(row().notified_at, null);
  ctx.sessionPersistence.flush = async () => {};
  await b.drain(sink);
  assert.ok(row().notified_at);
  assert.equal(state.notices.length, 1);
});

test('matching task appends once across revision conflicts and a lost update acknowledgment', async t => {
  const { subscribe, state, dispatch, row, agent, sink } = fixture(t);
  const events = subscribe();
  const task = { id: req.id, ownerSessionId: 'owner', revision: 2, task: 'Original brief.', status: 'running' };
  const another = { ...task, ownerSessionId: 'different-owner', task: 'Private.' };
  let writes = 0;
  state.tool = { execute: async (args, exec) => {
    assert.equal(exec.agent, agent);
    if (args.action === 'list') { assert.equal(args.owner_session_id, 'owner'); return { tasks: [another, { ...task }] }; }
    assert.deepEqual(Object.keys(args).sort(), ['action', 'revision', 'task', 'task_id']);
    assert.equal(args.revision, task.revision);
    writes++;
    if (writes === 1) { task.task += ' Owner edit.'; task.revision++; throw new Error('revision-conflict'); }
    Object.assign(task, { task: args.task, revision: task.revision + 1 });
    throw new Error('committed but acknowledgment lost');
  } };
  state.remote = 'succeeded';
  await dispatch();
  await events.drain(sink);
  assert.ok(row().notified_at);
  assert.equal(row().retry_reason, 'task_update_pending');
  await events.drain(sink);
  await events.drain(sink);
  assert.equal(row().task_outcome, 'attached');
  assert.equal(task.task.split('[' + terminalMessageId(row()) + ']').length, 2);
  assert.ok(task.task.startsWith('Original brief. Owner edit.'));
  assert.equal(task.status, 'running');
  assert.equal(another.task, 'Private.');
  assert.equal(writes, 2);
  assert.equal(state.notices.length, 1);
});

test('missing owner match or full task description still delivers one internal notice', async t => {
  for (const [outcome, owner] of [['no_matching_task', 'other-owner'], ['task_text_full', 'owner']]) {
    const { subscribe, state, dispatch, row, sink } = fixture(t);
    const events = subscribe();
    state.tool = { execute: async args => { assert.equal(args.action, 'list'); return { tasks: [
      { id: req.id, ownerSessionId: owner, task: 'x'.repeat(4000), revision: 1 }] }; } };
    state.remote = 'uncertain';
    await dispatch();
    await events.drain(sink);
    assert.equal(row().task_outcome, outcome);
    assert.equal(state.notices.length, 1);
  }
});

test('two devices completing the same business task each attach and deliver their own receipt once', async t => {
  const { c, subscribe, state, sink } = fixture(t);
  c.peers.set('worker-b', { location: 'ssh', ssh: 'second-example' });
  const events = subscribe();
  const task = { id: req.id, ownerSessionId: req.scope, revision: 1, task: 'Review on both devices.' };
  state.tool = { execute: async args => {
    if (args.action === 'list') return { tasks: [{ ...task }] };
    assert.equal(args.revision, task.revision);
    task.task = args.task;
    task.revision++;
    return { task };
  } };
  await c.operate('worker-a', req);
  await c.operate('worker-b', req);
  state.remote = 'failed';
  await c.operate('worker-b', { action: 'status', scope: req.scope, id: req.id });
  state.remote = 'succeeded';
  await c.sync();
  await events.drain(sink);
  await events.drain(sink);
  const payloads = state.notices.map(m => JSON.parse(m.content[0].text.split('\n')[1]));
  assert.deepEqual(payloads.map(v => [v.peer, v.remote_state]).sort(), [['worker-a', 'succeeded'], ['worker-b', 'failed']]);
  assert.equal(new Set(state.notices.map(m => m.id)).size, 2);
  assert.ok(state.notices.every(m => task.task.split('[' + m.id + ']').length === 2));
  assert.equal(task.revision, 3);
});

test('a restarted host with a stale local session finds the earlier notification in the persisted journal', async t => {
  const { controller, subscribe, dispatch, state, agent, ctx, sink, row } = fixture(t);
  const first = subscribe();
  const restarted = subscribe(controller().db);
  state.remote = 'succeeded';
  await dispatch();
  const followup = agent.followup;
  agent.followup = message => {
    state.journal.push(...Array.from({ length: 300 }, () => ({ type: 'test/unrelated' })));
    followup(message);
  };
  ctx.sessionPersistence.flush = async () => { throw new Error('host stopped before local acknowledgment'); };
  await first.drain(sink);
  assert.equal(row().notified_at, null);
  // Simulate another profile opening an agent before the first host flushed.
  Object.defineProperty(agent.session, 'seq', { value: 0 });
  ctx.sessionPersistence.flush = async () => {};
  await restarted.drain(sink);
  assert.equal(state.notices.length, 1);
  assert.ok(row().notified_at);
});
