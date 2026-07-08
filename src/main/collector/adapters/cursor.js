// Cursor adapter（Beta）：读 globalStorage/state.vscdb 的 cursorDiskKV(composerData)。
// 用 SQLite json_extract 在 SQL 端抽字段，避免传输大 JSON blob；带节流降低频率。
// 状态语义是持久化快照（非实时），故不参与通知（由 collector 的 inferred 规则天然规避）。
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const DB_PATH = path.join(
  os.homedir(),
  'Library',
  'Application Support',
  'Cursor',
  'User',
  'globalStorage',
  'state.vscdb'
);
const RECENT_MS = 3 * 86400_000;
const THROTTLE_MS = 8000;

const SQL =
  "SELECT " +
  "json_extract(value,'$.composerId') AS id, " +
  "COALESCE(NULLIF(json_extract(value,'$.name'),''), substr(json_extract(value,'$.text'),1,120)) AS summary, " +
  "json_extract(value,'$.status') AS status, " +
  "COALESCE(json_extract(value,'$.lastUpdatedAt'), json_extract(value,'$.createdAt')) AS t, " +
  "COALESCE(json_extract(value,'$.isArchived'),0) AS arch, " +
  "COALESCE(json_array_length(value,'$.generatingBubbleIds'),0) AS gen " +
  "FROM cursorDiskKV WHERE key LIKE 'composerData:%';";

function normTime(v) {
  const n = Number(v);
  if (!n) return null;
  return n > 1e12 ? n : n * 1000;
}

class CursorAdapter {
  constructor() {
    this.provider = 'cursor';
    this.available = fs.existsSync(DB_PATH);
    this._cache = [];
    this._cacheAt = 0;
  }

  poll() {
    if (!this.available) return [];
    const now = Date.now();
    if (now - this._cacheAt < THROTTLE_MS) return this._cache;
    this._cacheAt = now;

    let rows;
    try {
      const uri = `file:${DB_PATH}?mode=ro&immutable=1`;
      const out = execFileSync('sqlite3', ['-json', '-readonly', uri, SQL], {
        encoding: 'utf8',
        timeout: 4000,
        maxBuffer: 16 * 1024 * 1024,
      });
      rows = out.trim() ? JSON.parse(out) : [];
    } catch {
      return this._cache; // 锁/schema 变化 → 保持上次结果
    }

    const cutoff = now - RECENT_MS;
    const sessions = [];
    for (const r of rows) {
      if (r.arch) continue;
      const last = normTime(r.t);
      if (!last || last < cutoff) continue;
      const generating = Number(r.gen) > 0;
      sessions.push({
        provider: this.provider,
        sessionId: r.id || 'cursor',
        cwd: null,
        projectName: (r.summary && String(r.summary).trim().split(/\s+/).slice(0, 3).join(' ')) || 'Cursor',
        gitBranch: null,
        model: null,
        firstTs: null,
        lastActivityAt: generating ? now : last,
        lastRole: generating ? 'assistant' : 'user',
        lastWasToolUse: generating,
        summary: r.summary || '',
        usage: { in: 0, out: 0, cacheW: 0, cacheR: 0 },
        transcriptPath: DB_PATH,
        hook: null,
      });
    }
    sessions.sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
    this._cache = sessions.slice(0, 20);
    return this._cache;
  }
}

module.exports = { CursorAdapter };
