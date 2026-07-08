# 技术方案：整体架构（Electron 实现）

> 配套文档：[PRD.md](../PRD.md) · [Claude Code 采集](tech-collector-claude-code.md) · [多 Provider 采集](tech-collector-providers.md)
> 版本：v0.1
> 日期：2026-07-08

---

## 0. 技术栈决策：Tauri → Electron

PRD 原定 Tauri（Rust）。实现阶段本机无 Rust/Cargo 工具链，现装 rustup + 首次编译上百 crate 在交互环境迭代成本过高、沙箱下载不确定。PRD 已将 Electron 列为备选，Node 环境就绪、能立即产出透明/置顶/桌面吸附窗口 + 系统通知，且**采集逻辑（文件解析/进程扫描）与语言无关**。故切换 Electron，并坚持两条纪律：

- **只依赖 `electron` 一个 npm 包**：读 SQLite 用系统 `sqlite3` CLI，进程/通知/聚焦用 `pgrep`/`osascript`/`afplay`，无任何原生编译依赖。
- **低占用**：事件/轮询低频 + 各 adapter 缓存节流（见 §7）。

> 采集设计（三路信号、状态机、hook）与语言无关，[Claude Code 文档](tech-collector-claude-code.md) 里的 Rust `notify`/`sysinfo`/`struct` 对应 Node 的 `fs`/`pgrep`/普通对象，设计不变。

---

## 1. 进程模型

```
┌─ collector（utilityProcess，独立子进程）─────────────┐
│  adapters(claude/codex/opencode/cursor)              │
│  stateMachine · pricing · proc  ← 所有采集 IO 在此进程 │
└───────────────┬──────────────────────────────────────┘
      postMessage │ update / attention / ended
┌───────────────▼─────────────────────────────────────┐
│  main（主进程 / UI 装配，不做采集 IO）                │
│  window(HUD/灵动岛) · tray · notify · focus · store   │
│  hooks/installer（写 ~/.claude/settings.json）        │
└───────────────┬─────────────────────────────────────┘
        contextBridge IPC（preload）
┌───────────────▼─────────────────────────────────────┐
│  renderer（HUD 界面）：卡片 / 迷你条 / 设置 / 历史    │
└──────────────────────────────────────────────────────┘
```

- **Collector 跑在 `utilityProcess` 子进程**：所有文件解析 / 进程扫描 / SQLite 查询（含同步 IO）都在子进程，主进程只收结果并转发 —— UI 事件循环永不被采集阻塞。这是「常驻挂件不卡顿」的关键。
- `nodeIntegration:false` + `contextIsolation:true`，渲染进程只能通过 preload 暴露的 `window.am` 白名单方法与主进程通信。
- 应用隐藏 Dock（`app.dock.hide()`），纯桌面挂件；所有窗口关闭不退出（挂件常驻）。

## 2. 目录结构

```
src/main/
  main.js            装配：窗口/托盘/IPC/通知/hook + fork collector 子进程、桥接消息
  collector-process.js utilityProcess 入口：子进程内实例化 Collector，postMessage 回传
  window.js          HUD 窗口 + 灵动岛定位（§5）
  collector/
    index.js         汇总各 adapter、跑状态机、算成本、检测状态跃迁
    stateMachine.js  三路信号裁决（见 Claude Code 文档 §5）
    proc.js          pgrep 计数 + lsof 取进程 cwd
    adapters/        claudeCode · codex · openCode · cursor
  hooks/installer.js hook 注入/卸载
  pricing.js notify.js focus.js store.js
src/preload/preload.js
src/renderer/        index.html · styles.css · app.js
```

## 3. Provider 可插拔接口

每个 adapter 实现 `poll() -> RawSession[]`。Collector（跑在 utilityProcess 子进程）每 2s：
1. 汇总所有启用 adapter 的 `poll()`（单个失败不影响整体）。
2. 对每条 RawSession：关联进程存活 → `computeStatus()` 裁决状态 → `estimateCost()` 算成本。
3. 按注意力优先排序（Error>Waiting>Done>Working>Idle，再按最近活动）。
4. 检测状态跃迁：进入 Waiting/Error/真实 Done → `emit('attention')`；活跃转 Idle → `emit('ended')`（历史）。
5. **裁剪近期活跃会话**（`lastActivityAt` < 6h、最多 60 个）后 `emit('update')` → `postMessage` 传主进程 → 主进程转发渲染进程（避免把全部历史每轮序列化）。

## 4. IPC 通道

| 方向 | 通道 | 用途 |
|---|---|---|
| main→renderer | `sessions:update` | 推送会话+汇总 |
| main→renderer | `settings:update` | 设置变更回推 |
| renderer→main | `settings:get/set` | 读写设置（联动 collector/window）|
| renderer→main | `history:get` | 历史与每日成本 |
| renderer→main | `action:focus/reveal/openTranscript` | 聚焦终端 / Finder 定位 / 打开 transcript |
| renderer→main | `hooks:status/install/uninstall` | Claude Code hook 管理 |
| renderer→main | `window:hide` | 隐藏 HUD |

## 5. 窗口与灵动岛

### 悬浮 HUD
无边框透明窗口，`setAlwaysOnTop(win,'screen-saver')`（**最高层级**，盖过普通窗口/全屏/菜单栏，满足"始终可见"）+ `setVisibleOnAllWorkspaces(visibleOnFullScreen)`；标题栏 `-webkit-app-region: drag` 可拖动。`desktopLevel` 开关时改为不抢占顶层（贴桌面近似——Electron 无法真正下沉到 `kCGDesktopWindowLevel`）。

### 灵动岛折叠（PRD P2-17）
点「—」折叠 → `enterIsland()`（**顺序很关键**）：
1. 记录当前 `getBounds()` 存入 `fullBounds`（用于恢复）。
2. 由 `screen.getPrimaryDisplay()` 的 `bounds` 与 `workArea` 之差算出**刘海/菜单栏高度** `menuH = max(workArea.y - bounds.y, 24)`；灵动岛高度 = `menuH`，**只占菜单栏那一行、不向下延伸**，故不遮挡内容区。
3. **先** `setAlwaysOnTop(win,'screen-saver')` + `setVisibleOnAllWorkspaces(visibleOnFullScreen)`，把层级提到菜单栏之上。
4. **再** `setBounds` 到屏幕物理顶部正中：宽 380、高 `menuH`、`y = bounds.y`（顶格贴刘海）。先提层级再定位，窗口才能落在刘海两侧的菜单栏区，而非被系统压到刘海下方。

样式上（renderer）折叠态 HUD 变**纯黑不透明药丸**、底部大圆角，关键信息用 `margin-left:auto` 推到刘海两侧、中间让开刘海。点药丸 → `exitIsland()` 用 `fullBounds` 还原位置尺寸并恢复置顶层级。

> 局限：矩形窗口无法真正「环绕」刘海；覆盖菜单栏区会遮挡该处系统菜单项 —— 这是纯 Electron（无原生辅助）方案的固有权衡。若某些 macOS 版本仍不允许窗口覆盖菜单栏，会退回到紧贴顶部显示。

### 圆球（悬浮球）形态
第三种形态。窗口缩为 160×160 小圆球（`enterOrb`，位置记忆到 `orbBounds`；不用更小尺寸是因为极小的透明窗口在部分环境有渲染异常）。高度链需 `html,body{height:100%}` 才能让 orb 的 `flex:1` 正确撑满。球内 `.orb-core` 脉动 + `.orb-wave` 波纹**在有 Agent 运行（working>0）时播放**表示"在跑"，全空闲时平静；有待处理时球体转橙并显示红色角标数。拖动由 renderer 手动实现（`mousedown`→`mousemove` 经 `orb:move` IPC 调 `moveOrbBy` 移动窗口，避免 app-region drag 吞掉点击）；无位移的单击 → 切回 `panel`。

> 三态由 `settings.mode`（`panel|island|orb`）统一驱动：`window.js` 的 `setMode()` 在切换时保存/恢复各形态的窗口 bounds；renderer 用 `body.island` / `body.orb` class 切换外观。

### 菜单栏角标
Tray 以文字标题呈现：有待处理时显示 `⚠ N`，否则 `◉`；点击开合 HUD，右键菜单可切换形态（完整面板 / 灵动岛 / 圆球）/ 退出。

## 6. hook 注入 / 通知 / 存储

- **hook 注入**：见 [Claude Code 文档 §6](tech-collector-claude-code.md#6-hook-注入--回滚脚本设计安全第一)。先备份、只增不改、原子写、可一键卸载；`am-hook` 零依赖 shell，永远 exit 0。
- **通知**：进入 Waiting/Error/真实 Done 时 `new Notification()` + `afplay` 提示音；inferred Done 不打扰。点击通知回调 `focusSession`。
- **聚焦（宿主 App 识别）**：collector 追溯 agent 进程的**父进程链**找到承载它的 GUI App（`Claude` 桌面端 / `Visual Studio Code` / `iTerm` / `Terminal` …），连同 cwd/tty 按 cwd 匹配到会话；`claude-desktop` 会话由 transcript `entrypoint` 兜底为 `Claude`。点击时：终端类宿主（iTerm/Terminal）+ 有 tty → `osascript` 按 tty 定位到具体 tab；其余 → `open -a <宿主App>` 直接激活该软件（Claude/VSCode 等，激活 App 即满足"打开使用会话的软件"）。追不到宿主 → 按 provider 默认（codex→Codex、cursor→Cursor）→ 再不行揭示项目目录。绝不弹无关终端。
- **存储**：`userData` 下 `settings.json` / `history.json`，原子写。成本按每会话累计成本的**增量**累加到当天 `dailyCost`（近似当日花费），会话结束记入 `ended`。

## 7. 性能

**最重要**：Collector 全程在 `utilityProcess` 子进程运行，采集 IO（含同步 `execFileSync`/`readdirSync`）不占用主进程事件循环 → HUD 拖动/动画/IPC 始终流畅。子进程内稳态单次 `pollOnce` ≈ **12ms**（2s 一轮）。其余手段：

| 开销点 | 措施 | 效果 |
|---|---|---|
| 主进程 UI 阻塞 | Collector 移入 `utilityProcess` | 采集再重也不卡 UI |
| 每轮传输量 | 传输前裁剪近期活跃会话（`lastActivityAt` < 6h、≤60 个）| 传输/序列化/渲染从「全部历史(百级)」降到十位内 |
| Claude transcript | 只对近 2 天有更新的文件建聚合 + byte offset 增量读 | 跳过历史会话、冷启动更快，稳态增量 ~2ms |
| Codex 历史文件 | 只遍历最近 `RECENT_DAYS+2` 个日期目录 | 避免 stat 全部历史 |
| 进程扫描(pgrep/lsof) | 5s 结果缓存 | lsof(~64ms) 不每轮跑 |
| Cursor(652 条 blob) | SQL 端 json_extract 抽字段 + 8s 节流 | 不传大 blob、不每轮查 |
| Open Code | sqlite3 只读 immutable 查询 | ~13ms |

## 8. 验证

- Node 层：Collector 在真实数据上产出 claude(189)+codex(3) 会话；opencode/cursor 因数据超活跃窗口正确返回空（SQL 解析单独验证正确）。
- GUI：Electron 主进程/窗口/渲染 + 灵动岛路径多次冒烟 0 错误。
- 全量 JS 语法检查通过。
