// Claude Code adapter：transcript(.jsonl) 增量解析 + hook 事件(ndjson) 消费。
// 产出统一的 raw session（provider=claude）。这是质量承诺最高的 Provider。
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
const HOOK_EVENTS = path.join(os.homedir(), '.agent-monitor', 'hook-events.ndjson');

function parseTs(s) {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

// 单个 transcript 文件的增量聚合
class Transcript {
  constructor(filePath) {
    this.path = filePath;
    this.sessionId = path.basename(filePath, '.jsonl');
    this.offset = 0;
    this.reset();
  }
  reset() {
    this.offset = 0;
    this.cwd = null;
    this.gitBranch = null;
    this.model = null;
    this.firstTs = null;
    this.lastTs = null;
    this.lastRole = null;
    this.lastWasToolUse = false;
    this.summary = '';
    this.usage = { in: 0, out: 0, cacheW: 0, cacheR: 0 };
    this._reqs = new Set();
  }
  poll() {
    let size;
    try {
      size = fs.statSync(this.path).size;
    } catch {
      return;
    }
    if (size < this.offset) this.reset(); // 截断/轮转
    if (size === this.offset) return;
    let buf;
    try {
      const fd = fs.openSync(this.path, 'r');
      const len = size - this.offset;
      buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, this.offset);
      fs.closeSync(fd);
    } catch {
      return;
    }
    const text = buf.toString('utf8');
    // 只处理完整行；末尾残行留到下次
    let lastNl = text.lastIndexOf('\n');
    if (lastNl === -1) return; // 还没有完整行
    const complete = text.slice(0, lastNl);
    this.offset += Buffer.byteLength(text.slice(0, lastNl + 1), 'utf8');
    for (const line of complete.split('\n')) {
      const s = line.trim();
      if (!s) continue;
      try {
        this._ingest(JSON.parse(s));
      } catch {
        /* 半截 json，忽略 */
      }
    }
  }
  _ingest(rec) {
    const ts = parseTs(rec.timestamp);
    if (ts) {
      this.firstTs = this.firstTs || ts;
      this.lastTs = ts;
    }
    if (rec.cwd) this.cwd = rec.cwd;
    if (rec.gitBranch) this.gitBranch = rec.gitBranch;
    if (rec.entrypoint) this.entrypoint = rec.entrypoint; // cli / claude-desktop / …

    switch (rec.type) {
      case 'last-prompt':
        if (typeof rec.lastPrompt === 'string' && rec.lastPrompt.trim()) {
          this.summary = rec.lastPrompt.trim();
        }
        break;
      case 'user': {
        this.lastRole = 'user';
        this.lastWasToolUse = false;
        const c = rec.message && rec.message.content;
        if (typeof c === 'string' && c.trim() && !this.summary) this.summary = c.trim();
        break;
      }
      case 'assistant': {
        const msg = rec.message || {};
        this.lastRole = 'assistant';
        if (msg.model) this.model = msg.model;
        const content = Array.isArray(msg.content) ? msg.content : [];
        this.lastWasToolUse = content.some((x) => x && x.type === 'tool_use');
        const req = rec.requestId;
        const u = msg.usage;
        if (u && !this._reqs.has(req)) {
          this._reqs.add(req);
          this.usage.in += u.input_tokens || 0;
          this.usage.out += u.output_tokens || 0;
          this.usage.cacheW += u.cache_creation_input_tokens || 0;
          this.usage.cacheR += u.cache_read_input_tokens || 0;
        }
        break;
      }
      default:
        break; // system / attachment / queue-operation 等忽略
    }
  }
}

class ClaudeCodeAdapter {
  constructor() {
    this.provider = 'claude';
    this.transcripts = new Map(); // path -> Transcript
    this.hookBySession = new Map(); // sessionId -> { type, at, reason }
    this.hookOffset = 0;
    this.hookInode = null;
  }

  // 扫描目录、增量解析最近活跃的 transcript（跳过历史，加速冷启动）
  _scanTranscripts() {
    const cutoff = Date.now() - 2 * 86400_000; // 只处理近 2 天有更新的会话文件
    let projectDirs = [];
    try {
      projectDirs = fs.readdirSync(PROJECTS_DIR);
    } catch {
      return;
    }
    for (const d of projectDirs) {
      const dir = path.join(PROJECTS_DIR, d);
      let files;
      try {
        files = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.endsWith('.jsonl')) continue;
        const fp = path.join(dir, f);
        if (!this.transcripts.has(fp)) {
          // 老文件（近 2 天无更新）跳过，避免首次全量读历史 transcript
          try {
            if (fs.statSync(fp).mtimeMs < cutoff) continue;
          } catch {
            continue;
          }
          this.transcripts.set(fp, new Transcript(fp));
        }
        this.transcripts.get(fp).poll();
      }
    }
  }

  // 读取 hook 事件 ndjson（App 未运行时堆积的也能补读）
  _readHookEvents() {
    let st;
    try {
      st = fs.statSync(HOOK_EVENTS);
    } catch {
      return;
    }
    if (this.hookInode !== null && st.ino !== this.hookInode) this.hookOffset = 0; // 文件被换掉
    this.hookInode = st.ino;
    if (st.size < this.hookOffset) this.hookOffset = 0;
    if (st.size === this.hookOffset) return;
    let buf;
    try {
      const fd = fs.openSync(HOOK_EVENTS, 'r');
      const len = st.size - this.hookOffset;
      buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, this.hookOffset);
      fs.closeSync(fd);
    } catch {
      return;
    }
    const text = buf.toString('utf8');
    const lastNl = text.lastIndexOf('\n');
    if (lastNl === -1) return;
    this.hookOffset += Buffer.byteLength(text.slice(0, lastNl + 1), 'utf8');
    for (const line of text.slice(0, lastNl).split('\n')) {
      const s = line.trim();
      if (!s) continue;
      let evt;
      try {
        evt = JSON.parse(s);
      } catch {
        continue;
      }
      const p = evt.payload || {};
      const sid = p.session_id;
      if (!sid) continue;
      const at = Date.parse(evt.received_at) || Date.now();
      const name = p.hook_event_name;
      let type = null;
      let reason = null;
      if (name === 'Notification') {
        const nt = p.notification_type || '';
        if (nt === 'permission_prompt' || nt === 'agent_needs_input' || nt === 'elicitation_dialog') {
          type = 'waiting';
          reason = nt;
        } else if (nt === 'idle_prompt' || nt === 'agent_completed') {
          type = 'done';
          reason = nt;
        }
      } else if (name === 'Stop') {
        if (!p.stop_hook_active) {
          type = 'done';
          reason = 'stop';
        }
      } else if (name === 'StopFailure') {
        type = 'error';
        reason = 'stop_failure';
      } else if (name === 'SessionStart') {
        type = 'start';
      }
      if (type) this.hookBySession.set(sid, { type, at, reason });
    }
  }

  poll() {
    this._scanTranscripts();
    this._readHookEvents();
    const out = [];
    for (const t of this.transcripts.values()) {
      if (!t.lastTs) continue;
      const hook = this.hookBySession.get(t.sessionId) || null;
      out.push({
        provider: this.provider,
        sessionId: t.sessionId,
        cwd: t.cwd,
        projectName: t.cwd ? path.basename(t.cwd.replace(/\/+$/, '')) : t.sessionId.slice(0, 8),
        gitBranch: t.gitBranch,
        model: t.model,
        entrypoint: t.entrypoint,
        firstTs: t.firstTs,
        lastActivityAt: t.lastTs,
        lastRole: t.lastRole,
        lastWasToolUse: t.lastWasToolUse,
        summary: t.summary,
        usage: { ...t.usage },
        transcriptPath: t.path,
        hook,
      });
    }
    return out;
  }
}

module.exports = { ClaudeCodeAdapter, HOOK_EVENTS };
