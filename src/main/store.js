// 设置与历史持久化：userData 下的 JSON 文件。
'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_SETTINGS = {
  enabled: { claude: true, codex: true, opencode: true, cursor: true },
  notifications: true,
  sound: true,
  alwaysOnTop: true,
  desktopLevel: false, // true = 贴桌面层（Übersicht 风格）
  idleSec: 300,
  sinceMin: 120, // UI 只显示近 N 分钟活跃会话
  theme: 'system', // system | light | dark
  mode: 'panel', // 形态：panel（完整面板）| island（灵动岛）| orb（圆球）
  groupByProject: false, // 按项目分组显示
};

class Store {
  constructor(dir) {
    this.dir = dir;
    this.settingsPath = path.join(dir, 'settings.json');
    this.historyPath = path.join(dir, 'history.json');
    this.settings = this._read(this.settingsPath, DEFAULT_SETTINGS);
    // 合并默认，容错旧版本缺字段
    this.settings = { ...DEFAULT_SETTINGS, ...this.settings, enabled: { ...DEFAULT_SETTINGS.enabled, ...(this.settings.enabled || {}) } };
    // 迁移旧字段：compact:true → mode:'island'
    if (this.settings.compact && (!this.settings.mode || this.settings.mode === 'panel')) this.settings.mode = 'island';
    delete this.settings.compact;
    this.history = this._read(this.historyPath, { dailyCost: {}, ended: [] });
    this._lastCostByKey = {};
  }

  _read(p, def) {
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      return JSON.parse(JSON.stringify(def));
    }
  }
  _writeAtomic(p, obj) {
    const tmp = p + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
    fs.renameSync(tmp, p);
  }

  getSettings() {
    return this.settings;
  }
  setSettings(patch) {
    this.settings = { ...this.settings, ...patch };
    if (patch.enabled) this.settings.enabled = { ...this.settings.enabled, ...patch.enabled };
    this._writeAtomic(this.settingsPath, this.settings);
    return this.settings;
  }

  // 每次 poll 用会话累计成本的增量，累加到当天（近似当日花费）
  accrueCost(sessions, dayKey) {
    let dayTotal = this.history.dailyCost[dayKey] || 0;
    let changed = false;
    for (const s of sessions) {
      const prev = this._lastCostByKey[s.key] || 0;
      const delta = s.costUsd - prev;
      if (delta > 0) {
        dayTotal += delta;
        changed = true;
      }
      this._lastCostByKey[s.key] = s.costUsd;
    }
    if (changed) {
      this.history.dailyCost[dayKey] = dayTotal;
      this._writeAtomic(this.historyPath, this.history);
    }
    return dayTotal;
  }

  recordEnded(session) {
    this.history.ended.unshift({
      key: session.key,
      provider: session.provider,
      projectName: session.projectName,
      summary: session.summary,
      costUsd: session.costUsd,
      endedAt: Date.now(),
    });
    this.history.ended = this.history.ended.slice(0, 50);
    this._writeAtomic(this.historyPath, this.history);
  }

  getHistory() {
    return this.history;
  }
}

module.exports = { Store, DEFAULT_SETTINGS };
