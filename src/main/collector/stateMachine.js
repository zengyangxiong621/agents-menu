// 状态机：融合 transcript / hook / process 三路信号，裁决会话状态。
// 对应技术方案 §5。状态优先级：Error > Waiting > Done > Working > Idle。
'use strict';

const STATUS = {
  WORKING: 'Working',
  WAITING: 'Waiting',
  DONE: 'Done',
  IDLE: 'Idle',
  ERROR: 'Error',
};

const DEFAULT_CFG = {
  activeSec: 60, // 近 60s 有活动 → Working
  idleSec: 300, // 超 5min 无活动 → Idle
  doneSettleSec: 20, // 最后是 assistant 且静默 > 20s → 推断 Done（无 hook 降级）
  hookFreshSec: 900, // hook 事件在此窗口内才有效
};

// raw: {
//   lastActivityAt(ms), lastRole, lastWasToolUse(bool),
//   alive(bool|null), procDisappeared(bool),
//   hook: { type: 'waiting'|'done'|'start', at(ms), reason } | null,
//   errored(bool)
// }
function computeStatus(raw, now, cfg = DEFAULT_CFG) {
  const silent = raw.lastActivityAt ? (now - raw.lastActivityAt) / 1000 : Infinity;
  const hook = raw.hook;
  const hookFresh = hook && now - hook.at < cfg.hookFreshSec * 1000;

  // 1. Error：显式错误 / hook StopFailure，或进程消失且上次不是正常完成
  if (raw.errored) return { status: STATUS.ERROR, attention: true, reason: raw.errorReason };
  if (hookFresh && hook.type === 'error') {
    return { status: STATUS.ERROR, attention: true, reason: hook.reason || 'error' };
  }
  if (raw.procDisappeared && !(hookFresh && hook.type === 'done')) {
    // 进程没了但最近也没收到正常 Stop → 疑似异常退出
    if (raw.lastRole && raw.lastRole !== 'user' && silent < cfg.idleSec) {
      return { status: STATUS.ERROR, attention: true, reason: 'process_exited' };
    }
  }

  // 2. Waiting：hook 明确说在等（除非其后又有更新的活动覆盖）
  if (hookFresh && hook.type === 'waiting') {
    const coveredByActivity = raw.lastActivityAt && raw.lastActivityAt > hook.at + 1500;
    if (!coveredByActivity) {
      return { status: STATUS.WAITING, attention: true, reason: hook.reason || 'waiting' };
    }
  }

  // 3. Done：hook Stop（且其后无新活动）；或无 hook 降级推断
  if (hookFresh && hook.type === 'done') {
    const resumed = raw.lastActivityAt && raw.lastActivityAt > hook.at + 1500;
    if (!resumed && silent > 0) {
      return { status: STATUS.DONE, attention: true, reason: 'stopped' };
    }
  }

  // 4. Working：近期有活动
  if (silent < cfg.activeSec) {
    // 刚活动，但最后是 assistant 文本且已静默一小会 → 可能停下（降级推断）
    if (
      !hookFresh &&
      raw.lastRole === 'assistant' &&
      !raw.lastWasToolUse &&
      silent > cfg.doneSettleSec
    ) {
      return { status: STATUS.DONE, attention: true, reason: 'inferred_stop', inferred: true };
    }
    return { status: STATUS.WORKING, attention: false };
  }

  // 5. 中间态：仍在窗口内，看最后一条
  if (silent < cfg.idleSec) {
    if (raw.lastRole === 'assistant' && !raw.lastWasToolUse) {
      return { status: STATUS.DONE, attention: true, reason: 'inferred_stop', inferred: true };
    }
    return { status: STATUS.WORKING, attention: false };
  }

  // 6. Idle
  return { status: STATUS.IDLE, attention: false };
}

module.exports = { STATUS, DEFAULT_CFG, computeStatus };
