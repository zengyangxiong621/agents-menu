// Hook 注入 / 卸载：安装 am-hook 脚本 + 幂等修改 ~/.claude/settings.json。
// 原则：先备份、只增不改、可识别幂等、原子写、一键还原。见技术方案 §6。
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const HOME = os.homedir();
const AM_DIR = path.join(HOME, '.agent-monitor');
const BIN_DIR = path.join(AM_DIR, 'bin');
const HOOK_SCRIPT = path.join(BIN_DIR, 'am-hook');
const BACKUP_DIR = path.join(AM_DIR, 'backups');
const CLAUDE_SETTINGS = path.join(HOME, '.claude', 'settings.json');
const MARKER = 'am-hook';

const HOOK_SCRIPT_BODY = `#!/bin/sh
# agent-monitor hook receiver — 把 Claude Code hook 的 stdin(JSON) 原样追加为一行 NDJSON
# 零依赖(纯 shell)，永远 exit 0、绝不阻塞 Claude 主流程。
DIR="$HOME/.agent-monitor"
mkdir -p "$DIR"
IN=$(cat)
TS=$(date -u +%Y-%m-%dT%H:%M:%SZ)
printf '{"received_at":"%s","payload":%s}\\n' "$TS" "$IN" >> "$DIR/hook-events.ndjson"
exit 0
`;

// 我们要注入的 hook 事件与 matcher
const INJECT = [
  { event: 'Notification', matcher: 'permission_prompt' },
  { event: 'Notification', matcher: 'agent_needs_input' },
  { event: 'Notification', matcher: 'elicitation_dialog' },
  { event: 'Notification', matcher: 'idle_prompt' },
  { event: 'Notification', matcher: 'agent_completed' },
  { event: 'Stop', matcher: '' },
  { event: 'StopFailure', matcher: '' },
  { event: 'SessionStart', matcher: '' },
];

function ensureDirs() {
  fs.mkdirSync(BIN_DIR, { recursive: true });
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
}

function writeHookScript() {
  ensureDirs();
  fs.writeFileSync(HOOK_SCRIPT, HOOK_SCRIPT_BODY, { mode: 0o755 });
  fs.chmodSync(HOOK_SCRIPT, 0o755);
}

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(CLAUDE_SETTINGS, 'utf8'));
  } catch {
    return {};
  }
}

function atomicWriteSettings(cfg) {
  const tmp = CLAUDE_SETTINGS + '.am-tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
  fs.renameSync(tmp, CLAUDE_SETTINGS);
}

function backup() {
  try {
    if (!fs.existsSync(CLAUDE_SETTINGS)) return null;
    ensureDirs();
    const dst = path.join(BACKUP_DIR, `settings.${Date.now()}.json`);
    fs.copyFileSync(CLAUDE_SETTINGS, dst);
    return dst;
  } catch {
    return null;
  }
}

// 移除数组里所有指向 am-hook 的条目
function stripOurs(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.filter((entry) => {
    const hooks = (entry && entry.hooks) || [];
    return !hooks.some((h) => h && typeof h.command === 'string' && h.command.includes(MARKER));
  });
}

function isInstalled() {
  const cfg = readSettings();
  const hooks = cfg.hooks || {};
  for (const { event } of INJECT) {
    const arr = hooks[event] || [];
    if (arr.some((e) => (e.hooks || []).some((h) => (h.command || '').includes(MARKER)))) {
      return fs.existsSync(HOOK_SCRIPT);
    }
  }
  return false;
}

function install() {
  writeHookScript();
  fs.mkdirSync(path.dirname(CLAUDE_SETTINGS), { recursive: true }); // 确保 ~/.claude 存在
  const backupPath = backup();
  const cfg = readSettings();
  cfg.hooks = cfg.hooks || {};
  // 按 event 分组：每个 event 只 stripOurs 一次，避免清掉本轮同 event 刚加的条目
  const byEvent = {};
  for (const { event, matcher } of INJECT) (byEvent[event] = byEvent[event] || []).push(matcher);
  for (const [event, matchers] of Object.entries(byEvent)) {
    const arr = stripOurs(cfg.hooks[event] || []); // 幂等：先清掉旧的
    for (const matcher of matchers) {
      arr.push({ matcher, hooks: [{ type: 'command', command: HOOK_SCRIPT, timeout: 5 }] });
    }
    cfg.hooks[event] = arr;
  }
  atomicWriteSettings(cfg);
  return { ok: true, backupPath, scriptPath: HOOK_SCRIPT, settings: CLAUDE_SETTINGS };
}

function uninstall() {
  const backupPath = backup();
  const cfg = readSettings();
  if (cfg.hooks) {
    for (const event of Object.keys(cfg.hooks)) {
      cfg.hooks[event] = stripOurs(cfg.hooks[event]);
      if (cfg.hooks[event].length === 0) delete cfg.hooks[event];
    }
    if (Object.keys(cfg.hooks).length === 0) delete cfg.hooks;
  }
  atomicWriteSettings(cfg);
  return { ok: true, backupPath };
}

module.exports = { install, uninstall, isInstalled, HOOK_SCRIPT, CLAUDE_SETTINGS, AM_DIR };
