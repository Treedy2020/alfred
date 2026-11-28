import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { PeerController } from '../src/peer-controller.mjs';
import { checkRequest, observe, PeerError, peerProtocol, readPeers } from '../src/peer.mjs';
import { PeerStore } from '../src/peer-store.mjs';
import { receive, runJob } from '../src/peer-worker.mjs';
import { apply, peerTool } from '../integrations/dsh.mjs';

const spec = { location: 'tailnet', tailnet: 'laptop', user: 'demo' };
const net = online => ({ BackendState: 'Running', Peer: { p: { DNSName: 'laptop.demo.ts.net.', TailscaleIPs: ['100.64.0.12'], Online: online } } });
const assignment = { action: 'dispatch', scope: 'butler', id: 'task-1', target: 'review', text: 'A harmless test' };

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'alfred-peer-'));
  const worker = new PeerStore(join(dir, 'worker.sqlite'));
  const targets = new Map([['review', { kind: 'command', argv: [process.execPath, '-e',
    "let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>console.log(JSON.stringify({result:JSON.parse(s).text})))"], cwd: dir }]]);
  const env = {
    peers: new Map([['laptop', spec]]), file: join(dir, 'assignments.sqlite'), network: async () => net(true),
    contact: async (_dest, req) => receive(worker, targets, checkRequest({ ...req, protocol: peerProtocol })),
  };
  const controller = new PeerController(env);
  t.after(() => { controller.close(); worker.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, worker, targets, controller, env };
}

test('offline dispatch persists locally; reconnect runs it once; later offline status exposes the last verified result', async t => {
  const { controller, env, worker, targets } = setup(t);
  controller.network = async () => net(false);
  const first = await controller.operate('laptop', assignment);
  assert.equal(first.controller.location, 'local');
  assert.deepEqual([first.device.location, first.device.network, first.device.service], ['tailnet', 'offline', 'not_checked']);
  assert.equal(first.assignment.delivery, 'waiting_for_connection');
  assert.equal(first.assignment.remote_state, null);
  assert.equal(first.assignment.confirmed_at, null);
  await assert.rejects(controller.operate('laptop', { ...assignment, text: 'Changed' }), /different assignment/);
  assert.equal(worker.jobs('butler').jobs.length, 0);
  const restarted = new PeerController(env);
  try {
    await restarted.sync();
    await restarted.operate('laptop', assignment);
    assert.equal(worker.jobs('butler').jobs.length, 1);
    assert.equal((await worker.run(job => runJob(targets, job), 1)).processed, 1);
    const status = { action: 'status', scope: assignment.scope, id: assignment.id };
    const live = await restarted.operate('laptop', status);
    assert.equal(live.assignment.result, assignment.text);
    assert.equal(live.assignment.remote_state, 'succeeded');
    assert.equal(live.assignment.evidence, 'live');
    const info = await restarted.operate('laptop', { action: 'info' });
    assert.equal(info.worker.state, 'ready');
    restarted.network = async () => net(false);
    const cached = await restarted.operate('laptop', status);
    assert.equal(cached.assignment.evidence, 'last_known');
    assert.equal(cached.assignment.confirmed_at, live.assignment.confirmed_at);
    assert.ok(cached.device.last_connected_at);
    assert.equal((await restarted.operate('laptop', { action: 'info' })).worker.evidence, 'last_known');
  } finally { restarted.close(); }
});

test('lost reply after commit is unconfirmed; retry returns original assignment; endpoint change cannot reassign', async t => {
  const { controller, env, worker } = setup(t);
  controller.contact = async (...args) => { await env.contact(...args); throw new PeerError('no_verified_reply', 'connection lost'); };
  const lost = await controller.operate('laptop', assignment);
  assert.equal(lost.device.network, 'online');
  assert.equal(lost.device.service, 'no_verified_reply');
  assert.equal(lost.assignment.delivery, 'awaiting_receipt');
  assert.equal(worker.jobs('butler').jobs.length, 1);
  controller.contact = env.contact;
  controller.peers.set('laptop', { ...spec, user: 'other' });
  assert.equal((await controller.sync()).checked.length, 0);
  const held = await controller.operate('laptop', { action: 'status', scope: 'butler', id: 'task-1' });
  assert.equal(held.device.reason, 'configured_destination_changed');
  controller.peers.set('laptop', spec);
  await controller.sync();
  assert.equal((await controller.operate('laptop', assignment)).assignment.remote_state, 'queued');
  assert.equal(worker.jobs('butler').jobs.length, 1);
});

test('explicit peer queries report the current location, last SSH observation and scoped assignments', async t => {
  const { controller } = setup(t);
  const tool = peerTool(controller, new Set(['butler', 'another-butler']));
  const caller = { agent: { session: { id: 'butler' } } };
  controller.contact = async () => { throw new PeerError('unreachable', 'connection failed'); };
  await controller.operate('laptop', assignment);
  controller.network = async () => net(false);
  const inventory = await tool.execute({ action: 'list' }, caller);
  assert.equal(inventory.peers[0].network, 'offline');
  assert.equal(inventory.peers[0].last_probe.service, 'unreachable');
  assert.ok(Date.parse(inventory.peers[0].last_probe.observed_at));
  assert.equal((await tool.execute({ action: 'info', peer: 'laptop' }, caller)).device.location, 'tailnet');
  const status = await tool.execute({ action: 'status', peer: 'laptop', task_id: assignment.id }, caller);
  assert.equal(status.assignment.delivery, 'awaiting_receipt');
  const other = { agent: { session: { id: 'another-butler' } } };
  assert.deepEqual((await tool.execute({ action: 'jobs', peer: 'laptop' }, other)).jobs, []);
});

test('mounting the DSH integration registers a peer tool and only static prompt guidance', async t => {
  const { dir } = setup(t);
  const peersFile = join(dir, 'peers.json');
  writeFileSync(peersFile, JSON.stringify({ peers: { laptop: { ssh: 'laptop' } } }));
  const sections = [];
  const tools = [];
  const ctx = {
    effect(start) { t.after(start()); },
    tools: { register(tool) { tools.push(tool); return () => {}; } },
    systemPrompt: {
      section(section) { sections.push(section); return () => {}; },
      context() { assert.fail('Alfred registered an automatic model context'); },
    },
  };

  apply(ctx, { ownerSessions: ['butler'], peersFile, stateFile: join(dir, 'dsh.sqlite') });
  assert.deepEqual(tools.map(tool => tool.name), ['alfred_peer']);
  assert.deepEqual(sections.map(section => section.name), ['alfred:peer-dispatch']);
  assert.equal(typeof sections[0].text, 'string');
  assert.doesNotMatch(sections[0].text, /Alfred device status|alfred:device-status/);
  const inventory = await tools[0].execute({ action: 'list' }, { agent: { session: { id: 'butler' } } });
  assert.equal(inventory.peers[0].name, 'laptop');
});

test('concurrent workers cannot run a task twice, and interrupted running tasks are not replayed', async t => {
  const { controller, worker, dir } = setup(t);
  await controller.operate('laptop', assignment);
  const other = new PeerStore(join(dir, 'worker.sqlite'));
  let enter, release;
  const started = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  try {
    const first = worker.run(async () => { enter(); await gate; return { state: 'succeeded', result: 'done' }; }, 1);
    await started;
    assert.equal((await other.run(() => assert.fail('second run'), 1)).busy, true);
    release();
    await first;
    other.db.exec("UPDATE peer_jobs SET state='running'");
    assert.equal((await other.run(() => assert.fail('interrupted replay'), 1)).processed, 0);
    assert.equal(worker.status('butler', 'task-1').state, 'uncertain');
  } finally { release(); other.close(); }
});

test('device discovery requires a unique visible peer and DSH isolates each authorized caller', async t => {
  const { dir, controller } = setup(t);
  assert.equal(observe('laptop', spec, null).device.network, 'unknown');
  assert.equal(observe('laptop', spec, { BackendState: 'Stopped' }).device.reason, 'controller_tailnet_disconnected');
  const ambiguous = net(true);
  ambiguous.Peer.q = { DNSName: 'laptop.second.ts.net.', Online: true, TailscaleIPs: ['100.64.0.13'] };
  assert.equal(observe('laptop', spec, ambiguous).destination, undefined);
  const self = net(true);
  self.Self = self.Peer.p;
  self.Peer = {};
  assert.equal(observe('laptop', spec, self).device.location, 'local');
  assert.equal(observe('laptop', spec, self).destination, undefined);
  const file = join(dir, 'peers.json');
  writeFileSync(file, JSON.stringify({ peers: { laptop: { ssh: '-oProxyCommand=anything' } } }));
  assert.throws(() => readPeers(file), /SSH alias/);
  const tool = peerTool(controller, new Set(['butler', 'second']));
  const context = id => ({ agent: { session: { id } } });
  await assert.rejects(tool.execute({ action: 'list' }, context('outsider')), /not configured/);
  const result = await tool.execute({ action: 'dispatch', peer: 'laptop', target: 'review', task_id: 't', text: 'sample' }, context('butler'));
  assert.equal(result.assignment.scope, 'butler');
  assert.deepEqual((await tool.execute({ action: 'jobs', peer: 'laptop' }, context('second'))).jobs, []);
});

test('worker CLI accepts a durable JSON request and captures a native Codex final answer and session ID', t => {
  const { dir } = setup(t);
  const session = 'ffabcd00-0000-4000-8000-000000000001';
  const fake = join(dir, 'codex');
  writeFileSync(fake, `#!/usr/bin/env node
    if (!process.argv.includes('read-only') || !process.argv.includes('--json')) process.exit(2);
    process.stdin.resume();
    process.stdin.on('end', () => {
      console.log(JSON.stringify({type:'thread.started',thread_id:'${session}'}));
      console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'checked'}}));
      console.log(JSON.stringify({type:'turn.completed'}));
    });`, { mode: 0o700 });
  const config = join(dir, 'worker.json');
  writeFileSync(config, JSON.stringify({targets:{review:{kind:'codex',cwd:dir,executable:fake}}}));
  const cli = new URL('../bin/alfred.mjs', import.meta.url).pathname;
  const call = (action, payload) => {
    const res = spawnSync(process.execPath, [cli,'worker',action,'--config',config,'--db',join(dir,'cli.sqlite')], {
      encoding: 'utf8', input: payload && JSON.stringify({ protocol: peerProtocol, ...payload }),
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  assert.equal(call('receive', assignment).result.state, 'queued');
  assert.equal(call('run').processed, 1);
  const result = call('receive', { action:'status',scope:assignment.scope,id:assignment.id }).result;
  assert.deepEqual([result.state,result.result,result.session_id], ['succeeded','checked',session]);
});
