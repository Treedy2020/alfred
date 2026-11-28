import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';

export const peerProtocol = 'alfred-peer/v1';
export const maxTaskBytes = 64 * 1024;
export const maxResultBytes = 32 * 1024;
export const configFile = name => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'alfred', name + '.json');
export const stateFile = name => join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'alfred', name);

export function nameOf(value, field) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value)) {
    throw new TypeError('Invalid ' + field);
  }
  return value;
}

export function taskText(value) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > maxTaskBytes) {
    throw new TypeError('Expected nonempty task text up to 64 KiB');
  }
  return value;
}

export function readSettings(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch { throw new Error('Could not read Alfred configuration: ' + file); }
}

export function readPeers(file = configFile('peers')) {
  const { peers } = readSettings(file);
  if (!peers || typeof peers !== 'object' || Array.isArray(peers)) throw new TypeError('Expected a peers object');
  const entries = new Map();
  for (const [name, spec] of Object.entries(peers)) {
    nameOf(name, 'peer name');
    // ssh receives one trusted OpenSSH alias, hostname or user@host. Never pass caller-supplied flags.
    if (spec?.tailnet !== undefined) {
      if (spec.ssh !== undefined || typeof spec.tailnet !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9.:-]{0,252}$/.test(spec.tailnet)
        || typeof spec.user !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(spec.user)) throw new TypeError('Expected a tailnet device and SSH user for ' + name);
      if (spec.node_id !== undefined) nameOf(spec.node_id, 'Tailscale node ID');
      entries.set(name, { location: 'tailnet', tailnet: spec.tailnet, user: spec.user, ...(spec.node_id && { node_id: spec.node_id }) });
    } else {
      if (typeof spec?.ssh !== 'string' || !/^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9][a-zA-Z0-9.:-]{0,252}$/.test(spec.ssh)) {
        throw new TypeError('Expected an SSH alias, hostname or user@host for ' + name);
      }
      entries.set(name, { location: 'ssh', ssh: spec.ssh });
    }
  }
  return entries;
}

export async function readInput(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > limit) throw new TypeError('Input exceeds the size limit');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function processOutput(executable, args, input, options) {
  return new Promise((resolve, reject) => {
    let inputError;
    const child = execFile(executable, args, { encoding: 'utf8', ...options }, (error, stdout) => {
      if (error || inputError) reject(error || inputError);
      else resolve(stdout);
    });
    child.stdin.on('error', error => { inputError = error; });
    child.stdin.end(input);
  });
}

export function checkRequest(request) {
  if (request?.protocol !== peerProtocol) throw new TypeError('Unsupported Alfred peer protocol');
  const { action, scope, id, target, text } = request;
  if (action === 'info') return { action };
  if (!['jobs', 'status', 'dispatch'].includes(action)) throw new TypeError('Unknown peer action');
  nameOf(scope, 'task scope');
  if (action === 'jobs') return { action, scope };
  nameOf(id, 'task ID');
  if (action === 'status') return { action, scope, id };
  return { action, scope, id, target: nameOf(target, 'worker target'), text: taskText(text) };
}

export function localController() { return { name: hostname(), location: 'local', state: 'online' }; }

export async function tailnetStatus() {
  const executable = ['/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/usr/bin/tailscale'].find(existsSync) || 'tailscale';
  try { return JSON.parse(await processOutput(executable, ['status', '--json'], undefined, { timeout: 4500, maxBuffer: 8 * 1024 * 1024 })); }
  catch { return null; }
}

export function observe(name, spec, tailnet) {
  const device = { name, location: spec.location, network: 'unknown', service: 'not_checked', observed_at: new Date().toISOString() };
  if (spec.location === 'ssh') return { device, destination: spec.ssh };
  if (!tailnet || tailnet.BackendState !== 'Running') return { device: { ...device, reason: tailnet ? 'controller_tailnet_disconnected' : 'tailnet_status_unavailable' } };
  const key = spec.tailnet.toLowerCase().replace(/\.$/, '');
  const match = peer => {
    const fqdn = peer.DNSName?.toLowerCase().replace(/\.$/, '');
    return peer.TailscaleIPs?.includes(key) || fqdn === key || fqdn?.split('.')[0] === key;
  };
  const peers = Object.values(tailnet.Peer ?? {}).filter(match);
  if (tailnet.Self && match(tailnet.Self) && peers.length === 0) {
    return { device: { ...device, location: 'local', network: 'online', reason: 'configured_device_is_controller' } };
  }
  if (peers.length !== 1) return { device: { ...device, reason: 'peer_not_identified' } };
  const peer = peers[0];
  if (spec.node_id && spec.node_id !== peer.ID) return { device: { ...device, reason: 'tailnet_identity_changed' } };
  device.network = peer.Online === true ? 'online' : peer.Online === false ? 'offline' : 'unknown';
  if (peer.LastSeen && !peer.LastSeen.startsWith('0001-')) device.tailnet_last_seen = peer.LastSeen;
  const ip = peer.TailscaleIPs?.[0];
  if (device.network !== 'online' || !ip) return { device };
  return { device, destination: spec.user + '@' + ip };
}

export class PeerError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

export async function contactPeer(destination, request, { signal } = {}) {
  const wire = { ...checkRequest({ ...request, protocol: peerProtocol }), protocol: peerProtocol };
  const args = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ForwardAgent=no',
    '-o', 'ClearAllForwardings=yes', '-o', 'ConnectTimeout=7', '--', destination,
    'exec "$HOME/.local/bin/alfred" worker receive'];
  let response;
  try {
    const output = await processOutput('ssh', args, JSON.stringify(wire), { timeout: 15000, maxBuffer: 512 * 1024, signal });
    response = JSON.parse(output);
    if (response?.protocol !== peerProtocol) throw new Error();
  } catch (error) {
    // Never forward SSH stderr or JSON parser excerpts to an agent.
    const detail = error.message || '';
    const kind = /host key verification failed|host identification has changed|no .*host key is known/i.test(detail) ? 'host_key_error'
      : /permission denied.*publickey|authentication failed/i.test(detail) ? 'ssh_auth_error'
      : /connection (?:timed out|refused)|no route to host|operation timed out|could not resolve hostname/i.test(detail) ? 'unreachable'
      : error.code === 126 || error.code === 127 ? 'worker_unavailable'
      : error.code === 'ENOENT' ? 'ssh_client_unavailable'
      : 'no_verified_reply';
    throw new PeerError(kind, 'No verified reply from the configured SSH worker');
  }
  if (response.error) throw new PeerError(response.error === 'rejected' ? 'rejected' : 'worker_unavailable', String(response.message).slice(0, 300));
  const result = response.result;
  if (!result || typeof result !== 'object' || (wire.id && (wire.id !== result.id || wire.scope !== result.scope))
    || (wire.target && wire.target !== result.target)) throw new PeerError('invalid_receipt', 'Peer returned a mismatched receipt');
  if (wire.action === 'info' && (!Array.isArray(result.targets) || !['ready','stale','never_polled'].includes(result.state))) {
    throw new PeerError('invalid_receipt', 'Peer returned invalid worker information');
  }
  return result;
}
