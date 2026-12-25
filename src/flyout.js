'use strict';
// 速览悬浮窗（用户验收 2026-12-25 第五轮）：主窗口窗口化时，速览网页脱离主窗口，
// 以独立无框透明窗浮在主窗右缘外侧（卡片圆角阴影由 shell 自绘）；最大化时回窗内停靠。
// 面板外壳是哑镜像（panel-shell.html + flyout-shell.js）：标签/按钮点击回主渲染进程
// 合成点击隐藏 DOM 执行；网页 view 经 ql-views.reparent 跨窗迁移——webContents 不重载、页面状态不丢。
const { BrowserWindow } = require('electron');
const path = require('node:path');

const MARGIN = 12; // 悬浮窗四周留边（CSS 阴影画在留边里）
const CHROME = 84; // shell 外壳高度：标签行 40 + 首栏 44（与 panel-shell.html 一致）
const GAP = 8;     // 悬浮窗卡片与主窗右缘的间隙

function createFlyout({ getWin, getQlViews }) {
  let fly = null;
  let cardW = 480, cardH = 720;
  let activeTab = null;

  function mainBounds() { const w = getWin(); return w && !w.isDestroyed() ? w.getBounds() : null; }
  function isActive() { return !!fly && !fly.isDestroyed(); }
  function shell() { return isActive() ? fly : null; }
  function tab() { return activeTab; }

  // 卡片矩形（悬浮窗坐标）：标签/首栏之下给网页 view
  function viewRect() {
    return { x: MARGIN, y: MARGIN + CHROME, width: cardW, height: Math.max(0, cardH - CHROME) };
  }

  // 跟主窗走：x 贴主窗右缘 + 间隙，y/高度对齐主窗（无边框窗 bounds 即可见矩形）
  function follow() {
    if (!isActive()) return;
    const mb = mainBounds(); if (!mb) return;
    cardH = mb.height;
    fly.setBounds({
      x: mb.x + mb.width + GAP - MARGIN, y: mb.y,
      width: cardW + MARGIN * 2, height: cardH + MARGIN * 2,
    });
    const q = getQlViews();
    if (q && activeTab && q.has(activeTab)) { q.reparent(activeTab, fly); q.setBounds(activeTab, viewRect()); }
  }

  function enter(tabId, panelW) {
    const w = getWin(); const q = getQlViews();
    if (!w || !q || !q.has(tabId)) return false;
    if (isActive()) { // 已在悬浮：换活动标签/换宽
      if (panelW) cardW = Math.max(320, Math.min(900, panelW));
      activeTab = tabId;
      follow();
      return true;
    }
    const mb = mainBounds(); if (!mb) return false;
    cardW = Math.max(320, Math.min(900, panelW || cardW));
    cardH = mb.height;
    fly = new BrowserWindow({
      width: cardW + MARGIN * 2, height: cardH + MARGIN * 2,
      x: mb.x + mb.width + GAP - MARGIN, y: mb.y,
      frame: false, transparent: true, resizable: false,
      skipTaskbar: true, hasShadow: false, show: false,
      webPreferences: { preload: path.join(__dirname, 'flyout-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false },
    });
    fly.on('closed', () => { fly = null; activeTab = null; });
    fly.loadFile(path.join(__dirname, 'renderer', 'panel-shell.html'));
    activeTab = tabId;
    if (!q.reparent(tabId, fly)) { // 迁移失败：降级回窗内停靠
      try { fly.close(); } catch { }
      fly = null; activeTab = null;
      return false;
    }
    q.setBounds(tabId, viewRect());
    q.setVisible(tabId, true);
    fly.once('ready-to-show', () => { if (fly && !fly.isDestroyed()) fly.showInactive(); }); // 不抢终端焦点
    return true;
  }

  function exit() {
    const q = getQlViews();
    if (q && activeTab && q.has(activeTab)) q.reparent(activeTab, getWin()); // view 回主窗；bounds 由渲染进程槽位同步恢复
    if (fly && !fly.isDestroyed()) { try { fly.close(); } catch { } }
    fly = null; activeTab = null;
  }

  function hideForMinimize() { if (isActive()) { try { fly.hide(); } catch { } } }
  function showAfterRestore() { if (isActive()) { try { fly.showInactive(); } catch { } } }
  function dispose() { if (fly && !fly.isDestroyed()) { try { fly.close(); } catch { } } fly = null; activeTab = null; }

  return { enter, exit, follow, hideForMinimize, showAfterRestore, dispose, isActive, shell, tab };
}

module.exports = { createFlyout, CHROME, MARGIN };