# 技术方案：Claude Code 采集器（Collector）

> 配套文档：[../PRD.md](../PRD.md) · [多 Provider 采集](tech-collector-providers.md) · [整体架构](tech-architecture.md)
> 版本：v0.1
> 日期：2026-07-08
> 范围：Provider = Claude Code 的数据采集、状态机判定、Hook 注入/回滚。
> 说明：本文字段全部基于**本机实测**（`~/.claude` v2.x）校准，非文档臆测。

> ⚠️ **实现更新（2026-07-08）**：技术栈已由 Tauri → **Electron**（原因见[架构文档 §0](tech-architecture.md)）。本文采集设计（三路信号 / 状态机 / hook）**与语言无关、完全沿用**；下文出现的 Rust crate 与类型只作设计示意，实际实现为 Node 对应物：`notify`→`fs` 增量读、`sysinfo`/`libproc`→`pgrep`/`lsof`、Rust `struct`→普通对象。

---

## 0. 一句话架构

> **Hook 推送定"事件时刻"（等输入 / 停下），Transcript 监听补"内容与用量"（摘要 / token），Process 扫描兜"存活与退出"（Error / 消失）。三路信号汇入状态机，产出统一的 `Session` 视图。**

```
                         ┌──────────────────────────────┐
 Claude Code 进程 ──hook──▶  ~/.agent-monitor/            │
        │                    hook-events.ndjson  ─watch─┐ │
        │ 写 transcript                                 │ │
        ▼                                               ▼ ▼
 ~/.claude/projects/<enc>/<sid>.jsonl ─watch──▶  ┌──────────────┐
        │                                        │  Collector    │
 ps 扫描 claude 进程 ──────poll──────────────────▶│ (Rust 后端)   │
                                                 │  · 三路归并   │
                                                 │  · 状态机     │
                                                 │  · Session 表 │
                                                 └──────┬───────┘
                                                        │ IPC/事件
                                                        ▼
                                                   UI (悬浮 HUD)
```

三路的**职责边界（不重叠）**：

| 信号源 | 唯一负责回答 | 时延 | 可靠性 |
|---|---|---|---|
| **Hook** | "现在进入了什么**状态时刻**"（Waiting / Done） | 实时(<100ms) | 高，但需用户装 hook；App 没开时靠 ndjson 补读 |
| **Transcript** | "在做什么（摘要）+ 花了多少（token）+ 最近活动时间" | 秒级（文件写入后） | 高，文件一定存在 |
| **Process** | "进程还活着吗 / 崩了吗 / cwd 是哪" | 轮询（2~5s） | 中，靠启发式 |

即使用户**完全不装 hook**，Transcript + Process 也能给出 Working / Idle / Done（降级），只是 Waiting（等确认）不够灵敏。Hook 是"锦上添花的精确层"。

---

## 1. 统一数据模型

Collector 对外只暴露 `Session`；三路信号在内部归并。主键是 **`session_id`**。

```rust
struct Session {
    // —— 身份 ——
    provider: Provider,          // ClaudeCode
    session_id: String,          // transcript 文件名 / hook.session_id（同一个值）
    cwd: PathBuf,                // 项目目录
    project_name: String,        // cwd.file_name()，UI 显示
    git_branch: Option<String>,

    // —— 状态 ——
    status: Status,              // Working | Waiting | Done | Idle | Error
    attention: bool,             // status ∈ {Waiting, Error} || 刚 Done
    waiting_reason: Option<String>, // "permission_prompt" | "idle_prompt" | ...
    summary: String,             // 当前任务摘要（见 §3.4）

    // —— 进程 ——
    pid: Option<u32>,
    alive: bool,

    // —— 时间 ——
    started_at: DateTime,
    last_activity_at: DateTime,  // transcript 最后一行 timestamp
    last_event_at: DateTime,     // 任一信号最近更新

    // —— 用量（v1.1）——
    usage: Usage,                // 累计 input/output/cache tokens
    model: Option<String>,       // "claude-opus-4-8"
    cost_usd: f64,               // 由 usage × 定价表算出

    // —— 溯源 ——
    transcript_path: PathBuf,
}

enum Status { Working, Waiting, Done, Idle, Error }

// 每一路信号都产出这个内部事件，喂给状态机
enum Signal {
    Hook { session_id, event: HookEvent, cwd, transcript_path, at },
    Transcript { session_id, kind: TranscriptKind, at, usage_delta, model, summary },
    Process { pid, cwd, alive, at },
}
```

---

## 2. Hook 层（精确的"状态时刻"）

### 2.1 订阅的事件（与 `src/main/hooks/installer.js` 的 `INJECT` 一致）

只订阅"状态时刻"类事件；不订阅 PreToolUse/PostToolUse（太频繁，会把 ndjson 撑爆，"在做什么"由 transcript 负责）。

| Hook 事件 | matcher | 触发时机 | 映射到 |
|---|---|---|---|
| **Notification** | `permission_prompt` | 弹出权限确认 | **Waiting** |
| **Notification** | `agent_needs_input` | 后台会话等待输入 | **Waiting** |
| **Notification** | `elicitation_dialog` | MCP 表单需用户填写 | **Waiting** |
| **Notification** | `idle_prompt` | 回复完等你下条 prompt | **Done** |
| **Notification** | `agent_completed` | 后台会话完成/失败 | **Done** |
| **Stop** | `` (空=全部) | 每次回复结束 | **Done**（需查 `stop_hook_active`，见 §2.4）|
| **StopFailure** | `` | 因 API 错误中断 | **Error** |
| **SessionStart** | `` | 会话开始/恢复 | 建 Session |

> Notification 用具体 matcher 而非空匹配，逐类精确捕获；解析层（`claudeCode.js`）按 `notification_type` 分类到 waiting/done。

### 2.2 Hook stdin 的真实 schema —— **snake_case！**

> ⚠️ 关键坑：**Hook 输入是 snake_case，与 transcript 的 camelCase 完全不同**。

Notification（等输入）：
```json
{
  "session_id": "abc123",
  "hook_event_name": "Notification",
  "cwd": "/Users/yx.zeng/Desktop/demo-workspace/agent-monitor",
  "permission_mode": "default",
  "transcript_path": "/Users/yx.zeng/.claude/projects/.../abc123.jsonl",
  "notification_type": "permission_prompt"
}
```

Stop（停下）：
```json
{
  "session_id": "abc123",
  "hook_event_name": "Stop",
  "cwd": "/Users/yx.zeng/...",
  "transcript_path": "/Users/yx.zeng/.claude/projects/.../abc123.jsonl",
  "stop_hook_active": false
}
```

四个通用字段一定有：`session_id` / `hook_event_name` / `cwd` / `transcript_path`。**这意味着 hook 自己就告诉了我们 transcript 文件在哪** → transcript 层无需再猜路径。

### 2.3 事件送达 App：ndjson 事件文件（零依赖、可离线补读）

不做 socket（App 没开就丢事件）。让 hook 把 stdin **原样追加一行**到事件文件，App 用 file-watcher tail：

- App 在运行 → watcher 实时读到 → 秒级更新。
- App 没运行 → 事件堆在文件里 → App 启动后从上次 offset 补读，不丢状态。

安装的小脚本 `~/.agent-monitor/bin/am-hook`（**不依赖 jq**，纯 shell）：
```bash
#!/bin/sh
# 读 hook 的 stdin JSON，包一层 received_at 后追加为一行 NDJSON
DIR="$HOME/.agent-monitor"
mkdir -p "$DIR"
IN=$(cat)
TS=$(date -u +%Y-%m-%dT%H:%M:%SZ)
# 用 printf 拼装，避免依赖 jq；App 端再解析内层 JSON
printf '{"received_at":"%s","payload":%s}\n' "$TS" "$IN" >> "$DIR/hook-events.ndjson"
```
> 每条 hook 触发耗时 ≈ 一次 `date` + 一次 append，对 Claude Code 主流程零感知。文件按天轮转 / 达到阈值截断，避免无限增长。

### 2.4 Stop 的防死循环（必须）

Stop hook 若返回非 0 / block 会让 Claude 继续，可能死循环。我们是**纯观测**，脚本永远 `exit 0`、绝不 block。且判定层要注意：`stop_hook_active: true` 表示这是连续第 N 次 Stop，**只在 `false` 时才当作一次真正的"停下"**，避免重复提醒。

### 2.5 注入进 settings.json 的片段

命令统一指向 `$HOME/.agent-monitor/bin/am-hook`（据此判重/幂等/卸载）。实际注入 8 条（Notification 5 个 matcher + Stop + StopFailure + SessionStart）：

```json
{
  "hooks": {
    "Notification": [
      { "matcher": "permission_prompt",  "hooks": [{ "type": "command", "command": "$HOME/.agent-monitor/bin/am-hook", "timeout": 5 }] },
      { "matcher": "agent_needs_input",  "hooks": [{ "type": "command", "command": "$HOME/.agent-monitor/bin/am-hook", "timeout": 5 }] },
      { "matcher": "elicitation_dialog", "hooks": [{ "type": "command", "command": "$HOME/.agent-monitor/bin/am-hook", "timeout": 5 }] },
      { "matcher": "idle_prompt",        "hooks": [{ "type": "command", "command": "$HOME/.agent-monitor/bin/am-hook", "timeout": 5 }] },
      { "matcher": "agent_completed",    "hooks": [{ "type": "command", "command": "$HOME/.agent-monitor/bin/am-hook", "timeout": 5 }] }
    ],
    "Stop":         [{ "matcher": "", "hooks": [{ "type": "command", "command": "$HOME/.agent-monitor/bin/am-hook", "timeout": 5 }] }],
    "StopFailure":  [{ "matcher": "", "hooks": [{ "type": "command", "command": "$HOME/.agent-monitor/bin/am-hook", "timeout": 5 }] }],
    "SessionStart": [{ "matcher": "", "hooks": [{ "type": "command", "command": "$HOME/.agent-monitor/bin/am-hook", "timeout": 5 }] }]
  }
}
```

---

## 3. Transcript 层（内容 + 用量 + 活动时间）

### 3.1 文件发现

- 目录：`~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`
- **编码规则**（实测）：把 cwd 里的 `/` 等非字母数字替换为 `-`。例：
  `/Users/yx.zeng/Desktop/demo-workspace/agent-monitor`
  → `-Users-yx-zeng-Desktop-demo-workspace-agent-monitor`
- 优先信任 hook 给的 `transcript_path`（绝对路径，最准）；无 hook 时用 file-watcher 监听整个 `~/.claude/projects/**/*.jsonl` 的新增与追加。

### 3.2 增量读取

对每个活跃文件记录已读 byte offset，`notify` 触发写事件后从 offset seek 到文件尾，按行解析新增 JSON（NDJSON）。避免整文件重读。文件可能被 rename/rotate → 监听 create/rename 事件重建 offset。

### 3.3 真实字段结构（**camelCase**，本机实测）

顶层每行有 `type`，实测取值：`user` / `assistant` / `attachment` / `queue-operation` / `last-prompt` / `system`。

公共元字段（camelCase）：`sessionId` `cwd` `gitBranch` `version` `timestamp`(ISO8601 带毫秒 Z) `uuid` `parentUuid` `userType` `isSidechain` `permissionMode` `requestId`。

`assistant` 行：
```jsonc
{
  "type": "assistant",
  "sessionId": "ca4607ab-...",
  "cwd": "/Users/yx.zeng/...",
  "gitBranch": "main",
  "timestamp": "2026-07-07T16:40:12.458Z",
  "message": {
    "role": "assistant",
    "model": "claude-opus-4-8",           // ← 定价用
    "content": [ { "type": "thinking" | "text" | "tool_use", ... } ],
    "stop_reason": "...",
    "usage": {                             // ← 用量，实测为真实值
      "input_tokens": 14842,
      "cache_creation_input_tokens": 2801,
      "cache_read_input_tokens": 21370,
      "output_tokens": 8097,
      "service_tier": "standard"
    }
  }
}
```
> ⚠️ 网传"input_tokens 恒为占位符不准"在当前版本（opus-4-8）**不成立**，实测为真实值。但**流式写入过程中**同一条消息可能被追加/更新，取该 `requestId` 的**最终值**为准，不要把中间态累加。成本统计（v1.1）以每条 assistant 的 usage 逐条累加。

`user` 行：`message.content` 可能是**字符串**（纯文本 prompt）或数组（含 tool_result 等）。判定要两种都处理。

`last-prompt` 行：含 `lastPrompt` 字段 → **直接拿来做"当前任务摘要"**，比自己截取 user 文本更准。

### 3.4 任务摘要提取（优先级）

1. 最近一条 `last-prompt.lastPrompt`（最能代表"当前在干的任务"）；
2. 否则最近一条 `user` 的纯文本 content（截断 ~60 字）；
3. 忽略 tool_result / thinking / attachment 噪声。

### 3.5 活动时间与用量

- `last_activity_at` = 该文件最后一行的 `timestamp`。
- `usage` = 累加所有 `assistant.message.usage`（按 requestId 去重），乘 `model` 对应定价表 → `cost_usd`。

---

## 4. Process 层（存活 / 退出 / cwd 兜底）

- 每 2~5s 用 `sysinfo`（Rust crate，免 fork ps）枚举进程，筛 `claude`。
- 读每个 pid 的 cwd（macOS 可用 `libproc` / `lsof -p`），与 Session 的 cwd 关联。
- 用途：
  - 进程在、transcript 长时间无更新 → 佐证 Idle 而非 Error。
  - 进程**消失**且最后不是正常 Done → 疑似 **Error/异常退出**。
  - 无 hook 场景下，进程出现 = 会话开始的兜底信号。
- 注意：一个 `claude` 进程 ↔ 一个会话不总是 1:1（resume、子进程）。以 `session_id` 为准，pid 仅作存活参考。

---

## 5. 状态机判定规则（三路归并的核心）

按**信号优先级**裁决；同一 session 的最新裁决即当前 `status`。阈值可配。

> 阈值来自 `stateMachine.js` 的 `DEFAULT_CFG`：`activeSec=60` · `idleSec=300` · `doneSettleSec=20` · `hookFreshSec=900`。

| 当前判定 | 触发条件（按优先级从上到下） |
|---|---|
| **Error** 🔴 | 收到 fresh hook `StopFailure`；或进程消失且上一个非 Done 状态（保守：最后角色非 user 且静默 < `idleSec`）|
| **Waiting** 🟡 | 收到 fresh Notification(`permission_prompt` / `agent_needs_input` / `elicitation_dialog`)，且其后无更新活动覆盖 |
| **Done** ✅ | 收到 fresh Stop(`stop_hook_active=false`) 或 Notification(`idle_prompt` / `agent_completed`)，且其后无新活动；**或**无 hook 时的降级推断（见下）|
| **Working** 🟢 | transcript 在近 `activeSec`(60s) 内有新行 |
| **Idle** ⚪ | 超过 `idleSec`(5min) 无任何新行 |

归并要点：
- **Hook 信号 > Transcript 推断**：hook 明确说 Waiting，就是 Waiting，哪怕文件刚有写入。hook 事件仅在 `hookFreshSec`(900s) 内有效。
- **Done 与 Working 的竞争（防抖）**：hook 说 Done/Waiting 后，若 transcript 又出现更新（`lastActivityAt` 晚于 hook 时刻约 >1.5s）→ 视为继续干活，该 hook 判定被活动覆盖，回到 Working。
- **无 hook 降级推断**：无 fresh hook 时，"最后一条是 assistant 且非 tool_use、静默 > `doneSettleSec`(20s)"判为 **Done（inferred）**。**不再推断 Waiting** —— 无 hook 无法区分"等确认"与"已完成"，一律按 inferred Done 保守处理，UI 标"推断"（`?`）。
- **attention 通知**：进入 Waiting / Error / **真实 Done（hook 来源）** 各通知一次（按 key 去重）；**inferred Done 不通知**，避免历史/推断误报。

---

## 6. Hook 注入 / 回滚脚本设计（安全第一）

修改用户 `~/.claude/settings.json` 是敏感操作，必须**透明、幂等、可一键还原**。

### 原则
1. **先备份**：写入前拷贝到 `~/.agent-monitor/backups/settings.<ISO时间>.json`。
2. **只增不改**：仅向 `hooks.Notification/Stop/SessionStart` 数组**追加**我们的条目，绝不动用户已有的 hook / 其他配置。
3. **可识别 + 幂等**：我们注入的每条 command 统一指向 `$HOME/.agent-monitor/bin/am-hook`，据此判重；重复安装先移除旧的再加，保证不叠加。
4. **原子写**：写临时文件 → `rename` 覆盖，避免半截文件损坏 settings。
5. **一键卸载**：按标记精确删除我们的条目，其余原样保留；顺带保留备份可回滚。
6. **UI 授权**：安装/卸载都在设置页里显式按钮，并展示 diff 让用户确认。

### 安装伪代码
```
backup(settings.json)
cfg = read_json(settings.json)              // 不存在则 {}
for (event, matcher) in [(Notification,permission_prompt),
                         (Notification,idle_prompt),
                         (Stop,""), (SessionStart,"")]:
    arr = cfg.hooks[event] ||= []
    arr.remove_where(entry contains our am-hook)   // 幂等
    arr.push({ matcher, hooks:[{type:"command", command:"$HOME/.agent-monitor/bin/am-hook"}] })
atomic_write(settings.json, cfg)
install_script("$HOME/.agent-monitor/bin/am-hook")  // chmod +x
```
### 卸载
```
cfg = read_json(settings.json)
for each hooks[event]: remove entries whose command references am-hook
prune empty arrays
atomic_write(settings.json, cfg)
```
> 卸载不删 `hook-events.ndjson` / 备份，方便排查。

---

## 7. 点击聚焦 → 打开承载会话的宿主软件

用户的 agent 会话可能跑在不同宿主里：**Claude 桌面端 / VSCode 集成终端 / Codex 应用 / iTerm / Terminal**。点击会话应激活对应的那个软件。

- collector 用 `proc.js` 的 `procList` 取每个 claude 进程的 `pid / cwd / tty`，并**追溯父进程链**得到宿主 App（可执行路径里的 `*.app`，如 `Claude` / `Visual Studio Code` / `iTerm` / `Terminal`）。
- 匹配规则：**cwd 精确相等**，或**会话 cwd 位于某进程 cwd 之下**（项目根启动、会话在子目录），把宿主 App + tty 附到 session（同 cwd 多会话取最深匹配）。`entrypoint=claude-desktop` 的会话即使匹配不到进程，也兜底为宿主 `Claude`。
- 点击时（`focus.js`）：
  1. 宿主是 **iTerm/Terminal** 且有 tty → `osascript` 按 tty 定位到具体 tab 并激活；
  2. 否则 → `open -a <宿主App>` 激活该软件（Claude 桌面端 / VSCode 等；无法定位到具体窗口时激活 App 即满足需求）；
  3. 追不到宿主 → 按 provider 默认（codex→Codex、cursor→Cursor）；
  4. 仍不行 → Finder 揭示项目目录。**绝不弹无关的空终端。**

> 实测：`agent-monitor`(claude-desktop)→`Claude`、`editor`(VSCode 终端)→`Visual Studio Code`、iTerm 会话→按 tty 定位 tab。

---

## 8. 边界情况与风险

| 场景 | 处理 |
|---|---|
| 同一项目多个并发会话 | 以 `session_id` 区分，UI 显示同 project 多卡片 |
| `--resume` 恢复旧会话 | 追加写入原 `<sid>.jsonl`，offset 继续；进程 pid 变了无妨 |
| PreCompact/压缩 | transcript 出现 system/compact 行，忽略即可，不误判 Error |
| 巨大 transcript 文件 | 只做 offset 增量读；首次加载只回溯尾部 N 行建摘要 |
| 用户没装 jq / node | am-hook 与解析全用 Rust / 纯 shell，零外部依赖 |
| 隐私 | 仅本机读写；摘要可在设置里关闭；不外传 |
| Claude Code 升级改格式 | 解析做容错（字段缺失不崩）；type/字段用白名单，未知 type 跳过 |
| ndjson 无限增长 | 按天轮转 + App 消费后可截断到最近 offset |

---

## 9. 落地顺序（对应 PRD 里程碑）

1. **M1**：Transcript 层 + Process 层 → 先跑出 Working/Idle/Done/Error（无需 hook）。
2. **M2**：加 Hook 层（am-hook + ndjson watcher）→ 精确 Waiting + 即时通知；做安装/卸载 UI。
3. **v1.1（M4）**：usage 累加 + 定价表 → 成本统计。

### M1 最小验证脚本（可先用 Python 打样，再移植 Rust）
> 目的：证明"只靠 transcript 就能实时算出每个会话的状态和摘要"。监听 `~/.claude/projects/**/*.jsonl`，对每个 sid 维护 last_activity/summary，按 §5 阈值输出 status。跑通后再用 Rust `notify` + `sysinfo` 重写为常驻 Collector。
