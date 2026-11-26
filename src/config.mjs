import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { identifier } from './message.mjs';
import { commandHandler, isSessionId, sessionHandler } from './targets.mjs';

function location(value, base) {
  if (typeof value !== 'string' || !value || value.includes('\0')) throw new TypeError('Expected a directory path');
  return value.startsWith('~/') ? resolve(homedir(), value.slice(2)) : resolve(base, value);
}

export function readConfig(filename) {
  let config;
  try { config = JSON.parse(readFileSync(filename, 'utf8')); }
  catch { throw new Error('Could not read the configuration as JSON'); }
  if (!config?.targets || typeof config.targets !== 'object' || Array.isArray(config.targets) || !Array.isArray(config.routes)) {
    throw new TypeError('Expected targets and routes');
  }
  const base = dirname(resolve(filename));
  const handlers = new Map();
  for (const [name, spec] of Object.entries(config.targets)) {
    identifier(name, 'target name');
    if (spec?.kind === 'command') {
      if (!Array.isArray(spec.argv) || !spec.argv.length || !spec.argv[0]
          || spec.argv.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw new TypeError('Expected command argv');
      handlers.set(name, commandHandler(spec.argv, location(spec.cwd ?? '.', base)));
    } else if (['codex', 'claude'].includes(spec?.kind)) {
      if (!isSessionId(spec.session_id)) {
        throw new TypeError('Expected a complete session UUID');
      }
      if (spec.wake !== undefined && (typeof spec.wake !== 'boolean' || (spec.wake && spec.kind !== 'codex'))) {
        throw new TypeError('Only Codex can request a wake');
      }
      if (spec.executable !== undefined) identifier(spec.executable, 'target executable');
      handlers.set(name, sessionHandler({
        kind: spec.kind, sessionId: spec.session_id.toLowerCase(), home: location(spec.home, base),
        cwd: location(spec.cwd, base), executable: spec.executable, wake: spec.wake,
      }));
    } else {
      throw new TypeError('Expected command, codex or claude target');
    }
  }
  for (const route of config.routes) {
    if (!handlers.has(route?.target)) throw new TypeError('Route refers to an unknown target');
  }
  return { routes: config.routes, handlers };
}
