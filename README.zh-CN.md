# 阿尔弗雷德（Alfred）

[English](README.md)

DSH 管家和 CLI 可以通过 Tailscale 与 SSH 将任务分派给指定设备。管家能查看本机、组网设备、工作进程和每次分派的状态。断线时保留任务编号、目的设备和最近确认的结果，重连后按同一编号续投。 [组网设备配置与状态说明](docs/peers.md)

Alfred 把不同来源的消息送进本地处理程序，或已有的 Codex、Claude Code 会话。适配器负责获取消息，核心按账号、会话和发送人匹配路由，在 SQLite 中记录待办，并按目标分别确认投递。

使用 Node.js 24+，支持 macOS 和 Linux。核心和 CLI 的运行只依赖 Node.js。

## 一键安装

在 macOS 或 Linux 终端运行以下命令。

```sh
curl -fsSL https://github.com/Treedy2020/alfred/releases/latest/download/install.sh | sh
```

运行 `~/.local/bin/alfred --version` 验证。将 `~/.local/bin` 加入 `PATH` 后即可直接运行 `alfred`。再次执行同一行可升级，配置和收件箱保留。要安装到其他目录，在管道右侧使用 `ALFRED_INSTALL_PREFIX=/绝对路径 sh`。

安装器优先使用已有的 Node.js 24+。缺少兼容版本时，会为 macOS 或 glibc Linux 的 x64、ARM64 下载并校验官方 Node 运行时，放在用户目录。安装过程无需 sudo 或 npm。[版本与安装包](https://github.com/Treedy2020/alfred/releases)

## 先跑通一条链路

在仓库根目录执行以下命令。样例使用两条虚构的钉钉群消息，在离线环境即可运行。

```sh
set -o pipefail
DB=.local/demo.sqlite
CFG=examples/dws/config.json
node examples/dws/source.mjs --profile demo-org:demo-user < examples/dws/events.ndjson |
  node bin/alfred.mjs inject --config "$CFG" --db "$DB"
node bin/alfred.mjs pump --config "$CFG" --db "$DB"
node bin/alfred.mjs status --db "$DB"
```

首次运行会入队两条消息，并在 `.local/drafts/` 写出两份回复草稿。打开任意一份，可查看原始消息和 DWS 的引用回复预览参数。草稿写入完成后，处理程序回传本地投递编号。重复注入同一批数据会得到两条重复记录，后续是否向钉钉发送由操作者决定。

## 接入自己的消息来源

每行输出一个 UTF-8 JSON 对象给 `inject`，或在代码中调用 `inbox.inject(message)`。Webhook 可在事务提交后响应上游。轮询适配器可在整页入队后保存自己的游标，中断后从上次游标重放。长连接适配器可以持续写入 stdin。提供方和账号身份应由适配器从已认证的来源配置中取得。

```json
{"version":1,"provider":"issue-tracker","account_id":"demo-team","channel_id":"triage","message_id":"m-42","sender_id":"u-7","text":"新构建可以验证了。"}
```

`provider`、`account_id`、`channel_id`、`message_id` 均为稳定字符串。可选字段包括发送人 ID 和显示名、话题 ID、被回复消息 ID、毫秒时间戳及附件引用。正文上限为 128 KiB，单行上限为 1 MiB。格式错误会报告行号，后续有效消息继续入队，本次命令最终返回非零。可通过 `npm install /path/to/alfred` 从本地仓库引入库。 [消息 Schema](schema/message-v1.json) · [JavaScript 接入示例](README.md#library-example)

## DWS 实时接入

需使用已登录且提供 `event +listen-im` 的钉钉 Workspace CLI。将样例配置复制为 `examples/dws/live.local.json`，把路由中的账号和会话 ID 改成实际的单账号 profile 和群 openConversationId。下面的 `DWS_PROFILE` 与 `DWS_GROUP` 使用同一组值。 [DWS 安装与登录](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli) · [DWS 事件说明](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/main/skills/mono/references/products/event.md)

```sh
set -o pipefail
dws event +listen-im --profile "$DWS_PROFILE" --kind group --chat-id "$DWS_GROUP" --events message -f ndjson |
  node examples/dws/source.mjs --profile "$DWS_PROFILE" |
  node bin/alfred.mjs inject --config examples/dws/live.local.json --db .local/live.sqlite
```

`DWS_PROFILE` 使用 `corpId:userId`。在 stderr 查看 DWS 的 ready 和错误消息，使用 Ctrl+C 结束前台订阅。在另一个终端运行 `node bin/alfred.mjs pump --config examples/dws/live.local.json --db .local/live.sqlite`，也可让 cron 定时执行。

样例将 `conversation_id` 映射为 `channel_id`，将 `sender_open_dingtalk_id` 映射为 `sender_id`，将 `content` 映射为正文。不同订阅收到同一条消息时，稳定的 `message_id` 用于去重。样例处理消息接收事件；接入前的掉线补读由来源提供。

Alfred 可以接收符合路由的本人消息。DWS 个人事件流会过滤当前账号发出的消息，这个监听样例实际收到的是入站消息。[DWS 监听说明](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/main/skills/multi/dingtalk-event/SKILL.md)

## 路由与处理程序

一条路由精确匹配提供方、账号和渠道，可用 `sender_ids` 限定发送人，也可设置多条路由分发到多个目标。目标名标识持久队列，切换到另一个接收方时应使用新的目标名。`pump` 默认每个目标最多处理 100 条，`--target` 和 `--limit` 可以缩小单次范围。

| 目标 | 接入与回执 |
| --- | --- |
| `command` | 本地配置提供 `argv`。默认从配置文件的目录运行，可以用 `cwd` 指定目录。程序从 stdin 接收一条 `{"delivery_id":42,"message":{…}}`，在处理成功后向 stdout 写入 `{"ack":42}` 并以 0 退出。 |
| `codex` | 配置已有会话的 `session_id`、工作目录 `cwd`、配置目录 `home`，可选 `executable`。通过支持 `queue` 的 CLI 入队，`wake: true` 可尝试唤醒该会话。命令成功代表目标已收件。 |
| `claude` | 配置同样的会话字段。通过 `agents --json` 检查占用，向空闲会话用 `--print --resume` 投递。收件轮关闭工具，并核对成功回执中的 Session ID。建议使用专用接收会话，以避免检查后被其他客户端打开。 |

把样例配置中的 `review` 目标替换为以下对象，并填入自己的会话值，即可向 Codex 投递。

```json
{"kind":"codex","session_id":"00000000-0000-4000-8000-000000000001","cwd":"/path/to/workspace","home":"~/.codex"}
```

命令及参数来自本地配置，消息正文作为 JSON 数据传入。Codex 通过进程参数接收正文，本机进程检查工具可以看到该参数。Claude 和普通命令通过 stdin 收件。

## 中断与重试

入队在同一个事务中记录所有匹配的目标。去重范围为提供方、账号、渠道、消息 ID 和目标。每个目标按入队顺序处理，收件确认后清除本地正文并保留去重键。投递过程中仍能注入新消息。

目标启动前不可用时，记录保持 `pending`，可再次运行 `pump`。目标已启动但回执丢失、进程中断或返回错误时，后续投递结果可能不确定。该目标会停在 `uncertain` 记录。先用 `status` 查投递编号，再核对接收端记录。确认已收到后运行 `resolve ID delivered`；确认需重投时运行 `resolve ID retry`，并使用相同的 `--db`。

运行 `npm test` 执行离线测试，`npm pack` 生成可安装包。 [许可证](LICENSE)
