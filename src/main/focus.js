// 点击会话 → 打开承载该会话的宿主软件。
// 会话的 hostApp 由 collector 追溯 agent 进程父链得到（Claude / Visual Studio Code /
// iTerm / Terminal / …），claude-desktop 会话由 entrypoint 兜底。
// 终端类（iTerm/Terminal）且有 tty 时进一步定位到具体 tab；其余激活 App 即可。
'use strict';

const { execFile } = require('child_process');

function osa(script, args = []) {
  return new Promise((resolve) => {
    execFile('osascript', ['-e', script, ...args], { timeout: 4000 }, (_err, stdout) => {
      resolve((stdout || '').trim());
    });
  });
}

// 在 iTerm / Terminal 中按 tty 定位并激活对应 tab
const LOCATE_BY_TTY = `on run argv
  set tgt to item 1 of argv
  try
    tell application "iTerm"
      repeat with w in windows
        repeat with t in tabs of w
          repeat with s in sessions of t
            if (tty of s) is tgt then
              select w
              select t
              activate
              return "ok"
            end if
          end repeat
        end repeat
      end repeat
    end tell
  end try
  try
    tell application "Terminal"
      repeat with w in windows
        repeat with t in tabs of w
          if (tty of t) is tgt then
            set selected of t to true
            set frontmost of w to true
            activate
            return "ok"
          end if
        end repeat
      end repeat
    end tell
  end try
  return "notfound"
end run`;

function openApp(appName) {
  execFile('open', ['-a', appName], () => {});
}

async function focusSession(session) {
  if (!session) return;
  const host = session.hostApp;

  // 终端类宿主 + 有 tty → 精确定位到该会话的 tab
  if (session.tty && host && /iTerm|Terminal/i.test(host)) {
    const res = await osa(LOCATE_BY_TTY, [session.tty]);
    if (res === 'ok') return;
  }

  // 激活宿主 App（Claude / Visual Studio Code / iTerm / Cursor / …）
  if (host) {
    openApp(host);
    return;
  }

  // 无法追溯宿主时按 Provider 用默认宿主 App
  const fallback = { cursor: 'Cursor', codex: 'Codex' }[session.provider];
  if (fallback) {
    openApp(fallback);
    return;
  }

  // 最终回退：在 Finder 揭示项目目录，绝不弹无关终端
  if (session.cwd) revealCwd(session.cwd);
}

function revealCwd(cwd) {
  if (!cwd) return;
  execFile('open', [cwd], () => {});
}

module.exports = { focusSession, revealCwd };
