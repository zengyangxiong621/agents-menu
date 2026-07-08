// Open Code adapter（Beta）：读 ~/.local/share/opencode/opencode.db(SQLite)。
// 用系统 sqlite3 CLI 只读查询，免原生编译依赖。
// session 表字段：id, directory(cwd), title(摘要), time_created, time_updated, permission。
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const DB_PATH = path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
const RECENT_MS = 7 * 86400_000;

function normTime(v) {
  const n = Number(v);
  if (!n) return null;
  return n > 1e12 ? n : n * 1000; // 秒 → 毫秒
}

class OpenCodeAdapter {
  constructor() {
    this.provider = 'opencode';
    this.available = fs.existsSync(DB_PATH);
  }

  _query(sql) {
    // 只读 immutable 打开，避开 WAL 写锁
    const uri = `file:${DB_PATH}?mode=ro&immutable=1`;
    const out = execFileSync('sqlite3', ['-json', '-readonly', uri, sql], {
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (!out.trim()) return [];
    return JSON.parse(out);
  }

  poll() {
    if (!this.available) return [];
    const cutoff = Date.now() - RECENT_MS;
    let rows;
    try {
      rows = this._query(
        'SELECT id, directory, title, time_created, time_updated, permission, time_archived ' +
          'FROM session ORDER BY time_updated DESC LIMIT 60;'
      );
    } catch {
      return []; // sqlite 不可用 / schema 变化 → 静默降级
    }
    const out = [];
    for (const r of rows) {
      const last = normTime(r.time_updated);
      if (!last || last < cutoff) continue;
      if (r.time_archived) continue;
      out.push({
        provider: this.provider,
        sessionId: r.id,
        cwd: r.directory,
        projectName: r.directory ? path.basename(String(r.directory).replace(/\/+$/, '')) : String(r.id).slice(0, 8),
        gitBranch: null,
        model: null,
        firstTs: normTime(r.time_created),
        lastActivityAt: last,
        lastRole: null,
        lastWasToolUse: false,
        summary: r.title || '',
        usage: { in: 0, out: 0, cacheW: 0, cacheR: 0 },
        transcriptPath: DB_PATH,
        hook: null,
      });
    }
    return out;
  }
}

module.exports = { OpenCodeAdapter };
