# Dispatch to a remote device

Alfred uses ordinary OpenSSH between the controller and a named worker. Install Alfred on both machines. Each end owns a private SQLite database. The worker selects the executable, workspace and sandbox from its local configuration.

## Set up the worker

Use the default install prefix on the worker. Create a dedicated workspace and save the configuration in `~/.config/alfred/worker.json`. Set the paths for the worker account.

```json
{"targets":{"review":{"kind":"codex","executable":"/home/operator/.local/bin/codex","cwd":"/home/operator/work/review","sandbox":"read-only"}}}
```

The Codex target uses the worker's existing login, starts a session per assignment, and captures its final answer and session ID. The default sandbox is `read-only`. The operator can configure `workspace-write` for a specific target. A `command` target specifies an absolute `cwd` and a fixed `argv`. It reads a JSON object with `scope`, `id`, `target` and `text` from stdin and prints `{"result":"…"}` to stdout. A target can set `timeout_ms` between one second and one hour.

Run `~/.local/bin/alfred worker run` every 15–60 seconds under the worker account, for example with a macOS LaunchAgent or a Linux user systemd timer. Use the absolute path in the service. A macOS agent can set `ProgramArguments` to `["/Users/operator/.local/bin/alfred","worker","run"]`, `RunAtLoad` to true and `StartInterval` to 15. The SSH receiver accepts assignments while another is running. A process lock serializes execution. An admitted job continues across a network disconnect. A worker process that stops mid-run leaves an `uncertain` outcome for review.

## Set up the controller

Save `~/.config/alfred/peers.json` on the controller. Use a Tailscale name, MagicDNS FQDN or peer IP. An optional `node_id` pins the stable node ID reported by `tailscale status --json`. Alfred connects to the IP in the tailnet status. Verify the SSH host key for that IP and configure noninteractive SSH login.

```json
{"peers":{"laptop":{"tailnet":"review-laptop","user":"operator"}}}
```

A conventional SSH entry uses `{"ssh":"my-ssh-alias"}` and reports its location as `ssh`. A Tailscale entry reports `tailnet`. The controller reports `local`. SSH retains strict host-key verification and disables agent forwarding.

```sh
alfred peer list
alfred peer info laptop
printf '%s' 'Summarize the review workspace.' | alfred peer dispatch laptop review task-104
alfred peer status laptop task-104
alfred peer jobs laptop
alfred peer sync
```

The default CLI scope is `cli`. Use the same `--scope`, device, target, task ID and text on retry. The controller saves the request before connecting. The worker deduplicates it even when its reply was lost. Config changes never move queued assignments to a different configured endpoint.

| Field | Meaning |
| --- | --- |
| `device.network` | Tailscale reports `online` or `offline`. `unknown` means the controller could not establish current membership or availability. |
| `device.service` | `reachable` confirms an Alfred reply. Host-key, authentication and transport failures have distinct values. Inventory alone reports `not_checked`. |
| `worker.state` | `ready`, `stale` or `never_polled` based on the runner heartbeat. Cached worker information carries `evidence: last_known`. |
| `assignment.delivery` | `waiting_for_connection` is stored on the controller. With `awaiting_receipt`, the worker may already have accepted it. `accepted` has a verified remote receipt. `rejected` includes a reason. |
| `assignment.remote_state` | `queued`, `running`, `succeeded`, `failed` or `uncertain`. On disconnect, cached state carries `last_known` and the original `confirmed_at`. |

Schedule `alfred peer sync` on a standalone controller. The DSH integration runs it every 15 seconds while its host is active. An offline device retains its assignments.

Observation, heartbeat and confirmation times in controller output use UTC ISO 8601 timestamps.

## Connect a DSH butler

Add an entry to the desktop or web profile's `cordis.patch.yml` using the controller's absolute install path and the exact DSH sessions authorized to dispatch.

```yaml
- insert:
    - id: alfred-peers
      name: /home/operator/.local/share/alfred/current/package/integrations/dsh.mjs
      config:
        ownerSessions:
          - session-your-butler-id
```

The native `alfred_peer` tool supports `list`, `info`, `dispatch`, `jobs` and `status`. Each butler uses its DSH session ID as the assignment scope. With Tasks & Sessions, use the business task ID and record the device and native session ID on the task. The remote session's result is available through Alfred.

When a butler needs a device or task update, it calls `list` or `info` for device observations and `jobs` or `status` for its assignments. The background worker synchronizes pending deliveries and receipts independently of the conversation.

### Assignment completion notices

Dispatch with the existing DSH business task ID as `task_id`. On the first verified `succeeded`, `failed` or `uncertain` receipt, Alfred posts one internal message to the dispatching session. It includes `peer`, `target`, `task_id`, `scope`, `remote_state`, `result_summary` (up to 500 characters), `remote_session_id`, `confirmed_at` in UTC and `evidence`. A target without a native session returns `null` for its session ID. `evidence: live` describes the authenticated receipt at confirmation time. Use `alfred_peer status` for the complete result and current observation.

An offline worker can finish locally. Its controller records the event when connectivity returns and a sync obtains the receipt. If the worker finished before the dispatch acknowledgment arrived, the first verified terminal receipt also qualifies. Alfred saves the receipt and pending notice in one SQLite transaction. If DSH is offline, the next active host with the matching owner session delivers pending notices. It checks the native session journal before retrying an interrupted delivery. Desktop and Web hosts sharing the controller ledger serialize delivery. Later status, jobs and sync calls reuse the same receipt identity. Enabling the integration covers pending assignments and future dispatches. Historical terminal receipts remain available through explicit queries.

If the owner's `task_manage` tool has a task with that exact ID, Alfred appends a revision-checked receipt note to its description and preserves its business status. A concurrent edit is reread before retrying. With limited space, the note contains the peer, target, state and confirmation time. When the tool or task is absent or the description is full, the internal message carries the result. The owner can use `task_manage update` after reviewing it. The notice lives in the owner conversation. Phone lock-screen delivery depends on a separate notification channel.

Ask “Which devices and workers are ready?”, “Give this task to the laptop's review worker” or “What was the last confirmed result before the laptop disconnected?”.
