// 进程扫描工具：进程计数 + 尽力获取进程 cwd（用于存活关联）。
'use strict';

const { execFileSync } = require('child_process');

function pids(pattern) {
  try {
    const out = execFileSync('pgrep', ['-f', pattern], { encoding: 'utf8', timeout: 2000 });
    return out
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map(Number)
      .filter((n) => !Number.isNaN(n));
  } catch {
    return [];
  }
}

function count(pattern) {
  return pids(pattern).length;
}

// 返回给定进程们的 cwd 集合（macOS: lsof -d cwd）
function cwdsOf(pidList) {
  const set = new Set();
  if (!pidList.length) return set;
  try {
    const out = execFileSync('lsof', ['-a', '-p', pidList.join(','), '-d', 'cwd', '-Fn'], {
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 4 * 1024 * 1024,
    });
    for (const line of out.split('\n')) {
      if (line[0] === 'n') set.add(line.slice(1));
    }
  } catch {
    /* lsof 不可用则返回空集，降级为不做 cwd 关联 */
  }
  return set;
}

// 某 provider 当前存活进程覆盖的 cwd 集合
function liveCwds(pattern) {
  return cwdsOf(pids(pattern));
}

// 返回 [{ pid, cwd, tty }]，用于把会话精确关联到它所在的终端 tab
function procList(pattern) {
  const ids = pids(pattern);
  if (!ids.length) return [];
  // 全进程 ppid/comm 表，用于追溯宿主 App（Claude / Visual Studio Code / iTerm / …）
  const tree = {};
  try {
    const all = execFileSync('ps', ['-Ao', 'pid=,ppid=,comm='], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: 4000,
    });
    for (const line of all.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
      if (m) tree[m[1]] = { ppid: m[2], comm: m[3] };
    }
  } catch {
    /* ignore */
  }
  const hostAppOf = (pid) => {
    let p = String(pid);
    for (let i = 0; i < 15 && tree[p]; i++) {
      const mm = tree[p].comm.match(/\/([^/]+)\.app\//);
      if (mm) return mm[1]; // App 名（不含 .app）
      p = tree[p].ppid;
    }
    return null;
  };
  const byPid = {};
  ids.forEach((p) => (byPid[p] = { pid: p, cwd: null, tty: null, hostApp: hostAppOf(p) }));
  // cwd：lsof -Fpn 交替输出 p<pid> / n<cwd>
  try {
    const out = execFileSync('lsof', ['-a', '-p', ids.join(','), '-d', 'cwd', '-Fpn'], {
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 4 * 1024 * 1024,
    });
    let cur = null;
    for (const line of out.split('\n')) {
      if (line[0] === 'p') cur = Number(line.slice(1));
      else if (line[0] === 'n' && cur != null && byPid[cur]) byPid[cur].cwd = line.slice(1);
    }
  } catch {
    /* ignore */
  }
  // tty：ps -o pid=,tty=（无 tty 进程显示 "??"）
  try {
    const out = execFileSync('ps', ['-o', 'pid=,tty=', '-p', ids.join(',')], {
      encoding: 'utf8',
      timeout: 2000,
    });
    for (const line of out.trim().split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(\S+)/);
      if (m && byPid[m[1]]) {
        const t = m[2];
        byPid[m[1]].tty = t === '??' ? null : t.startsWith('/') ? t : '/dev/' + t;
      }
    }
  } catch {
    /* ignore */
  }
  return Object.values(byPid);
}

module.exports = { pids, count, cwdsOf, liveCwds, procList };
