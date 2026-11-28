import { isAbsolute } from 'node:path';
import { isSessionId } from './targets.mjs';
import { configFile, maxResultBytes, nameOf, processOutput, readSettings } from './peer.mjs';

export function readWorker(file = configFile('worker')) {
  const settings = readSettings(file);
  if (!settings?.targets || typeof settings.targets !== 'object' || Array.isArray(settings.targets)) throw new TypeError('Expected worker targets');
  const targets = new Map();
  for (const [name, target] of Object.entries(settings.targets)) {
    nameOf(name, 'worker target');
    if (!target || typeof target.cwd !== 'string' || !isAbsolute(target.cwd)) throw new TypeError('Use an absolute worker directory');
    if (target.kind === 'command') {
      if (!Array.isArray(target.argv) || !target.argv.length || !target.argv[0]
          || target.argv.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw new TypeError('Expected worker command argv');
    } else if (target.kind === 'codex') {
      if (target.executable !== undefined && (typeof target.executable !== 'string' || !target.executable || target.executable.includes('\0'))) throw new TypeError('Invalid Codex executable');
      if (!['read-only', 'workspace-write'].includes(target.sandbox ?? 'read-only')) throw new TypeError('Unsupported worker sandbox');
    } else throw new TypeError('Expected a codex or command worker');
    if (target.timeout_ms !== undefined && (!Number.isSafeInteger(target.timeout_ms) || target.timeout_ms < 1000 || target.timeout_ms > 3600000)) {
      throw new TypeError('Expected a worker timeout between 1 second and 1 hour');
    }
    targets.set(name, target);
  }
  return targets;
}

function codexResult(stdout) {
  let sessionId, answer, completed = false;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event.type === 'thread.started') sessionId = event.thread_id;
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') answer = event.item.text;
    if (event.type === 'turn.completed') completed = true;
    if (event.type === 'turn.failed' || event.type === 'error') completed = false;
  }
  if (!completed || !isSessionId(sessionId)) throw new Error('Missing completed Codex turn');
  return { result: answer, session_id: sessionId };
}

export async function runJob(targets, job) {
  const target = targets.get(job.target);
  if (!target) return { state: 'failed', result: 'The configured target was removed before execution' };
  const codex = target.kind === 'codex';
  const [program, ...args] = codex
    ? [target.executable || 'codex', 'exec', '--json', '--skip-git-repo-check', '--sandbox', target.sandbox ?? 'read-only',
      '-c', 'approval_policy="never"', '-']
    : target.argv;
  const input = codex ? job.text : JSON.stringify(job) + '\n';
  let stdout;
  try {
    stdout = await processOutput(program, args, input, { cwd: target.cwd, timeout: target.timeout_ms ?? 600000, maxBuffer: 8 * 1024 * 1024, killSignal: 'SIGKILL' });
  } catch (error) {
    if (error.syscall?.startsWith('spawn')) return { state: 'failed', result: 'Could not start the configured target' };
    if (Number.isInteger(error.code)) return { state: 'failed', result: 'Runner exited with status ' + error.code };
    return { state: 'uncertain', result: 'Runner stopped without confirming the outcome' };
  }
  try {
    const receipt = codex ? codexResult(stdout) : JSON.parse(stdout);
    if (typeof receipt.result !== 'string' || !receipt.result.trim()
      || (receipt.session_id != null && !isSessionId(receipt.session_id))) throw new Error();
    const bytes = Buffer.from(receipt.result);
    const result = bytes.length > maxResultBytes ? bytes.subarray(0, maxResultBytes - 32).toString('utf8') + '\n[output truncated]' : receipt.result;
    return { state: 'succeeded', result, session_id: receipt.session_id ?? null };
  } catch { return { state: 'uncertain', result: 'Runner exited without a valid result receipt' }; }
}

export function receive(store, targets, request) {
  switch (request.action) {
    case 'info': {
      const last = store.lastPoll();
      return { targets: [...targets].map(([name, t]) => ({ name, kind: t.kind, ...(t.kind === 'codex' && { sandbox: t.sandbox ?? 'read-only' }) })),
        state: last == null ? 'never_polled' : Date.now() - last <= 120000 ? 'ready' : 'stale', last_poll_at: last };
    }
    case 'dispatch': return store.dispatch(request, targets);
    case 'status': return store.status(request.scope, request.id);
    case 'jobs': return store.jobs(request.scope);
  }
  throw new TypeError('Unknown peer action');
}
