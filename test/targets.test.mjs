import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { commandHandler, NotDelivered, sendToSession, Unconfirmed } from '../src/targets.mjs';

const sessionId = '4c5ec309-230e-41ab-98ad-40e9cf992812';

function harness(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'inbox-target-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const executable = join(cwd, 'sample-cli');
  writeFileSync(executable, '#!' + process.execPath + '\n' + [
    "const fs = require('node:fs');",
    "const settings = JSON.parse(fs.readFileSync('settings.json'));",
    "const args = process.argv.slice(2);",
    "if (args[0] === 'agents') { console.log(JSON.stringify(settings.agents)); }",
    "else {",
    "  const input = fs.readFileSync(0, 'utf8');",
    "  fs.writeFileSync('observed.json', JSON.stringify({args,input,home:args[0] === 'queue' ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR}));",
    "  console.log(JSON.stringify(settings.result));",
    "  process.exitCode = settings.exit ?? 0;",
    "}",
  ].join('\n'));
  chmodSync(executable, 0o700);
  const settings = value => writeFileSync(join(cwd, 'settings.json'), JSON.stringify(value));
  const observed = () => JSON.parse(readFileSync(join(cwd, 'observed.json')));
  settings({ agents: [], result: {} });
  return { target: { cwd, home: cwd, sessionId, executable }, settings, observed };
}

test('Codex queues to the selected UUID and home; failed dispatch has an unknown outcome', async t => {
  const { target, settings, observed } = harness(t);
  const prompt = 'line one\n$(literal)';
  await sendToSession({ ...target, kind: 'codex', wake: true }, prompt);
  assert.deepEqual(observed().args, ['queue', '--thread', sessionId, '--message', prompt, '--resume']);
  assert.equal(observed().home, target.home);
  settings({ exit: 2, result: {} });
  await assert.rejects(sendToSession({ ...target, kind: 'codex' }, prompt), Unconfirmed);
});

test('Claude defers active sessions and only accepts a success receipt for the selected UUID', async t => {
  const { target, settings, observed } = harness(t);
  target.kind = 'claude';
  for (const active of [{ sessionId }, { cwd: target.cwd }]) {
    settings({ agents: [active] });
    await assert.rejects(sendToSession(target, 'example'), NotDelivered);
  }
  const result = { type: 'result', subtype: 'success', is_error: false, session_id: sessionId };
  settings({ agents: [], result: { ...result, session_id: 'elsewhere' } });
  await assert.rejects(sendToSession(target, 'example'), Unconfirmed);
  settings({ agents: [], result });
  await sendToSession(target, 'example\ntext');
  assert.equal(observed().input, 'example\ntext');
  assert.equal(observed().home, target.home);
  assert.equal(observed().args[observed().args.indexOf('--resume') + 1], sessionId);
  assert.ok(observed().args.includes('--strict-mcp-config'));
});

test('a custom command must start, exit successfully and acknowledge the exact delivery', async t => {
  const { target } = harness(t);
  const delivery = { delivery_id: 42, message: { text: 'local test' } };
  const run = code => commandHandler([process.execPath, '-e', code], target.cwd)(delivery);
  await run("const d = JSON.parse(require('node:fs').readFileSync(0)); console.log(JSON.stringify({ack:d.delivery_id}));");
  await assert.rejects(run("console.log('{\"ack\":43}')"), Unconfirmed);
  await assert.rejects(run('process.exitCode=1'), Unconfirmed);
  await assert.rejects(commandHandler([resolve(target.cwd, 'absent')], target.cwd)(delivery), NotDelivered);
});
