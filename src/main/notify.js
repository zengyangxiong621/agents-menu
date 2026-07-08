// 系统通知 + 声音。
'use strict';

const { Notification } = require('electron');
const { execFile } = require('child_process');

const STATUS_TEXT = {
  Waiting: '需要你确认',
  Error: '报错了',
  Done: '已完成',
};

function playSound(name = 'Ping') {
  execFile('afplay', [`/System/Library/Sounds/${name}.aiff`], () => {});
}

// session: collector 输出的 session 对象
function notifyAttention(session, opts = {}) {
  if (opts.enabled === false) return;
  const label = STATUS_TEXT[session.status] || session.status;
  const title = `${session.projectName} · ${label}`;
  const body = session.summary ? session.summary.slice(0, 120) : `${session.provider} 会话`;
  try {
    const n = new Notification({ title, body, silent: true });
    // 点击通知 → 通过回调聚焦
    if (opts.onClick) n.on('click', () => opts.onClick(session));
    n.show();
  } catch {
    /* 通知不可用则忽略 */
  }
  if (opts.sound !== false) {
    playSound(session.status === 'Error' ? 'Basso' : 'Ping');
  }
}

module.exports = { notifyAttention, playSound };
