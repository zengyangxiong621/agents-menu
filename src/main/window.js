// 窗口管理：主窗口(panel/island) + 独立圆球窗口(orb)。
// 圆球用独立窗口、创建时即小尺寸、从不 resize —— 绕开 Electron 透明窗口 resize 到小尺寸的布局 bug。
'use strict';

const { BrowserWindow, screen } = require('electron');
const path = require('path');

let mainWin = null;
let orbWin = null;
let currentMode = 'panel';
let panelBounds = null; // 主窗口 panel 形态的位置尺寸

const SIZE_FULL = { width: 340, height: 460 };
const SIZE_ORB = { width: 160, height: 160 };
const ISLAND_WIDTH = 380;
const ISLAND_EXPANDED_H = 480; // 灵动岛 hover 下拉展开的高度

function preloadPath() {
  return path.join(__dirname, '..', 'preload', 'preload.js');
}
function webPrefs() {
  return {
    preload: preloadPath(),
    contextIsolation: true,
    nodeIntegration: false,
    backgroundThrottling: false, // 小透明窗口易被判"不可见"而节流
  };
}
function defaultOrbXY() {
  const wa = screen.getPrimaryDisplay().workArea;
  return { x: wa.x + wa.width - SIZE_ORB.width - 40, y: wa.y + 80 };
}

function createWindow(settings) {
  const primary = screen.getPrimaryDisplay().workArea;
  mainWin = new BrowserWindow({
    width: SIZE_FULL.width,
    height: SIZE_FULL.height,
    x: primary.x + primary.width - SIZE_FULL.width - 24,
    y: primary.y + 24,
    frame: false,
    transparent: true,
    resizable: true,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    webPreferences: webPrefs(),
  });
  mainWin.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWin.once('ready-to-show', () => {
    if (currentMode !== 'orb') mainWin.show();
  });
  mainWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  // 独立圆球窗口：创建时即 160x160，从不 resize
  orbWin = new BrowserWindow({
    width: SIZE_ORB.width,
    height: SIZE_ORB.height,
    ...defaultOrbXY(),
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    webPreferences: webPrefs(),
  });
  orbWin.loadFile(path.join(__dirname, '..', 'renderer', 'orb.html'));
  orbWin.setAlwaysOnTop(true, 'screen-saver');
  orbWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  applyLevel(settings);
  // 初始形态
  if (settings.mode === 'orb') setMode('orb', settings);
  else if (settings.mode === 'island') setMode('island', settings);
  return mainWin;
}

function applyLevel(settings) {
  if (!mainWin) return;
  if (settings.desktopLevel) mainWin.setAlwaysOnTop(false);
  else if (settings.alwaysOnTop) mainWin.setAlwaysOnTop(true, 'screen-saver');
  else mainWin.setAlwaysOnTop(false);
}

// 主窗口：灵动岛（吸附刘海）
function enterIsland() {
  if (!mainWin) return;
  const disp = screen.getPrimaryDisplay();
  const sb = disp.bounds;
  const wa = disp.workArea;
  const menuH = Math.max(wa.y - sb.y, 24);
  mainWin.setResizable(false);
  mainWin.setAlwaysOnTop(true, 'screen-saver');
  mainWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  mainWin.setBounds({
    x: sb.x + Math.round((sb.width - ISLAND_WIDTH) / 2),
    y: sb.y,
    width: ISLAND_WIDTH,
    height: menuH,
  });
}

// 主窗口：完整面板
function enterPanel(settings) {
  if (!mainWin) return;
  mainWin.setResizable(true);
  if (panelBounds) mainWin.setBounds(panelBounds);
  applyLevel(settings || {});
}

// 统一形态切换：panel | island | orb（orb 用独立窗口，其余变形主窗口）
function setMode(mode, settings) {
  if (!mainWin || !orbWin) return;
  const prev = currentMode;
  if (prev === 'panel') panelBounds = mainWin.getBounds(); // 离开 panel 前记住位置

  currentMode = mode;
  if (mode === 'orb') {
    mainWin.hide();
    orbWin.showInactive();
  } else if (mode === 'island') {
    // 药丸由原生 helper（native/island）显示在刘海；mainWin 作为 hover 弹出的面板，平时隐藏
    orbWin.hide();
    mainWin.hide();
  } else {
    orbWin.hide();
    enterPanel(settings);
    mainWin.show();
  }
}

// 圆球拖动：相对移动圆球窗口
function moveOrbBy(dx, dy) {
  if (!orbWin) return;
  const [x, y] = orbWin.getPosition();
  orbWin.setPosition(Math.round(x + dx), Math.round(y + dy));
}

// 灵动岛 hover：mainWin 作为完整面板从刘海正下方弹出 / 收起
function showIslandPanel() {
  if (!mainWin || currentMode !== 'island') return;
  const disp = screen.getPrimaryDisplay();
  const sb = disp.bounds;
  const wa = disp.workArea;
  const w = 360;
  const h = 480;
  mainWin.setResizable(false);
  mainWin.setBounds({ x: sb.x + Math.round((sb.width - w) / 2), y: wa.y, width: w, height: h });
  mainWin.setAlwaysOnTop(true, 'screen-saver');
  mainWin.showInactive();
}
function hideIslandPanel() {
  if (mainWin && currentMode === 'island') mainWin.hide();
}

function toggleShow() {
  const w = currentMode === 'orb' ? orbWin : mainWin;
  if (!w) return;
  if (w.isVisible()) w.hide();
  else w.showInactive();
}

function getWindow() {
  return mainWin;
}
function getOrbWindow() {
  return orbWin;
}

module.exports = { createWindow, applyLevel, setMode, moveOrbBy, showIslandPanel, hideIslandPanel, toggleShow, getWindow, getOrbWindow };
