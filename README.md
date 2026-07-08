# Agent Monitor

> Mac 桌面 Agent 监控插件 —— 常驻桌面的「Agent 注意力雷达」。
> 当你同时跑多个 Claude Code / Codex / Open Code / Cursor 会话时，一眼看清**谁在等你、谁跑完了、谁报错了**。

配套文档：[PRD.md](PRD.md) · 技术方案：[整体架构](docs/tech-architecture.md) · [Claude Code 采集](docs/tech-collector-claude-code.md) · [多 Provider 采集](docs/tech-collector-providers.md)

---

## 为什么

多 Agent 并行开发时最痛的不是「看不到进度」，而是**注意力被撕碎**：切走做别的事，回来才发现某个 Agent 20 分钟前就卡在权限确认框上、某个早跑完了在空等、某个报错崩了你还不知道。Agent Monitor 把本机所有 Agent 会话的状态收拢到一个桌面悬浮 HUD，需要你时主动提醒。

## 功能

- **统一会话视图**：跨 Agent、跨项目、跨终端，实时展示每个会话的状态 / 当前任务 / 运行时长 / token / 花费。
- **五态状态机**：🟢 运行中 · 🟡 等待确认 · ✅ 完成 · ⚪ 空闲 · 🔴 报错。需注意力的（🟡🔴✅）自动置顶、高亮、脉冲。
- **主动通知**：进入「等待确认 / 报错 / 完成」时发 macOS 通知 + 提示音。
- **点击聚焦**：点会话卡片把对应终端唤到前台；右键在 Finder 里定位其 transcript。
- **成本统计**：按模型定价估算每会话花费，聚合当日总额，附 7 日趋势迷你图。
- **悬浮 HUD**：透明毛玻璃、始终置顶、可拖动，全工作区可见；一键折叠为迷你条。
- **菜单栏角标**：状态栏显示待处理数量，点击开合 HUD。
- **偏好设置**：Provider 开关、通知/声音、置顶/贴桌面层、主题、Idle 阈值、按项目分组等。

## 快速开始

```bash
npm install
npm start
```

启动后 HUD 出现在屏幕右上角。首次建议在「设置 ⚙ → Claude Code Hook」里点**安装 Hook**（见下）。

## Claude Code Hook（让「等待确认」精确）

不装 hook 也能用（靠 transcript + 进程推断状态），但「等待确认」只能靠启发式推断。装上 hook 后，Claude Code 弹权限确认 / 停下 / 报错的**精确时刻**会实时推给 HUD。

- 安装会向 `~/.claude/settings.json` **追加**只读监听 hook（指向 `~/.agent-monitor/bin/am-hook`），**先自动备份、只增不改、可一键卸载**。
- `am-hook` 是零依赖纯 shell 脚本，只把 hook 的 stdin 原样追加为一行 NDJSON，**永远 exit 0，绝不阻塞 Claude 主流程**。

## 支持的 Agent

| Provider | 数据源 | 状态 | 覆盖能力 |
|---|---|---|---|
| **Claude Code** | `~/.claude/projects/**/*.jsonl` + hook 事件 | ✅ 完整（质量承诺） | 全部五态、精确等待、token/成本 |
| **Codex** | `~/.codex/sessions/**/rollout-*.jsonl` | 🅱 Beta | 运行/空闲/完成 + 摘要 |
| **Open Code** | `~/.local/share/opencode/opencode.db` (SQLite) | 🅱 Beta | 运行/空闲 + 标题摘要 |
| **Cursor** | `Cursor/User/globalStorage/state.vscdb` (SQLite) | 🅱 Beta | 运行/空闲/完成（快照，不参与通知）|

> Beta = 依赖非公开的文件/DB 格式，随对应工具版本可能变化，做优雅降级（解析失败静默跳过）。
> 读取 SQLite 用系统 `sqlite3` CLI 只读打开，无原生编译依赖。

## 架构

```
Collector (主进程) ──┬─ ClaudeCodeAdapter  (transcript 增量解析 + hook ndjson)
                     ├─ CodexAdapter       (rollout jsonl 增量解析)
                     ├─ OpenCodeAdapter    (sqlite3 只读查询)
                     ├─ CursorAdapter      (sqlite3 json_extract + 节流)
                     ├─ stateMachine       (三路信号融合裁决状态)
                     ├─ pricing            (usage → 成本)
                     └─ proc               (进程存活/计数)
        │ IPC 推送
HUD (渲染进程) ── 会话卡片 / 迷你条 / 设置 / 历史 / 趋势图
```

目录：

```
src/main/            主进程
  main.js            入口：装配窗口/托盘/IPC/通知/hook
  window.js          透明置顶 HUD 窗口
  collector/         采集器 + 各 Provider adapter + 状态机 + 进程扫描
  hooks/installer.js Claude Code hook 注入/卸载
  notify.js focus.js store.js pricing.js
src/preload/         安全 IPC 桥
src/renderer/        HUD 界面 (html/css/js)
prototype/           Node/Python 打样与冒烟测试
docs/                技术方案
```

稳态资源占用：单次采集轮询约 **12ms**（claude 增量 2ms + 其余 adapter 缓存/节流），2s 一轮，CPU 占用 <1%。

## 已知限制与 Roadmap

- **点击聚焦终端**为 best-effort：只把终端 App 唤到前台，不定位到具体 tab（iTerm 按 tty 精确定位属后续）。
- **贴桌面层**：Electron 无法真正下沉到壁纸层（kCGDesktopWindowLevel），当前实现为「不抢占顶层」的近似。
- **成本定价**为估算表（`src/main/pricing.js`），非账单依据。
- **Gemini CLI / aider**：Provider 层为可插拔接口（实现 `poll()` 返回统一 session 结构即可接入）。本机未见 Gemini 会话落盘、未使用 aider，缺可验证数据源，暂列 roadmap。
- Windows / Linux 暂不支持。
