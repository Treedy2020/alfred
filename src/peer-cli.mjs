import { checkRequest, maxTaskBytes, peerProtocol, readInput, readPeers, stateFile } from './peer.mjs';
import { PeerController } from './peer-controller.mjs';
import { PeerStore } from './peer-store.mjs';
import { readWorker, receive, runJob } from './peer-worker.mjs';

export const peerHelp = [
  'alfred peer list [--config FILE]                      List configured SSH peers',
  'alfred peer info PEER                                 Show remote targets and worker heartbeat',
  'alfred peer dispatch PEER TARGET TASK_ID [--scope ID] Read the assignment from stdin',
  'alfred peer status PEER TASK_ID | peer jobs PEER      Inspect work in the same --scope (default cli)',
  'alfred peer sync                                     Retry outstanding assignments and refresh receipts',
  'alfred worker receive | worker run [--limit N]         Handle one SSH request or drain N queued tasks',
].join('\n');

export async function peerCli([command, action, ...args], values) {
  const print = value => console.log(JSON.stringify(value));
  if (command === 'peer') {
    if (values.limit !== undefined || values.target !== undefined) throw new Error(peerHelp);
    const peers = readPeers(values.config);
    const controller = new PeerController({ peers, file: values.db });
    try {
      if (action === 'list' && !args.length) { print(await controller.inventory()); return 0; }
      if (action === 'sync' && !args.length) { print(await controller.sync()); return 0; }
      const arity = { info: 1, jobs: 1, status: 2, dispatch: 3 };
      if (!Object.hasOwn(arity, action) || args.length !== arity[action]) throw new Error(peerHelp);
      const [name, targetOrId, id] = args;
      const request = { action, scope: values.scope ?? 'cli', id: targetOrId };
      if (action === 'dispatch') Object.assign(request, { target: targetOrId, id, text: await readInput(process.stdin, maxTaskBytes) });
      print(await controller.operate(name, request));
      return 0;
    } finally { controller.close(); }
  }
  if (!['receive', 'run'].includes(action) || args.length || values.scope !== undefined || values.target !== undefined
    || (action === 'receive' && values.limit !== undefined)) throw new Error(peerHelp);
  const targets = readWorker(values.config);
  const store = new PeerStore(values.db ?? stateFile('peer.sqlite'));
  try {
    if (action === 'run') {
      const report = await store.run(job => runJob(targets, job), Number(values.limit ?? 1));
      if (report.processed || report.busy) print(report);
    } else {
      try {
        // JSON may expand one text character to six bytes on the wire.
        const request = checkRequest(JSON.parse(await readInput(process.stdin, maxTaskBytes * 6 + 4096)));
        print({ protocol: peerProtocol, result: receive(store, targets, request) });
      } catch (error) {
        // A JSON parse error can contain an excerpt of a private assignment.
        const rejected = error instanceof TypeError || error instanceof SyntaxError || [
          'Unknown worker target', 'Task ID already belongs to a different assignment', 'Unknown assignment in this scope',
        ].includes(error.message);
        print({ protocol: peerProtocol, error: rejected ? 'rejected' : 'worker_unavailable',
          message: error instanceof SyntaxError ? 'Invalid JSON request' : rejected ? error.message : 'Worker storage is unavailable' });
      }
    }
    return 0;
  } finally { store.close(); }
}
