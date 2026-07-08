# 技术方案：多 Provider 采集器（Codex / Open Code / Cursor）

> 配套文档：[PRD.md](../PRD.md) · [Claude Code 采集器](tech-collector-claude-code.md) · [整体架构](tech-architecture.md)
> 版本：v0.1
> 日期：2026-07-08
> 范围：Claude Code 之外的三个 Provider 采集。字段全部基于**本机实测**校准。
> 质量分级：Claude Code 做质量承诺；本文三者均为 **Beta**，依赖非公开格式，解析失败静默降级。

---

## 0. 统一契约

每个 adapter 是一个独立类，只需实现一个方法：

```js
poll() -> RawSession[]   // 同步返回当前活跃会话的原始信号
```

`RawSession` 与 Claude Code 完全一致（见 [Claude Code 文档 §1](tech-collector-claude-code.md)），Collector 据此跑同一套状态机与定价。新增 Provider = 新写一个 `poll()`。关键字段：
`provider · sessionId · cwd · projectName · lastActivityAt(ms) · lastRole · lastWasToolUse · summary · usage · model · hook`。

三者都**无 hook**，故精确「等待确认」不可得，靠状态机的 transcript 路径推断（Working/Idle/Done-inferred）。

---

## 1. Codex

- **数据源**：`~/.codex/sessions/YYYY/MM/DD/rollout-<ISO>-<uuid>.jsonl`
- **行结构**（实测）：`{ type, timestamp, payload }`
  - `type ∈ { session_meta, event_msg, response_item, turn_context }`
  - `session_meta.payload` / `turn_context.payload` 含 `cwd`、可能含 `model`
  - `event_msg` / `response_item.payload` 是交互内容
- **辅助索引**：`~/.codex/session_index.jsonl`，行 `{ id, thread_name, updated_at }` → `thread_name` 作摘要首选。
- **sessionId**：从文件名正则提取 uuid：`rollout-.*?-([0-9a-f-]{36})\.jsonl`。

### 采集策略
1. **只扫最近日期目录**：遍历 `YYYY/MM/DD` 目录名排序，取最近 `RECENT_DAYS+2` 个日目录 —— 避免每次 poll 都 stat 全部历史文件（这是稳态性能关键，见架构文档 §7）。
2. **增量读**：每文件记 byte offset，仅解析新增完整行。
3. **摘要**：`thread_name`（来自索引）> `payload` 里递归抽取的首段文本。
4. **cwd**：`session_meta`/`turn_context` 的 `cwd`；缺失则 `projectName` 退化为 uuid 前缀。
5. **进程**：`pgrep codex`。⚠️ 注意 `codex app-server` 常驻，进程存在 ≠ 有活跃会话，故活跃性以 rollout 文件的最后 `timestamp` 为准。

### 能力与限制
- 可得：Working / Idle / Done(inferred) + 摘要 + cwd。
- 不可得：精确 Waiting、token/成本（rollout 未见结构化 usage）。

---

## 2. Open Code

- **数据源**：`~/.local/share/opencode/opencode.db`（SQLite）
- **表结构**（实测 `session` 表）：
  `id · project_id · directory(=cwd) · slug · title(=摘要) · time_created · time_updated · permission · time_archived`
  另有 `message`（含 `data` JSON）、`permission`（按 project_id 记录权限请求）表。

### 采集策略
- 用**系统 `sqlite3` CLI 只读**查询，免原生编译依赖：
  ```
  sqlite3 -json -readonly "file:<db>?mode=ro&immutable=1" \
    "SELECT id,directory,title,time_created,time_updated,permission,time_archived
     FROM session ORDER BY time_updated DESC LIMIT 60;"
  ```
  `immutable=1` 避开 WAL 写锁；`-json` 直接拿结构化结果。
- **时间归一** `normTime`：值 `> 1e12` 视为 ms，否则秒 ×1000。
- 过滤 `time_archived` 非空、`time_updated` 早于活跃窗口者。
- 映射：`directory→cwd`、`title→summary`、`time_updated→lastActivityAt`。
- 查询整体 try/catch，DB 锁或 schema 变化 → 返回空，静默降级。

### 能力与限制
- 可得：Working / Idle + 标题摘要 + cwd。
- 后续可深挖：`permission` 表 → Waiting；`message.data` → token/model。

---

## 3. Cursor

- **数据源**：`~/Library/Application Support/Cursor/User/globalStorage/state.vscdb`（SQLite）
- **存储**：表 `cursorDiskKV`，key 形如 `composerData:<uuid>`，value 是整段会话 JSON。实测本机 652 条。
- **关键字段**（实测）：
  `composerId · status(none|completed|aborted) · generatingBubbleIds(生成中) · createdAt · lastUpdatedAt · isArchived · name · text`

### 采集策略
- **SQL 端抽字段**：value blob 很大（含 `conversationMap` 等），不整取，用 SQLite `json_extract` 在查询里直接提取所需小字段：
  ```
  SELECT json_extract(value,'$.composerId'),
         COALESCE(NULLIF(json_extract(value,'$.name'),''),
                  substr(json_extract(value,'$.text'),1,120)),
         json_extract(value,'$.status'),
         COALESCE(json_extract(value,'$.lastUpdatedAt'),
                  json_extract(value,'$.createdAt')),
         COALESCE(json_extract(value,'$.isArchived'),0),
         COALESCE(json_array_length(value,'$.generatingBubbleIds'),0)
  FROM cursorDiskKV WHERE key LIKE 'composerData:%';
  ```
- **节流**：8s 才真正查一次（Beta，状态是持久化快照、非实时，2s 精度无意义），其余 poll 返回缓存。
- **活跃判定**：`COALESCE(lastUpdatedAt, createdAt)` 作 lastActivityAt，过滤 `isArchived`、超出 3 天窗口者，降序取前 20。
- **状态**：`generatingBubbleIds` 非空 → 强制标为活跃(Working)。
- **不参与通知**：Cursor 状态是快照，故其会话经 Collector 的 inferred 规则天然不触发通知（无 hook → Done/Waiting 均为 inferred，inferred 不通知），避免历史 `completed` 误报。

### 能力与限制
- 可得：Working / Idle / Done + 会话标题摘要。
- 不可得：cwd（composer 未直接存工作目录）、精确实时状态、token/成本。
- 风险最高：格式随 Cursor 版本变化，全流程 try/catch 降级。

---

## 4. 新增 Provider 指引（Gemini CLI / aider 等）

1. 定位数据源（会话文件 / SQLite / 日志），实测字段结构。
2. 写 `adapters/<name>.js` 实现 `poll()` 返回 `RawSession[]`。
3. 在 `collector/index.js` 注册进 `adapters` 与 `enabled`，加进 `PROVIDER_PROC`。
4. UI：`PROV_LABEL`、settings 开关、badge 配色各加一项。

> **Gemini CLI / aider 现状**：本机未见 Gemini 会话落盘、未使用 aider，缺可验证数据源，暂列 roadmap。接口已就绪，补齐即插即用。
