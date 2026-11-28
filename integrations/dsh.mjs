import { PeerController } from '../src/peer-controller.mjs';
import { nameOf, readPeers } from '../src/peer.mjs';

export const name = 'alfred-peers';
export const inject = ['tools', 'systemPrompt'];

export function peerTool(controller, sessions) {
  return {
    name: 'alfred_peer',
    description: 'List local controller and named remote devices, inspect a worker, dispatch an authorized task, or check prior assignments. Location, network, service and execution receipts are separate. Offline assignments stay pinned to the selected device.',
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: { type: 'string', enum: ['list', 'info', 'dispatch', 'status', 'jobs'] },
      peer: { type: 'string', description: 'Exact configured device name from list.' },
      target: { type: 'string', description: 'Exact worker target returned by info.' },
      task_id: { type: 'string', description: 'Stable assignment ID, preferably the associated DSH task ID. Reuse it after a disconnect.' },
      text: { type: 'string', description: 'Authorized assignment text. The peer chooses the executable and workspace.' },
    } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    presentCall: args => ({ card: 'generic', title: 'Alfred · ' + args.action, kind: args.action === 'dispatch' ? 'other' : 'read', rawInput: args }),
    async execute(args, exec) {
      const caller = exec?.agent?.session?.id;
      if (!sessions.has(caller)) throw new Error('This DSH Session is not configured to manage Alfred peers');
      exec.signal?.throwIfAborted();
      if (args.action === 'list') return controller.inventory();
      return controller.operate(args.peer, { action: args.action, scope: caller, id: args.task_id, target: args.target, text: args.text }, { signal: exec.signal });
    },
  };
}

export function apply(ctx, config = {}) {
  if (!Array.isArray(config.ownerSessions) || !config.ownerSessions.length) throw new TypeError('Configure the exact ownerSessions allowed to manage Alfred peers');
  const sessions = new Set(config.ownerSessions.map(id => nameOf(id, 'owner session ID')));
  ctx.effect(() => {
    const controller = new PeerController({ peers: readPeers(config.peersFile), file: config.stateFile });
    const stop = new AbortController();
    let pending;
    const sync = () => {
      if (!pending) pending = controller.sync(20, stop.signal).catch(() => {}).finally(() => { pending = undefined; });
    };
    const unregister = ctx.tools.register(peerTool(controller, sessions));
    const unprompt = ctx.systemPrompt.section({ name: 'alfred:peer-dispatch', order: 82,
      text: 'Use alfred_peer list or info to check devices and status or jobs to inspect assignments. For authorized work, dispatch to the selected device using the task_manage ID as the stable task ID. Keep that destination across disconnects. Report cached receipts with confirmed_at and verify the remote result before marking the task complete.' });
    const timer = setInterval(sync, 15000);
    timer.unref();
    sync();
    return () => {
      clearInterval(timer);
      stop.abort();
      unregister();
      unprompt();
      if (pending) void pending.finally(() => controller.close());
      else controller.close();
    };
  });
}
