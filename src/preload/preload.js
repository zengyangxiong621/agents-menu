// 安全暴露给渲染进程的 API。
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('am', {
  onSessions: (cb) => ipcRenderer.on('sessions:update', (_e, data) => cb(data)),
  onSettings: (cb) => ipcRenderer.on('settings:update', (_e, s) => cb(s)),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  getHistory: () => ipcRenderer.invoke('history:get'),
  focus: (key) => ipcRenderer.invoke('action:focus', key),
  reveal: (key) => ipcRenderer.invoke('action:reveal', key),
  openTranscript: (key) => ipcRenderer.invoke('action:openTranscript', key),
  hooksStatus: () => ipcRenderer.invoke('hooks:status'),
  installHooks: () => ipcRenderer.invoke('hooks:install'),
  uninstallHooks: () => ipcRenderer.invoke('hooks:uninstall'),
  hide: () => ipcRenderer.invoke('window:hide'),
  moveOrb: (dx, dy) => ipcRenderer.send('orb:move', dx, dy),
  islandPanelHover: (keep) => ipcRenderer.send('island:panelHover', keep),
});
