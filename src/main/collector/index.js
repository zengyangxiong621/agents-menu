// Collector 协调器：汇总各 Provider adapter 的 raw session，跑状态机，算成本，
// 检测状态跃迁并 emit 'attention'，定时 emit 'update'。
'use strict';

const { EventEmitter } = require('events');
const { ClaudeCodeAdapter } = require('./adapters/claudeCode');
const { CodexAdapter } = require('./adapters/codex');
const { OpenCodeAdapter } = require('./adapters/openCode');
const { CursorAdapter } = require('./adapters/cursor');
const { computeStatus, STATUS, DEFAULT_CFG } = require('./stateMachine');
const { estimateCost } = require('../pricing');
const proc = require('./proc');

const PROVIDER_PROC = {
  claude: 'claude',
  codex: 'codex',
  opencode: 'opencode',
  cursor: 'Cursor.app',
};

class Collector extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.cfg = { ...DEFAULT_CFG, ...(opts.cfg || {}) };
    this.enabled = opts.enabled || { claude: true, codex: true, opencode: true, cursor: true };
    this.adapters = {
      claude: new ClaudeCodeAdapter(),
      codex: new CodexAdapter(),
      opencode: new OpenCodeAdapter(),
      cursor: new CursorAdapter(),
    };
    this.prevStatus = new Map(); // key -> status
    this.notified = new Map(); // key -> lastNotifiedStatus
    this.timer = null;
    this._procCache = { at: 0, counts: {}, liveCwds: {}, procList: {} };
  }

  _procInfo() {
    // 进程扫描较重，5s 缓存
    const now = Date.now();
    if (now - this._procCache.at < 5000) return this._procCache;
    const counts = {};
    const liveCwds = {};
    const procList = {};
    for (const [prov, pat] of Object.entries(PROVIDER_PROC)) {
      if (!this.enabled[prov]) continue;
      if (prov === 'claude') {
        // claude 额外取 pid/cwd/tty，用于点击精确定位终端 tab
        const list = proc.procList(pat);
        procList[prov] = list;
        liveCwds[prov] = new Set(list.map((x) => x.cwd).filter(Boolean));
        counts[prov] = list.length;
      } else {
        counts[prov] = proc.count(pat);
        liveCwds[prov] = new Set();
      }
    }
    this._procCache = { at: now, counts, liveCwds, procList };
    return this._procCache;
  }

  pollOnce() {
    const now = Date.now();
    const procInfo = this._procInfo();
    const raws = [];
    for (const [prov, ad] of Object.entries(this.adapters)) {
      if (!this.enabled[prov]) continue;
      try {
        raws.push(...ad.poll());
      } catch (e) {
        // 单个 adapter 失败不影响整体
      }
    }

    const sessions = [];
    for (const raw of raws) {
      const live = procInfo.liveCwds[raw.provider];
      const alive = live && raw.cwd ? live.has(raw.cwd) : null;
      // 用 cwd 匹配该 provider 进程，附上 tty 供点击定位终端（同 cwd 多会话时取首个，best-effort）
      let tty = null;
      let hostApp = null;
      if (raw.provider === 'claude' && raw.cwd && procInfo.procList) {
        const list = (procInfo.procList.claude || []).filter((p) => p.cwd);
        // 优先 cwd 精确相等；否则会话 cwd 位于某进程 cwd 之下（项目根启动、会话在子目录），取最深匹配
        let hit = list.find((p) => p.cwd === raw.cwd);
        if (!hit) {
          hit = list
            .filter((p) => raw.cwd.startsWith(p.cwd + '/'))
            .sort((a, b) => b.cwd.length - a.cwd.length)[0];
        }
        if (hit) {
          tty = hit.tty;
          hostApp = hit.hostApp;
        }
      }
      // 兜底：Claude 桌面端会话（transcript entrypoint 标记）
      if (!hostApp && raw.entrypoint === 'claude-desktop') hostApp = 'Claude';

      const verdict = computeStatus(raw, now, this.cfg);
      const costUsd = estimateCost(raw.usage, raw.model);
      const key = `${raw.provider}:${raw.sessionId}`;
      const s = {
        key,
        provider: raw.provider,
        sessionId: raw.sessionId,
        cwd: raw.cwd,
        projectName: raw.projectName,
        gitBranch: raw.gitBranch,
        model: raw.model,
        status: verdict.status,
        attention: verdict.attention,
        reason: verdict.reason,
        inferred: !!verdict.inferred,
        summary: raw.summary || '',
        lastActivityAt: raw.lastActivityAt,
        silentSec: raw.lastActivityAt ? Math.round((now - raw.lastActivityAt) / 1000) : null,
        tokensIo: (raw.usage.in || 0) + (raw.usage.out || 0),
        usage: raw.usage,
        costUsd,
        alive,
        tty,
        hostApp,
        transcriptPath: raw.transcriptPath,
      };
      sessions.push(s);
      this._detectTransition(s);
    }

    // 排序：attention 优先，再按最近活动
    const prio = { Error: 0, Waiting: 1, Done: 2, Working: 3, Idle: 4 };
    sessions.sort((a, b) => {
      const p = (prio[a.status] ?? 9) - (prio[b.status] ?? 9);
      if (p !== 0) return p;
      return (b.lastActivityAt || 0) - (a.lastActivityAt || 0);
    });

    // 只保留近期活跃会话再传输，避免把全部历史会话每轮序列化（utilityProcess→主→渲染 两次）
    const KEEP_MS = 6 * 3600 * 1000;
    const visible = sessions
      .filter((s) => s.lastActivityAt && now - s.lastActivityAt < KEEP_MS)
      .slice(0, 60);

    const summary = {
      attention: visible.filter((s) => s.attention).length,
      working: visible.filter((s) => s.status === STATUS.WORKING).length,
      totalCost: visible.filter((s) => s.status !== STATUS.IDLE).reduce((a, s) => a + s.costUsd, 0),
      procCounts: procInfo.counts,
      at: now,
    };
    this.emit('update', { sessions: visible, summary });
    return { sessions: visible, summary };
  }

  _detectTransition(s) {
    const prev = this.prevStatus.get(s.key);
    this.prevStatus.set(s.key, s.status);
    if (prev === s.status) return;
    // 会话从活跃转为 Idle → 记一次"结束"（用于历史回顾）
    if (s.status === STATUS.IDLE && prev && prev !== STATUS.IDLE) {
      this.emit('ended', s);
    }
    // 进入需注意力状态：通知一次。inferred Done 不打扰（可能误判）。
    const notifyStatuses = [STATUS.WAITING, STATUS.ERROR, STATUS.DONE];
    if (notifyStatuses.includes(s.status)) {
      if (s.status === STATUS.DONE && s.inferred) return;
      const lastNotified = this.notified.get(s.key);
      if (lastNotified === s.status) return;
      this.notified.set(s.key, s.status);
      this.emit('attention', { session: s, from: prev });
    }
  }

  setEnabled(enabled) {
    this.enabled = { ...this.enabled, ...enabled };
  }

  start(intervalMs = 2000) {
    if (this.timer) return;
    this.pollOnce();
    this.timer = setInterval(() => {
      try {
        this.pollOnce();
      } catch (e) {
        this.emit('error', e);
      }
    }, intervalMs);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

module.exports = { Collector };
