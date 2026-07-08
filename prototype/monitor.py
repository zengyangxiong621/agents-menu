#!/usr/bin/env python3
"""
Agent Monitor — M1 打样脚本（Claude Code / 纯 transcript 采集）

验证目标：只靠 ~/.claude/projects 下的 transcript(.jsonl)，不装任何 hook，
就能实时算出每个会话的 状态 / 当前任务摘要 / token 用量 / 花费。

零依赖：仅用 Python 标准库。增量读取(记录 offset)，轮询 mtime。

用法：
    python3 monitor.py            # 常驻监听，终端刷新
    python3 monitor.py --once     # 扫一次打印后退出
    python3 monitor.py --since 60 # 只显示近 60 分钟活跃的会话(默认 30)
    python3 monitor.py --all      # 显示全部(含历史空闲)会话
"""
import argparse
import glob
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone

PROJECTS_DIR = os.path.expanduser("~/.claude/projects")

# —— 状态机阈值（秒），对应技术方案 §5 ——
T_ACTIVE = 60      # 近 60s 有新行 → Working
T_IDLE = 300       # 超 5min 无新行 → Idle
T_DONE_SETTLE = 20 # 最后是 assistant 且静默 > 20s → 判为 Done(无 hook 降级推断)

# —— 定价表（USD / 1M token，估算值，仅供打样演示；v1.1 再精确校准）——
PRICING = {
    "claude-opus-4-8":  {"in": 15.0, "out": 75.0, "cache_w": 18.75, "cache_r": 1.5},
    "claude-sonnet-5":  {"in": 3.0,  "out": 15.0, "cache_w": 3.75,  "cache_r": 0.3},
    "claude-haiku-4-5": {"in": 0.8,  "out": 4.0,  "cache_w": 1.0,   "cache_r": 0.08},
}
DEFAULT_PRICE = {"in": 3.0, "out": 15.0, "cache_w": 3.75, "cache_r": 0.3}

# ANSI
RESET, BOLD, DIM = "\033[0m", "\033[1m", "\033[2m"
COLOR = {
    "Working": "\033[32m",  # 绿
    "Waiting": "\033[33m",  # 黄
    "Done":    "\033[36m",  # 青
    "Idle":    "\033[90m",  # 灰
    "Error":   "\033[31m",  # 红
}
ICON = {"Working": "●", "Waiting": "▲", "Done": "✔", "Idle": "○", "Error": "✖"}


def parse_ts(s):
    """ISO8601(带毫秒 Z) → aware datetime。"""
    if not s:
        return None
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None


def humanize(sec):
    sec = int(sec)
    if sec < 60:
        return f"{sec}s"
    if sec < 3600:
        return f"{sec // 60}m"
    if sec < 86400:
        return f"{sec // 3600}h"
    return f"{sec // 86400}d"


class SessionAgg:
    """单个会话(=单个 .jsonl 文件)的增量聚合。"""

    def __init__(self, path):
        self.path = path
        self.session_id = os.path.splitext(os.path.basename(path))[0]
        self.offset = 0
        self.cwd = None
        self.git_branch = None
        self.model = None
        self.first_ts = None
        self.last_ts = None
        self.last_role = None       # 最后一条 message 的 role
        self.last_was_tool_use = False
        self.summary = ""
        self.tok = {"in": 0, "out": 0, "cache_w": 0, "cache_r": 0}
        self._counted_reqs = set()  # 用 requestId 去重 usage

    # —— 增量读取新增的行 ——
    def poll(self):
        try:
            size = os.path.getsize(self.path)
        except OSError:
            return
        if size < self.offset:      # 文件被截断/轮转 → 从头重读
            self.__init__(self.path)
            size = os.path.getsize(self.path)
        if size == self.offset:
            return
        with open(self.path, "r", encoding="utf-8", errors="replace") as fh:
            fh.seek(self.offset)
            for line in fh:
                line = line.strip()
                if line:
                    try:
                        self._ingest(json.loads(line))
                    except json.JSONDecodeError:
                        pass  # 半截行(正在写)，下轮再读
            self.offset = fh.tell()

    def _ingest(self, rec):
        t = rec.get("type")
        ts = parse_ts(rec.get("timestamp"))
        if ts:
            self.first_ts = self.first_ts or ts
            self.last_ts = ts
        self.cwd = rec.get("cwd") or self.cwd
        self.git_branch = rec.get("gitBranch") or self.git_branch

        if t == "last-prompt":
            lp = rec.get("lastPrompt")
            if isinstance(lp, str) and lp.strip():
                self.summary = lp.strip()
        elif t == "user":
            content = rec.get("message", {}).get("content")
            self.last_role = "user"
            self.last_was_tool_use = False
            if isinstance(content, str) and content.strip() and not self.summary:
                self.summary = content.strip()
        elif t == "assistant":
            msg = rec.get("message", {})
            self.last_role = "assistant"
            self.model = msg.get("model") or self.model
            content = msg.get("content", [])
            self.last_was_tool_use = any(
                isinstance(c, dict) and c.get("type") == "tool_use" for c in content
            )
            # usage 按 requestId 去重累加
            req = rec.get("requestId")
            u = msg.get("usage") or {}
            if u and req not in self._counted_reqs:
                self._counted_reqs.add(req)
                self.tok["in"] += u.get("input_tokens", 0) or 0
                self.tok["out"] += u.get("output_tokens", 0) or 0
                self.tok["cache_w"] += u.get("cache_creation_input_tokens", 0) or 0
                self.tok["cache_r"] += u.get("cache_read_input_tokens", 0) or 0

    # —— 派生视图 ——
    def status(self, now):
        if not self.last_ts:
            return "Idle"
        silent = (now - self.last_ts).total_seconds()
        if silent < T_ACTIVE:
            # 刚有活动；若最后是 assistant 非 tool_use 且已静默一会 → 可能停下
            return "Working"
        if silent < T_IDLE:
            if self.last_role == "assistant" and not self.last_was_tool_use \
               and silent > T_DONE_SETTLE:
                return "Done"      # 无 hook 降级推断(真实 Done 需 Stop hook)
            return "Working"
        return "Idle"

    def cost_usd(self, now):
        p = PRICING.get(self.model, DEFAULT_PRICE)
        return (self.tok["in"] * p["in"] + self.tok["out"] * p["out"]
                + self.tok["cache_w"] * p["cache_w"]
                + self.tok["cache_r"] * p["cache_r"]) / 1_000_000

    def io_tokens(self):
        """真实吞吐(输入+输出)，不含 cache_read，避免总数虚高。"""
        return self.tok["in"] + self.tok["out"]


def claude_proc_count():
    try:
        out = subprocess.run(["pgrep", "-f", "claude"], capture_output=True,
                             text=True, timeout=2)
        return len([x for x in out.stdout.split() if x])
    except Exception:
        return None


def render(sessions, since_min, show_all):
    now = datetime.now(timezone.utc)
    rows = []
    for s in sessions.values():
        if not s.last_ts:
            continue
        silent = (now - s.last_ts).total_seconds()
        if not show_all and silent > since_min * 60:
            continue
        rows.append((s, s.status(now), silent))
    # 排序：需注意力(Waiting/Error/Done) 优先，其次最近活动
    prio = {"Error": 0, "Waiting": 1, "Done": 2, "Working": 3, "Idle": 4}
    rows.sort(key=lambda r: (prio[r[1]], r[2]))

    lines = []
    attn = sum(1 for _, st, _ in rows if st in ("Waiting", "Done", "Error"))
    working = sum(1 for _, st, _ in rows if st == "Working")
    total_cost = sum(s.cost_usd(now) for s, _, _ in rows)
    pc = claude_proc_count()
    pc_str = f" · claude 进程 {pc}" if pc is not None else ""
    lines.append(f"{BOLD}Agent Monitor{RESET}  {DIM}(M1 打样 · Claude Code · 纯 transcript){RESET}")
    lines.append(f"  ⚠ 待处理 {attn}   {COLOR['Working']}● 运行 {working}{RESET}   "
                 f"活跃累计 ${total_cost:.2f}{pc_str}   "
                 f"{DIM}{now.astimezone().strftime('%H:%M:%S')}{RESET}")
    lines.append("  " + DIM + "─" * 76 + RESET)
    if not rows:
        lines.append(f"  {DIM}近 {since_min} 分钟无活跃会话（--all 看全部，--since N 调窗口）{RESET}")
    for s, st, silent in rows:
        c = COLOR[st]
        proj = (os.path.basename(s.cwd.rstrip("/")) if s.cwd else s.session_id[:8])
        head = f"  {c}{ICON[st]} {st:<7}{RESET} {BOLD}{proj[:22]:<22}{RESET}"
        meta = f"{DIM}{humanize(silent)+' 前':<7} {s.io_tokens()//1000}k io  ${s.cost_usd(now):.2f}{RESET}"
        lines.append(f"{head} {meta}")
        summ = s.summary.replace("\n", " ")[:70]
        if summ:
            lines.append(f"      {DIM}{summ}{RESET}")
    return "\n".join(lines)


def discover(sessions):
    for path in glob.glob(os.path.join(PROJECTS_DIR, "**", "*.jsonl"),
                          recursive=True):
        if path not in sessions:
            sessions[path] = SessionAgg(path)
        sessions[path].poll()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--once", action="store_true", help="扫一次即退出")
    ap.add_argument("--since", type=int, default=30, help="只显示近 N 分钟活跃会话(默认30)")
    ap.add_argument("--all", action="store_true", help="显示全部会话")
    ap.add_argument("--interval", type=float, default=2.0, help="刷新间隔秒")
    args = ap.parse_args()

    if not os.path.isdir(PROJECTS_DIR):
        print(f"未找到 {PROJECTS_DIR}", file=sys.stderr)
        sys.exit(1)

    sessions = {}
    if args.once:
        discover(sessions)
        print(render(sessions, args.since, args.all))
        return
    try:
        while True:
            discover(sessions)
            sys.stdout.write("\033[2J\033[H")  # 清屏
            sys.stdout.write(render(sessions, args.since, args.all))
            sys.stdout.write(f"\n\n  {DIM}Ctrl-C 退出 · 每 {args.interval}s 刷新{RESET}\n")
            sys.stdout.flush()
            time.sleep(args.interval)
    except KeyboardInterrupt:
        print("\n再见 👋")


if __name__ == "__main__":
    main()
