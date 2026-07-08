// 原生刘海灵动岛 helper 的进程管理 + stdio 通信。
// helper 是 native/island（Swift/AppKit），能把药丸画在系统菜单栏那一行（Electron 做不到）。
//   → stdin  发 {"left","right"} 更新药丸文本
//   ← stdout 收 hover:1 / hover:0 / click 事件
'use strict';

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const BIN = path.join(__dirname, '..', '..', 'native', 'island');

class IslandHelper {
  constructor() {
    this.proc = null;
    this.onHover = null; // (expanded: boolean) => void
    this.onClick = null; // () => void
    this._last = null; // 最近一次数据，进程重启后补发
  }

  get available() {
    return fs.existsSync(BIN);
  }

  start() {
    if (this.proc || !this.available) return;
    this.proc = spawn(BIN, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    let buf = '';
    this.proc.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line === 'hover:1') this.onHover && this.onHover(true);
        else if (line === 'hover:0') this.onHover && this.onHover(false);
        else if (line === 'click') this.onClick && this.onClick();
      }
    });
    this.proc.on('error', () => {
      this.proc = null;
    });
    this.proc.on('exit', () => {
      this.proc = null;
    });
    if (this._last) this._write(this._last);
  }

  send(left, right) {
    this._last = JSON.stringify({ left, right });
    this._write(this._last);
  }

  _write(payload) {
    if (!this.proc || !this.proc.stdin.writable) return;
    try {
      this.proc.stdin.write(payload + '\n');
    } catch {
      /* ignore */
    }
  }

  stop() {
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        /* ignore */
      }
      this.proc = null;
    }
  }
}

module.exports = { IslandHelper };
