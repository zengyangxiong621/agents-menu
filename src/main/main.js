// 主进程入口：装配 Collector、窗口、托盘、通知、IPC、hook 安装。
'use strict';

const { app, ipcMain, Tray, Menu, nativeImage, shell, utilityProcess } = require('electron');
const path = require('path');
const win = require('./window');
const { Store } = require('./store');
const { notifyAttention } = require('./notify');
const focus = require('./focus');
const hooks = require('./hooks/installer');
const { IslandHelper } = require('./islandHelper');

let store;
let collectorProc = null;
let tray;
let islandHelper = null;
let islandHideTimer = null;
let latest = { sessions: [], summary: {} };

function dayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function sessionByKey(key) {
  return latest.sessions.find((s) => s.key === key);
}

function buildTray() {
  // 空图标 + 文字标题（menubar 模式雏形）
  const img = nativeImage.createEmpty();
  tray = new Tray(img);
  tray.setTitle(' ◉ ');
  refreshTrayMenu();
  tray.on('click', () => win.toggleShow());
}

function refreshTrayMenu() {
  if (!tray) return;
  const s = store.getSettings();
  const menu = Menu.buildFromTemplate([
    { label: `待处理 ${latest.summary.attention || 0} · 运行 ${latest.summary.working || 0}`, enabled: false },
    { type: 'separator' },
    { label: '显示 / 隐藏 HUD', click: () => win.toggleShow() },
    { label: '完整面板', type: 'radio', checked: s.mode === 'panel', click: () => switchMode('panel') },
    { label: '灵动岛', type: 'radio', checked: s.mode === 'island', click: () => switchMode('island') },
    { label: '圆球', type: 'radio', checked: s.mode === 'orb', click: () => switchMode('orb') },
    { type: 'separator' },
    {
      label: '开发者工具',
      click: () => {
        const w = win.getWindow();
        if (w) w.webContents.openDevTools({ mode: 'detach' });
      },
    },
    { label: '退出', click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
  const attn = latest.summary.attention || 0;
  tray.setTitle(attn > 0 ? ` ⚠ ${attn} ` : ' ◉ ');
}

function pushSettings() {
  const w = win.getWindow();
  if (w) w.webContents.send('settings:update', store.getSettings());
}

// 把当前汇总喂给原生刘海药丸
function sendIslandData() {
  if (!islandHelper) return;
  const sm = latest.summary || {};
  const cost = store.getHistory().dailyCost[dayKey()] || 0;
  islandHelper.send(`⚠ ${sm.attention || 0}`, `● ${sm.working || 0}    $${cost.toFixed(2)}`);
}

// 应用形态切换（含原生灵动岛 helper 的启停）
function applyMode(mode, next) {
  win.setMode(mode, next);
  if (mode === 'island') {
    islandHelper.start();
    sendIslandData();
  } else {
    islandHelper.stop();
  }
  pushSettings();
}

function switchMode(mode) {
  const next = store.setSettings({ mode });
  applyMode(mode, next);
}

// 灵动岛 hover 面板：药丸(helper) + 面板(renderer) 共同维持显隐，避免抖动
function islandScheduleHide() {
  clearTimeout(islandHideTimer);
  islandHideTimer = setTimeout(() => win.hideIslandPanel(), 250);
}
function islandShowPanel() {
  clearTimeout(islandHideTimer);
  win.showIslandPanel();
}

function wireCollector() {
  const s = store.getSettings();
  // Collector 跑在独立的 utilityProcess，采集 IO 不阻塞主进程（UI）事件循环
  collectorProc = utilityProcess.fork(path.join(__dirname, 'collector-process.js'));
  collectorProc.on('message', (msg) => {
    if (!msg) return;
    if (msg.type === 'update') {
      latest = msg.data;
      store.accrueCost(msg.data.sessions, dayKey());
      if (process.env.AM_SMOKE && !global.__amSmokeLogged) {
        global.__amSmokeLogged = true;
        console.log('[smoke] first update sessions=', msg.data.sessions.length);
      }
      const payload = {
        sessions: msg.data.sessions,
        summary: { ...msg.data.summary, todayCost: store.getHistory().dailyCost[dayKey()] || 0 },
      };
      const mw = win.getWindow();
      const ow = win.getOrbWindow();
      if (mw) mw.webContents.send('sessions:update', payload);
      if (ow) ow.webContents.send('sessions:update', payload);
      if (store.getSettings().mode === 'island') sendIslandData();
      refreshTrayMenu();
    } else if (msg.type === 'ended') {
      if (msg.session.costUsd > 0 || msg.session.summary) store.recordEnded(msg.session);
    } else if (msg.type === 'attention') {
      const st = store.getSettings();
      if (!st.notifications) return;
      notifyAttention(msg.session, {
        enabled: st.notifications,
        sound: st.sound,
        onClick: (sess) => focus.focusSession(sess),
      });
    }
  });
  collectorProc.postMessage({ type: 'start', enabled: s.enabled, cfg: { idleSec: s.idleSec }, interval: 2000 });
}

function wireIpc() {
  ipcMain.handle('settings:get', () => store.getSettings());
  ipcMain.handle('settings:set', (_e, patch) => {
    const next = store.setSettings(patch);
    if (patch.enabled) collectorProc.postMessage({ type: 'setEnabled', enabled: next.enabled });
    if (patch.idleSec != null) collectorProc.postMessage({ type: 'setCfg', cfg: { idleSec: patch.idleSec } });
    if ('alwaysOnTop' in patch || 'desktopLevel' in patch) win.applyLevel(next);
    if ('mode' in patch) applyMode(next.mode, next);
    return next;
  });
  ipcMain.handle('history:get', () => store.getHistory());
  ipcMain.handle('action:focus', (_e, key) => focus.focusSession(sessionByKey(key)));
  ipcMain.handle('action:reveal', (_e, key) => {
    const s = sessionByKey(key);
    if (s) focus.revealCwd(s.cwd);
  });
  ipcMain.handle('action:openTranscript', (_e, key) => {
    const s = sessionByKey(key);
    if (s && s.transcriptPath) shell.showItemInFolder(s.transcriptPath);
  });
  ipcMain.handle('hooks:status', () => ({ installed: hooks.isInstalled(), script: hooks.HOOK_SCRIPT }));
  ipcMain.handle('hooks:install', () => hooks.install());
  ipcMain.handle('hooks:uninstall', () => hooks.uninstall());
  ipcMain.handle('window:hide', () => {
    const w = win.getWindow();
    if (w) w.hide();
  });
  ipcMain.on('orb:move', (_e, dx, dy) => win.moveOrbBy(dx, dy));
  ipcMain.on('island:panelHover', (_e, keep) => {
    if (keep) clearTimeout(islandHideTimer);
    else islandScheduleHide();
  });
}

app.whenReady().then(() => {
  if (app.dock) app.dock.hide(); // 不占 Dock，纯桌面挂件
  store = new Store(app.getPath('userData'));
  win.createWindow(store.getSettings());
  islandHelper = new IslandHelper();
  islandHelper.onHover = (expanded) => (expanded ? islandShowPanel() : islandScheduleHide());
  islandHelper.onClick = () => switchMode('panel');
  buildTray();
  wireIpc();
  wireCollector();
  if (store.getSettings().mode === 'island') {
    islandHelper.start();
    sendIslandData();
  }

  // 无人值守冒烟测试：设 AM_SMOKE=<ms> 时启动后自动退出（生产不设此变量）
  if (process.env.AM_SMOKE) {
    setTimeout(() => app.exit(0), parseInt(process.env.AM_SMOKE, 10) || 3000);
  }
});

app.on('window-all-closed', (e) => {
  // 挂件常驻，不随窗口关闭退出
  e.preventDefault();
});

app.on('before-quit', () => {
  if (islandHelper) islandHelper.stop();
});
