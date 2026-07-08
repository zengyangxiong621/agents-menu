// Codex adapter（Beta）：解析 ~/.codex/sessions/**/rollout-*.jsonl。
// 每行结构 {type, timestamp, payload}；type ∈ session_meta|event_msg|response_item|turn_context。
// 信号弱于 Claude Code：主要给出 Working/Idle/Done + 摘要 + cwd，无精确 Waiting。
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const SESSIONS_DIR = path.join(os.homedir(), '.codex', 'sessions');
const INDEX_FILE = path.join(os.homedir(), '.codex', 'session_index.jsonl');
const RECENT_DAYS = 7;

function parseTs(s) {
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

// 从任意嵌套结构里尽力抽取第一段有意义的文本（用于摘要）
function extractText(obj, depth = 0) {
  if (depth > 6 || obj == null) return null;
  if (typeof obj === 'string') {
    const s = obj.trim();
    return s.length > 3 ? s : null;
  }
  if (Array.isArray(obj)) {
    for (const x of obj) {
      const r = extractText(x, depth + 1);
      if (r) return r;
    }
    return null;
  }
  if (typeof obj === 'object') {
    for (const k of ['text', 'content', 'message', 'input', 'prompt']) {
      if (k in obj) {
        const r = extractText(obj[k], depth + 1);
        if (r) return r;
      }
    }
  }
  return null;
}

class Rollout {
  constructor(filePath) {
    this.path = filePath;
    const m = path.basename(filePath).match(/rollout-.*?-([0-9a-f-]{36})\.jsonl$/i);
    this.sessionId = m ? m[1] : path.basename(filePath, '.jsonl');
    this.offset = 0;
    this.cwd = null;
    this.lastTs = null;
    this.lastRole = null;
    this.summary = '';
    this.model = null;
  }
  poll() {
    let size;
    try {
      size = fs.statSync(this.path).size;
    } catch {
      return;
    }
    if (size <= this.offset) return;
    let text;
    try {
      const fd = fs.openSync(this.path, 'r');
      const buf = Buffer.alloc(size - this.offset);
      fs.readSync(fd, buf, 0, buf.length, this.offset);
      fs.closeSync(fd);
      text = buf.toString('utf8');
    } catch {
      return;
    }
    const lastNl = text.lastIndexOf('\n');
    if (lastNl === -1) return;
    this.offset += Buffer.byteLength(text.slice(0, lastNl + 1), 'utf8');
    for (const line of text.slice(0, lastNl).split('\n')) {
      const s = line.trim();
      if (!s) continue;
      try {
        this._ingest(JSON.parse(s));
      } catch {
        /* ignore */
      }
    }
  }
  _ingest(rec) {
    const ts = parseTs(rec.timestamp);
    if (ts) this.lastTs = ts;
    const p = rec.payload || {};
    if (rec.type === 'session_meta') {
      this.cwd = p.cwd || p.workdir || p.cwd || this.cwd;
      if (p.model) this.model = p.model;
    } else if (rec.type === 'turn_context') {
      if (p.cwd) this.cwd = p.cwd;
      if (p.model) this.model = p.model;
    } else if (rec.type === 'event_msg' || rec.type === 'response_item') {
      // 记录最后一次交互角色，粗判活动
      const role = p.role || (p.type && String(p.type));
      if (role) this.lastRole = role.includes('user') ? 'user' : 'assistant';
      if (!this.summary) {
        const txt = extractText(p);
        if (txt) this.summary = txt.slice(0, 200);
      }
    }
  }
}

class CodexAdapter {
  constructor() {
    this.provider = 'codex';
    this.rollouts = new Map();
    this.threadNames = new Map();
    this._indexOffset = 0;
  }

  _loadIndex() {
    try {
      const data = fs.readFileSync(INDEX_FILE, 'utf8');
      for (const line of data.split('\n')) {
        const s = line.trim();
        if (!s) continue;
        try {
          const d = JSON.parse(s);
          if (d.id && d.thread_name) this.threadNames.set(d.id, d.thread_name);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }

  // 只遍历最近几个 YYYY/MM/DD 日期目录，避免每次 poll 都 stat 全部历史文件
  _recentDayDirs() {
    const rd = (p) => {
      try {
        return fs.readdirSync(p).sort();
      } catch {
        return [];
      }
    };
    const out = [];
    for (const y of rd(SESSIONS_DIR).filter((x) => /^\d{4}$/.test(x))) {
      const yp = path.join(SESSIONS_DIR, y);
      for (const m of rd(yp)) {
        const mp = path.join(yp, m);
        for (const d of rd(mp)) out.push(path.join(mp, d));
      }
    }
    return out.slice(-(RECENT_DAYS + 2)); // 最近的若干天目录
  }

  _recentFiles() {
    const cutoff = Date.now() - RECENT_DAYS * 86400_000;
    const files = [];
    for (const dir of this._recentDayDirs()) {
      let entries;
      try {
        entries = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of entries) {
        if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
        const fp = path.join(dir, name);
        try {
          if (fs.statSync(fp).mtimeMs >= cutoff) files.push(fp);
        } catch {
          /* ignore */
        }
      }
    }
    return files;
  }

  poll() {
    this._loadIndex();
    const out = [];
    for (const fp of this._recentFiles()) {
      if (!this.rollouts.has(fp)) this.rollouts.set(fp, new Rollout(fp));
      const r = this.rollouts.get(fp);
      r.poll();
      if (!r.lastTs) continue;
      const summary = this.threadNames.get(r.sessionId) || r.summary || '';
      out.push({
        provider: this.provider,
        sessionId: r.sessionId,
        cwd: r.cwd,
        projectName: r.cwd ? path.basename(r.cwd.replace(/\/+$/, '')) : r.sessionId.slice(0, 8),
        gitBranch: null,
        model: r.model,
        firstTs: null,
        lastActivityAt: r.lastTs,
        lastRole: r.lastRole,
        lastWasToolUse: false,
        summary,
        usage: { in: 0, out: 0, cacheW: 0, cacheR: 0 },
        transcriptPath: r.path,
        hook: null,
      });
    }
    return out;
  }
}

module.exports = { CodexAdapter };
