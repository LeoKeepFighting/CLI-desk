'use strict';
// 速览悬浮窗外壳 preload：只暴露镜像协议两个口（收快照 / 发命令），不碰控制面。
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('flyout', {
  onSnap: cb => ipcRenderer.on('flyout-snap', (_e, snap) => cb(snap)),
  sendCmd: cmd => ipcRenderer.send('ql:flyout-cmd', cmd),
});