// utilityProcess 子进程入口：Collector 在这里跑，所有文件/进程/SQLite 采集 IO
// 都在本子进程，绝不阻塞主进程（UI）事件循环。结果通过 parentPort 回传。
'use strict';

const { Collector } = require('./collector');

let collector = null;

process.parentPort.on('message', (e) => {
  const msg = (e && e.data) || {};
  if (msg.type === 'start') {
    if (collector) return;
    collector = new Collector({ enabled: msg.enabled, cfg: msg.cfg });
    collector.on('update', (data) => process.parentPort.postMessage({ type: 'update', data }));
    collector.on('attention', ({ session }) => process.parentPort.postMessage({ type: 'attention', session }));
    collector.on('ended', (session) => process.parentPort.postMessage({ type: 'ended', session }));
    collector.start(msg.interval || 2000);
  } else if (msg.type === 'setEnabled' && collector) {
    collector.setEnabled(msg.enabled);
  } else if (msg.type === 'setCfg' && collector) {
    Object.assign(collector.cfg, msg.cfg || {});
  } else if (msg.type === 'stop' && collector) {
    collector.stop();
  }
});
