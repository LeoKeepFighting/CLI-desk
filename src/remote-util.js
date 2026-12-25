'use strict';
// 远程纯 helper（计划 Task 2）：snippet 提取 / 局域网 IP / 远程 termId 分配 / 配对 URL。
// 全部无 Electron 依赖，node 直测。
const os = require('os');

const RE_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const RE_CSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]/g;

// 取最后一条非空行（去 ANSI、trim、截断到 max 字符）——手机会话列表的"最近输出"摘要
function lastSnippet(s, max = 120) {
  if (!s) return '';
  const clean = String(s).replace(RE_OSC, '').replace(RE_CSI, '');
  const lines = clean.split(/\r\n|\r|\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line) return line.slice(0, max);
  }
  return '';
}

// 第一个非 internal 的 IPv4（sidecar 绑定地址；无 LAN IP 返回 null → 不启动）
function pickLanIp() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const it of ifaces[name] || []) {
      if ((it.family === 'IPv4' || it.family === 4) && !it.internal) return it.address;
    }
  }
  return null;
}

// 远程新建会话的 termId：r<N> 命名空间（渲染进程的 t<N> 顺序号永不冲突）
function allocTermId(existing) {
  const used = new Set();
  for (const id of existing || []) {
    const m = /^r(\d+)$/.exec(String(id));
    if (m) used.add(+m[1]);
  }
  let n = 1;
  while (used.has(n)) n++;
  return 'r' + n;
}

function pairUrl(host, port, token) {
  return `http://${host}:${port}/#k=${encodeURIComponent(token)}`;
}

// 手机滑动滚动 → SGR 滚轮序列（验收#2 二轮实锤：Claude TUI 在屏幕区域内绘制、终端 scrollback
// 恒空，本地视口滚动无效；真正的滚动=TUI 收滚轮鼠标事件后内部重绘，桌面滚轮即此通路）。
// lines>0=看更新内容（滚轮下 65）；<0=回历史（滚轮上 64）。坐标取会话网格中心即可（TUI 滚动不挑坐标）。
function wheelSeq(lines, cols, rows) {
  const n = Math.max(-50, Math.min(50, Math.trunc(Number(lines)) || 0));
  if (!n) return '';
  const btn = n > 0 ? 65 : 64;
  const x = Math.max(1, Math.floor((cols || 80) / 2));
  const y = Math.max(1, Math.floor((rows || 24) / 2));
  const ev = '\x1b[<' + btn + ';' + x + ';' + y;
  let s = '';
  for (let i = 0; i < Math.abs(n); i++) s += ev + 'M' + ev + 'm';
  return s;
}

module.exports = { lastSnippet, pickLanIp, allocTermId, pairUrl, wheelSeq };