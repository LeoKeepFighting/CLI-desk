'use strict';
// CDP 会话管理（计划② Task 3）：webContents.debugger 的 attach/sendCommand/detach 包装。
// 每个 view（tabId）独占一次 attach；send 前确保已 attach。
function createQlCdp({ getWebContents }) {
  const attached = new Set();

  function wcOf(tabId) {
    const wc = getWebContents(tabId);
    if (!wc || (wc.isDestroyed && wc.isDestroyed())) throw new Error('view 不存在或已销毁');
    return wc;
  }

  function attach(tabId) {
    const wc = wcOf(tabId);
    if (!attached.has(tabId)) {
      wc.debugger.attach();
      attached.add(tabId);
    }
  }

  function detach(tabId) {
    const wc = getWebContents(tabId);
    try { if (wc && !(wc.isDestroyed && wc.isDestroyed())) wc.debugger.detach(); } catch { /* 已分离 */ }
    attached.delete(tabId);
  }

  function isAttached(tabId) { return attached.has(tabId); }

  function send(tabId, method, params) {
    try {
      attach(tabId);
      // Electron 45：sendCommand 返回 Promise（回调风格参数被忽略）
      return Promise.resolve(wcOf(tabId).debugger.sendCommand(method, params || {}));
    } catch (e) { return Promise.reject(e); }
  }

  return { send, attach, detach, isAttached };
}

module.exports = { createQlCdp };