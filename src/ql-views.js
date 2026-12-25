'use strict';
// 速览窗内嵌 view 生命周期（WebContentsView，E45）。计划②③复用，签名锁定。
const { WebContentsView, Menu, BrowserWindow, clipboard } = require('electron');
const path = require('node:path');

const PARTITION = 'persist:ql-web';

function createQlViews({ win, emit }) {
  const _views = new Map();
  const _hosts = new Map(); // tabId -> 父窗口（速览悬浮窗模式跨窗迁移用；view 单父约束）

  function open(tabId, url) {
    if (_views.has(tabId)) close(tabId);
    // 桥 preload（计划② Task 5）：所有 view 挂；无任务页面 main 应 show=false，preload 静默不注入
    const view = new WebContentsView({ webPreferences: { partition: PARTITION, preload: path.join(__dirname, 'ql-bridge-preload.js') } });
    _views.set(tabId, view);
    _hosts.set(tabId, win);
    win.contentView.addChildView(view);
    const wc = view.webContents;
    // window.open / target=_blank：不弹独立窗口，转渲染进程开新标签（deny 默认行为）
    wc.setWindowOpenHandler(({ url: u }) => {
      if (_views.has(tabId)) emit({ type: 'view-open-url', tabId, url: String(u || '') });
      return { action: 'deny' };
    });
    // 右键菜单（浏览器基线行为）：打开链接(新标签) / 后退 / 前进 / 重新加载 / 复制链接 / 复制选中
    wc.on('context-menu', (_e, props) => {
      const t = [];
      if (props.linkURL) t.push({ label: '打开链接（新标签）', click: () => { if (_views.has(tabId)) emit({ type: 'view-open-url', tabId, url: props.linkURL }); } });
      t.push(
        { label: '后退', enabled: wc.navigationHistory.canGoBack(), click: () => nav(tabId, 1) },
        { label: '前进', enabled: wc.navigationHistory.canGoForward(), click: () => nav(tabId, 2) },
        { type: 'separator' },
        { label: '重新加载', click: () => wc.reload() },
        { label: '复制链接地址', click: () => clipboard.writeText(wc.getURL()) },
      );
      if (props.selectionText) t.push({ type: 'separator' }, { label: '复制选中内容', click: () => clipboard.writeText(props.selectionText) });
      try { Menu.buildFromTemplate(t).popup({ window: BrowserWindow.fromWebContents(wc) }); } catch { }
    });
    wc.on('did-finish-load', () => {
      if (!_views.has(tabId)) return;
      emit({ type: 'view-loaded', tabId, url: wc.getURL(), title: wc.getTitle() });
    });
    wc.on('did-fail-load', (_e, _code, _desc, validatedURL, isMainFrame) => {
      if (!_views.has(tabId) || !isMainFrame) return;
      emit({ type: 'view-failed', tabId, url: validatedURL || url });
    });
    const navEv = () => { if (_views.has(tabId)) emit({ type: 'view-nav', tabId, url: wc.getURL() }); };
    wc.on('did-navigate', navEv);
    wc.on('did-navigate-in-page', navEv);
    wc.on('render-process-gone', () => { if (_views.has(tabId)) emit({ type: 'view-gone', tabId }); });
    // 不调用 focus()：view 打开不得抢终端焦点（spec 反目标）。
    wc.loadURL(url);
    return view;
  }

  function setBounds(tabId, rect) {
    const v = _views.get(tabId);
    if (v) v.setBounds({ x: rect.x, y: rect.y, width: rect.width, height: rect.height });
  }

  function setVisible(tabId, visible) {
    const v = _views.get(tabId);
    if (v) v.setVisible(!!visible);
  }

  function close(tabId) {
    const v = _views.get(tabId);
    if (!v) return;
    _views.delete(tabId); // 先出表：迟到事件经表查询不再 emit
    _hosts.delete(tabId);
    try { win.contentView.removeChildView(v); } catch { }
    try { v.webContents.close(); } catch { }
  }

  // 跨窗迁移（速览悬浮窗）：remove+add 换父窗口，webContents 不重载、页面状态不丢。
  // 失败回滚原父并返回 false，调用方降级回窗内停靠。
  function reparent(tabId, toWin) {
    const v = _views.get(tabId);
    if (!v) return false;
    const from = _hosts.get(tabId) || win;
    if (from === toWin) return true;
    try { from.contentView.removeChildView(v); } catch { }
    try {
      toWin.contentView.addChildView(v);
      _hosts.set(tabId, toWin);
      return true;
    } catch {
      try { from.contentView.addChildView(v); } catch { }
      _hosts.set(tabId, from);
      return false;
    }
  }

  function nav(tabId, n) {
    const v = _views.get(tabId);
    if (!v) return;
    const wc = v.webContents;
    try {
      if (n === 1 && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
      else if (n === 2 && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
      else if (n === 3) wc.reload();
    } catch { }
  }

  function getURL(tabId) {
    const v = _views.get(tabId);
    return v ? v.webContents.getURL() : '';
  }

  function has(tabId) { return _views.has(tabId); }

  return { open, setBounds, setVisible, close, nav, getURL, has, reparent, _views };
}

module.exports = { createQlViews };