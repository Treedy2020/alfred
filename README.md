# Alfred

[简体中文](README.zh-CN.md)

Send messages from a channel you control to a local handler or an existing Codex or Claude Code session. A source adapter supplies a message ID, conversation and text. Alfred matches configured routes, records deliveries in SQLite and waits for a receipt from each destination.

Node.js 24 or later on macOS or Linux. The library and CLI have zero runtime package dependencies.

Alfred also dispatches work from a DSH butler or the CLI to named devices over Tailscale and SSH. The butler sees the local controller, remote device availability, worker heartbeat and last confirmed execution result. Each assignment keeps its destination across disconnects. [Configure a remote worker](docs/peers.md)

## Install

```sh
curl -fsSL https://github.com/Treedy2020/alfred/releases/latest/download/install.sh | sh
```

Run `~/.local/bin/alfred --version` to verify. Add `~/.local/bin` to your `PATH` to run `alfred` by name. Run the command again to upgrade while preserving your configuration and inbox. To choose another prefix, use `ALFRED_INSTALL_PREFIX=/absolute/path sh` on the right side of the pipe.

The installer uses an existing Node.js 24+ with SQLite when available. Otherwise it downloads and verifies the official Node runtime for x64 or ARM64 on macOS or glibc Linux. It installs under your user account without sudo or npm. [Release downloads](https://github.com/Treedy2020/alfred/releases)

## Try a complete delivery

From the repository root, run the following with the included fictional DingTalk events. The sample works offline with Node alone.

```sh
set -o pipefail
DB=.local/demo.sqlite
CFG=examples/dws/config.json
node examples/dws/source.mjs --profile demo-org:demo-user < examples/dws/events.ndjson |
  node bin/alfred.mjs inject --config "$CFG" --db "$DB"
node bin/alfred.mjs pump --config "$CFG" --db "$DB"
node bin/alfred.mjs status --db "$DB"
```

The first run queues two messages and writes two JSON drafts in `.local/drafts/`. Each draft includes the original message and a DWS quote-reply preview with the original conversation and message IDs. Replaying the input reports two duplicates. The example acknowledges each local write and leaves sending to the operator.

## Connect a source

A source emits one UTF-8 JSON object per line to `inject`, or calls `inbox.inject(message)` directly. A webhook can acknowledge its caller after the insert commits. A poller can advance its own cursor after committing a page and replay that page after an interruption. A stream can feed stdin continuously. The adapter obtains provider and account identity from its authenticated source configuration.

```json
{"version":1,"provider":"issue-tracker","account_id":"demo-team","channel_id":"triage","message_id":"m-42","sender_id":"u-7","text":"The new build is ready."}
```

IDs are opaque strings. The optional fields `sender`, `sender_id`, `thread_id`, `reply_to_id`, `timestamp_ms` and `attachments` carry display, routing and context information. Attachment references contain a type and optional ID and name. The normalizer selects declared fields. Text is limited to 128 KiB and an input line to 1 MiB. Invalid lines are reported by line number, later valid records are still ingested, and the CLI exits with a failure status. [Message schema](schema/message-v1.json)

### Library example

```js
import { openInbox } from 'alfred-inbox';

const inbox = openInbox('./state/inbox.sqlite', [
  { provider: 'issue-tracker', account_id: 'demo-team', channel_id: 'triage', target: 'review' },
]);
try {
  inbox.inject({
    version: 1, provider: 'issue-tracker', account_id: 'demo-team',
    channel_id: 'triage', message_id: 'm-42', text: 'The new build is ready.',
  });
  await inbox.pump('review', async ({ delivery_id, message }) => {
    // Resolve after your destination has accepted this delivery.
    await writeToDestination(delivery_id, message);
  });
} finally {
  inbox.close();
}
```

Install the package from a checkout with `npm install /path/to/alfred` to use the imports above. `writeToDestination` stands for the application's own handler. An application can keep its provider credentials, history reader, cursor strategy and routing policy in its own repository.

### Live DingTalk stream

Use a signed-in DingTalk Workspace CLI with `event +listen-im`. Copy the sample config to `examples/dws/live.local.json`, then replace the sample account and channel with the same profile and group ID used by the listener. The profile identifies one account in one organization. [DWS setup](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli) · [DWS event commands](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/main/skills/mono/references/products/event.md)

```sh
set -o pipefail
dws event +listen-im --profile "$DWS_PROFILE" --kind group --chat-id "$DWS_GROUP" --events message -f ndjson |
  node examples/dws/source.mjs --profile "$DWS_PROFILE" |
  node bin/alfred.mjs inject --config examples/dws/live.local.json --db .local/live.sqlite
```

Set `DWS_PROFILE` to the selected `corpId:userId` and `DWS_GROUP` to the group's openConversationId. DWS writes its subscription readiness and errors to stderr. Stop the foreground pipeline with Ctrl+C. Run `pump` on the live database in a second terminal or from cron. Each pump attempts up to 100 deliveries per target by default.

The example maps `conversation_id` to `channel_id`, `sender_open_dingtalk_id` to `sender_id` and `content` to `text`. A received message needs a stable `message_id` so overlapping subscriptions converge on the same record. Other event types are skipped. Stream availability and replay before local ingestion depend on the source.

Alfred accepts messages authored by the connected account when the route matches. The DWS personal event stream filters the current user's outgoing messages, so this particular listener supplies incoming messages. [DWS listening behavior](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/main/skills/multi/dingtalk-event/SKILL.md)

## Routes and destinations

Each route matches `provider`, `account_id` and `channel_id` exactly. Optional `sender_ids` restricts it to specific senders. Add matching routes to fan out to multiple named targets. Intake emits counts for queued copies, duplicates and unmatched records. A target name identifies a persistent queue. Use a new name when moving to a different recipient.

| Target kind | Configuration and receipt |
| --- | --- |
| `command` | Set `argv` to the executable and its arguments. The working directory defaults to the config file's directory and can be set with `cwd`. The command gets one `{"delivery_id":42,"message":{…}}` on stdin. After accepting it, exit successfully and print one JSON object `{"ack":42}` on stdout. |
| `codex` | Set `session_id`, `cwd` and `home`. Optional `executable` selects a CLI supporting `codex queue`. A successful queue command confirms admission. Optional `wake: true` requests a best-effort resume. |
| `claude` | Set the same session fields. The CLI needs `agents --json` and `--print --resume`. The adapter defers a busy session and sends an intake turn with tools disabled. Success must identify the configured session. Use a dedicated session to avoid another client opening it between the idle check and delivery. |

For example, replace the `review` target in the sample config with the following and supply the values for your existing session.

```json
{"kind":"codex","session_id":"00000000-0000-4000-8000-000000000001","cwd":"/path/to/workspace","home":"~/.codex"}
```

Incoming content is passed as data. The handler command comes from local configuration and runs with an argument vector. Codex receives its queue message through a process argument visible to local process inspection. Claude and command handlers receive the message on stdin.

## Receipts and recovery

SQLite commits all matched targets for an input together. The identity is `(provider, account_id, channel_id, message_id, target)`. Delivery follows local insertion order per target. Successful receipts retain these keys for future replay and remove the stored body. The worker lock allows intake while a handler is running.

If the destination was unavailable before dispatch, the record stays pending. A crash during dispatch, nonzero handler exit or missing acknowledgment can leave the remote effect unknown. The next pump records this as `uncertain` and pauses that target. Check the destination's own record before resolving the delivery. Application handlers can throw `NotDelivered` when they know the destination received nothing.

```sh
alfred status --db .local/live.sqlite
alfred resolve 42 delivered --db .local/live.sqlite
# If the destination did not receive it, use the other resolution.
alfred resolve 42 retry --db .local/live.sqlite
```

Run `npm test` for the offline suite. Run `npm pack` to produce an installable archive. [License](LICENSE)
