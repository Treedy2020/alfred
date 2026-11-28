import { PeerController } from '../src/peer-controller.mjs';
import { nameOf, readPeers } from '../src/peer.mjs';

export const name = 'alfred-peers';
export const inject = ['tools', 'systemPrompt'];

export function deviceContext(inventory, assignments) {
  // Only operator-selected device names, lifecycle fields and IDs enter the system prompt.
  // Worker output and third-party task text are retrieved through the tool.
  const devices = inventory.peers.slice(0, 12).map(({ name, location, network, observed_at, last_probe }) =>
    ({ name, location, network, observed_at, last_probe }));
  return 'Alfred device status. Observation times are UTC. Each assignment shows its last confirmed remote state. '
    + JSON.stringify({ controller: inventory.controller, devices, assignments });
}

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
    let pending, snapshot;
    const sync = () => {
      if (!pending) pending = (async () => {
        snapshot = await controller.inventory();
        // The inventory timestamp remains visible even if the worker probe takes longer.
        const report = await controller.sync(20, stop.signal);
        if (report.checked.length) snapshot = await controller.inventory();
      })().catch(() => {}).finally(() => { pending = undefined; });
    };
    const unregister = ctx.tools.register(peerTool(controller, sessions));
    const unprompt = ctx.systemPrompt.section({ name: 'alfred:peer-dispatch', order: 82,
      text: 'Use alfred_peer when the owner asks where a task runs or delegates to a named device. List reports the local DSH controller and the location of each configured peer. Info verifies SSH and the worker heartbeat. For a business task, use its task_manage ID as the stable assignment ID and record the device, worker and returned result on that task. State the selected device and whether it is local or on the tailnet. A waiting_for_connection assignment is stored on this controller; awaiting_receipt means admission is unconfirmed. Only accepted has a remote receipt. Report offline/unknown explicitly and label cached state with confirmed_at. Never silently move assignments to the local device. Use status or jobs to follow up and verify the result before marking the business task complete.' });
    const unstatus = ctx.systemPrompt.context({ name: 'alfred:device-status', order: 83, required: true, interpolate: false, text: context => {
      const caller = context?.agent?.session?.id;
      if (!sessions.has(caller)) return '';
      if (!snapshot) return 'Alfred is checking device state. Use alfred_peer list or info for a current observation.';
      return deviceContext(snapshot, controller.recentAssignments(caller));
    } });
    const timer = setInterval(sync, 15000);
    timer.unref();
    sync();
    return () => {
      clearInterval(timer);
      stop.abort();
      unregister();
      unprompt();
      unstatus();
      if (pending) void pending.finally(() => controller.close());
      else controller.close();
    };
  });
}
