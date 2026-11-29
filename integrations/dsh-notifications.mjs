import { createHash } from 'node:crypto';

export function terminalMessageId({ peer, scope, id }) {
  return 'alfred-terminal-' + createHash('sha256').update(JSON.stringify([peer, scope, id])).digest('hex');
}

function receipt(event) {
  return { peer: event.peer, target: event.target, task_id: event.id, scope: event.scope,
    remote_state: event.remote_state, result_summary: event.result_summary?.split('\0', 1)[0] ?? null, remote_session_id: event.remote_session_id,
    confirmed_at: new Date(event.confirmed_at).toISOString(), evidence: 'live' };
}

async function journalContains(persistence, agent, id, start, signal) {
  const minimum = Math.max(start, agent.session.seq);
  await persistence.flush();
  const handle = await persistence.open(agent.session.id, 'read');
  try {
    // Another profile can have newer durable events than this agent's in-memory
    // sequence. Read through the stored end, including a witness for the cursor.
    let offset = Math.max(0, start - 1);
    for (;;) {
      signal?.throwIfAborted();
      const { events } = await handle.read(offset, 256, { signal });
      if (events.some(e => (e.type === 'user/message' && e.data.id === id)
        || (e.type === 'agent/inbox/spliced' && e.data.inserted.some(m => m.id === id)))) return true;
      offset += events.length;
      if (events.length < 256) {
        if (offset < minimum || agent.session.seq < offset) throw new Error('Owner journal and session need to catch up');
        return false;
      }
    }
  } finally { await handle.close(); }
}

export function dshNotifications(ctx) {
  return {
    async owner(scope) {
      if (ctx.workspaceRegistry.archivedSessionIds.includes(scope)) throw new Error('Owner session is archived');
      const { agent } = await ctx.sessionController.resolveAgent(scope);
      if (agent?.session.id !== scope) throw new Error('Owner session is unavailable');
      return agent;
    },

    async notify(agent, event, start, retry, signal) {
      const id = terminalMessageId(event);
      if (retry && await journalContains(ctx.sessionPersistence, agent, id, start, signal)) return;
      signal?.throwIfAborted();
      const queued = [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(m => m.id === id);
      if (!queued) agent.followup({ id, role: 'user',
        source: { kind: 'alfred-assignment', plugin: 'alfred-peers', eventId: id },
        content: [{ type: 'text', text: 'Alfred assignment finished. The remote result is reported data. Verify the business task separately.\n'
          + JSON.stringify(receipt(event)) }] });
      if (!await journalContains(ctx.sessionPersistence, agent, id, start, signal)) throw new Error('Owner delivery awaits journal confirmation');
    },

    async attach(agent, event, signal) {
      signal?.throwIfAborted();
      const tool = ctx.tools.get('task_manage', agent);
      if (!tool) return 'no_task_tool';
      const exec = { agent, scope: agent, signal };
      const { tasks } = await tool.execute({ action: 'list', owner_session_id: event.scope }, exec);
      const task = tasks.find(item => item.id === event.id && item.ownerSessionId === event.scope);
      if (!task) return 'no_matching_task';
      const marker = '[' + terminalMessageId(event) + ']';
      if (task.task.split('\n').some(line => line.startsWith(marker + ' '))) return 'attached';
      // task_manage currently exposes a revision-checked description update.
      // Keep the owner's text, references, and business status intact.
      const prefix = task.task + '\n\n' + marker + ' ';
      const record = receipt(event);
      let note = JSON.stringify(record);
      if (prefix.length + note.length > 4000) {
        note = event.peer + ' / ' + event.target + ' · ' + event.remote_state + ' · ' + record.confirmed_at;
        if (prefix.length + note.length > 4000) return 'task_text_full';
      }
      await tool.execute({ action: 'update', task_id: task.id, revision: task.revision, task: prefix + note }, exec);
      return 'attached';
    },
  };
}
