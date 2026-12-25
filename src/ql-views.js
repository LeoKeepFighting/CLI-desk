'use strict';
// 速览窗内嵌 view 生命周期（WebContentsView，E45）。计划②③复用，签名锁定。
const { WebContentsView } = require('electron');

const PARTITION = 'persist:ql-web';

function createQlViews({ win, emit }) {
  const _views = new Map();

  function open(tabId, url) {
    if (_views.has(tabId)) close(tabId);
    const view = new WebContentsView({ webPreferences: { partition: PARTITION } });
    _views.set(tabId, view);
    win.contentView.addChildView(view);
    const wc = view.webContents;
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
    try { win.contentView.removeChildView(v); } catch { }
    try { v.webContents.close(); } catch { }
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

  return { open, setBounds, setVisible, close, nav, getURL, has, _views };
}

module.exports = { createQlViews };