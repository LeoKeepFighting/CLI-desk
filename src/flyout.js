'use strict';
// 速览悬浮窗（用户验收 2026-12-25 第五轮）：主窗口窗口化时，速览网页脱离主窗口，
// 以独立无框透明窗浮在主窗右缘外侧（卡片圆角阴影由 shell 自绘）；最大化时回窗内停靠。
// 面板外壳是哑镜像（panel-shell.html + flyout-shell.js）：标签/按钮点击回主渲染进程
// 合成点击隐藏 DOM 执行；网页 view 经 ql-views.reparent 跨窗迁移——webContents 不重载、页面状态不丢。
const { BrowserWindow } = require('electron');
const path = require('node:path');

// 不透明窗（用户验收第七轮）：透明窗在 Windows 上 child view 合成不可靠（网页画不出来/被外壳盖住），
// 改不透明 + 主题底色，卡片=整窗（方角由 Win11 系统圆角兜底），去掉留边阴影。
const MARGIN = 0;    // 窗口相对卡片的留边（不透明窗无阴影留边）
const ALIGNED = 2;   // 卡片与主窗的视觉间隙：上下右都贴到 2px（用户验收：要贴合）
const CHROME = 84;   // shell 外壳高度：标签行 40 + 首栏 44（与 panel-shell.html 一致）
const BG = { light: '#ffffff', dark: '#30302e' }; // 与 style.css --surface-2 两主题同值

function createFlyout({ getWin, getQlViews, onShellReady }) {
  let fly = null;
  let cardW = 480, cardH = 720;
  let activeTab = null;
  let activeKind = null; // 'web' 才迁 view；'start' 只画外壳开始页

  function mainBounds() { const w = getWin(); return w && !w.isDestroyed() ? w.getBounds() : null; }
  function isActive() { return !!fly && !fly.isDestroyed(); }
  function shell() { return isActive() ? fly : null; }
  function tab() { return activeTab; }

  // 卡片矩形（悬浮窗坐标）：标签/首栏之下给网页 view（不透明窗卡片=整窗，留边 0）
  function viewRect() {
    return { x: MARGIN, y: MARGIN + CHROME, width: cardW, height: Math.max(0, cardH - CHROME) };
  }
  function setTheme(theme) {
    if (!isActive()) return;
    try { fly.setBackgroundColor(BG[theme] || BG.light); } catch { }
  }

  // 悬浮窗窗口矩形：卡片贴主窗右/上/下各 ALIGNED，四周外扩 MARGIN 画阴影
  function windowRect(mb) {
    return {
      x: mb.x + mb.width + ALIGNED - MARGIN, y: mb.y + ALIGNED - MARGIN,
      width: cardW + MARGIN * 2, height: Math.max(0, mb.height - ALIGNED * 2) + MARGIN * 2,
    };
  }

  // 跟主窗走：位置/高度对齐主窗（无边框窗 bounds 即可见矩形）
  function follow() {
    if (!isActive()) return;
    const mb = mainBounds(); if (!mb) return;
    cardH = Math.max(0, mb.height - ALIGNED * 2);
    fly.setBounds(windowRect(mb));
    if (activeKind !== 'web') return;
    const q = getQlViews();
    if (q && activeTab && q.has(activeTab)) { q.reparent(activeTab, fly); q.setBounds(activeTab, viewRect()); }
  }

  // 外壳右缘拖拽调宽（用户验收第七轮）：右拖放大、左拖收窄——dx>0=鼠标右移=加宽
  function resizeBy(dx) {
    if (!isActive() || !dx) return;
    cardW = Math.max(320, Math.min(900, cardW + dx));
    const mb = mainBounds(); if (!mb) return;
    fly.setBounds(windowRect(mb));
    if (activeKind !== 'web') return;
    const q = getQlViews();
    if (q && activeTab && q.has(activeTab)) q.setBounds(activeTab, viewRect());
  }

  function enter(tabId, panelW, kind, theme) {
    const w = getWin(); const q = getQlViews();
    const isWeb = kind === 'web';
    if (!w || (isWeb && (!q || !q.has(tabId)))) return false;
    if (isActive()) { // 已在悬浮：换活动标签/换宽/换主题
      if (panelW) cardW = Math.max(320, Math.min(900, panelW));
      activeTab = tabId; activeKind = kind || null;
      setTheme(theme);
      follow();
      return true;
    }
    const mb = mainBounds(); if (!mb) return false;
    cardW = Math.max(320, Math.min(900, panelW || cardW));
    cardH = Math.max(0, mb.height - ALIGNED * 2);
    const wr = windowRect(mb);
    fly = new BrowserWindow({
      width: wr.width, height: wr.height, x: wr.x, y: wr.y,
      frame: false, resizable: false,
      backgroundColor: BG[theme] || BG.light, // 不透明窗：主题底色，主题切换经 setTheme 更新
      skipTaskbar: true, hasShadow: false, show: false,
      webPreferences: { preload: path.join(__dirname, 'flyout-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false },
    });
    fly.on('closed', () => { fly = null; activeTab = null; activeKind = null; });
    fly.webContents.once('did-finish-load', () => { if (onShellReady) onShellReady(); }); // 外壳就绪→重推快照
    fly.loadFile(path.join(__dirname, 'renderer', 'panel-shell.html'));
    activeTab = tabId; activeKind = kind || null;
    if (isWeb) {
      if (!q.reparent(tabId, fly)) { // 迁移失败：降级回窗内停靠
        try { fly.close(); } catch { }
        fly = null; activeTab = null; activeKind = null;
        return false;
      }
      q.setBounds(tabId, viewRect());
      q.setVisible(tabId, true);
    }
    fly.once('ready-to-show', () => { if (fly && !fly.isDestroyed()) fly.showInactive(); }); // 不抢终端焦点
    return true;
  }

  function exit() {
    const q = getQlViews();
    if (activeKind === 'web' && q && activeTab && q.has(activeTab)) q.reparent(activeTab, getWin()); // view 回主窗；bounds 由渲染进程槽位同步恢复
    if (fly && !fly.isDestroyed()) { try { fly.close(); } catch { } }
    fly = null; activeTab = null; activeKind = null;
  }

  function hideForMinimize() { if (isActive()) { try { fly.hide(); } catch { } } }
  function showAfterRestore() { if (isActive()) { try { fly.showInactive(); } catch { } } }
  function dispose() { if (fly && !fly.isDestroyed()) { try { fly.close(); } catch { } } fly = null; activeTab = null; }

  return { enter, exit, follow, resizeBy, setTheme, hideForMinimize, showAfterRestore, dispose, isActive, shell, tab };
}

module.exports = { createFlyout, CHROME, MARGIN };